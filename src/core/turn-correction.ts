// @input:  纯数据（无依赖）
// @output: buildAmendPrompt/selectAmendEntry/lastUserMessageId/messageTextOf/resolveBusyMode/parseGoalState
// @pos:    core - 回合修正域纯决策（2026-11-23 bridge 拆分切片：原散于 bridge.ts 顶部的
//          纯函数收敛于此，bridge 再导出保测试导入路径兼容——测试纪律「保持导入路径兼容」）
//
// 归属：undo/amend/steer 的判定与构造——无副作用、可单测、bridge 闭包函数只做编排。
import { chronologicalMessages } from "./message-order.js"

/** 并入 prompt 构造：原 prompt + 补充指令块，模型读历史接着做。 */
export function buildAmendPrompt(original: string, amendment: string): string {
  return `${original}\n\n【补充指令】${amendment.trim()}`
}

/** 并入目标选择：本用户该会话最新一条已落 promptId 且有原文的在途回合。 */
export function selectAmendEntry(
  entries: Array<Pick<import("./inflight-journal.js").InflightEntry, "userId" | "sessionId" | "promptId" | "text" | "at" | "msgId" | "attemptId">>,
  userId: string,
  sessionId: string,
): (typeof entries)[number] | undefined {
  return entries
    .filter((e) => e.userId === userId && e.sessionId === sessionId && e.promptId && e.text)
    .sort((a, b) => b.at - a.at)[0]
}

/**
 * 取会话消息列表中时间最新一条 user 消息的 id（回滚边界）。
 * 不依赖调用方传入数组的升/降序：带 time.created 时按时间戳排序后取最后一条 user；
 * 全无时间戳时按输入序列最后一条 user 处理（兼容只给形状的纯函数调用）。
 */
export function lastUserMessageId(
  msgs: Array<{ id?: string; type?: string; time?: { created?: number } }>,
): string | null {
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i].type === "user" && ordered[i].id) return ordered[i].id as string
  }
  return null
}

/** 从消息体提取可读文本：兼容两种形状——content 为字符串或 text 块数组（assistant 消息、
 *  旧引擎 user 消息），或顶层 text 字符串（2.5.x user 消息：content 为空、正文在 text）。 */
export function messageTextOf(m: { content?: unknown; text?: unknown }): string {
  const c = m.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === "object" && p !== null && "text" in p ? String((p as { text?: unknown }).text ?? "") : "")).join("")
  }
  if (typeof m.text === "string") return m.text
  return ""
}

/**
 * 忙时投递默认（QQ_BUSY_DEFAULT）：
 * - ask（缺省，owner 2026-12-19 裁定）：忙时来的文字消息先弹「并入当前任务还是排队」的选择卡，点了再处理；
 * - steer：忙时新消息自动并入在途回合（官方 TUI「忙时 Enter steers」，2026-11-23 至 2026-12-19 的缺省）；
 * - queue：忙时新消息直接排队，回合结束按序执行。
 * 附件消息不能 steer，三种模式下都直接排队。非法值与未设同样取 ask。
 */
export function resolveBusyMode(envValue: string | undefined): "ask" | "steer" | "queue" {
  const raw = envValue?.trim().toLowerCase()
  if (raw === "queue") return "queue"
  if (raw === "steer") return "steer"
  return "ask"
}

/** goal 状态报文解析（纯函数）：引擎把 goal 状态走 500 CommandExecutionError 通道返回，
 *  body 为 { _tag, command:"goal", message }——提取 message 供状态呈现与状态机通知。 */
export function parseGoalState(
  raw: string,
): { state: "active" | "paused" | "done" | "unknown"; message: string } | null {
  const text = raw.trim()
  const jsonText = text.startsWith("{") ? text : ""
  if (!jsonText) return null
  try {
    const j = JSON.parse(jsonText) as { message?: string }
    const msg = j.message ?? ""
    if (!msg) return null
    const head = msg.slice(0, 60)
    const state = /goal active|^\s*active/i.test(head) ? "active"
      : /paused/i.test(head) ? "paused"
      : /\bdone\b|complete/i.test(head) ? "done"
      : "unknown"
    return { state, message: msg }
  } catch {
    return null
  }
}
