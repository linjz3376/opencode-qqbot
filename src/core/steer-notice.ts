// @input:  无（纯逻辑）
// @output: SteerMarks, OWN_STEER_NOTICE, EXTERNAL_SUPERSEDE_NOTICE, supersedeNoticeFor
// @pos:    core层 - steer 接管提示口径（ISSUE-4）：同一接管事件只发一条语义一致的提示。
//
// 背景（0.3.26 实证）：忙时 steer 先收「已并入当前任务」，旧回合 SupersededError 又收
// 「被打断未产出请重发」——两条矛盾提示诱导用户重发，造成重复回合与 token 消耗。
// 口径：bot 自己发起的 steer（含 /bot-amend）→ 接管提示已由 ACK 覆盖，SupersededError 不再发；
// 外部接管（桌面端/他端直注）→ 保留「未产出可重发」提示。

export const OWN_STEER_NOTICE =
  "🔄 新消息已接管当前任务（官方 steer 语义；想排队改 ~/.openqq/.env 的 QQ_BUSY_DEFAULT=queue）"

export const EXTERNAL_SUPERSEDE_NOTICE =
  "⚠️ 上一条任务被同会话的新输入打断，未产出结果；如需结果请重新发送"

/** SupersededError 时应发给用户的提示；null=不发（自 steer 已由 ACK 覆盖）。 */
export function supersedeNoticeFor(source: "own-steer" | "external"): string | null {
  return source === "own-steer" ? null : EXTERNAL_SUPERSEDE_NOTICE
}

const DEFAULT_TTL_MS = 10 * 60 * 1000
const CAP = 500

/** 自 steer 标记册：sessionId → steer 时间。一次性消费，TTL 外视为外部接管。 */
export class SteerMarks {
  private readonly marks = new Map<string, number>()

  constructor(
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  mark(sessionId: string): void {
    if (!sessionId) return
    this.marks.delete(sessionId) // LRU：重标移到末尾
    this.marks.set(sessionId, this.now())
    while (this.marks.size > CAP) {
      const oldest = this.marks.keys().next().value
      if (oldest === undefined) break
      this.marks.delete(oldest)
    }
  }

  /** 消费一次自 steer 标记：命中且在 TTL 内返回 true（一次性，防陈旧标记误吞外部接管提示）。 */
  consume(sessionId: string): boolean {
    const at = this.marks.get(sessionId)
    if (at === undefined) return false
    this.marks.delete(sessionId)
    return this.now() - at <= this.ttlMs
  }
}
