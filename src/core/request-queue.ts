// @input:  node:fs/path
// @output: RequestResult, RequestQueueOptions, writeRequest, awaitResult, startRequestQueue
// @pos:    core - 文件请求队列的通用机制：插件侧（引擎宿主）或 CLI 落请求，bot 进程消费并回执
//
// 发送文件、撤回消息、网关断线演练三种请求原来各抄一份同样的机制，现在只留这一份：
//   请求 <id>.json → 原子认领（改名 .processing；认领失败即已被别的 tick 接手）→ 解析（坏请求隔离为 .bad.json，
//   并回一份失败回执，让等待方立刻拿到结果而不是等到超时）→ 处理（抛错也回执，不卡队列）
//   → 回执 <id>.result.json（先写 .tmp 再改名）→ 请求归档 .done
// 启动恢复：处理中途进程死亡的 .processing 归队；24 小时前的回执与归档改名 .old。
// 业务差异只剩三样：请求怎么解析、怎么处理、既有回执怎么用（如按 dedupeKey 重建去重账）。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const PROCESSING = ".processing"
const RESULT_SUFFIX = ".result.json"
const BAD_SUFFIX = ".bad.json"
const DONE_SUFFIX = ".done"
const RETENTION_MS = 24 * 60 * 60_000

export interface RequestResult {
  id: string
  ok: boolean
  error?: string
  at: number
}

export interface RequestQueueOptions<T> {
  dir: string
  /** 日志标签，如 send-requests */
  label: string
  /** 解析请求体；抛出即坏请求 */
  parse: (raw: string) => T
  /** 处理一条已认领的请求并给出要写回的回执对象 */
  handle: (request: T, file: string) => unknown | Promise<unknown>
  intervalMs?: number
  now?: () => number
  log?: (line: string) => void
  /** 启动时逐个既有回执文件的回调（如按 dedupeKey 重建去重账） */
  onExistingResult?: (result: Record<string, unknown>) => void
  /** 每个轮询 tick 开头的回调（如修剪去重账） */
  onTick?: () => void
}

/** 落请求：先写 .tmp 再改名，消费方只会看到完整的请求文件。 */
export function writeRequest<T extends { id: string }>(dir: string, request: T): string {
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `${request.id}.tmp`)
  writeFileSync(tmp, JSON.stringify(request), "utf-8")
  const file = join(dir, `${request.id}.json`)
  renameSync(tmp, file)
  return file
}

/** 等回执：轮询 <id>.result.json；超时或取消返回 null（结果未知如实上报，不编造）。 */
export async function awaitResult<T>(
  dir: string,
  id: string,
  opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<T | null> {
  const timeoutMs = opts.timeoutMs ?? 45_000
  const intervalMs = opts.intervalMs ?? 500
  const file = join(dir, `${id}.result.json`)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf-8")) as T
      } catch {
        // 结果文件写半截（原子 rename 前不应发生）——下一轮再读
      }
    }
    if (opts.signal?.aborted) return null
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function writeResult(dir: string, id: string, result: unknown): void {
  const tmp = join(dir, `${id}.result.tmp`)
  writeFileSync(tmp, JSON.stringify(result), "utf-8")
  renameSync(tmp, join(dir, `${id}.result.json`))
}

/**
 * 启动消费器：轮询请求目录 → 逐条认领、解析、处理、回执。返回停止函数。
 * 去重等业务语义由调用方在 handle 里自己做（发送队列按 dedupeKey，演练队列按最小间隔）。
 */
export function startRequestQueue<T>(opts: RequestQueueOptions<T>): () => void {
  const { dir, label } = opts
  const intervalMs = opts.intervalMs ?? 1500
  const now = opts.now ?? Date.now
  const log = opts.log ?? (() => {})
  mkdirSync(dir, { recursive: true })

  // 启动恢复：处理中途进程死亡的请求归队；既有回执交给业务；24 小时前的回执与归档改名 .old
  for (const name of listDir(dir)) {
    const full = join(dir, name)
    try {
      if (name.endsWith(`.json${PROCESSING}`)) {
        renameSync(full, join(dir, name.slice(0, -PROCESSING.length)))
      } else if (name.endsWith(RESULT_SUFFIX)) {
        opts.onExistingResult?.(JSON.parse(readFileSync(full, "utf-8")) as Record<string, unknown>)
        if (now() - statSync(full).mtimeMs > RETENTION_MS) renameSync(full, `${full}.old`)
      } else if (name.endsWith(DONE_SUFFIX) && now() - statSync(full).mtimeMs > RETENTION_MS) {
        renameSync(full, `${full}.old`)
      }
    } catch {
      // 单文件损坏忽略
    }
  }

  async function consumeOne(file: string): Promise<void> {
    const full = join(dir, file)
    // 原子认领：先把请求本体改名 .processing 再处理；认领失败（ENOENT）= 已被其他 tick 认领，直接跳过
    const claimed = `${full}${PROCESSING}`
    try {
      renameSync(full, claimed)
    } catch {
      return
    }
    const id = file.slice(0, -".json".length)
    let request: T
    try {
      request = opts.parse(readFileSync(claimed, "utf-8"))
    } catch {
      renameSync(claimed, `${full}${BAD_SUFFIX}`)
      log(`[${label}] 坏请求已隔离: ${file}`)
      writeResult(dir, id, { id, ok: false, error: "坏请求：请求体无法解析", at: now() })
      return
    }
    let result: unknown
    try {
      result = await opts.handle(request, file)
    } catch (error) {
      result = { id, ok: false, error: error instanceof Error ? error.message : String(error), at: now() }
    }
    writeResult(dir, id, result)
    renameSync(claimed, `${full}${DONE_SUFFIX}`)
  }

  const timer = setInterval(() => {
    opts.onTick?.()
    const files = listDir(dir).filter((name) => name.endsWith(".json") && !name.endsWith(RESULT_SUFFIX) && !name.endsWith(BAD_SUFFIX))
    for (const file of files) {
      void consumeOne(file).catch((error) => log(`[${label}] 消费失败 ${file}: ${error instanceof Error ? error.message : error}`))
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
