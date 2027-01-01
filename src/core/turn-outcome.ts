// @input:  ./error-rescue（ProviderErrorKind 分类与救援话术）
// @output: TurnEndKind, TurnOutcomeLike, TurnFailedError, TurnInterruptedError, resolveTurnEndKind,
//          formatTurnErrorDetail, formatTurnFailureNotice, formatTurnInterruptedNotice, formatBackgroundEmptyDoneNotice
// @pos:    core - 回合终结结局判定与用户可读文案（纯函数零 IO，前台/后台/steer 共用同一结局口径）
//
// 判据（OpenCode Session.Message.Idle 与 DB 实测）：idle.outcome ∈ succeeded/failed/interrupted，idle.error 为 StructuredError。
// succeeded 显式成功优先；未标 outcome（旧引擎/测试桩）时按 errorType/errorStatus/errorMessage 兜底；绝不把失败当中止。

import { classifyProviderError, rescueText } from "./error-rescue.js"

export type TurnEndKind = "ok" | "failed" | "interrupted"

export interface TurnOutcomeLike {
  outcome?: string
  errorMessage?: string
  errorStatus?: number
  errorType?: string
}

/** 回合终结结局分类：interrupted=被中止；failed=执行失败（含无 outcome 但有明确 error 的旧形态）；ok=正常/成功 */
export function resolveTurnEndKind(s: TurnOutcomeLike): TurnEndKind {
  if (s.outcome === "interrupted") return "interrupted"
  if (s.outcome === "failed") return "failed"
  if (s.outcome === "succeeded") return "ok"
  if (s.errorType && /abort|interrupt/i.test(s.errorType)) return "interrupted"
  if (s.errorMessage && s.errorMessage.trim().toLowerCase() === "aborted" && s.errorStatus === undefined) return "interrupted"
  if (s.errorMessage || s.errorStatus !== undefined || (s.errorType && s.errorType.trim())) return "failed"
  return "ok"
}

/** 可安全展示的错误摘要（如「HTTP 429 [provider.go-active] Free usage limit reached…」），永不产生 [object Object] */
export function formatTurnErrorDetail(s: TurnOutcomeLike, maxChars = 240): string {
  const head: string[] = []
  if (typeof s.errorStatus === "number" && Number.isFinite(s.errorStatus)) head.push(`HTTP ${s.errorStatus}`)
  if (s.errorType && s.errorType.trim()) head.push(`[${s.errorType.trim()}]`)
  const msg = (s.errorMessage ?? "").replace(/\s+/g, " ").trim()
  const body = msg || (s.errorType || s.errorStatus !== undefined ? "模型服务返回错误（无详细说明）" : "模型服务未返回错误详情")
  const full = [...head, body].join(" ")
  const limit = Number.isFinite(maxChars) && maxChars > 10 ? Math.floor(maxChars) : 240
  return full.length > limit ? `${full.slice(0, limit - 1)}…` : full
}

export type TurnNoticeScope = "foreground" | "background" | "steer"

/** 失败结局文案：命中 billing/quota/auth 走救援话术（含原文摘要与恢复路径），其余走带原因摘要的执行失败提示 */
export function formatTurnFailureNotice(s: TurnOutcomeLike, scope: TurnNoticeScope = "foreground"): string {
  // 分类用完整输入（上限 4000 防无限长串），展示摘要与 rescueText 同为 200 字口径，避免分类词被截掉或用户看不到触发词
  const kind = classifyProviderError(formatTurnErrorDetail(s, 4000))
  const detail = formatTurnErrorDetail(s, 200)
  const rescue = rescueText(kind, detail)
  if (rescue) return rescue
  const label = scope === "steer" ? "你并入的消息所在回合执行失败" : scope === "background" ? "后台任务执行失败" : "本轮任务执行失败"
  return `⚠️ ${label}：${detail}（详情可用 /history 查看）`
}

/** 中止结局文案（非 bot 主动 /stop 已交代场景使用；调用方须先过 abortMarks 去重） */
export function formatTurnInterruptedNotice(scope: TurnNoticeScope = "foreground"): string {
  if (scope === "steer") return "⏹️ 你并入的消息所在回合已被中止，本条未继续执行；如需处理请重新发送"
  if (scope === "background") return "⏹️ 后台任务已被中止，未继续执行；如需处理请重新发送（详情可用 /history 查看）"
  return "⏹️ 本轮任务已被中止，未产出结果；如需继续请重新发送"
}

/** 正常终结但零正文的诚实交代（不使用「后台任务完成」，附本轮真实工具调用计数） */
export function formatBackgroundEmptyDoneNotice(metrics: { toolCalls?: number; failedTools?: number } = {}): string {
  const calls = Math.max(0, Math.floor(metrics.toolCalls ?? 0))
  const failed = Math.max(0, Math.floor(metrics.failedTools ?? 0))
  const failPart = failed > 0 ? `、其中未成功 ${failed} 次` : ""
  return `📤 后台任务已结束（模型未返回文本正文，本轮调用工具 ${calls} 次${failPart}），详情可用 /history 查看`
}

/** 模型回合失败错误（穿透 promptAndWait 轮询容错 catch，不被误计为「连续无响应」超时） */
export class TurnFailedError extends Error {
  constructor(
    readonly info: TurnOutcomeLike,
    readonly partialText = "",
  ) {
    super(`turn failed: ${formatTurnErrorDetail(info)}`)
    this.name = "TurnFailedError"
  }
}

/** 模型回合被中止错误（非 bot 主动 /stop 标记时由 bridge 按 cancelled 结清并提示） */
export class TurnInterruptedError extends Error {
  constructor() {
    super("turn interrupted")
    this.name = "TurnInterruptedError"
  }
}
