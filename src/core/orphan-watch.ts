// @input:  fs（租约读取）、时钟
// @output: createOrphanWatch, resolveOrphanGraceMs, DEFAULT_ORPHAN_GRACE_MS
// @pos:    core - G2 孤儿 bot 闭环（2026-11-29 生命周期三缺口之二，对方 P1 草稿 owner 令「全部修复」）
//
// 背景：插件被移除且 serve 重启后，detached bot 失去全部监护人而不自知（135 实战孤儿化
// 19 天）。supervisor-lease.json 是现成的监护人存活凭证：当选监督者每 tick 续租（TTL 10min）。
// 本模块让 bot 周期消费租约：连续超宽限无有效租约 → 判定孤儿 → 退役（与锁自检同语义的退出）。
// 防误杀三道闸：
//   ① 武装门槛：仅 QQ_INSTANCE_LOCK=try（受监督拉起）的 bot 武装——手动前台 openqq 无监督
//     是合法形态，不武装；
//   ② 宽限计时：默认 30min（QQ_ORPHAN_GRACE_MS，0=关闭），租约恢复即重置；
//   ③ 读取异常（文件不可读等非 ENOENT 错误）不计入宽限——租约写失败（fail-open）不等于
//     监护人死亡；文件缺失/过期/损坏才计入。
import { readFileSync } from "fs"
import { join } from "path"
import { homedir } from "os"

export const DEFAULT_ORPHAN_GRACE_MS = 30 * 60_000
const DEFAULT_LEASE_PATH = join(homedir(), ".openqq", "supervisor-lease.json")

/** QQ_ORPHAN_GRACE_MS 解析（默认 30min，0=关闭，上限 24h）。 */
export function resolveOrphanGraceMs(envValue: string | undefined): number {
  if (envValue === undefined || envValue.trim() === "") return DEFAULT_ORPHAN_GRACE_MS
  const n = Number(envValue)
  return Number.isFinite(n) && n >= 0 && n <= 24 * 3600_000 ? n : DEFAULT_ORPHAN_GRACE_MS
}

export interface OrphanWatchOptions {
  leasePath?: string
  graceMs?: number
  /** 缺省 process.env.QQ_INSTANCE_LOCK === "try"（受监督拉起才武装） */
  armed?: boolean
  onOrphan: () => void
  log?: (line: string) => void
  now?: () => number
  /** 测试注入：返回文件内容；undefined=文件缺失（计入宽限）；null=读取异常（不计入） */
  readLease?: (path: string) => string | null | undefined
}

export interface OrphanWatch {
  tick: () => void
  stop: () => void
}

export function createOrphanWatch(opts: OrphanWatchOptions): OrphanWatch {
  const leasePath = opts.leasePath ?? DEFAULT_LEASE_PATH
  const graceMs = opts.graceMs ?? resolveOrphanGraceMs(process.env.QQ_ORPHAN_GRACE_MS)
  const armed = opts.armed ?? process.env.QQ_INSTANCE_LOCK === "try"
  const log = opts.log ?? (() => {})
  const now = opts.now ?? (() => Date.now())
  const readLease =
    opts.readLease ??
    ((p: string): string | null | undefined => {
      try {
        return readFileSync(p, "utf-8")
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : null
      }
    })
  let lastValidAt: number | null = null
  let warned = false
  let fired = false
  let stopped = false
  return {
    tick() {
      if (stopped || fired || !armed || graceMs <= 0) return
      const raw = readLease(leasePath)
      if (raw === null) return // 闸③：读取异常不计入
      let valid = false
      if (raw !== undefined) {
        try {
          const lease = JSON.parse(raw) as { until?: unknown }
          valid = typeof lease.until === "number" && lease.until > now()
        } catch {
          valid = false // 损坏按无租约计入
        }
      }
      if (valid) {
        lastValidAt = now()
        warned = false
        return
      }
      // 租约缺失/过期/损坏：起算或推进宽限
      if (lastValidAt === null) {
        lastValidAt = now()
        if (!warned) {
          warned = true
          log(`[orphan] 监督租约缺失/过期，进入孤儿宽限（${Math.round(graceMs / 60000)}min 无续约将退役）`)
        }
        return
      }
      if (now() - lastValidAt > graceMs) {
        fired = true
        log(`[orphan] 监护人失联超宽限（${Math.round(graceMs / 60000)}min），本实例退役`)
        opts.onOrphan()
      }
    },
    stop() {
      stopped = true
    },
  }
}
