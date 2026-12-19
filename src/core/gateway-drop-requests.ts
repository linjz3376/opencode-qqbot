// @input:  node:fs/path/crypto、./storage（storageRoot）、./bot-launcher（botLogPath）、
//          ./request-queue（writeRequest/awaitResult/startRequestQueue）、qq/gateway-drop（由 bot 入口注入 drop 与 liveCount）
// @output: GatewayDropRequest, GatewayDropResult, gatewayDropDir, GATEWAY_DROP_MIN_INTERVAL_MS, writeGatewayDropRequest,
//          awaitGatewayDropResult, startGatewayDropRequestConsumer, runGatewayDropDrill
// @pos:    core - 网关断线演练的文件队列协议（cli gateway-drop 落请求，bot 进程断开本进程的网关连接一次并回执）
//
// 队列机制（认领、解析、回执、崩溃恢复）在 core/request-queue.ts，这里只剩演练业务。演练是进程级一份（不按角色分桶）：
// 一次断开本进程全部角色的网关连接；两次演练至少间隔 10 秒，避免连点触发网关自己的快断连保护
// （手写层 60 秒内 5 次会冷却 5 分钟）。只供本机运维演练使用：请求目录在数据目录下，本机进程都能写——
// 它能做的只有「让连接断开一次」，网关随即自动重连；不读凭据、不发消息，等价于拔一次网线。
import { closeSync, openSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { storageRoot } from "./storage.js"
import { botLogPath } from "./bot-launcher.js"
import { awaitResult, startRequestQueue, writeRequest } from "./request-queue.js"

export interface GatewayDropRequest {
  id: string
  at: number
}

export interface GatewayDropResult {
  id: string
  ok: boolean
  /** 断开前活着的网关连接数 */
  live: number
  /** 实际断开的条数 */
  dropped: number
  at: number
  error?: string
}

/** 两次演练的最小间隔 */
export const GATEWAY_DROP_MIN_INTERVAL_MS = 10_000

export function gatewayDropDir(): string {
  return join(storageRoot(), "gateway-drop")
}

export function writeGatewayDropRequest(dir: string, req: GatewayDropRequest = { id: randomUUID(), at: Date.now() }): string {
  return writeRequest(dir, req)
}

/** 等回执（默认 10 秒）；超时返回 null。 */
export async function awaitGatewayDropResult(dir: string, id: string, timeoutMs = 10_000): Promise<GatewayDropResult | null> {
  return awaitResult<GatewayDropResult>(dir, id, { timeoutMs })
}

export interface GatewayDropRequestConsumerOptions {
  /** 消费目录；缺省 gatewayDropDir() */
  dir?: string
  /** 强制断开活着的网关连接，返回断开的条数（bot 入口注入 qq/gateway-drop 的实现） */
  drop: () => number
  /** 当前活着的网关连接数（同上） */
  liveCount: () => number
  intervalMs?: number
  now?: () => number
  log?: (line: string) => void
}

/** bot 侧消费器：一条请求断开一次；间隔不足或执行出错都回执说明原因。返回停止函数。 */
export function startGatewayDropRequestConsumer(opts: GatewayDropRequestConsumerOptions): () => void {
  const now = opts.now ?? Date.now
  const log = opts.log ?? (() => {})
  let lastDrillAt = Number.NEGATIVE_INFINITY
  return startRequestQueue<GatewayDropRequest>({
    dir: opts.dir ?? gatewayDropDir(),
    label: "gateway-drop",
    intervalMs: opts.intervalMs ?? 1000,
    now,
    log,
    parse: (raw) => {
      const req = JSON.parse(raw) as GatewayDropRequest
      if (typeof req.id !== "string" || !req.id) throw new Error("字段缺失")
      return req
    },
    handle: (req) => {
      if (now() - lastDrillAt < GATEWAY_DROP_MIN_INTERVAL_MS) {
        const refused: GatewayDropResult = {
          id: req.id,
          ok: false,
          live: 0,
          dropped: 0,
          at: now(),
          error: `演练过于频繁：两次演练至少间隔 ${GATEWAY_DROP_MIN_INTERVAL_MS / 1000} 秒`,
        }
        log(`[gateway-drop] 演练未执行：${refused.error}`)
        return refused
      }
      lastDrillAt = now()
      const live = opts.liveCount()
      const dropped = opts.drop()
      log(`[gateway-drop] 演练：已强制断开 ${dropped} 条网关连接（断开前 ${live} 条在线），等待网关自动重连`)
      return { id: req.id, ok: true, live, dropped, at: now() } satisfies GatewayDropResult
    },
  })
}

export interface GatewayDropDrillOptions {
  dir?: string
  /** bot 统一日志路径（取重连证据用）；缺省 botLogPath() */
  logPath?: string
  /** 等回执的时限（默认 10 秒） */
  resultTimeoutMs?: number
  /** 等重连证据的时限（默认 30 秒） */
  reconnectTimeoutMs?: number
  request?: GatewayDropRequest
  now?: () => number
}

export interface GatewayDropDrillReport {
  ok: boolean
  dropped: number
  /** 日志里看到的重连就绪记录条数（每条连接一条） */
  reconnected: number
  lines: string[]
  error?: string
}

/** 两种网关实现重连成功后的日志：SDK 实现带 appId 的 READY/RESUMED 行；手写实现的两行就绪文案。 */
const RECONNECTED: Array<RegExp> = [
  /\[gateway-sdk\] \[\d+\] [^\n]*?(?:READY|RESUMED)/,
  /\[gateway\] (?:重连已就绪|会话已恢复)/,
]

/** 读文件末尾若干字节并按行切开（统一日志单代可达 20MB，只取尾部）。 */
function readTail(path: string, bytes: number): string[] {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const size = statSync(path).size
    const length = Math.min(size, bytes)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    return buffer.toString("utf-8").split("\n")
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 关闭失败忽略
      }
    }
  }
}

/**
 * 演练：落请求 → 等回执 → 在统一日志里等每个角色重新就绪的记录。
 * 回执缺失（bot 未运行或版本不含本命令）或重连证据不足都算不通过。
 */
export async function runGatewayDropDrill(opts: GatewayDropDrillOptions = {}): Promise<GatewayDropDrillReport> {
  const dir = opts.dir ?? gatewayDropDir()
  const logPath = opts.logPath ?? botLogPath()
  const now = opts.now ?? Date.now
  const request = opts.request ?? { id: randomUUID(), at: now() }
  writeGatewayDropRequest(dir, request)
  const result = await awaitGatewayDropResult(dir, request.id, opts.resultTimeoutMs ?? 10_000)
  if (!result) return { ok: false, dropped: 0, reconnected: 0, lines: [], error: "未收到回执：bot 进程未运行，或运行的版本不含演练命令" }
  if (!result.ok || result.dropped === 0) return { ok: result.ok, dropped: result.dropped, reconnected: 0, lines: [], error: result.error }
  const since = result.at - 1000
  const lines = new Set<string>()
  const end = now() + (opts.reconnectTimeoutMs ?? 30_000)
  for (;;) {
    for (const line of readTail(logPath, 256 * 1024)) {
      if (line.length > 29 && RECONNECTED.some((re) => re.test(line))) {
        const at = Date.parse(line.slice(0, 29))
        if (Number.isFinite(at) && at >= since) lines.add(line.trim())
      }
    }
    if (lines.size >= result.dropped || now() >= end) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  const found = [...lines]
  return { ok: found.length >= result.dropped, dropped: result.dropped, reconnected: found.length, lines: found }
}
