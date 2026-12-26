// @input:  会话消息列表（Session.Message 最小形状）与在途 steer 条目
// @output: steerCompletion, resolveSteerPollMs, STEER_WATCH_MAX_MS, STEER_POLL_DEFAULT_MS, STEER_UNDELIVERED_GRACE_MS, SteerTrackItem, SteerCompletionResult
// @pos:    core - steer 并入回合的完成判定与最终答复提取（纯函数）
//
// 依据（OpenCode OpenAPI）：delivery:"steer" 在「下一次模型调用前」投递进正在跑的回合，
// POST /prompt 只等消息排队即返回（未跑完前消息在 inbox，投递后才进入 message.list）。
// 因此 steer 结清的判据 = 本批 steer 的 user 行全部落进消息列表，且最后一行之后出现 idle 标记。

export const STEER_WATCH_MAX_MS = 24 * 60 * 60 * 1000
export const STEER_POLL_DEFAULT_MS = 3_000
/** SSE 报回合已结束而某条 promptId 仍未出现在消息列表（未被消费）时的确认宽限。 */
export const STEER_UNDELIVERED_GRACE_MS = 10_000

/** steer 跟踪轮询间隔（QQ_STEER_POLL_MS 可调，合法范围 100ms～60s，缺省 3s）。 */
export function resolveSteerPollMs(envValue: string | undefined): number {
  const n = Number(envValue ?? "")
  if (Number.isFinite(n) && n >= 100 && n <= 60_000) return Math.floor(n)
  return STEER_POLL_DEFAULT_MS
}

interface SteerMessagePart {
  type?: string
  text?: string
}

interface SteerHistoryMessage {
  type?: string
  id?: string
  outcome?: string
  time?: { created?: number; completed?: number }
  content?: SteerMessagePart[]
  parts?: SteerMessagePart[]
}

export interface SteerTrackItem {
  msgId: string
  promptId?: string
  /** steer prompt 受理时的消息创建时间（缺 promptId 时的 200ms 时间锚兜底） */
  baseline: number
  /** 原 QQ 消息受理时间（超期兜底用） */
  at: number
}

export interface SteerCompletionInput {
  messages: readonly SteerHistoryMessage[]
  items: readonly SteerTrackItem[]
  now?: number
  /** SSE 收到 session.idle / execution.succeeded 且已过宽限期（无 idle 行引擎的兜底信号） */
  signalIdle?: boolean
  /** SSE 报回合失败/被打断（消息列表无 idle 行时的结局兜底） */
  signalOutcome?: string
}

export interface SteerCompletionResult {
  /** 超过跟踪上限或回合已结束但从未被投递消费的条目（调用方按 expired 结清并交代） */
  expiredIds: string[]
  /** 本批并入消息是否已随回合完成 */
  done: boolean
  /** 完成结局：idle.outcome（succeeded / failed / interrupted） */
  outcome?: string
  /** 最后一次并入消息之后的最终 assistant 正文（跳过含工具段的工作稿） */
  answer: string
}

const BASELINE_TOLERANCE_MS = 200

function hasToolPart(m: SteerHistoryMessage): boolean {
  return (
    (m.parts ?? []).some((p) => p.type === "tool") ||
    (m.content ?? []).some((p) => p.type === "tool")
  )
}

function textOf(m: SteerHistoryMessage): string {
  return (m.content ?? [])
    .filter((p) => p.type === "text" && p.text?.trim())
    .map((p) => p.text ?? "")
    .join("\n")
    .trim()
}

function findUserIndex(ordered: readonly SteerHistoryMessage[], item: SteerTrackItem): number {
  if (item.promptId) {
    return ordered.findIndex((m) => m.type === "user" && m.id === item.promptId)
  }
  if (item.baseline <= 0) return -1
  let best = -1
  let bestDelta = Number.POSITIVE_INFINITY
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i].type !== "user") continue
    const delta = Math.abs((ordered[i].time?.created ?? 0) - item.baseline)
    if (delta < bestDelta) {
      bestDelta = delta
      best = i
    }
  }
  return best >= 0 && bestDelta <= BASELINE_TOLERANCE_MS ? best : -1
}

/**
 * 判定一批 steer 并入消息是否已随所在会话回合完成。
 * 纯函数：不读盘、不取时间（now 可注入）。
 */
export function steerCompletion(input: SteerCompletionInput): SteerCompletionResult {
  const now = input.now ?? Date.now()
  const expiredIds = input.items.filter((it) => now - it.at > STEER_WATCH_MAX_MS).map((it) => it.msgId)
  const expiredSet = new Set(expiredIds)
  const active = input.items.filter((it) => !expiredSet.has(it.msgId))
  if (active.length === 0) return { expiredIds, done: false, answer: "" }

  const ordered = input.messages
    .map((m, i) => ({ m, i }))
    .sort((a, b) => ((a.m.time?.created ?? 0) - (b.m.time?.created ?? 0)) || a.i - b.i)
    .map((x) => x.m)

  const userIdxs: number[] = []
  const missingPromptIds: SteerTrackItem[] = []
  for (const item of active) {
    const idx = findUserIndex(ordered, item)
    if (idx < 0) {
      // 无 promptId（旧引擎/响应未带 id）：按时间戳界定边界，不强行判未投递
      if (item.promptId) missingPromptIds.push(item)
      continue
    }
    userIdxs.push(idx)
  }

  const minBaseline = Math.min(...active.map((it) => it.baseline || it.at))

  // 有明确 promptId 但消息列表里仍找不到 user 行（回合先结束、steer 未投递给 agent）：
  // 不能在回合结束前用邻回合 idle 结清；仅当会话已报结束且过宽限期才判「未投递」结清。
  if (missingPromptIds.length > 0) {
    const maxAt = Math.max(...missingPromptIds.map((it) => it.at))
    if (input.signalIdle && now - maxAt >= STEER_UNDELIVERED_GRACE_MS) {
      return { expiredIds: [...expiredIds, ...missingPromptIds.map((it) => it.msgId)], done: false, answer: "" }
    }
    return { expiredIds, done: false, answer: "" }
  }

  // 边界：全部已知 user 行之后，且无 promptId 项的基线时刻之后
  const lastUserIdx = userIdxs.length > 0 ? Math.max(...userIdxs) : -1
  const after = ordered.filter((m, i) => i > lastUserIdx && (m.time?.created ?? 0) >= minBaseline - 50)
  const idleMsg = after.find((m) => m.type === "idle")

  let answer = ""
  for (const m of after) {
    if (m.type !== "assistant" || hasToolPart(m)) continue
    const t = textOf(m)
    if (t) answer = t
  }

  if (idleMsg) {
    return { expiredIds, done: true, outcome: idleMsg.outcome ?? "succeeded", answer }
  }
  if (input.signalIdle && !after.some((m) => m.type === "user")) {
    const hasCompletedText = after.some((m) => m.type === "assistant" && m.time?.completed && textOf(m))
    // 无任何正文但收到非成功结局（如外部中止/失败）也按结局结清，不悬挂
    if (hasCompletedText) return { expiredIds, done: true, outcome: input.signalOutcome ?? "succeeded", answer }
    if (input.signalOutcome && input.signalOutcome !== "succeeded") {
      return { expiredIds, done: true, outcome: input.signalOutcome, answer }
    }
  }
  return { expiredIds, done: false, answer: "" }
}
