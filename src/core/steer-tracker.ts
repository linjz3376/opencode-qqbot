// @input:  会话消息列表（Session.Message 最小形状）与在途 steer 条目
// @output: steerCompletion, resolveSteerPollMs, STEER_WATCH_MAX_MS, STEER_POLL_DEFAULT_MS, STEER_UNDELIVERED_GRACE_MS, SteerTrackItem, SteerCompletionResult
// @pos:    core - steer 并入回合的完成判定与最终答复提取（纯函数）
//
// 依据（OpenCode OpenAPI）：delivery:"steer" 在「下一次模型调用前」投递进正在跑的回合，
// POST /prompt 只等消息排队即返回（未跑完前消息在 inbox，投递后才进入 message.list）。
// 因此 steer 结清的判据 = 本批 steer 的 user 行全部落进消息列表，且最后一行之后出现 idle 标记。

import { structuredErrorInfo } from "./message-order.js"
import { resolveTurnEndKind } from "./turn-outcome.js"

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
  error?: unknown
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
  /** SSE 收到 session.idle / execution.succeeded 且已过宽限期（无 idle 行引擎的兜底信号；调用方须在每次判定后复位，禁止陈旧恒真） */
  signalIdle?: boolean
  /** SSE 报回合失败/被打断（消息列表无 idle 行时的结局兜底） */
  signalOutcome?: string
  /**
   * 引擎 session_inbox 当前未投递项 id 列表（调用方成功查询 GET /inbox 时传入）。
   * 传入数组 = 调用方已核实 inbox：某 promptId 不在 messages 但仍在 inboxItemIds 中时说明还在引擎队列里、
   * 下次唤醒仍会执行，绝不可按 expired 结清；只有「消息表与 inbox 双侧均无」才可在宽限后判未投递。
   * 缺省（undefined）= inbox 状态未知：对未落库 promptId 保守不按未投递 expired。
   */
  inboxItemIds?: readonly string[]
}

export interface SteerCompletionResult {
  /** 超过跟踪上限或回合已结束但从未被投递消费的条目（调用方按 expired 结清并交代） */
  expiredIds: string[]
  /** 本批并入消息是否已随回合完成 */
  done: boolean
  /** 完成结局：idle.outcome（succeeded / failed / interrupted） */
  outcome?: string
  /** 最后一次并入消息之后的最终 assistant 纯文本正文（跳过含工具段的工作稿，供结局判据使用） */
  answer: string
  /** 失败结局的错误摘要 message */
  errorMessage?: string
  /** 失败结局的 HTTP 状态码 */
  errorStatus?: number
  /** 失败结局的错误类型标识 */
  errorType?: string
}

function steerFailureErrorFields(window: readonly SteerHistoryMessage[], idleMsg: SteerHistoryMessage | undefined) {
  const fromIdle = idleMsg ? structuredErrorInfo(idleMsg.error) : {}
  let msg = fromIdle.message
  let status = fromIdle.status
  let type = fromIdle.type
  if (!msg || status === undefined) {
    for (let i = window.length - 1; i >= 0; i--) {
      const m = window[i]!
      if (m.type === "idle") {
        if (idleMsg && m === idleMsg) continue
        break
      }
      if (m.type !== "assistant") continue
      if (!m.error && textOf(m)) break
      if (m.error) {
        const a = structuredErrorInfo(m.error)
        msg = msg ?? a.message
        status = status ?? a.status
        type = type ?? a.type
        break
      }
    }
  }
  return {
    ...(msg ? { errorMessage: msg } : {}),
    ...(status !== undefined ? { errorStatus: status } : {}),
    ...(type ? { errorType: type } : {}),
  }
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

  // 有明确 promptId 但消息列表里仍找不到 user 行（尚未 promote 进消息表）：
  // D3 防线：inbox 项持久存在（引擎 interrupt/回合结束均不清 inbox），只要仍在引擎 inbox 就迟早会执行，
  // 因此「仍在 inbox」或「inbox 状态未知」都绝不按 expired 结清（否则用户被诱导重发造成双执行）。
  // 仅当调用方成功查询 inbox 且确认「消息表与 inbox 双侧都无此 promptId」（如被外部 inbox.cancel 取消）并过宽限时才判未投递。
  if (missingPromptIds.length > 0) {
    if (input.inboxItemIds !== undefined) {
      const inboxSet = new Set(input.inboxItemIds)
      const confirmedAbsent = missingPromptIds.filter((it) => typeof it.promptId === "string" && !inboxSet.has(it.promptId))
      if (confirmedAbsent.length > 0) {
        const maxBaseline = Math.max(...confirmedAbsent.map((it) => it.baseline || it.at))
        if (now - maxBaseline >= STEER_UNDELIVERED_GRACE_MS) {
          return { expiredIds: [...expiredIds, ...confirmedAbsent.map((it) => it.msgId)], done: false, answer: "" }
        }
      }
    }
    return { expiredIds, done: false, answer: "" }
  }

  // 边界（D7）：全部已知 user 行最大值之后、下一条 user 行之前封口（与 slicePromptWindow 同口径），
  // 严禁越过下一条无关 user 回合把它的 assistant 正文或 idle 捞进本批 steer 的结果。
  const lastUserIdx = userIdxs.length > 0 ? Math.max(...userIdxs) : -1
  let nextUserIdx = ordered.length
  for (let i = lastUserIdx + 1; i < ordered.length; i++) {
    if (ordered[i].type === "user") {
      nextUserIdx = i
      break
    }
  }
  const window = ordered
    .slice(lastUserIdx + 1, nextUserIdx)
    .filter((m) => (m.time?.created ?? 0) >= minBaseline - 50)
  const idleMsg = window.find((m) => m.type === "idle")

  let answer = ""
  for (const m of window) {
    if (m.type !== "assistant" || hasToolPart(m)) continue
    // 窗口已见 idle 时回合已终结（引擎在写 idle 前会完成当前 assistant）；无 idle 的 SSE 兜底只认 completed 正文
    if (!m.time?.completed && !idleMsg) continue
    const t = textOf(m)
    if (t) answer = t
  }

  if (idleMsg) {
    const errFields = idleMsg.outcome === "succeeded" || idleMsg.outcome === "interrupted" ? {} : steerFailureErrorFields(window, idleMsg)
    const endKind = resolveTurnEndKind({ ...(idleMsg.outcome !== undefined ? { outcome: idleMsg.outcome } : {}), ...errFields })
    // outcome 缺省但提取到明确错误时不冒报 succeeded；answer 保持纯文本终稿语义（不掺入工具前导语干扰 failed 判定）
    const outcome = idleMsg.outcome ?? (endKind === "failed" ? "failed" : endKind === "interrupted" ? "interrupted" : "succeeded")
    return { expiredIds, done: true, outcome, answer, ...errFields }
  }
  if (input.signalIdle) {
    // 无任何正文但收到非成功结局（如外部中止/失败）也按结局结清，不悬挂
    if (answer) return { expiredIds, done: true, outcome: input.signalOutcome ?? "succeeded", answer }
    if (input.signalOutcome && input.signalOutcome !== "succeeded") {
      const errFields = input.signalOutcome === "failed" ? steerFailureErrorFields(window, undefined) : {}
      return { expiredIds, done: true, outcome: input.signalOutcome, answer, ...errFields }
    }
  }
  return { expiredIds, done: false, answer: "" }
}
