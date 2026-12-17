// @input:  纯数据（无依赖）
// @output: AbortMarks
// @pos:    core层 - 用户主动中止回合的标记册（/undo 运行中撤销先中止）
//
// 背景（2026-12-17 复盘实证）：回合被中止后，前台等待以「无正文」收尾并补发
// 「(AI 未返回内容)」——用户主动撤销后看到的是误导性空回执，台账还记成 answered。
// 口径：标记按「会话 × 回合跟踪键」绑定、一次性消费——只有被中止的那个回合的等待方
// 命中；未被消费的标记随 TTL 过期，不会误吞同会话后续回合的正常答复。
// TTL 须覆盖审批裁决的挂起上限（30 分钟无响应自动拒绝）：等待方可能卡在裁决上迟迟不收尾。

const DEFAULT_TTL_MS = 60 * 60 * 1000
const CAP = 200

interface MarkEntry {
  turnIds: Set<string>
  at: number
}

export class AbortMarks {
  private readonly marks = new Map<string, MarkEntry>()

  constructor(
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** 登记被用户中止的回合跟踪键（在途台账 msgId）；空会话或空名单不登记。 */
  mark(sessionId: string, turnIds: string[]): void {
    if (!sessionId) return
    const ids = turnIds.filter((id) => typeof id === "string" && id)
    if (ids.length === 0) return
    const existing = this.marks.get(sessionId)
    if (existing) {
      this.marks.delete(sessionId) // LRU：重标移到末尾
      for (const id of ids) existing.turnIds.add(id)
      existing.at = this.now()
      this.marks.set(sessionId, existing)
    } else {
      this.marks.set(sessionId, { turnIds: new Set(ids), at: this.now() })
    }
    while (this.marks.size > CAP) {
      const oldest = this.marks.keys().next().value
      if (oldest === undefined) break
      this.marks.delete(oldest)
    }
  }

  /** 消费一次：该回合确被登记且在 TTL 内返回 true（一次性，同一回合不重复命中）。 */
  consume(sessionId: string, turnId: string): boolean {
    if (!sessionId || !turnId) return false
    const entry = this.marks.get(sessionId)
    if (!entry) return false
    if (this.now() - entry.at > this.ttlMs) {
      this.marks.delete(sessionId)
      return false
    }
    if (!entry.turnIds.has(turnId)) return false
    entry.turnIds.delete(turnId)
    if (entry.turnIds.size === 0) this.marks.delete(sessionId)
    return true
  }
}
