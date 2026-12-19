// @input:  ~/.openqq/fence.json、process.pid/uptime、时钟
// @output: FenceRecord, defaultFencePath, readFence, writeFence, clearFence, isFencedFor,
//          createFenceGuard, installFenceGuard, fenceCheckpoint
// @pos:    core - 僵尸围栏（监督者判定某进程杀不动后的替身拉起 + 被围栏进程自退）
//
// 僵尸=TERM/KILL 之后仍然存活的 bot 进程。实战成因（2026-12-19 135）：巡检所在的 OpenCode 服务是中等
// 完整性，而 bot 由提权上下文拉起（WinRM 里执行 openqq restart）是高完整性——Windows 不允许低完整性
// 进程终止高完整性进程（kill 抛 EPERM），当天 15 次 give-up-kill 全部如此，没有一次是进程真的杀不死。
// 理论成因：主线程冻死且线程卡在内核态 I/O，kill 正常返回但进程不退出。两类成因处置相同——监督者
// 对它无能为力时，可以让它「不再重要」：
//   ① 监督者登记围栏记录（fencedPid）→ 清其全部实例锁 → 拉起替身；
//   ② 被围栏进程一旦读到围栏即自行退出——两道拦截：定时器（5s）+ 出站咽喉点（QQ REST 请求、网关
//      建连）先过围栏再放行；主线程冻死的进程解卡之后才会读到。
//   ③ 兜底：instance-lock 的持锁自检发现锁被别的存活 pid 持有，60s 内自杀。
// 单实例约束的表述随之精确化：任何时刻「可对外动作」的 bot 恰好 1 个；被围栏进程
// 只允许存在、不允许动作。围栏真身判定用「pid 相等 且 进程启动早于围栏写入」，
// 防止 pid 复用误杀后继进程。
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs"
import { readFile } from "fs/promises"
import { homedir } from "os"
import { dirname, join } from "path"

export interface FenceRecord {
  version: 1
  /** 被围栏的进程 pid */
  fencedPid: number
  /** 围栏代次（写入时刻 epoch ms），审计用 */
  generation: number
  /** 监督者当时的判死原因（如「心跳陈旧 30 分钟」） */
  reason: string
  /** 围栏写入时刻（epoch ms）：被围栏进程的启动必须早于它 */
  at: number
  /** 写入者（审计） */
  by: string
}

export function defaultFencePath(): string {
  return join(homedir(), ".openqq", "fence.json")
}

function parseFence(raw: string): FenceRecord | null {
  try {
    const rec = JSON.parse(raw) as Partial<FenceRecord>
    if (
      rec.version !== 1 ||
      !Number.isInteger(rec.fencedPid) ||
      typeof rec.at !== "number" ||
      !Number.isFinite(rec.at) ||
      typeof rec.generation !== "number" ||
      typeof rec.reason !== "string"
    ) {
      return null
    }
    return rec as FenceRecord
  } catch {
    return null
  }
}

/** 读围栏记录（监督者/CLI 用，同步）：缺失/损坏/版本不符 → null。 */
export function readFence(path = defaultFencePath()): FenceRecord | null {
  try {
    return parseFence(readFileSync(path, "utf-8"))
  } catch {
    return null
  }
}

/** 读围栏记录（bot 守卫用，异步：咽喉点不得引入主线程同步 I/O）；读失败 → null（下次再读）。 */
export async function readFenceAsync(path = defaultFencePath()): Promise<FenceRecord | null> {
  try {
    return parseFence(await readFile(path, "utf-8"))
  } catch {
    return null
  }
}

/** 写围栏记录（临时文件+改名原子落盘）。 */
export function writeFence(record: FenceRecord, path = defaultFencePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(record))
  renameSync(tmp, path)
}

/** 清围栏记录；返回 true=确有清除。 */
export function clearFence(path = defaultFencePath()): boolean {
  try {
    if (!existsSync(path)) return false
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

/** 进程启动时刻估计的容差（Date.now 与 uptime 采样之间的误差、校时抖动） */
const PROCESS_START_SKEW_MS = 2_000

/** 围栏真身判定：pid 相等 且 该进程在围栏写入之前就已启动。
 *  后继进程即便复用了同一 pid，其启动必晚于围栏写入，故不会被误判。 */
export function isFencedFor(fence: FenceRecord | null | undefined, pid: number, processStartMs: number): boolean {
  return !!fence && fence.fencedPid === pid && fence.at > processStartMs + PROCESS_START_SKEW_MS
}

/** 本进程启动时刻（epoch ms）：启动早期采样，误差为毫秒级 */
export function processStartMs(): number {
  return Date.now() - process.uptime() * 1000
}

export const FENCE_CHECK_INTERVAL_MS = 5_000
/** 围栏读取缓存时长：咽喉点在此窗口内直接用缓存，不做 I/O */
export const FENCE_CACHE_MS = 2_000

export interface FenceGuard {
  /** 检查本进程是否被围栏；true=已被围栏（守卫已触发退出回调），调用方须立即放弃动作 */
  check: () => Promise<boolean>
}

/** 围栏守卫：异步读（不占主线程同步 I/O）、2s 缓存、进行中的读取合并（线程池被卡时不堆积）。
 *  解卡后的僵尸最早能做的动作若落在缓存窗口之外，会先等一次真实读取——而这次读取完成前，
 *  过期的围栏定时器早已触发并让其退出。 */
export function createFenceGuard(deps: {
  pid?: number
  processStartMs?: number
  fencePath?: string
  read: (path: string) => Promise<FenceRecord | null>
  now?: () => number
  onFenced: (record: FenceRecord) => void
}): FenceGuard {
  const pid = deps.pid ?? process.pid
  const startMs = deps.processStartMs ?? processStartMs()
  const fencePath = deps.fencePath ?? defaultFencePath()
  let cached: FenceRecord | null = null
  let cachedAt = Number.NEGATIVE_INFINITY
  let inFlight: Promise<boolean> | null = null
  let fenced = false
  return {
    check: () => {
      if (fenced) return Promise.resolve(true)
      const now = deps.now?.() ?? Date.now()
      if (now - cachedAt < FENCE_CACHE_MS) return Promise.resolve(isFencedFor(cached, pid, startMs))
      if (inFlight) return inFlight
      inFlight = deps
        .read(fencePath)
        .then((record) => {
          cached = record
          cachedAt = deps.now?.() ?? Date.now()
          const hit = isFencedFor(record, pid, startMs)
          if (hit && record) {
            fenced = true
            deps.onFenced(record)
          }
          return hit
        })
        .catch(() => false)
        .finally(() => {
          inFlight = null
        })
      return inFlight
    },
  }
}

let installedGuard: FenceGuard | null = null

/** 安装守卫（bot 进程启动时调用一次）。notify CLI 等短进程不安装，咽喉点零开销直通。 */
export function installFenceGuard(guard: FenceGuard | null): void {
  installedGuard = guard
}

/** 出站咽喉检查点：true=本进程已被围栏，调用方必须放弃动作（进程正在退出）。 */
export async function fenceCheckpoint(): Promise<boolean> {
  return installedGuard ? installedGuard.check() : false
}
