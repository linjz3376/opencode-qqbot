// @input:  op=0 分发事件的 payload.t / payload.d（未识别形状）
// @output: UnhandledEventLog, shapeKeysOf, shortMsgIdOf, UNHANDLED_LOG_INTERVAL_MS
// @pos:    core层 - 网关未处理事件的可观测性（判别「平台没发」还是「我方丢弃」）
//
// 背景（2026-12-17 QQ 撤回联动复盘）：handleDispatchEvent 的 default 分支静默丢弃，
// 事后无从取证平台是否下发过未文档化事件。本模块只输出事件类型与载荷字段名
//（嵌套深度 ≤ 2），字段值一律不入日志（零隐私面）；仅消息 id 取尾 6 字符，用于与
// 在途台账的 msg=… 尾号对照。节流：同类型 10 分钟一条，RESUME 重放同一事件不刷屏。

export const UNHANDLED_LOG_INTERVAL_MS = 10 * 60_000
const MAX_KEYS = 30
const MAX_DEPTH = 2

/** 载荷字段名清单（深度 ≤ 2，数组只记键名；不取任何值）。 */
export function shapeKeysOf(value: unknown): string[] {
  const keys: string[] = []
  const walk = (node: unknown, prefix: string, depth: number): void => {
    if (node === null || typeof node !== "object" || Array.isArray(node) || keys.length >= MAX_KEYS) return
    for (const key of Object.keys(node as Record<string, unknown>)) {
      if (keys.length >= MAX_KEYS) return
      keys.push(prefix + key)
      if (depth + 1 < MAX_DEPTH) walk((node as Record<string, unknown>)[key], `${prefix}${key}.`, depth + 1)
    }
  }
  walk(value, "", 0)
  return keys
}

/** 消息 id 尾号（message_id 或 id 字段）；非字符串或无字段返回空串。 */
export function shortMsgIdOf(d: unknown): string {
  if (d === null || typeof d !== "object") return ""
  const rec = d as Record<string, unknown>
  for (const field of ["message_id", "id"]) {
    const v = rec[field]
    if (typeof v === "string" && v) return v.length <= 6 ? v : `…${v.slice(-6)}`
  }
  return ""
}

export class UnhandledEventLog {
  private readonly seen = new Map<string, number>()

  constructor(
    private readonly intervalMs: number = UNHANDLED_LOG_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** 返回应写的一行日志；节流命中返回 null。 */
  lineFor(t: string | undefined, s: number | undefined, d: unknown): string | null {
    const type = t ?? "(无 t)"
    const now = this.now()
    const last = this.seen.get(type)
    if (last !== undefined && now - last < this.intervalMs) return null
    this.seen.set(type, now)
    const msg = shortMsgIdOf(d)
    return `[gateway] 未处理事件 t=${type} s=${s ?? "-"}${msg ? ` msg=${msg}` : ""} keys=[${shapeKeysOf(d).join(",")}]`
  }
}
