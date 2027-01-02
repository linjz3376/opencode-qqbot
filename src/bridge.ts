// @input:  ./config, ./qq/* (types, api, sender), ./opencode/* (client, sessions), ./commands, ./core/*
// @output: createBridge, isAllowedUser, milestoneTargets, loadWatchedMap, saveWatchedMap,
//          （O7b 再导出）parsePermissionDecision, formatPermissionPrompt
// @pos:    根层 - 核心桥接: QQ 消息 -> OpenCode -> QQ 回复
import { storageFile } from "./core/storage.js"
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "fs"
import { join } from "path"
import { homedir } from "os"
import type { Config } from "./config.js"
import type { MessageContext } from "./qq/types.js"
import { getTransport } from "./qq/transport.js"
import { prepareQQAttachments, augmentPromptWithAttachments, purgeOldQQImages, purgeOldQQFiles } from "./qq/media.js"
import { normalizeForCommandGate } from "./qq/gateway.js"
import type { OpencodeClient, SessionMessage, PermissionRequest } from "./opencode/client.js"
import {
  decideReap,
  decideDispatchStall,
  sessionExistsFromProbeError,
  DISPATCH_STALL_MS,
  REAPER_MIN_AGE_MS,
  REAPER_SILENCE_MS,
  resolveReaperMs,
} from "./core/zombie-reaper.js"
import { SupersededError, turnStateOf } from "./opencode/client.js"
import { createEventStream, type V2Event } from "./opencode/eventstream.js"

import { summarizeInput, redactSecrets } from "./opencode/history.js"
import { SessionManager } from "./opencode/sessions.js"
import {
  buildHelpText,
  handleCommand,
  handlePendingSelection,
  isCommand,
  type CommandContext,
  type LedgerApi,
  type MirrorApi,
  type NotifyApi,
  type PendingSelection,
  type WatchApi,
} from "./commands.js"
import {
  classifyBgTurn,
  collectRunningToolDetails,
  describeLastAction,
  formatActiveHeartbeat,
  formatDurationCn,
  formatLongTaskProgressNotice,
  formatManualInterventionNotice,
  formatSlowResponseNotice,
  decideRoutineNotice,
  planUnifiedProgressNotice,
  progressFingerprintOf,
  progressMetricsOf,
  resolveNotifyProfile,
  resolveProgressPattern,
  resolveQuietHoursSpec,
  routineNoticeSuppressed,
  lastActionIn,
  progressFingerprintIn,
  progressMetricsIn,
  runningToolDetailsIn,
  shouldTreatAsStartDead,
  type ProgressLane,
} from "./core/bg-notify.js"
import {
  assessRootPhase,
  createRootTaskStore,
  evaluateRootTaskWindow,
  findTurnOriginUser,
  isRootStatusQuery,
  ROOT_TASK_BLOCK_NOTICE_MIN_GAP_MS,
  rootPhaseLabel,
  type RootTask,
} from "./core/root-task.js"
import {
  beginProgressTurn,
  createProgressNoticeClock,
  finishProgressNotice,
  isProgressSampleDue,
  progressScopeFor,
  reanchorProgressClock,
  sampleProgressWindow,
  scopeHasIdle,
  setProgressWaiting,
  tryBeginProgressNotice,
  type ProgressNoticeClock,
} from "./core/progress-notice.js"
import { createNoticeOnboardingStore } from "./core/notice-onboarding.js"
import {
  buildNotifyKeyboard,
  createNotifyCardLedger,
  decodeNotifyButtonData,
  resolveNotifyButtonsEnabled,
} from "./core/notify-card.js"
import { createNotifyPrefStore, parseNotifyProfileArg, NOTIFY_PROFILE_LABELS } from "./core/notify-prefs.js"
import { createMirror } from "./core/mirror.js"
import {
  createMirrorAnchorStore,
  type MirrorAnchorEntry,
} from "./core/mirror-anchors.js"
import { clipDigestTitle, digestSessionLabel } from "./opencode/mirror.js"
import { MessageQueue, laneKeyOf, laneScope, sessionIdOfLane, userIdOfLane, previewText, agoLabel, intentKeyOf } from "./core/message-queue.js"
import { classifyProviderError, rescueText } from "./core/error-rescue.js"
import {
  resolveTurnEndKind,
  formatTurnFailureNotice,
  formatTurnInterruptedNotice,
  formatBackgroundEmptyDoneNotice,
  TurnFailedError,
  TurnInterruptedError,
} from "./core/turn-outcome.js"
import type { TurnOutcomeLike } from "./core/turn-outcome.js"
import { NOTICE } from "./core/notices.js"
import { parseCronReminder, ReminderScheduler } from "./core/cron-reminders.js"
// 回合修正域纯决策（2026-11-23 拆分切片）——bridge 再导出保测试导入路径兼容
export {
  resolveBusyMode, buildAmendPrompt, selectAmendEntry, lastUserMessageId, messageTextOf, parseGoalState,
} from "./core/turn-correction.js"
import { resolveBusyMode, buildAmendPrompt, selectAmendEntry, lastUserMessageId, messageTextOf, parseGoalState } from "./core/turn-correction.js"
import { SteerMarks, OWN_STEER_NOTICE, supersedeNoticeFor } from "./core/steer-notice.js"
import { AbortMarks } from "./core/abort-marks.js"
import { stageRevertWithAbort, type StageRevertOutcome } from "./core/undo-flow.js"
import {
  routeEngineCommand,
  unknownEngineCommandText,
  registryCommandGateText,
  registryCommandAcceptedText,
  ENGINE_COMMAND_USAGE,
} from "./core/engine-command.js"

const QUEUE_MAX = 20 // Q1：忙碌队列上限（学习 pi-qqbot queue.max 默认）
// 2026-11-05：队列完成回执（"队列 #N 完成（剩余 M 条）"）默认关闭——批量排空时
// 会放大主动消息配额消耗；排障/验收期设 QQ_QUEUE_RECEIPTS=1 打开。
const QUEUE_RECEIPTS_ENABLED = /^(1|true|on)$/i.test(process.env.QQ_QUEUE_RECEIPTS ?? "")
import {
  createPermissionGate,
  createPushGate,
  resolvePermDeferMs,
  parsePermissionDecision,
  formatPermissionConflictNotice,
  DECISION_LABELS,
  type PermOrigin,
} from "./core/permission.js"
import { truncate } from "./core/util.js"
import { createDelivery, qqPromptHints, UNDELIVERED_NOTICE } from "./core/delivery.js"
import { createNotifySink } from "./core/notify-sink.js"
import { handleApprovalInteraction, sendApprovalCard } from "./core/card-approval.js"
import { createBusyChoiceLedger, decodeBusyButtonData, previewOf, sendBusyChoiceCard, isProgressQueryText, type HeldItem } from "./core/busy-choice.js"
import { createFormBridge, renderFormPrompt } from "./core/form-bridge.js"
import { recordMessage, resolveQuote, resolveQuoteEntry, scopeKeyOf, extractEmbeddedQuote, extractEmbeddedQuoteAttachments } from "./core/context-buffer.js"
import { buildQuotedContext, quotedAttachmentsOf } from "./core/quote-context.js"
import {
  createInflightJournal,
  classifyInflight,
  INFLIGHT_MAX_AGE_MS,
  redispatchMaxAgeMs,
  type InflightEntry,
  type SettleReason,
} from "./core/inflight-journal.js"
import {
  deriveQueueView,
  resolveOrphanMs,
  resolveLedgerNumericArg,
  decideOrphanNotify,
  type OrphanNotifyState,
  formatQueueReply,
  formatQueueFullReceipt,
  formatLedgerReply,
  formatStatusLine,
  shortId,
  type QueueView,
} from "./core/queue-view.js"
import { messageFingerprint } from "./core/inbound-dedupe.js"
import { isPidAlive } from "./core/watchdog.js"
import { extractSendFileMarkers, sendLocalFileAiOnce } from "./core/send-media.js"
import { startSendRequestConsumer } from "./core/send-requests.js"
import { startRecallRequestConsumer, tryRecallSentMessage } from "./core/recall-requests.js"
import { getSentIndex, recordSentReceipt, sentTargetOf } from "./core/sent-index.js"
import { createExternalTurnLog, externalTurnLogFile } from "./core/external-turns.js"
import { steerCompletion, resolveSteerPollMs } from "./core/steer-tracker.js"
import { chronologicalMessages, locatePromptAnchorIndex, slicePromptWindow, mergedTurnStateOf, toolNameOfPart } from "./core/message-order.js"
import { finalAnswerText } from "./core/message-order.js"
import { fetchSessionWindow, fetchSessionHistory } from "./opencode/message-fetch.js"

// 终稿纯函数统一在 core/message-order.ts 实现，原路径再导出保持测试导入兼容
export { finalAnswerText } from "./core/message-order.js"
import type { InteractionEvent } from "./qq/types.js"
// O7b：解析/格式化保持经 bridge 再导出——单测与既有调用方导入路径不变
export { parsePermissionDecision, formatPermissionPrompt, formatPermissionConflictNotice } from "./core/permission.js"

/** 会话正有 active prompt（-32603，他端/桌面端并发占用）判定（纯函数，导出供测试）。 */
export function isSessionBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /active prompt|[-−]32603/.test(message)
}

export function isMirrorDigestText(text: string | null | undefined): boolean {
  let value = text?.trim() ?? ""
  if (value.startsWith(UNDELIVERED_NOTICE.trim())) {
    value = value.slice(UNDELIVERED_NOTICE.trim().length).trimStart()
  }
  return value.startsWith("📋 桌面问答摘要") ||
    value.startsWith("🎯 目标续跑摘要") ||
    value.startsWith("🤖 后台任务结果") ||
    value.startsWith("📋 摘要续") ||
    value.startsWith("🎯 摘要续")
}

export function commandNeedsMirrorAnchorGate(content: string): boolean {
  const match = content.trim().match(/^\/(queue|amend|goal|btw)\b([\s\S]*)$/i)
  if (!match) return false
  const args = (match[2] ?? "").trim()
  if (!args) return false
  if (match[1]?.toLowerCase() === "queue" && /^(?:all(?:\s+\d+)?|clear|drop\s+\d+|\d+)$/i.test(args)) {
    return false
  }
  return true
}

export type MirrorAnchorGateDecision =
  | { kind: "pass" }
  | { kind: "match"; anchor: MirrorAnchorEntry }
  | { kind: "conflict"; anchor: MirrorAnchorEntry }
  | { kind: "unknown" }

/** 纯路由判定：只有本人有效摘要锚点与入站绑定快照相同才允许沿摘要语境继续。 */
export function decideMirrorAnchorGate(input: {
  anchor?: MirrorAnchorEntry
  quoteText?: string | null
  currentSessionId: string | null
}): MirrorAnchorGateDecision {
  if (input.anchor) {
    return input.currentSessionId && input.anchor.sessionId === input.currentSessionId
      ? { kind: "match", anchor: input.anchor }
      : { kind: "conflict", anchor: input.anchor }
  }
  if (isMirrorDigestText(input.quoteText)) return { kind: "unknown" }
  return { kind: "pass" }
}

// E 闲置回收纯函数（导出供测试，2026-10-29）：返回应回收的闲置会话 id——
// 超过 idleMs 无活动且未被观察（/status watch on）显式盯住的会话。
export function evictableIdleSessions(
  lastActivity: ReadonlyMap<string, number>,
  watched: ReadonlySet<string>,
  now: number,
  idleMs: number,
): string[] {
  const out: string[] = []
  for (const [sid, at] of lastActivity) {
    if (watched.has(sid)) continue
    if (now - at > idleMs) out.push(sid)
  }
  return out
}

// 后台状态提示文案（纯函数供测试）：不把「回合未终结」写成「已停滞」，也不劝用户 /stop 杀健康长任务。
export function stallNudgeText(
  minsExec: number,
  s: { anchored: boolean; roundRunning: boolean; idleMin: number; lastAction?: string },
): string {
  if (!s.anchored) {
    return `⏳ 后台回合归属待核实（已执行约 ${minsExec} 分钟）\n暂未匹配到明确的回合锚点，按只读方式继续监督，不中止任务。想看实时动作可回 /progress。`
  }
  if (!s.roundRunning) {
    return `⚠️ 后台任务已产出正文但未收到回合结束标记（已用时 ${minsExec} 分钟）\n正在按完成兜底规则核实并回传结果；也可回 /history 查看会话最新正文。`
  }
  const base = formatSlowResponseNotice({
    execMin: minsExec,
    idleMin: s.idleMin,
    deadAfterMin: 15,
    autoResumeMax: 3,
  })
  return s.lastAction ? `${base}\n最近记录动作：${truncate(s.lastAction, 80)}` : base
}

// H2 停滞提醒决策（导出供测试，2026-10-30）：bgWait 零进展时提醒用户处置桌面弹窗。
// 首次：startedAt 后 firstMs；之后：上次进展/提醒后 intervalMs；最多 maxNudges 次。
export function stallNudgeDecision(
  startedAt: number,
  lastProgressAt: number,
  nudges: number,
  now: number,
  firstMs: number,
  intervalMs: number,
  maxNudges: number,
): "nudge" | "wait" {
  if (nudges >= maxNudges) return "wait"
  const base = nudges === 0 ? startedAt : lastProgressAt
  const need = nudges === 0 ? firstMs : intervalMs
  return now - base >= need ? "nudge" : "wait"
}

// 停滞提醒数据快照（2026-11-09 立规，导出供测试）：一次取齐「展示用」执行/空闲分钟，
// 再返回下一次间隔的基准。顺序错乱会产出「执行 69 分钟｜已 0 分钟无进展」这类假数据
//（2026-11-09 事故实证：先置 lastProgressAt=now 再计算 idleMin）。
export function stallSnapshot(
  now: number,
  lastProgressAt: number,
  turnStartedAt: number,
): { idleMin: number; execMin: number; nextProgressAt: number } {
  return {
    idleMin: Math.max(0, Math.round((now - lastProgressAt) / 60_000)),
    execMin: Math.max(0, Math.round((now - turnStartedAt) / 60_000)),
    nextProgressAt: now,
  }
}

// ===== 后台进度心跳：长任务过程可见性 =====
// 停滞提醒只在「零进展」时触发，活跃的长任务否则全程零可见（用户体感=「任务一下子没了」），
// 故转后台后每 15min 推送一条进度心跳，不设次数上限（直至完成/24h 放弃）；心跳内联「无进展分钟」，
// 任务假活时从心跳文案即可看出；停滞提醒仍独立触发（同 tick 内提醒优先，避免双发）。
export const BG_HEARTBEAT_MS = 15 * 60_000
/** 原版双轨零进展停滞提醒：首次 30 分钟、重复间隔 30 分钟、最多 3 次。数值由 test/bg-dual-track-cases.ts 防漂移锁定，非 owner 裁定不改值。 */
export const STALL_FIRST_NUDGE_MS = 30 * 60_000
export const STALL_NUDGE_INTERVAL_MS = 30 * 60_000
export const STALL_NUDGE_MAX = 3

/** 心跳决策：距上次心跳（或挂起起点）满 interval 即推送。纯函数供测试。 */
export function heartbeatDecision(lastHeartbeatAt: number, now: number, intervalMs: number = BG_HEARTBEAT_MS): "beat" | "wait" {
  return now - lastHeartbeatAt >= intervalMs ? "beat" : "wait"
}

/** 兼容导出的进度心跳文案入口：统一走新版 ACTIVE 格式（不含疑似卡死暗示）。 */
export function heartbeatText(execMin: number, _idleMin: number, lastAction?: string): string {
  return formatActiveHeartbeat({ execMin, ...(lastAction ? { action: lastAction } : {}), toolCalls: 0, failedTools: 0 })
}

// ===== 无 idle 兜底（2026-11-10 僵尸心跳事故根修）=====
// 事故链：同一 msgId 被重复派发（08:43/08:47）→ 第二次 prompt 按接管语义打断第一次回合 →
// 该回合随后又被新消息接管致死——被杀的回合永远不产生 idle 行 → 完成检查 hasIdle 恒 false →
// 后台等待僵尸化 39 分钟假心跳（09:13/09:29 实证）。口径修正：「边界内有正文」即回合实质已完
// （与防线 A 同原则）——正文在但 idle 缺失且超过宽限期 → 按完成投递。
export const MISSING_IDLE_GRACE_MS = 10 * 60_000

/** 无-idle 完成判定：有正文 + 超过宽限期无新进展。纯函数供测试。 */
export function missingIdleDone(
  turn: { hasIdle: boolean; text: string },
  lastProgressAt: number,
  now: number,
  graceMs: number = MISSING_IDLE_GRACE_MS,
  /** 工具在飞守卫（2026-11-23 同族审计）：边界内有 running 工具时不得按「有正文无 idle」判完成——
   * 健康长工具（豁免窗内）同样沉默，误结会交付半截答案并丢失真实结果。 */
  hasRunningTool = false,
): boolean {
  return !turn.hasIdle && !hasRunningTool && Boolean(turn.text) && now - lastProgressAt >= graceMs
}

// ===== 后台流活性监督（2026-11-19 owner 裁定：与后台探知同 tick 执行）=====
// 背景：死回合（SSE 断连/提供商悬挂）与长跑任务在「消息无进展」信号上同形，
// bot 观测不到「模型是否还在生成」——昨夜 BG101A 实证：首 token 后 3 秒流停止，
// 90 分钟零产出无终结，心跳却在如实报「还在执行」。本层补上判别器：
// 判死 = 锚定边界内 assistant 最后活动（streamed 或 created）超阈值
//        且回合未终结（idle/全部 completed 归完成判据管）。
// 工具豁免（有界）：工具执行中（tool state=running）streamed 必然冻结是健康形态——
// 但卡死的工具 part 同样恒 running（BG101A 实证：question 工具悬挂 2.5h），故豁免
// 只保活到 QQ_BG_TOOL_GRACE_MS（默认 60min，覆盖 2100s 睡眠类长工具），超时照样判死。
// 处置（owner 裁定「先关而后断点继续」）：session.abort 死回合 →
// 续作（同会话新回合重发原 prompt，单任务上限 3 次）/ 超限 expired 结清 + 放行队列。
// 阈值 env QQ_BG_STREAM_DEAD_MS（合法域 1min~60min），默认 15min——
// 须大于健康工具调用间隙、小于僵尸收割 40min 年龄门。
export const BG_STREAM_DEAD_MS_DEFAULT = 15 * 60_000
export const BG_TOOL_GRACE_MS_DEFAULT = 60 * 60_000

export function resolveStreamDeadMs(envValue: string | undefined): number {
  const raw = Number(envValue ?? "")
  return Number.isFinite(raw) && raw >= 60_000 && raw <= 3_600_000 ? Math.floor(raw) : BG_STREAM_DEAD_MS_DEFAULT
}

/** 工具豁免窗解析（纯函数供测试）：默认 60min，合法域 5min 至 4h；不得小于健康长工具实测（2100s 睡眠）。 */
export function resolveToolGraceMs(envValue: string | undefined): number {
  if (envValue === undefined || envValue.trim() === "") return BG_TOOL_GRACE_MS_DEFAULT
  const raw = Number(envValue)
  return Number.isFinite(raw) && raw >= 300_000 && raw <= 14_400_000 ? Math.floor(raw) : BG_TOOL_GRACE_MS_DEFAULT
}

// dead-tool =死在工具内：running 工具 part 超豁免窗且流陈旧达判死阈值。处置与纯流式死同为自动续作
// （owner 2026-11-23 裁定：拦停等人工违背无人值守原设计——question 工具悬挂等常见形态重试零风险），
// 但续作 prompt 必须携带 deadToolResumeHint（哪个工具在飞、结果未知），模型重做写操作前先只读核查。
export type StreamLiveness = "alive" | "dead" | "dead-tool" | "none"

/** 流活性探针：状态 + 边界内 running 工具名（去重提示的靶点；亦供完成判据的工具在飞守卫）。 */
export interface StreamProbe {
  state: StreamLiveness
  runningTools: string[]
}

/** 断点续作去重提示（owner 2026-11-23 裁定）：携带模型本没有的事实——哪个工具在飞、其结果未知；
 *  与泛泛「注意去重」不同，模型可据此针对性核查。空名单=无提示。纯函数供测试。 */
export function deadToolResumeHint(runningTools: string[], abortConfirmed = true): string {
  if (runningTools.length === 0) return ""
  const base = `\n\n【断点续作提示】上一轮在执行工具 ${runningTools.join("、")} 时中断，该工具执行结果未知（可能已生效）。重做任何写操作前，请先用只读手段核实副作用是否已发生（如查 git log、文件内容），避免重复执行。`
  if (abortConfirmed) return base
  return base + "另：上一轮中止未获确认，相关进程可能仍在运行——请先核实相关进程与副作用状态，再决定是否重做写操作。"
}

/** 续作上限解析（纯函数供测试）：env QQ_BG_RESUME_MAX，默认 3 次；0=关闭自动续作；合法域 0 至 5。 */
export function resolveResumeMax(envValue: string | undefined): number {
  // 注意 Number("")===0——必须先判空再 Number（resolvePermDeferMs 同款陷阱注释）
  if (envValue === undefined || envValue.trim() === "") return 3
  const raw = Number(envValue)
  return Number.isFinite(raw) && raw >= 0 && raw <= 5 ? Math.floor(raw) : 3
}

/** 续作决策（纯函数供测试）：已消耗次数 < 上限 → 续作；否则 giveup 交 finishDead。 */
export function resumeDecision(resumeCount: number, max: number): "resume" | "giveup" {
  return max > 0 && resumeCount < max ? "resume" : "giveup"
}

// ===== /amend（steer 降级版，2026-11-22 owner 裁定参考 Hermes update_prompt）=====

// 2026-11-23 拆分切片：本域纯决策函数收敛于 core/turn-correction.ts（bridge 再导出，
// 测试导入路径兼容）。下方仅保留域注释。

// ===== 会话回滚（对齐官方 /undo，opencode.ai/docs/snapshots 为准）=====
// /undo=stage 回滚边界→恢复该回合改动的文件→下一条 prompt 时 commit；/redo=DELETE
// /revert 取消暂存。引擎对运行中的会话拒绝 stage（409 SessionBusyError）——QQ 侧
// /undo 先中止在途回合再暂存（编排见 core/undo-flow）。

/**
 * 流活性判定（纯函数供测试）。msgs=同一次后台探知的拉取结果；
 * promptId/baseline=本回合锚点（与 turnStateOf 同口径）。
 * none=边界内无 assistant 消息（等待模型开始，归停滞提醒管）。
 */
export function streamLiveness(
  msgs: SessionMessage[],
  promptId: string,
  baseline: number,
  now: number,
  deadMs: number,
  /** 工具豁免窗（默认 60min）：工具执行中 streamed 冻结属健康，但卡死工具 part 也恒 running——豁免有界。 */
  toolGraceMs: number = BG_TOOL_GRACE_MS_DEFAULT,
): StreamLiveness {
  return streamLivenessDetail(msgs, promptId, baseline, now, deadMs, toolGraceMs).state
}

export function streamLivenessDetail(
  msgs: SessionMessage[],
  promptId: string,
  baseline: number,
  now: number,
  deadMs: number,
  toolGraceMs: number = BG_TOOL_GRACE_MS_DEFAULT,
): StreamProbe {
  const turn = turnStateOf(msgs, promptId, baseline)
  // 完成判据优先：有 idle 或全部 assistant 已终结 → 不归活性监督
  if (turn.hasIdle) return { state: "alive", runningTools: [] }
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  // 回合边界（与 turnStateOf 同构：promptId 精确锚 > 200ms 时间锚）
  let startIdx = 0
  if (turn.anchored) {
    const userIdx = locatePromptAnchorIndex(ordered, promptId, baseline)
    startIdx = userIdx >= 0 ? userIdx + 1 : 0
  }
  let latestActivity = 0
  let anyUncompleted = false
  const runningTools = new Set<string>()
  for (let i = startIdx; i < ordered.length; i++) {
    const m = ordered[i]
    if (m.type !== "assistant") continue
    if (!turn.anchored && (m.time?.created ?? 0) < baseline) continue
    const activity = m.time?.streamed ?? m.time?.created ?? 0
    if (activity > latestActivity) latestActivity = activity
    if (!m.time?.completed) anyUncompleted = true
    for (const p of [...(m.parts ?? []), ...(m.content ?? [])] as Array<{ type?: string; tool?: string; name?: string; state?: { status?: string } }>) {
      if ((p.type === "tool" || p.type === undefined) && p.state?.status === "running") runningTools.add(toolNameOfPart(p))
    }
  }
  if (latestActivity === 0) return { state: "none", runningTools: [] }
  if (!anyUncompleted) return { state: "alive", runningTools: [...runningTools] }
  // 工具豁免（有界）：running 工具只在豁免窗内保活；窗外与无工具同口径按流陈旧度判死
  //（卡死工具 part 恒 running——BG101A 实证 question 工具悬挂 2.5h，无界豁免=永远假活）。
  if (runningTools.size > 0 && now - latestActivity < toolGraceMs) return { state: "alive", runningTools: [...runningTools] }
  // dead/dead-tool 分流仅决定续作是否带去重提示，两者都自动续作（owner 2026-11-23 裁定）。
  if (now - latestActivity >= deadMs) {
    return { state: runningTools.size > 0 ? "dead-tool" : "dead", runningTools: [...runningTools] }
  }
  return { state: "alive", runningTools: [...runningTools] }
}



interface SteerSessionWatch {
  items: Map<string, { promptId: string; baseline: number; ctx: MessageContext }>
  timer: ReturnType<typeof setInterval>
  unsub: () => void
  checking: boolean
  sseIdleAt: number
  sseOutcome: string
}

export interface Bridge {
  handleMessage: (ctx: MessageContext) => Promise<void>
  // HC2（2026-10-26）：暴露事件流句柄，index 侧链路自愈巡检需对其热换基
  eventStream: ReturnType<typeof createEventStream>
  // A 项（2026-10-29）：卡片按钮互动回调（index 侧挂到 QQ 网关 onInteraction）
  handleInteraction: (event: InteractionEvent) => void
  // R 项（2026-10-30 重启丢消息事故修复）：启动对账——补投/重挂/重派在途回合
  recoverInflightRounds: () => Promise<void>
}

export function createBridge(
  config: Config,
  client: OpencodeClient,
  sessions: SessionManager,
  /** 多角色（2026-11-17）：本 bridge 所属角色的 appId。传入后所有角色作用域
   *  数据文件（台账/审批/表单/配额/观察/问候）落 ~/.openqq/roles/<appId>/；
   *  缺省 = legacy 全局路径，单角色部署行为零变化。 */
  storageAppId?: string,
): Bridge {
  // 角色作用域数据根（storage.ts：legacy 根 or roles/<appId>/ 子目录）
  const roleFile = (name: string): string => storageFile(name, storageAppId)
  // 在途台账按角色绑定实例（同进程多角色并发不互踩，见 inflight-journal 工厂）
  const inflight = createInflightJournal(storageAppId ? roleFile("inflight.json") : undefined)
  const mirrorAnchors = createMirrorAnchorStore(roleFile("mirror-anchors.json"))
  // H2 停滞提醒文案状态开关就用现成 env 读取风格；这里同步实现⑦开关——
  // 2026-11-03 用户拍板：「已收到」回执默认不发（非调试无价值），调试期在
  // ~/.openqq/.env 设 QQ_ACK_RECEIPT=1 开启。loadEnvFile 全量注入 process.env，
  // 排队回执「已排队 #N」为功能性提示不受此开关影响。
  const ackReceiptEnabled = /^(1|true|on)$/i.test(process.env.QQ_ACK_RECEIPT ?? "")

  // 会话隔离（owner 2026-11-14 裁定，DEF-qqbot-20261112-01 修法①）：
  // busyUsers/draining 存 lane 键（userId|sessionId）——官方 per-peer 串行的会话级
  // 细腻化；僵尸/长回合只堵所在 lane。票号仍 per-user 单调（message-queue 内）。
  const busyUsers = new Set<string>()
  // 外部回合在途登记（引擎命令 /review /init /automation /goal、桌面端、后台通知发起的回合）：忙时判定、
  // 空闲判据与摘要镜像共用这一份。owner 2026-12-20 裁定：外部回合期间也按忙时处理（官方端不分回合来源）。
  const externalTurns = createExternalTurnLog(externalTurnLogFile(storageAppId))
  const externalInflight = (sessionId: string | null | undefined): boolean =>
    !!sessionId && externalTurns.list().some((record) => record.sessionId === sessionId)
  // steer 并入在途 lane（台账 state=inflight 且带 steeredAt）：回合未结束前 lane 仍忙，
  // 即使原 QQ 回合被 steer 接管提前退出（busyUsers 已释放）也不误放行队列。
  const steeredLanes = (userId?: string): Set<string> => {
    const set = new Set<string>()
    for (const e of inflight.pending()) {
      if (e.steeredAt === undefined || !e.sessionId) continue
      if (userId !== undefined && e.userId !== userId) continue
      set.add(laneKeyOf(e.userId, e.sessionId))
    }
    return set
  }
  /** lane 是否在忙：QQ 自己派发的回合、steer 并入未结的回合、或该会话上有外部回合在途 */
  const laneBusy = (lane: string, sessionId: string | null | undefined): boolean =>
    busyUsers.has(lane) || externalInflight(sessionId) || steeredLanes().has(lane)
  // 关心某个会话何时空闲的用户，不随换绑丢失：外部回合结束时按它放行待选、排水。
  // 只按当前绑定找人的话，用户在回合结束前切走会话，他的待选与排队就没人放行了。
  const laneWatchers = new Map<string, Set<string>>()
  const watchLane = (sessionId: string | null | undefined, userId: string): void => {
    if (!sessionId) return
    let set = laneWatchers.get(sessionId)
    if (!set) laneWatchers.set(sessionId, (set = new Set<string>()))
    set!.add(userId)
  }
  // ISSUE-4：bot 自 steer 标记册——SupersededError 时区分「自 steer 接管」与「外部接管」，
  // 自 steer 的接管提示已由 ACK 覆盖，不再发第二条矛盾提示。
  const steerMarks = new SteerMarks()
  // steer 并入回合跟踪器：sessionId → 未结 steered 条目与监听（完成/中止/超期才销账）
  const steerWatches = new Map<string, SteerSessionWatch>()
  /** 本会话是否有本 bot 发起的 steer 并入仍在途（内存跟踪器未结或台账 steeredAt 条目仍未销账）。 */
  const steerSessionActive = (sessionId: string | undefined): boolean =>
    sessionId !== undefined &&
    (steerWatches.has(sessionId) ||
      inflight.pending().some((e) => e.sessionId === sessionId && e.steeredAt !== undefined))
  // 用户主动中止标记册（/undo 运行中撤销）：按会话×回合绑定，等待方消费后不补发空回执
  const abortMarks = new AbortMarks()
  // /undo 进行中持有的 lane：drain 跳过，撤销完成后再出队
  const undoHolds = new Set<string>()
  const laneOf = (userId: string, sessionId: string | null | undefined): string => laneKeyOf(userId, sessionId)
  /** 该用户是否有任一 lane 在忙（/status 展示用） */
  const anyLaneBusy = (userId: string): boolean => {
    for (const k of busyUsers) if (userIdOfLane(k) === userId) return true
    return externalInflight(sessions.getSession(userId)?.sessionId) || steeredLanes(userId).size > 0
  }
  /** 出站推送门（design §3.4）：QQ 只呈现当前绑定会话——锚定≠绑定即不推 */
  const isBoundSession = (userId: string, sessionId: string): boolean =>
    sessions.getSession(userId)?.sessionId === sessionId
  // 队列 drain 会重入 handleMessage；标记本 ctx 已认领，避免把合法出队当成平台重投。
  const claimedContexts = new WeakSet<MessageContext>()
  // 修复⑦：队列 drain 重入的 ctx——受理回执跳过（drain 已有「开始执行队列」节点，
  // 不在同一 intent 上重复点头）。
  const drainReentries = new WeakSet<MessageContext>()
  // 忙碌期间按用户意图去重：不同 msgId 的相同问题/同图重发不得重复执行或重复排队。
  const activeIntents = new Map<string, string>()
  // Q1：忙碌消息队列（该用户当前回合结束后自动 drain）
  const msgQueue = new MessageQueue(QUEUE_MAX)
  // 忙时选择卡：等用户点「并入」或「排队」的消息按 lane 登记（QQ_BUSY_DEFAULT=ask，缺省）
  const busyChoice = createBusyChoiceLedger()
  const draining = new Set<string>()
  // 队列 drain 重入的 ctx → 队列编号（完成回执/诊断用；WeakMap 不阻回收）
  const queueIdOfCtx = new WeakMap<MessageContext, number>()
  // Persist greeted users to disk so restarting the bot doesn't re-send the
  // full command list to every user on their next message.
  const greeted = loadGreetedSet(storageAppId ? roleFile("greeted.json") : undefined)
  const pendingSelections = new Map<string, PendingSelection>()

  // ===== 实时观察 / 回合过程推送 =====
  // 单条 SSE 连接按 sessionID 分流，多订阅者共享（同会话同 userId Set 去重不双发）。
  // 里程碑投递 = /watch 专属（2026-10-14 拍板）；sessionSubs 只管 SSE 活性与去重。
  const eventStream = createEventStream(client.baseUrl)

  // D5：durable 事件序号追踪——区分「同一 runner 执行被外部 steer/队列并入续跑」（不发新 execution.started、
  // 中途不落 idle）与「旧执行死亡/重启后另起新执行」（发新 execution.started，或 shutdown 中断不落 idle）。
  // 安全不变量：凡 SSE durable.seq 跳号（丢帧/重连缺口）一律标 gap=true，followMergedBoundary 即保守拒绝跟随，
  // 回落既有 SupersededError 路径，绝不因 SSE 不可信而悬挂或错拿新回合答案。
  interface SessionExecTrack {
    startedSeqs: number[]
    shutdownSeqs: number[]
    lastSeq?: number
    gap: boolean
  }
  const execTracks = new Map<string, SessionExecTrack>()
  const inboxEnqueuedSeq = new Map<string, number>() // inboxID（=promptId）→ inbox.enqueued 的 durable.seq（有界 2000）
  eventStream.subscribeAll((rawEv) => {
    const ev = rawEv as V2Event & { durable?: { seq?: number } }
    const seq = ev.durable?.seq
    const extraData = ev.data as ({ inboxID?: unknown; reason?: unknown } & Record<string, unknown>) | undefined
    if (ev.type === "session.inbox.enqueued" && typeof seq === "number" && typeof extraData?.inboxID === "string" && extraData.inboxID) {
      inboxEnqueuedSeq.delete(extraData.inboxID)
      inboxEnqueuedSeq.set(extraData.inboxID, seq)
      while (inboxEnqueuedSeq.size > 2000) {
        const oldest = inboxEnqueuedSeq.keys().next().value
        if (oldest === undefined) break
        inboxEnqueuedSeq.delete(oldest)
      }
    }
    const sid = ev.data?.sessionID
    if (!sid) return
    let st = execTracks.get(sid)
    if (!st) st = { startedSeqs: [], shutdownSeqs: [], gap: false }
    if (typeof seq === "number" && Number.isFinite(seq)) {
      if (st.lastSeq !== undefined && seq > st.lastSeq + 1) st.gap = true
      if (st.lastSeq === undefined || seq > st.lastSeq) st.lastSeq = seq
    }
    if (ev.type === "session.execution.started" && typeof seq === "number") {
      st.startedSeqs.push(seq)
      if (st.startedSeqs.length > 32) st.startedSeqs.shift()
    }
    if (ev.type === "session.execution.interrupted" && extraData?.reason === "shutdown" && typeof seq === "number") {
      st.shutdownSeqs.push(seq)
      if (st.shutdownSeqs.length > 8) st.shutdownSeqs.shift()
    }
    execTracks.delete(sid)
    execTracks.set(sid, st)
    while (execTracks.size > 500) {
      const oldest = execTracks.keys().next().value
      if (oldest === undefined) break
      execTracks.delete(oldest)
    }
  })

  /** 本 prompt 受理入队后，其所属 run 是否为当前仍在跑的同一执行（无第二次 execution.started、无 shutdown 中断、seq 无缺口）。 */
  function isUnbrokenMergeContinuation(sessionId: string, promptId: string): boolean {
    if (!sessionId || !promptId) return false
    const st = execTracks.get(sessionId)
    const baseSeq = inboxEnqueuedSeq.get(promptId)
    if (!st || st.gap || baseSeq === undefined) return false
    const laterStarts = st.startedSeqs.filter((s) => s > baseSeq).sort((a, b) => a - b)
    const ownStartSeq = laterStarts[0]
    if (ownStartSeq === undefined) return false // 本 prompt 的 run 尚未 started
    if (laterStarts.length > 1) return false // 其后又起了新 run = 旧执行已终结，不是合并续跑
    return !st.shutdownSeqs.some((s) => s > baseSeq)
  }

// 弹卡延迟窗（owner 2026-11-10 拍板，QQ_PERM_DEFER_MS 可调）：桌面端 autoApprove 实测
// 20~500ms 内秒回 once——asked 后延迟判定，窗口内被处置的 ask 不推 QQ 卡（与桌面静默放行一致）。
const PERM_DEFER_MS = resolvePermDeferMs(process.env.QQ_PERM_DEFER_MS)
const permPushGate = createPushGate(PERM_DEFER_MS)
const sessionSubs = new Map<string, Set<string>>()   // sessionID -> userIds
  const sessionUnsubs = new Map<string, () => void>()  // sessionID -> SSE 退订
  const activeWatches = new Map<string, string>()      // userId -> sessionID（/watch 显式订阅）
  const lastCtx = new Map<string, MessageContext>()    // userId -> 最近消息 ctx（推送通道选择依据）
  const bgWaits = new Map<string, { cancel: (opts?: { rescueCompleted?: boolean }) => void }>() // 会话 -> 后台等待
  // 三车道过程通知「每回合一钟」（core/progress-notice）：QQ 前台 / QQ 后台 / 外部 / 并入共用同一份节拍状态，
  // 归属回合而非车道——前台转后台、外部被并入时随会话迁移不归零，保证同会话任意两条过程消息间隔不小于心跳周期。
  const progressClocks = new Map<string, ProgressNoticeClock>()
  // 逻辑原始任务账本（落盘 root-tasks.json）：一个用户任务跨前台/后台/外部/并入/synthetic 全程同一 originAt 持续计时
  const rootTaskStore = createRootTaskStore(roleFile("root-tasks.json"))
  // Root 并发与状态协调：rootSettlingSessions 表示某会话回合终结/结果投递正在结算中（缝隙监控绝不插入补刀）；
  // rootFetchAt 共享各车道最近一次成功拉窗时刻（车道拉过窗则监控不重复拉）；rootDoneCandidate 为缝隙 done 二次复核缓存
  const rootSettlingSessions = new Set<string>()
  const rootFetchAt = new Map<string, number>()
  const rootDoneCandidate = new Map<string, { at: number; tailMsgId: string; lastIdleAt: number }>()
  const adoptDeepAt = new Map<string, number>()
  const offWindowDeepAt = new Map<string, number>()
  const offWindowUnknownSince = new Map<string, number>()
  // 精确的前台在管回合句柄（sessionId -> 当前前台回合）：只供统一过程通知选目标，不混入 busyUsers（避免污染队列 lane 桶与 reaper）
  const activeFgBySession = new Map<string, { sessionId: string; msgId: string; userId: string; promptId: string; at: number }>()
  // 统一调度车道的指纹采样间隔：与后台逐分钟轮询同粒度（每会话每分钟至多一次窗口拉取）
  const PROGRESS_SAMPLE_MS = 60_000
  const callCache = new Map<string, string>()              // callID -> 命令摘要（⚠️ 上下文用）
  // Q2：会话工具统计（/progress 手动查询用，本地事件源，零模型成本）
  const turnStats = new Map<string, { tools: number; failed: number; lastTool: string; lastAt: number }>()

  // E（2026-10-29 同步升级，参考 dsh session/idle-evictor）：闲置会话回收——
  // 长期无活动的会话退订 SSE，降 opencode 服务端事件扇出；/watch 显式盯着的
  // 会话豁免；用户再来消息时 subscribeSession 会重新挂上。env QQ_SESSION_IDLE_HOURS。
  const sessionLastActivity = new Map<string, number>()
  const IDLE_EVICT_MS = (() => {
    const h = Number(process.env.QQ_SESSION_IDLE_HOURS ?? "6")
    return Number.isFinite(h) && h > 0 ? Math.floor(h * 3600_000) : 6 * 3600_000
  })()
  setInterval(() => {
    const now = Date.now()
    for (const sid of evictableIdleSessions(sessionLastActivity, new Set(activeWatches.values()), now, IDLE_EVICT_MS)) {
      sessionUnsubs.get(sid)?.()
      sessionUnsubs.delete(sid)
      sessionSubs.delete(sid)
      sessionLastActivity.delete(sid)
      console.log(`[bridge] 闲置会话已回收（${Math.round(IDLE_EVICT_MS / 3600_000)}h 无活动）: ${sid}`)
    }
  }, 30 * 60 * 1000)

  function subscribeSession(sessionID: string, userId: string): void {
    sessionLastActivity.set(sessionID, Date.now())
    if (!sessionSubs.has(sessionID)) {
      sessionSubs.set(sessionID, new Set())
      sessionUnsubs.set(
        sessionID,
        eventStream.subscribe(sessionID, (ev) => onSessionEvent(sessionID, ev)),
      )
    }
    sessionSubs.get(sessionID)!.add(userId)
  }

  function unsubscribeSession(sessionID: string, userId: string): void {
    const set = sessionSubs.get(sessionID)
    if (!set) return
    set.delete(userId)
    if (set.size === 0) {
      sessionSubs.delete(sessionID)
      sessionUnsubs.get(sessionID)?.()
      sessionUnsubs.delete(sessionID)
      sessionLastActivity.delete(sessionID)
    }
  }

  function onSessionEvent(sessionID: string, ev: V2Event): void {
    sessionLastActivity.set(sessionID, Date.now())
    // Q2：本地工具统计（/progress 查询数据源，动作类才计——文件类不算进度）
    const d = (ev.data ?? {}) as Record<string, any>
    if (ev.type === "session.tool.called" || ev.type === "session.tool.success") {
      const cmd = typeof d.input === "string" ? d.input : d.input?.command
      const actionable = ev.type === "session.tool.success" || (typeof cmd === "string" && cmd.trim())
      if (actionable) {
        const st = turnStats.get(sessionID) ?? { tools: 0, failed: 0, lastTool: "", lastAt: 0 }
        if (ev.type === "session.tool.called") {
          st.tools++
          st.lastTool = cmd.length > 60 ? `${String(cmd).slice(0, 60)}…` : String(cmd) // 截断必带省略号（UAT 实证：硬切被用户误读为坏文本）
        } else if (typeof d.metadata?.exit === "number" && d.metadata.exit !== 0) {
          st.failed++
        }
        st.lastAt = Date.now()
        turnStats.set(sessionID, st)
      }
    }
    const line = formatMilestone(ev, callCache)
    if (!line) return
    // 2026-10-14 用户拍板：里程碑只投 /watch 显式订阅者——自身回合回显与
    // 会话订阅表的其他来源一律不再隐式携带（镜像只发📋摘要卡）。
    for (const userId of milestoneTargets(activeWatches, sessionID)) enqueuePush(userId, line, sessionID)
  }

  // ===== 摘要镜像域已随 O7d 收进 core/mirror.ts（订阅/在途标记/解锁/摘要投递）=====

  // ===== 后台等待：前台超时后不放弃，任务完成时回传结果 =====
  // SSE execution.succeeded 即时触发 + 5 分钟轮询兜底（防 SSE 断连漏事件），
  // 上限 24 小时。用户在同一会话发起新回合时被取代（避免同一结果投递两次）。
  const BG_WAIT_MAX_MS = 24 * 60 * 60 * 1000
  // P0-1（2026-11-09 69 分钟答案丢失事故）：完成检测 = SSE 即时 + 轮询兜底。
  // 轮询从 5min 收紧到 1min——SSE 断连窗口内完成判定最坏延迟 5min→1min，
  // 与「新输入接管（cancel）」竞态的丢失窗口同步收窄。
  const BG_POLL_MS = 60_000

  // 后台过程通知走原版双轨（15min 心跳 + 30min 零进展停滞提示最多 3 次），节拍状态取自每回合一钟
  // （progressClocks），保证任意两条过程消息间隔至少 15min；正在跑工具永不发停滞提示。

  function startBackgroundWait(
    sessionId: string,
    ctx: MessageContext,
    baseline: number,
    trackId?: string,
    promptId = "",
    turnStartedAt?: number,
    /** DEF-20261112-1 权限链目录：续作重派 promptAndWait 的 x-opencode-directory（缺省=裸查旧行为） */
    anchorDirectory?: string,
    /** 续作次数初值：启动对账重挂时从台账 resumeCount 续算（重启不洗白 owner 上限裁定） */
    resumeCountInitial = 0,
  ): void {
    // 同会话只允许一个后台等待：恢复多条在途账/超时重挂不得留下多个完成回调重复投递（替换前仅对窗口含自身 idle 真完成做抢救）。
    bgWaits.get(sessionId)?.cancel({ rescueCompleted: true })
    // 流活性监督阈值（env 惰性读取：.env 运行时才注入；owner 2026-11-19 裁定层）
    const STREAM_DEAD_MS = resolveStreamDeadMs(process.env.QQ_BG_STREAM_DEAD_MS)
    const TOOL_GRACE_MS = resolveToolGraceMs(process.env.QQ_BG_TOOL_GRACE_MS)
    // 死回合自动续作上限（owner 2026-11-19 裁定：单任务续作不能超过三次；0=关闭）
    const MAX_RESUME = resolveResumeMax(process.env.QQ_BG_RESUME_MAX)
    let resumeCount = resumeCountInitial
    let cancelled = false
    let finished = false
    let finishing = false // finish 同步重入闸（含 probe await 期间，并发 SSE/tick 不再同时进入）
    let resuming = false // resumeDead 构造期防重入闸（发起续作后立即释放，不影响后续轮次监督新回合）
    let mergedFollow = false // D5：外部 steer 并入属同一执行续跑时，bgWait 跟随整段合并执行的首个 idle 而非误判接管
    const startedAt = Date.now()
    // 2026-11-09 修正：执行时长按「回合真实起点」展示（跨重启用台账 at），
    // 重启不再把 69 分钟的任务显示成 30 分钟；停滞提醒的调度仍从本次挂起算起，
    // 避免重启后立刻对健康回合误报停滞。
    const execStartAt = turnStartedAt && turnStartedAt > 0 ? turnStartedAt : startedAt
    let lastProgressAt = startedAt // 仅供判死/流活性判据使用（过程通知的进展与起点一律读钟）
    let baselineFingerprint = ""
    let lastFingerprint = ""
    let lastNoticeKind = ""
    // 过程通知节拍状态（每回合一钟，原地更新）：每会话只有一个钟对象，Map 与 bg 闭包恒为同一引用。
    // 车道交接（前台→后台）原地换 lane/anchor，零进展段/工具计数/lastNoticeAt 全部沿用；
    // 无前钟（如重启对账重挂）→ 新建钟，节拍与零进展段从挂起时刻起算（重启后不立刻误报）。
    const existingClock = progressClocks.get(sessionId)
    const rtForBg = rootTaskStore.getOpen(sessionId)
    const bgTurnKey = rtForBg ? rtForBg.rootId : (promptId || `bg@${startedAt}`)
    const bgExecStart = rtForBg ? rtForBg.originAt : execStartAt
    const noticeClock: ProgressNoticeClock =
      existingClock ?? createProgressNoticeClock(bgTurnKey, promptId || `bg@${startedAt}`, bgExecStart, startedAt, "bg")
    if (!existingClock) progressClocks.set(sessionId, noticeClock)
    else if (existingClock.turnKey === bgTurnKey) reanchorProgressClock(noticeClock, promptId || noticeClock.anchor, bgExecStart, "bg")
    else beginProgressTurn(noticeClock, bgTurnKey, promptId || noticeClock.anchor, bgExecStart, startedAt, "bg")
    let probeFails = 0 // 服务不可达计数（≥5 一次性告警）
    let unreachableAlerted = false

    const selfHandle: { cancel: (opts?: { rescueCompleted?: boolean }) => void } = { cancel: () => {} }

    // 只注销「自己」：旧实例迟到的 cleanup 绝不删掉同会话新注册的 bgWait map 项（防新实例脱离 /stop/替换/收割豁免管理）
    const cleanup = (): void => {
      cancelled = true
      unsub()
      clearInterval(pollTimer)
      clearTimeout(giveupTimer)
      if (bgWaits.get(sessionId) === selfHandle) bgWaits.delete(sessionId)
      // 只摘自己的钟：续作/交接后同会话可能已换新钟，旧实例迟到的 cleanup 不得误删
      if (progressClocks.get(sessionId) === noticeClock && !noticeClock.inFlight) progressClocks.delete(sessionId)
      mirror.scheduleUnlock(sessionId)
    }

    /**
     * 替换/重挂前对旧后台账的必达结算（绝不留下孤儿 in-flight）：
     * - 不用本地 finished 提前退出（finished 可能与 finish 交错产生孤儿账），唯一投递仲裁是 inflight.settle 原子返回值；
     * - 所有分支都必然执行一次 inflight.settle：ok 且有自身 idle 纯文本终稿 → settle("answered") 成功才抢救补投；
     *   已落 idle 的失败/中止按 error/cancelled 真实原因销账（新消息已接管会话不另发文案）；其余 settle("superseded") 清账。
     */
    async function rescueCompletedOnReplace(tid: string): Promise<void> {
      let probeMsgs: SessionMessage[] | undefined
      try {
        probeMsgs = await fetchSessionWindow(client.session, sessionId, { promptId, baseline })
      } catch {
        probeMsgs = undefined
      }
      let reason: "answered" | "error" | "cancelled" | "superseded" = "superseded"
      let rescuedText = ""
      if (probeMsgs) {
        const turn = turnStateOf(probeMsgs, promptId, baseline, { allowNextTurnDone: false })
        const endKind = resolveTurnEndKind(turn)
        if (turn.hasIdle && turn.text && endKind === "ok") {
          reason = "answered"
          rescuedText = turn.text
        } else if (turn.hasIdle && endKind === "failed") {
          reason = "error"
        } else if (turn.hasIdle && endKind === "interrupted") {
          reason = "cancelled"
        }
      }
      if (!inflight.settle(tid, undefined, reason)) return // 账已被他方（/stop/finish）结清：不重复投递
      finished = true
      mirror.scheduleUnlock(sessionId)
      if (reason === "answered" && rescuedText) {
        await safeDeliver(ctx, redactSecrets(`📤 你发来新消息前，上一回合已完成，结果如下：\n\n${rescuedText}`)).catch(() => {})
        console.log(`[bridge] 替换前抢救：后台回合窗口含自身 idle 且已答，结果已补投 session=${sessionId}`)
      }
    }

    /**
     * bgWait 取消入口：
     * - 无参 cancel()（/stop、/undo 经 abortOwnedTurns、/amend 回落）：停监督清定时器并放镜像锁，台账由调用方按 cancelled 结清；
     * - 传 { rescueCompleted: true }（新消息替换/重挂）：cleanup 后由 rescueCompletedOnReplace 必达原子销账并仲裁是否补投。
     */
    const cancelBgWait = (opts?: { rescueCompleted?: boolean }): void => {
      cleanup()
      if (opts?.rescueCompleted && trackId) {
        void rescueCompletedOnReplace(trackId)
      }
    }

    async function finish(kind: "done" | "giveup" | "superseded", signalType?: string): Promise<void> {
      if (cancelled || finished || finishing) return
      finishing = true
      rootSettlingSessions.add(sessionId)
      const signalKind: "failed" | "interrupted" | undefined =
        signalType === "session.execution.failed" ? "failed" : signalType === "session.execution.interrupted" ? "interrupted" : undefined
      try {
        let effectiveKind = kind
        let doneProbeMsgs: SessionMessage[] | undefined
        // 修复⑧防早交：SSE 完成/失败/中止事件可能早于 idle 落库或落在别回合——先核实本回合窗口确已终结。
        if (effectiveKind === "done") {
          try {
            const probeMsgs = await fetchSessionWindow(client.session, sessionId, { promptId, baseline })
            doneProbeMsgs = probeMsgs
            // probe await 后复查取消/并发完成态：已被取消则直接退出交取消方结算，不置 finished、不误跑 cleanup
            if (cancelled || finished) return
            const steerActiveNow = steerSessionActive(sessionId)
            const turn = turnStateOf(probeMsgs, promptId, baseline, { allowNextTurnDone: !steerActiveNow })
            if (!mergedFollow && turn.anchored && turn.superseded && !steerActiveNow && isUnbrokenMergeContinuation(sessionId, promptId)) {
              mergedFollow = true
            }
            if (mergedFollow) {
              const mt = mergedTurnStateOf(probeMsgs, promptId, baseline)
              if (!mt.hasIdle) {
                console.log(`[bridge] 忽略他回合完成事件（外部合并执行尚未落 idle）session=${sessionId}`)
                return
              }
            } else {
              if (turn.anchored && turn.superseded) {
                effectiveKind = "superseded"
              } else if (turn.anchored && !turn.hasIdle) {
                // 无 idle 窗口：非失败信号时，只有「已完成纯文本 + 非尾部硬失败」才按被杀实质完成；SSE failed/interrupted 信号放行进终态按信号下限结算
                const tailFailed = resolveTurnEndKind(turn) === "failed"
                if (!signalKind && (!turn.text || !turn.textCompleted || tailFailed)) {
                  console.log(`[bridge] 忽略他回合完成事件（本后台回合尚未结束）session=${sessionId}`)
                  return
                }
              }
            }
          } catch {
            /* 探测失败落到既定收尾逻辑，终态以宽限后的窗口抓取为准；两次都失败时绝不销 answered */
          }
        }
        finished = true
        if (effectiveKind !== "done") {
          const won = trackId ? inflight.settle(trackId, undefined, effectiveKind === "giveup" ? "expired" : "superseded") : true
          cleanup()
          if (!won) {
            console.log(`[bridge] 后台 ${effectiveKind} 结清权已被他方取得，不投递 session=${sessionId}`)
            return
          }
          void drainQueue(ctx.userId, sessionId)
          if (effectiveKind === "superseded") {
            if (steerSessionActive(sessionId)) {
              console.log(`[bridge] 后台回合被自 steer 并入接管（合并终稿由 steer 跟踪统一回传）session=${sessionId}`)
              return
            }
            console.log(`[bridge] 后台回合被同会话新输入接管（superseded）session=${sessionId}`)
            await safeDeliver(ctx, "⚠️ 后台任务被同会话的新输入打断，未产出结果；如需结果请重新发送")
            return
          }
          await safeDeliver(ctx, "⚠️ 后台任务 24 小时仍未完成，停止自动跟进；结果可随时用 /history 查询")
          await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: "后台任务超过 24 小时未完成，已停止自动跟进", notifiedAt: Date.now() })
          return
        }
        // kind === "done"：2 秒落库宽限内保留 bgWaits 注册（使 /stop、新消息替换能经 cancel 拿到本实例），宽限后再 cleanup
        await new Promise((r) => setTimeout(r, 2000))
        if (cancelled) {
          console.log(`[bridge] 后台完成宽限内已取消（账由取消方结清，不投递）session=${sessionId}`)
          return
        }
        let msgs = doneProbeMsgs
        try {
          msgs = await fetchSessionWindow(client.session, sessionId, { promptId, baseline })
        } catch (error) {
          console.error("[bridge] 后台完成结果二次获取失败，使用完成前探测窗口兜底:", error)
        }
        if (cancelled) return
        let text = ""
        let endKind: "ok" | "failed" | "interrupted"
        let errInfo: TurnOutcomeLike = {}
        let unreadable = false
        if (!msgs) {
          // 两次窗口抓取全失败且无探测快照：绝不销 answered 假绿，按 error 结清并提示先 /history 核实再决定是否重发
          unreadable = true
          endKind = signalKind ?? "failed"
          errInfo = { errorMessage: "引擎暂时不可达，未能读取会话终稿明细" }
        } else if (mergedFollow) {
          const mt = mergedTurnStateOf(msgs, promptId, baseline)
          text = mt.text
          endKind = resolveTurnEndKind(mt)
          if (endKind === "ok" && signalKind) endKind = signalKind
          errInfo = { ...(mt.outcome !== undefined ? { outcome: mt.outcome } : {}), ...(mt.errorMessage ? { errorMessage: mt.errorMessage } : {}), ...(mt.errorStatus !== undefined ? { errorStatus: mt.errorStatus } : {}), ...(mt.errorType ? { errorType: mt.errorType } : {}) }
          if (mt.anchorUserId) mirror.markQqPrompt(sessionId, mt.anchorUserId)
        } else {
          const t = turnStateOf(msgs, promptId, baseline, { allowNextTurnDone: !steerSessionActive(sessionId) })
          text = finalAnswerText(msgs, promptId, baseline)
          endKind = resolveTurnEndKind(t)
          // SSE failed/interrupted 信号作为结局下限：窗口未显式落 idle outcome=succeeded 时采纳信号，杜绝无 idle 行失败被当完成
          const explicitSuccess = t.hasIdle && t.outcome === "succeeded"
          if (signalKind && !explicitSuccess && endKind === "ok") endKind = signalKind
          errInfo = { ...(t.outcome !== undefined ? { outcome: t.outcome } : {}), ...(t.errorMessage ? { errorMessage: t.errorMessage } : {}), ...(t.errorStatus !== undefined ? { errorStatus: t.errorStatus } : {}), ...(t.errorType ? { errorType: t.errorType } : {}) }
        }
        const reason = endKind === "failed" ? "error" : endKind === "interrupted" ? "cancelled" : "answered"
        const won = trackId ? inflight.settle(trackId, undefined, reason) : true
        cleanup()
        if (!won) {
          console.log(`[bridge] 后台完成投递未赢得结清权（账已被他方结清），不投递 session=${sessionId}`)
          return
        }
        void drainQueue(ctx.userId, sessionId)
        let notice: string
        if (unreadable) {
          notice = "⚠️ 后台任务收尾时未能从引擎读取到结果明细（引擎暂不可达），未冒称完成。请先发送 /history 确认是否已产出结果（勿盲目重发写操作），确认未执行后再重发。"
        } else if (endKind === "failed") {
          const base = formatTurnFailureNotice(errInfo, "background")
          notice = text ? `${base}\n\n模型中断前已产出内容（可能不完整，仅供参考）：\n\n${text}` : base
        } else if (endKind === "interrupted") {
          notice = formatTurnInterruptedNotice("background")
        } else if (text) {
          notice = `📤 后台任务完成，结果如下：\n\n${text}`
        } else {
          const metrics = progressMetricsOf(msgs ?? [], promptId, baseline, progressPattern)
          notice = formatBackgroundEmptyDoneNotice({ toolCalls: metrics.toolCalls, failedTools: metrics.failedTools })
        }
        await safeDeliver(ctx, redactSecrets(notice)).catch((error) => console.error("[bridge] 后台结果投递失败（账已结清）:", error))
    if (endKind === "ok") await settleRootAfterTurnEnd(sessionId)
    else if (endKind === "failed") await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: errInfo.errorMessage || "后台回合失败", notifiedAt: Date.now() })
    else if (endKind === "interrupted") await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: "后台回合被中止（未继续推进）", notifiedAt: Date.now() })
        console.log(`[bridge] 会话 ${sessionId} 后台等待已交付 reason=${reason} outcome=${errInfo.outcome ?? "-"}`)
      } catch (error) {
        console.error("[bridge] 后台完成结果投递异常:", error)
      } finally {
        finishing = false
        rootSettlingSessions.delete(sessionId)
      }
    }

    /** 死回合处置（owner 2026-11-19「先关而后断点继续」）：abort 由调用方发出，此处结清+交代+放行队列。 */
    async function finishDead(): Promise<void> {
      if (cancelled || finished) return
      finished = true
      rootSettlingSessions.add(sessionId)
      try {
        const won = trackId ? inflight.settle(trackId, undefined, "expired") : true
        cleanup()
        if (!won) return
        void drainQueue(ctx.userId, sessionId)
        await deliverBgNotice(ctx, sessionId, formatManualInterventionNotice(resumeCount), { muteButton: true }).catch(() => {})
        console.log(`[bridge] 后台回合流活性丧失：续作${resumeCount}次仍死，expired 结清 session=${sessionId} msg=${shortId(trackId)}`)
        await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: "后台回合流活性丧失且自动续作已达上限，已停止跟进", notifiedAt: Date.now() })
      } finally {
        rootSettlingSessions.delete(sessionId)
      }
    }

    /**
     * 死回合自动续作（owner 2026-11-19 裁定：单任务续作上限 3 次）——
     * 「继续」的落地形态=同会话注入新回合重发原 prompt，模型读会话历史接着做；
     * 不是断点续跑（LLM 回合执行体已随 abort 销毁，无从续起）。
     * 本 bgWait 不换班：onAccepted 切换锚点后继续盯梢新回合，盯到完成/再死/被取代。
     * 副作用口径：模型从历史可见死前已执行的动作，自行决定去重——与人工「重发」等价。
     */
    async function resumeDead(hint = "", abortConfirmed = true): Promise<void> {
      if (cancelled || finished || resuming) return
      resuming = true
      try {
        await resumeDeadInner(hint, abortConfirmed)
      } finally {
        resuming = false
      }
    }

    async function resumeDeadInner(hint: string, abortConfirmed: boolean): Promise<void> {
      let accepted = false
      resumeCount += 1
      console.log(`[bridge] 后台死回合自动续作 #${resumeCount}/${MAX_RESUME} session=${sessionId} msg=${shortId(trackId)}`)
      // 中止口径随确认态分流（owner 2026-11-25 令）：确认成功才许说「已中止」
      const notice = abortConfirmed
        ? `🩺 检测到回合底层失去响应，我已自动中止旧回合并重发原任务（第 ${resumeCount}/${MAX_RESUME} 次续作）。你不用手动操作，完成后照常回传结果`
        : `🩺 检测到回合底层失去响应，我已请求中止旧回合（未获已停止确认，旧进程可能仍在运行）并续作（第 ${resumeCount}/${MAX_RESUME} 次）；你不用手动操作，我会继续跟踪并在完成后回传`
      await safeDeliver(ctx, notice).catch(() => {})
      if (cancelled || finished) return
      try {
        const prepared = ctx.preparedAttachments ?? await prepareQQAttachments(ctx.attachments, () =>
          getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret),
        )
        if (cancelled || finished) return
        const { text: promptBody, files } = augmentPromptWithAttachments(ctx.content, prepared)
        const quote = await quotedContextParts(ctx)
        if (cancelled || finished) return
        const promptFiles = [...files, ...quote.files]
        const promptText =
          selfQuoteNote(ctx) + (quote.text ? `${quote.text}\n\n${promptBody}` : promptBody) + qqPromptHints() + hint
        if (cancelled || finished) return
        // 不阻塞 tick：promptAndWait 异步跑，onAccepted 切换锚点后由本 bgWait 的
        // 既有 tick（完成/停滞/流活性/superseded 全判据）继续监督新回合。
        void client.promptAndWait(sessionId, promptText, {
          files: promptFiles.length ? promptFiles : undefined,
          directory: anchorDirectory,
          isSteerActive: () => steerSessionActive(sessionId),
          onAccepted: (info) => {
            accepted = true
            promptId = info.promptId
            baseline = info.baseline
            if (trackId) inflight.markResume(trackId, info.promptId, resumeCount)
            lastProgressAt = Date.now()
            // 续作是新回合（新 promptId）：原地重置回合内计数（保留 lastNoticeAt 单调，续作后不立即补发过程消息）
            beginProgressTurn(noticeClock, info.promptId, info.promptId, noticeClock.turnStartAt, Date.now(), "bg")
            baselineFingerprint = ""
            lastFingerprint = ""
            console.log(`[bridge] 续作新回合已受理 msg=${shortId(trackId)} prompt=${shortId(info.promptId)}`)
          },
          onPermission: (req) => perm.waitForDecision(ctx, req, sessionId),
          onPermissionReplied: (d) => {
            const text = d === "reject" ? "已拒绝，该操作不会执行；AI 将继续其余步骤" : `已${DECISION_LABELS[d]}，AI 将继续执行…`
            void safeDeliver(ctx, text)
          },
          // 续作路径降级：冲突即时告警保留，10 分钟零进展保险网不再叠加
          // （原 dispatch 路径的完整保险网不受影响）。
          onPermissionConflict: (decision, req) => {
            if (req && perm.wasReleasedByGate(req.id)) return // 门面已按源头/对账放开，404 属预期
            const notice = formatPermissionConflictNotice(decision)
            if (notice) void safeDeliver(ctx, notice)
          },
        }).catch((error) => {
          // /stop、替换取消或自动收尾后绝不再发「监督继续」矛盾提示；被自 steer 接管由跟踪器统一回传
          if (cancelled || finished || error instanceof SupersededError) return
          // 续作新回合已受理但自身以 failed/interrupted 落 idle 终结：交本 bgWait 的 finish 按真实结局唯一销账回传（防双发）
          if (accepted && (error instanceof TurnFailedError || error instanceof TurnInterruptedError)) {
            void finish("done", error instanceof TurnInterruptedError ? "session.execution.interrupted" : "session.execution.failed")
            return
          }
          console.error("[bridge] 续作重派失败:", error)
          void safeDeliver(ctx, redactSecrets(`⚠️ 续作重派失败：${toErrorMessage(error)}；后台监督继续，将再次尝试或按上限停止`)).catch(() => {})
        })
      } catch (error) {
        console.error("[bridge] 续作 prompt 构造失败:", error)
      }
    }

    async function tick(): Promise<void> {
      if (cancelled || finished) return
      try {
        const msgs = await fetchSessionWindow(client.session, sessionId, { promptId, baseline })
        if (cancelled || finished) return
        probeFails = 0
        unreachableAlerted = false

        const turn = turnStateOf(msgs, promptId, baseline, { allowNextTurnDone: !steerSessionActive(sessionId) })
        const now = Date.now()
        const probe = streamLivenessDetail(msgs, promptId, baseline, now, STREAM_DEAD_MS, TOOL_GRACE_MS)

        // 进展指纹来自服务端窗口 part 级状态与时间：同一消息内新增/完成工具、流式出 token 都会推进。
        // lastProgressAt 只在指纹变化时更新；发送提醒只记各自时间戳，绝不回写 lastProgressAt。
        const fp = progressFingerprintOf(msgs, promptId, baseline)
        if (baselineFingerprint === "" && fp !== "") baselineFingerprint = fp
        if (fp !== lastFingerprint) {
          lastFingerprint = fp
          lastProgressAt = now
        }
        // 钟的进展采样：首样只建基线（交接沿用的 stallBaseAt/stallCount 不会被首个 bg tick 洗掉）
        sampleProgressWindow(noticeClock, fp, now)

        const pendPerm = perm.getPending(ctx.userId)
        const permPendingHere = Boolean(pendPerm && (!pendPerm.request.sessionID || pendPerm.request.sessionID === sessionId))
        const kind = classifyBgTurn({
          turnHasIdle: turn.hasIdle,
          permPending: permPendingHere,
          formPending: formBridge.hasPending(ctx.userId),
          probeState: probe.state,
          runningTools: probe.runningTools,
        })
        if (kind !== lastNoticeKind) {
          console.log(`[bridge] 后台通知状态流转 ${lastNoticeKind || "init"}->${kind} session=${sessionId} prompt=${shortId(promptId)}`)
          lastNoticeKind = kind
        }
        // 过程通知的等待判据按会话过滤（同会话所有绑定用户的审批/表单槽 + question 由 classifyBgTurn 的 kind 已覆盖），不改动判死用的 kind
        const runningDetailsForNotice = collectRunningToolDetails(msgs, promptId, baseline)
        const noticeWaitUser = runningDetailsForNotice.some((d) => d.tool === "question") || usersOfSession(sessionId).some((uid) => {
          const p = perm.getPending(uid)
          if (p && (!p.request.sessionID || p.request.sessionID === sessionId)) return true
          const f = formBridge.getPending(uid)
          const fsid = f ? (f as { form?: { sessionID?: string } }).form?.sessionID : undefined
          return Boolean(f && (!fsid || fsid === sessionId))
        })
        setProgressWaiting(noticeClock, noticeWaitUser, now)

        // 判死与自动续作：先于过程通知执行；权限/表单挂起期间不判死（权限 TTL 30min 大于流死阈 15min，不抢用户审批）。
        const startDead =
          kind === "active" &&
          shouldTreatAsStartDead({ probeState: probe.state, anchored: turn.anchored, idleMs: now - lastProgressAt, deadMs: STREAM_DEAD_MS })
        if (kind === "dead" || startDead) {
          if (resuming || cancelled || finished) return
          const liveLabel = startDead ? "none-start" : probe.state
          const abortConfirmed = await client.session.abort({ path: { id: sessionId } }).then(() => true).catch(() => false)
          if (cancelled || finished) return
          console.log(`[bridge] 判死处置 session=${sessionId} live=${liveLabel} abortConfirmed=${abortConfirmed} resumeCount=${resumeCount}`)
          if (resumeDecision(resumeCount, MAX_RESUME) === "resume") {
            await resumeDead(liveLabel === "dead-tool" ? deadToolResumeHint(probe.runningTools, abortConfirmed) : "", abortConfirmed)
          } else {
            await finishDead()
          }
          return
        }

        // 过程通知：原版双轨（15min 心跳 + 无工具零进展 30min 提示最多 3 次），正在跑工具永不发停滞提示；
        // 全四字固定标签模板，引导说明仅首次附一次并落盘。
    if (rootTaskStore.hasOpen(sessionId)) {
      rootFetchAt.set(sessionId, now)
      await applyRootAssessment(sessionId, msgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0], now, { deferDone: true })
    }
  if (!finished && !cancelled && kind !== "done" && !noticeWaitUser && !(turn.superseded && !steerSessionActive(sessionId))) {
          const profile = notifyPrefs.profileOf(ctx.userId)
          const decision = profile === "quiet" || routineNoticeSuppressed(profile, quietHoursSpec, now)
            ? "none"
            : decideRoutineNotice({
                nowMs: now,
                lastProgressNoticeAt: noticeClock.lastNoticeAt,
                stallBaseAt: noticeClock.stallBaseAt,
                stallCount: noticeClock.stallCount,
                hasRunningTool: runningDetailsForNotice.length > 0,
                heartbeatMs: BG_HEARTBEAT_MS,
                stallFirstMs: STALL_FIRST_NUDGE_MS,
                stallIntervalMs: STALL_NUDGE_INTERVAL_MS,
                maxStalls: STALL_NUDGE_MAX,
              })
          if (decision !== "none") {
            // 参数在 tryBegin 之前备好：tryBegin 只置 inFlight/lastAttemptAt 不动这些字段；tryBegin 后下一行立即进 try
            const runningDetails = runningDetailsForNotice
            const metrics = progressMetricsOf(msgs, promptId, baseline, progressPattern)
            const box = { guide: false, sent: false, gen: noticeClock.gen, aborted: false }
            if (tryBeginProgressNotice(noticeClock, now, BG_HEARTBEAT_MS, PROGRESS_RETRY_MS)) {
              try {
                box.guide = beginGuideIfNeeded(ctx.userId)
                const plan = planUnifiedProgressNotice({
                  noticeKind: decision,
                  nowMs: now,
                  execStartAt: noticeClock.turnStartAt,
                  lastProgressAt: noticeClock.lastProgressAt,
                  runningDetails,
                  actionFallback: describeLastAction(msgs, promptId, baseline, now),
                  toolCalls: metrics.toolCalls,
                  prevToolCalls: noticeClock.prevToolCalls,
                  failedTools: metrics.failedTools,
                  ...(metrics.ratioText ? { ratioText: metrics.ratioText } : {}),
                  stallSeq: noticeClock.stallCount + 1,
                  stallMax: STALL_NUDGE_MAX,
                  showGuide: box.guide,
                })
                const rtBg = rootTaskStore.getOpen(sessionId)
            const bgRootTail = rtBg ? `\n原始任务累计：${formatDurationCn(Math.max(0, now - rtBg.originAt))}（${rootPhaseLabel(rtBg.phase)}，自 ${fmtClockHm(rtBg.originAt)} 发起持续计时）` : ""
            const noticeText = formatLongTaskProgressNotice(plan.params) + bgRootTail + (plan.guideLine ? `\n${plan.guideLine}` : "")
                console.log(`[bridge] 后台过程简报 kind=${decision} session=${sessionId} stallCount=${noticeClock.stallCount} tools=${probe.runningTools.join(",")} toolsCount=${metrics.toolCalls} guide=${plan.includedGuide}`)
                box.sent = await deliverBgNotice(ctx, sessionId, noticeText, {
                  muteButton: true,
                  shouldCancel: () => cancelled || finished || noticeClock.gen !== box.gen,
                })
              } finally {
                guideInFlight.delete(ctx.userId)
                box.aborted = cancelled || finished || noticeClock.gen !== box.gen
                finishProgressNotice(noticeClock, decision, metrics.toolCalls, box.sent, Date.now(), box.gen, box.aborted)
                if (box.guide && box.sent) noticeOnboarding.markGuideShown(ctx.userId)
              }
            }
          }
        }

        // D5：非 bot 自 steer 的外部并入（桌面 TUI steer 等）若在 durable.seq 连续、无新 execution.started
        // 前提下切开本窗口 = 同一执行合并续跑，不误判「被新输入打断未产出」，转入跟随合并终稿。
        if (turn.superseded && !mergedFollow && !steerSessionActive(sessionId) && isUnbrokenMergeContinuation(sessionId, promptId)) {
          mergedFollow = true
          console.log(`[bridge] 后台回合外部并入属同一执行续跑，转为跟随合并终稿 session=${sessionId} prompt=${shortId(promptId)}`)
        }
        if (mergedFollow) {
          const mt = mergedTurnStateOf(msgs, promptId, baseline)
          if (mt.hasIdle) {
            if (mt.anchorUserId) mirror.markQqPrompt(sessionId, mt.anchorUserId)
            await finish("done")
          }
        } else if (turn.superseded) {
          // DEF-qqbot-20261107-P2：死回合立即按被打断终态结算（交付+销账在 finish）
          await finish("superseded")
        } else if (
          turn.hasIdle ||
          (!steerSessionActive(sessionId) && missingIdleDone(turn, lastProgressAt, now, MISSING_IDLE_GRACE_MS, probe.runningTools.length > 0))
        ) {
          // 2026-11-10 僵尸事故根修：被杀回合无 idle（重复派发→接管打断链），
          // 有正文+超宽限即实质已完，按完成投递，杜绝假心跳僵尸。
          await finish("done")
        }
      } catch (error) {
        probeFails += 1
        console.error(`[bridge] 后台等待轮询失败(第${probeFails}次):`, error)
        // 挂死分级处置（2026-11-10 方案 A 配套）：OpenCode 服务不可达时一次性明示，
        // 用户知晓「状态未知」而非误以为任务在进行；恢复后自动续跳并重置计数。
        if (probeFails >= 5 && !unreachableAlerted) {
          unreachableAlerted = true
          void safeDeliver(
            ctx,
            "⚠️ OpenCode 服务连续不可达：后台任务状态未知（可能仍在执行）。服务恢复后自动继续跟踪；也可用 /history 查看会话进展。",
          ).catch(() => {})
        }
      }
    }

    const unsub = eventStream.subscribe(sessionId, (ev) => {
      if (
        ev.type === "session.idle" ||
        ev.type === "session.execution.succeeded" ||
        ev.type === "session.execution.failed" ||
        ev.type === "session.execution.interrupted"
      ) {
        void finish("done", ev.type)
      }
    })
    const pollTimer = setInterval(() => tick().catch(() => {}), BG_POLL_MS)
    const giveupTimer = setTimeout(() => void finish("giveup"), BG_WAIT_MAX_MS)
    selfHandle.cancel = cancelBgWait
    bgWaits.set(sessionId, selfHandle)
    if (trackId) inflight.markStage(trackId, "background", { sessionId })
    console.log(`[bridge] 会话 ${sessionId} 转入后台等待（最长 ${BG_WAIT_MAX_MS / 3_600_000} 小时）`)
    // 挂接即核一次终态（finish 自带窗口终态核验，未终结窗口直接早退不触碰简报/心跳状态）：
    // 重启对账重挂已终结（尤其已失败/中止）的回合秒级按真实结局结清，不必等满 60s 首轮轮询
    void finish("done")
  }

  const watchApi: WatchApi = {
    start(userId, sessionID, ctx) {
      const prev = activeWatches.get(userId)
      if (prev && prev !== sessionID) unsubscribeSession(prev, userId)
      activeWatches.set(userId, sessionID)
      lastCtx.set(userId, ctx)
      subscribeSession(sessionID, userId)
      saveWatchedMap(activeWatches, storageAppId ? roleFile("watch.json") : undefined) // R2-P1-3：落盘，重启恢复
      return [
        `👁 已开启观察：${sessionID}`,
        "该会话的工具调用/执行完成会实时推送摘要，/status watch off 停止。",
        "（≥2 秒节流合并；QQ 主动消息有日配额，被动窗口内不受限）",
      ].join("\n")
    },
    stop(userId) {
      const sid = activeWatches.get(userId)
      if (!sid) return "当前没有开启观察"
      activeWatches.delete(userId)
      unsubscribeSession(sid, userId)
      saveWatchedMap(activeWatches, storageAppId ? roleFile("watch.json") : undefined) // R2-P1-3：落盘，重启不复活
      return `已停止观察：${sid}`
    },
    status(userId) {
      const sid = activeWatches.get(userId)
      return sid ? `👁 观察中：${sid}` : "未开启观察"
    },
  }

  // O7c：投递域门面（统一投递/降级/配额/节流队列/被动回复全在 core/delivery.ts）
  const { enqueuePush, safeDeliver, sendReply, deliver, consumePartialFailure } = createDelivery(
    config,
    lastCtx,
    isBoundSession,
    storageAppId ? roleFile("quota.json") : undefined,
  )
  // DEF-1 修复（2026-11-04，UAT 实证）：通知类发送永不阻断主流程——受理回执/
  // K2 拦截/排队提示/问候等裸 sendReply 一旦被平台拒（40034024/超时）会直接
  // 中断 handleMessage（实证：回执失败 → 回合未派发给 AI 即结算，用户消息被吞）。
  // 统一走 notifyUser 兜底：发送失败仅告警，主流程继续。
  const notifyUser = async (ctx: MessageContext, text: string): Promise<void> => {
    // 出站推送门同口径（owner 2026-11-14）：锚定≠当前绑定不推（排队回执/ drain 通知等）
    if (ctx.anchorSessionId && !isBoundSession(ctx.userId, ctx.anchorSessionId)) {
      console.log(`[push-gate] 通知拦截：绑定已切走 anchor=${ctx.anchorSessionId.slice(0, 12)}… chars=${text.length}`)
      return
    }
    try {
      await sendReply(ctx, text)
    } catch (error) {
      console.warn("[bridge] 通知发送失败（不阻断主流程）:", toErrorMessage(error))
    }
  }

  const mirrorQuoteCache = new WeakMap<MessageContext, { embedded: string | null; quoted: string | null }>()
  /** 被引用的是机器人自己发的消息时附一行消息 id——撤回工具 qq_recall_message（注册 namespace=qq, name=recall_message, codemode:false）的入参。 */
 function selfQuoteNote(ctx: MessageContext): string {
   return ctx.quotedSelfMessageId ? `[message_id: ${ctx.quotedSelfMessageId}]\n` : ""
 }

 function quoteContextOf(ctx: MessageContext): { embedded: string | null; quoted: string | null } {
    const cached = mirrorQuoteCache.get(ctx)
    if (cached) return cached
    const embedded = extractEmbeddedQuote(ctx.rawEvent)
    const quoted = embedded ?? (ctx.referencedMsgId ? resolveQuote(scopeKeyOf(ctx), ctx.referencedMsgId) : null)
    const result = { embedded, quoted }
    mirrorQuoteCache.set(ctx, result)
    return result
  }

  /** 引用上下文的 prompt 片段：被引消息的附件与本条消息的附件同一通道（下载失败留备注，不中断回合）。 */
  async function quotedContextParts(ctx: MessageContext): Promise<{ text: string; files: ReturnType<typeof augmentPromptWithAttachments>["files"] }> {
    if (!ctx.quoteText && !ctx.quoteAttachments?.length) return { text: "", files: [] }
    const prepared = ctx.quoteAttachments?.length
      ? await prepareQQAttachments(ctx.quoteAttachments, () => getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret))
      : { files: [], notes: [] }
    return buildQuotedContext(ctx.quoteText, ctx.quoteAttachments?.length ?? 0, prepared)
  }

  function mirrorAnchorDecision(ctx: MessageContext, currentSessionId: string | null): MirrorAnchorGateDecision {
    const { quoted } = quoteContextOf(ctx)
    const key = ctx.referencedMsgId ?? ""
    const anchor = mirrorAnchors.resolve(ctx.userId, ctx.referencedMsgId)
    const decision = decideMirrorAnchorGate({ anchor, quoteText: quoted, currentSessionId })
    // 观测面：只记键类别与尾号（不落完整 ref_idx/正文），一眼区分是键类型未识别还是真无锚点
    if (key || decision.kind !== "pass") {
      const refKind = key.startsWith("REFIDX_") ? "refidx" : key ? "msgid" : "none"
      const keyTail = key ? `…${key.slice(-6)}` : "-"
      console.log(`[anchor-gate] probe refKind=${refKind} key=${keyTail} found=${anchor ? 1 : 0} decision=${decision.kind}`)
    }
    return decision
  }

  function anchorRejectText(
    decision: Extract<MirrorAnchorGateDecision, { kind: "conflict" | "unknown" }>,
    currentSessionId: string | null,
    userId: string,
  ): string {
    if (decision.kind === "unknown") {
      return "⚠️ 无法确认这条引用的摘要锚点（引用索引未命中或已过期），本次未发送，你的当前会话绑定未改动。请去掉引用后直接发送，或粘贴要点重发。"
    }
    const source = `${clipDigestTitle(redactSecrets(decision.anchor.title))}（${digestSessionLabel(decision.anchor.sessionId)}）`
    const current = sessions.getSession(userId)
    const currentLabel = currentSessionId
      ? `${clipDigestTitle(redactSecrets(current?.title ?? ""))}（${digestSessionLabel(currentSessionId)}）`
      : "无绑定会话"
    return `⚠️ 这条回复引用的是 ${source} 的摘要，当前绑定为 ${currentLabel}。\n为避免误操作，本次未发送。请用 /sessions 切回该会话后重发；或去掉引用，明确发送到当前会话。`
  }

  async function rejectMirrorAnchor(
    ctx: MessageContext,
    decision: Extract<MirrorAnchorGateDecision, { kind: "conflict" | "unknown" }>,
    currentSessionId: string | null,
  ): Promise<void> {
    const anchor = decision.kind === "conflict" ? decision.anchor.sessionId : "unknown"
    console.log(
      `[anchor-gate] result=${decision.kind} user=${ctx.userId.slice(0, 8)}… anchor=${anchor === "unknown" ? anchor : digestSessionLabel(anchor)} current=${currentSessionId ? digestSessionLabel(currentSessionId) : "∅"}`,
    )
    // 拒绝回执属于控制面：不得携带旧摘要锚，否则会被 notifyUser 的 push gate 自己拦掉。
    await notifyUser(
      { ...ctx, anchorSessionId: undefined },
      anchorRejectText(decision, currentSessionId, ctx.userId),
    )
  }

  // O7b：审批域门面（挂起槽/等待/裁决/跨重启恢复全在 core/permission.ts）
  // ★ 结合部契约（2026-11-17 固化）：onPermission（回合内即时推送，SSE permission.asked）
  // 与常驻交互监听（桌面端源审批 pushExternal）是同一挂起槽的两个入口——裁决/TTL/
  // 清槽必须两入口等价；clearIfResolved 保证桌面先决时 QQ 卡自动关闭（不双发）。
  // 多角色：本 gate 绑本角色 storageAppId（pending 落 roles/<appId>/），
  // 跨角色审批隔离=文件级+槽位 userId 级双保险，改造时不得合并。

  // ===== goal 状态机（2026-11-23 下批批）=====
  // goalStates：会话 -> 最近已知 goal 状态（transition 检测用，5min 轮询 + 主动通知）。
  // goalKickoffs：会话 -> 设定时的目标原文（kickoff 轮归属的 bot 侧标记——引擎不给
  // kickoff user 消息打标，11-23 探测实证；用「边界 user 文本==目标原文」近似识别）。
  const goalStates = new Map<string, { state: string; at: number; notified: boolean }>()
  const goalKickoffs = new Map<string, { text: string; at: number }>()
  const GOAL_WATCH_INTERVAL_MS = 5 * 60_000
  const GOAL_NOTIFY_DEDUP_MS = 30 * 60_000
  let lastGoalWatchAt = 0

  /** goal 状态轮询：每 5min 对绑定会话查一次 /goal 状态，paused/done 转变即时推 QQ
   *  （下批批 owner 2026-11-23：状态变化不再静默）。失败静默，下轮再探。 */
  async function goalWatchTick(): Promise<void> {
    if (Date.now() - lastGoalWatchAt < GOAL_WATCH_INTERVAL_MS) return
    lastGoalWatchAt = Date.now()
    for (const s of sessions.all()) {
      const prev = goalStates.get(s.sessionId)
      // 只盯「曾见过 active」的会话——从未设过 goal 的会话每 5min 白查一次无意义
      if (!prev) continue
      try {
        let raw: string | null = null
        try {
          const res = await client.session.command({ path: { id: s.sessionId }, body: { name: "goal", text: "" } })
          raw = JSON.stringify(res)
        } catch (error) {
          raw = (error as { body?: string }).body ?? null
        }
        const parsed = raw ? parseGoalState(raw) : null
        if (!parsed) continue
        const transitionToTerminal = (parsed.state === "paused" || parsed.state === "done")
          && prev.state === "active"
          && (!prev.notified || Date.now() - prev.at > GOAL_NOTIFY_DEDUP_MS)
        if (parsed.state === "active") {
          goalStates.set(s.sessionId, { state: "active", at: Date.now(), notified: false })
        } else if (transitionToTerminal) {
          goalStates.set(s.sessionId, { state: parsed.state, at: Date.now(), notified: true })
          const head = parsed.state === "done" ? "✅ 目标已达成" : "🎯 目标已暂停"
          void safeDeliver(ctxForUser(s.userId), `${head}（${s.sessionId}）\n${parsed.message.slice(0, 400)}\n——发 /goal 看详情；resume 继续 / clear 放弃`).catch(() => {})
          console.log(`[goal-watch] 状态转变通知 user=${s.userId.slice(0, 8)}… state=${parsed.state}`)
        }
      } catch {
        /* 单会话探测失败不阻断整轮 */
      }
    }
  }

  const perm = createPermissionGate({
    client,
    sendReply,
    safeDeliver,
    // DEF-qqbot-20261112-1：裁决/超时拒答 reply 的 x-opencode-directory 来源
    //（引擎待审按 location 实例分仓；映射 directory 缺省时 reply 退化为裸发=旧行为）
    directoryOf: (userId, sessionId) => {
      // 优先按请求所属会话取目录快照：延迟闸/恢复槽场景下用户可能已切到别的项目会话
      if (sessionId) {
        const exact = sessions.all().find((x) => x.userId === userId && x.sessionId === sessionId)
        if (exact?.directory) return exact.directory
      }
      return sessions.getSession(userId)?.directory
    },
    // 2026-11-05 举一反三：审批槽清空（裁决/TTL）即唤醒该用户队列——否则挂起期间
    // 入队的消息要等用户再发一条才会动（drainQueue 的 pendingPerm 守卫无人解除）。
    onDecision: (userId) => {
      // 会话隔离：审批裁决放行该用户全部有货 lane（drainQueue 自身对忙 lane 空转安全）
      for (const lk of msgQueue.laneKeysOf(userId)) void drainQueue(userId, sessionIdOfLane(lk))
    },
    // A 项：审批卡片发送（失败自动降级文字菜单，permission 域内处理）；origin 穿透到卡片正文；
    // isCancelled 穿透到发送层——token 后/QQ API 前再查，死卡不发。
    sendApprovalPrompt: (ctx, request, mainSessionId, origin, isCancelled, onSentId) =>
      sendApprovalCard(
        { appId: config.qq.appId, clientSecret: config.qq.clientSecret },
        ctx,
        request,
        mainSessionId,
        origin,
        isCancelled,
        onSentId,
      ),
    // 桌面端先审/对账清槽：单聊 2 分钟内有明确卡片 id 则撤回（成功不补消息），失败补发原回执
    recallPrompt: (ctx, messageId) =>
      tryRecallSentMessage(ctx, messageId, () => getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret)),
    // 多角色：审批态按角色分文件（缺省 legacy 全局）
    persistFile: storageAppId ? roleFile("pending-permissions.json") : undefined,
  })

  // O7d：摘要镜像域门面（订阅/回合标记/延迟解锁/摘要投递全在 core/mirror.ts）
  const mirror = createMirror({
    sessions,
    eventStream,
    client,
    lastCtx,
    safeDeliver,
    bgWaits,
    busyUsers,
    // 多角色：镜像开关按角色分文件（缺省 legacy 全局）
    settingsFile: storageAppId ? roleFile("settings.json") : undefined,
    // 外部回合（后台通知、桌面端发起）在途登记：restart/stop 的空闲判据读它（路径由登记处给出，多角色按角色分文件）
    externalTurnLog: externalTurns,
    // steer 合并回合在途时镜像不解锁、不登记外部回合、不抢发摘要（终稿由 steer 跟踪统一回传）
    steerActiveOf: (sid: string) => steerSessionActive(sid),
    // 外部回合结束：该会话上还没点的待选消息按排队放行并排水（与 QQ 回合结束时同一套处置）
    onExternalTurnEnd: (sid) => {
      const watchers = new Set([...usersOfSession(sid), ...(laneWatchers.get(sid) ?? [])])
      laneWatchers.delete(sid)
      for (const uid of watchers) {
        const lk = laneOf(uid, sid)
        void releaseHeldAsQueued(lk).then(() => drainQueue(uid, sid))
      }
      // 无其他车道接管（非 steer/前台/bgWait/rootSettling）的外部回合结束立即结算 Root（已交付当场结清，不等 24s 轮询）；
      // steer 等专用车道仍在飞的由其自身结束钩子结算（settleRootAfterTurnEnd 内已有结算入口），此处不抢窗口读取。
      if (rootGapLaneFree(sid)) void settleRootAfterTurnEnd(sid)
    },
    // 外部摘要已真实送达用户时若处真缝隙再复核一次 Root：满足完成条件即刻结清，杜绝「先收终报、再收仍在执行简报」
    onDigestMirrored: (sid) => {
      if (rootGapLaneFree(sid) && rootTaskStore.hasOpen(sid)) void settleRootAfterTurnEnd(sid)
    },
    anchorStore: mirrorAnchors,
    // A 方案（owner 2026-11-23）：桌面端回合的摘要同样过 cron 钩——注册提醒+剥净标记
    onDigest: (userId, digest) => {
      const hit = parseCronReminder(digest, Date.now())
      if (!hit) return digest
      registerCron(userId, hit)
      return hit.cleanedText // 剥净为空 → 镜像侧跳过投递（注册即全部语义）
    },
    // kickoff 归属 bot 侧标记（2026-11-23）：引擎不给 kickoff user 消息打 goal 标——
    // 用「边界 user 文本==设定时目标原文」近似识别第三桶；30min TTL 自动过期。
    goalObjectiveOf: (sessionID) => {
      const k = goalKickoffs.get(sessionID)
      if (!k) return undefined
      if (Date.now() - k.at > 30 * 60_000) {
        goalKickoffs.delete(sessionID)
        return undefined
      }
      return k.text
    },
  })

  // Y-1 cron 提醒调度器（2026-11-23；2026-12-20 起落盘）：在册提醒写 cron-reminders.json，
  // 重启后重新上弦——过点未超宽限的补投，超宽限的丢弃并留日志。投递链与 QQ 侧回复同一条。
  const deliverReminder = (uid: string, t: string): void => {
    void safeDeliver(ctxForUser(uid), t).catch(() => {})
  }
  const cronScheduler = new ReminderScheduler(10, {
    storeFile: storageFile("cron-reminders.json", storageAppId),
    deliver: deliverReminder,
  })

  /** 双端共用的 cron 注册（QQ 侧与镜像侧同一调度器/上限/投递链）。 */
  function registerCron(userId: string, hit: { atMs: number; reminderText: string }): boolean {
    return cronScheduler.schedule(userId, hit.atMs, hit.reminderText, deliverReminder)
  }

  // openqq notify 外部入队通道（feature：headless 定时任务结果推送，2026-11-05 外部提案 Part1）：
  // cron/CI 任意进程经 `openqq notify` 写 ~/.openqq/outbox.json（只入队），bot 进程消费投递。
  // delivery 全量复用（配额/降级/分条/24h 同文去重）；TTL 过期丢弃；失败退避重试到上限。
  createNotifySink({
    config,
    deliver: (ctx, text) => deliver(ctx, text),
    ...(process.env.QQ_OUTBOX_FILE ? { filePath: process.env.QQ_OUTBOX_FILE } : {}),
    // 多角色（2026-11-18 补漏）：outbox 按角色分文件——此前 multibot 改造漏了 notify 通道，
    // 两角色 sink 共享 legacy 全局 outbox.json 会互相代发/抢发。
    ...(storageAppId && !process.env.QQ_OUTBOX_FILE ? { filePath: roleFile("outbox.json") } : {}),
  })

  // L 项（2026-10-30）：表单桥（选择弹窗 A/B/C/D 的 QQ 同步与作答回传）。
  // 与审批共用"每用户单一交互槽"心智：表单挂起时优先消费用户回复。
  // 按钮卡片（弹窗验证前置）：选项直点直交，失败自动降级文字编号作答。
  const formBridge = createFormBridge({
    client,
    sendReply,
    safeDeliver,
    // 多角色：表单日志按角色分文件（缺省 legacy 全局）
    journalPath: storageAppId ? roleFile("forms.json") : undefined,
    // 推送门：绑定切走后不推表单卡与表单提示（sendReply/sendFormCard 均不经 delivery.deliver 的 pushGate，需显式守卫）
    canDeliver: (userId, sessionId) => isBoundSession(userId, sessionId),
    // 第四参 text：多题逐题发卡时是该题文案；缺省按单字段表单渲染
    sendFormCard: async (ctx, form, keyboard, text) => {
      try {
        if (!isBoundSession(ctx.userId, form.sessionID)) {
          console.log(`[push-gate] 表单按钮卡拦截（绑定已切走）user=${ctx.userId.slice(0, 8)}… sid=${shortId(form.sessionID)}`)
          return false
        }
        const token = await getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret)
        const body = text ?? renderFormPrompt(form)
        if (ctx.type === "group" && ctx.groupId) {
          await getTransport().sendGroupMessage(token, ctx.groupId, body, ctx.msgId || undefined, undefined, true, keyboard)
        } else {
          await getTransport().sendC2CMessage(token, ctx.userId, body, ctx.msgId || undefined, undefined, true, keyboard)
        }
        return true
      } catch (error) {
        console.error("[bridge] 表单卡片发送失败，降级文字:", error instanceof Error ? error.message : error)
        return false
      }
    },
  })


  // L 项：常驻交互监听——轮询全局待答权限 + 表单，反查 QQ 用户后推送。
  // 覆盖"桌面端回合发起的交互"（昨晚事故盲区）：bot 空闲时也能把弹窗送到 QQ。
  const INTERACTION_WATCH_MS = (() => {
    const n = Number(process.env.QQ_INTERACTION_WATCH_SECONDS ?? "12")
    return Number.isFinite(n) && n >= 0 ? Math.floor(n * 1000) : 12_000
  })()

  // DEF-qqbot-20261123-1 R2：失效映射驱逐——轮询 400/404 累计 3 次判死驱逐并落盘；
  // 5xx/网络错误不驱逐（引擎重启窗口的合法映射靠这条不误伤）；任一成功即清零计数。
  const pollFails = new Map<string, number>()
  const httpStatusOf = (error: unknown): number | undefined => {
    const m = error instanceof Error ? error.message : String(error)
    const hit = /API\s+(\d{3})/.exec(m)
    return hit ? Number(hit[1]) : undefined
  }
  const notePollResult = (userId: string, sessionId: string, ok: boolean, status?: number): void => {
    const key = `${userId}|${sessionId}`
    if (ok) {
      pollFails.delete(key)
      return
    }
    if (status !== 400 && status !== 404) return
    const n = (pollFails.get(key) ?? 0) + 1
    pollFails.set(key, n)
    if (n >= 3) {
      pollFails.delete(key)
      sessions.evict(userId)
    }
  }

  function usersOfSession(sessionID: string): string[] {
    return sessions
      .all()
      .filter((e) => e.sessionId === sessionID)
      .map((e) => e.userId)
  }

  function ctxForUser(userId: string): MessageContext {
    return (
      lastCtx.get(userId) ?? { type: "c2c", userId, msgId: "", content: "", timestamp: String(Date.now()) }
    )
  }

  // ===== 三车道过程通知统一调度：QQ 前台 / 并入 / 外部（后台由 bgWait 轮询驱动同一份钟对象） =====
  // 规则与后台同源（decideRoutineNotice）。每会话同一时刻只有一个钟对象、原地迁移，lastNoticeAt/lastSampleAt 单调不减；
  // 每会话每轮至多一个目标（前台 > 并入 > 外部，后台会话一律归 bgWait）。最后一环防双发由 tryBeginProgressNotice
  // 在同步段内原子完成（检查 inFlight/等待/15 分钟间隔 → 占位 → 推进 lastNoticeAt），网络 await 后不再重读旧钟写入。
  type ProgressLaneTarget = {
    /** 被动回复锚用本条消息 id（前台/并入取本条账 id；外部为 "" 不借用无关消息） */
    msgId: string
    /** 回合身份：区分「同回合换车道」与「新回合」，只有同 turnKey 才沿用零进展段与计数 */
    turnKey: string
    lane: ProgressLane
    sessionId: string
    userId: string
    promptId: string
    baseline: number
    anchor: string
    turnStartAt: number
  }
  const PROGRESS_TICK_MS = 12_000
  const PROGRESS_RETRY_MS = 60_000 // 发送失败后的最小重试间隔（一个采样周期）：不白等 15m，也不 12s 刷屏
  const progressHandoffSessions = new Set<string>() // 「已转后台」交接提示投递中：同步阻止统一 tick 插发前台简报
  const guideInFlight = new Set<string>() // 每用户引导行在飞占位（防并发双引导；送达才落盘）

  function beginGuideIfNeeded(userId: string): boolean {
    if (noticeOnboarding.hasShownGuide(userId) || guideInFlight.has(userId)) return false
    guideInFlight.add(userId)
    return true
  }

  function progressLaneTargets(): ProgressLaneTarget[] {
    // 零 IO 快筛：内存无任何在途迹象（空闲常态）时不读台账磁盘
    if (activeFgBySession.size === 0 && steerWatches.size === 0 && externalTurns.list().length === 0) return []
    const pending = inflight.pending().filter((e) => e.state === "inflight" && e.sessionId)
    const bySid = new Map<string, ProgressLaneTarget>()
    // 1) 前台：精确的前台句柄表（handleMessage onAccepted 注册、finally 按身份摘除），与 busyUsers/队列桶零耦合
    for (const f of activeFgBySession.values()) {
      const sid = f.sessionId
      if (!f.promptId || bgWaits.has(sid) || progressHandoffSessions.has(sid)) continue
      const ownMsgId = f.msgId && !f.msgId.startsWith("redispatch-") ? f.msgId : ""
      bySid.set(sid, { turnKey: f.promptId, msgId: ownMsgId, lane: "fg", sessionId: sid, userId: f.userId, promptId: f.promptId, baseline: f.at, anchor: f.promptId, turnStartAt: f.at })
    }
    // 2) 并入回合（steer 并入外部/他端在途回合，无前台车道时）：取本批最后一条 steered 条目作窗口锚（与 steerCompletion 的 lastUser 口径一致）
    const steerBest = new Map<string, (typeof pending)[number]>()
    for (const e of pending) {
      const sid = e.sessionId!
      if (!e.promptId || e.steeredAt === undefined || bySid.has(sid) || bgWaits.has(sid) || progressHandoffSessions.has(sid)) continue
      if (!steerSessionActive(sid)) continue
      const prev = steerBest.get(sid)
      if (!prev || (e.steeredAt ?? 0) > (prev.steeredAt ?? 0)) steerBest.set(sid, e)
    }
    for (const [sid, e] of steerBest) {
      bySid.set(sid, { turnKey: `steer@${e.promptId}`, msgId: e.msgId && !String(e.msgId).startsWith("redispatch-") ? e.msgId : "", lane: "steered", sessionId: sid, userId: e.userId, promptId: e.promptId!, baseline: e.steeredAt ?? e.at, anchor: `steer@${e.promptId}`, turnStartAt: e.steeredAt ?? e.at })
    }
    // 3) 外部回合：只补尚无任何 QQ 车道接管的会话
    for (const r of externalTurns.list()) {
      const sid = r.sessionId
      if (bySid.has(sid) || bgWaits.has(sid) || progressHandoffSessions.has(sid)) continue
      const binding = sessions.all().find((s) => s.sessionId === sid)
      if (!binding) continue
      bySid.set(sid, { turnKey: `ext@${r.since}`, msgId: "", lane: "external", sessionId: sid, userId: binding.userId, promptId: "", baseline: 0, anchor: `ext@${r.since}`, turnStartAt: r.since })
    }
    return [...bySid.values()].map((t) => {
      const rt = rootTaskStore.getOpen(t.sessionId)
      if (!rt) return t
      // 原始任务未结：前台/并入/外部所有车道共用同一 turnKey（rootId）与起点 originAt，跨 synthetic/车道切换一律 reanchor 不重置
      return { ...t, turnKey: rt.rootId, turnStartAt: rt.originAt }
    })
  }

  /** 网络等待后复查：该会话的车道仍归本目标（未进后台/交接、外部登记仍在、条目仍在途且车道仍忙）。 */
  function progressTargetStillValid(t: ProgressLaneTarget): boolean {
    if (bgWaits.has(t.sessionId) || progressHandoffSessions.has(t.sessionId)) return false
    if (t.lane === "external") return externalTurns.list().some((r) => r.sessionId === t.sessionId)
    const entries = inflight.pending().filter((e) => e.sessionId === t.sessionId && e.state === "inflight" && e.promptId)
    if (!entries.some((e) => e.promptId === t.promptId)) return false
    if (t.lane === "fg") return activeFgBySession.get(t.sessionId)?.promptId === t.promptId
    return true
  }

  async function notifyProgressLane(t: ProgressLaneTarget): Promise<void> {
    // 原地钟：同一会话恒一个对象；clockStartAt 用建钟当前时刻（绝不拿过去 turnStartAt 当初值，建钟后首条须满 15m 不发立即补报）；
    // 同 turnKey（同回合换车道）reanchor 沿用计数；新 turnKey（连续新回合）beginProgressTurn 重置起点与计数但保留 lastNoticeAt。
    const rtClockInit = rootTaskStore.getOpen(t.sessionId)
    const initTurnKey = rtClockInit ? rtClockInit.rootId : t.turnKey
    const initTurnStart = rtClockInit ? rtClockInit.originAt : t.turnStartAt
    let clock = progressClocks.get(t.sessionId)
    if (!clock) {
      clock = createProgressNoticeClock(initTurnKey, t.anchor, initTurnStart, Date.now(), t.lane)
      progressClocks.set(t.sessionId, clock)
    } else if (clock.turnKey === initTurnKey) {
      reanchorProgressClock(clock, t.anchor, initTurnStart, t.lane)
    } else if (rtClockInit && (t.lane === "external" || t.lane === "steered")) {
      // 外部在途回合补登/并入同一未结 Root：只改归属标识与更早起点，保留 stallBaseAt/stallCount/lastNoticeAt 不清零
      clock.turnKey = initTurnKey
      reanchorProgressClock(clock, t.anchor, rtClockInit.originAt, t.lane)
    } else {
      beginProgressTurn(clock, initTurnKey, t.anchor, initTurnStart, Date.now(), t.lane)
    }
    // 1) 等待用户状态迁移（按会话匹配审批/表单，查同会话所有绑定用户槽）先落钟，再决定是否跳过；静音期也记账，恢复边沿不丢
    const permWaiting = usersOfSession(t.sessionId).some((uid) => {
      const p = perm.getPending(uid)
      return Boolean(p && (!p.request.sessionID || p.request.sessionID === t.sessionId))
    })
    const formWaiting = usersOfSession(t.sessionId).some((uid) => {
      const f = formBridge.getPending(uid)
      const fsid = f ? (f as { form?: { sessionID?: string } }).form?.sessionID : undefined
      return Boolean(f && (!fsid || fsid === t.sessionId))
    })
    setProgressWaiting(clock, permWaiting || formWaiting || clock.questionWaiting, Date.now())
    if (clock.waiting) return
    const profile = notifyPrefs.profileOf(t.userId)
    // quiet/免打扰只抑制例行简报发出（下方 decision 层处理），不跳过窗口采样、外部 TTL 续期与 Root 相位刷新
    //（否则静默长工具 >30m 无 SSE 时外部 TTL 过期会落入缝隙被误判无车道受阻，进而用去抖吞掉真限额失败）
    const routineQuietNow = profile === "quiet" || routineNoticeSuppressed(profile, quietHoursSpec, Date.now())
    // 推送门预检：当前绑定已不是本会话时推送门必然拦截——直接跳过，不拉窗也不发起注定失败的投递（切回自动恢复）
    if (!isBoundSession(t.userId, t.sessionId)) return
    // 2) 拉取窗口门：只按采样周期（60s）拉窗口，不随失败后的 noticeDue 退化为 12s 高频拉窗
    const preNow = Date.now()
    if (!isProgressSampleDue(clock, preNow, PROGRESS_SAMPLE_MS)) return
    if (clock.inFlight) return
    const fetched = t.promptId
      ? fetchSessionWindow(client.session, t.sessionId, { promptId: t.promptId, baseline: t.baseline })
      : fetchSessionWindow(client.session, t.sessionId)
    const msgs = await fetched.catch(() => null)
    // 除车道有效性外，复核 Map 里仍是本钟对象：被清理/替换过的迟到闭包不再写游离对象
    if (!msgs || progressClocks.get(t.sessionId) !== clock || !progressTargetStillValid(t)) return
    // Root 相位刷新与外部/并入任务收养（复用本车道已拉窗口并登记拉窗时刻供监控共享节流；deferDone 防车道在跑时误关）
    rootFetchAt.set(t.sessionId, Date.now())
    if (!rootTaskStore.hasOpen(t.sessionId) && (t.lane === "external" || t.lane === "steered")) {
      await adoptRootFromWindow(t.sessionId, t.userId, msgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0])
    }
    if (rootTaskStore.hasOpen(t.sessionId)) {
      await applyRootAssessment(t.sessionId, msgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0], Date.now(), { deferDone: true })
    }
    // 3) 窗口统一从 scope 算（不调用越界扫描的 streamLivenessDetail，不受历史 idle 或后续窗口干扰）
    const scope = progressScopeFor(msgs, t.promptId, t.baseline)
    if (scopeHasIdle(scope)) return
    const steerActive = t.promptId ? steerSessionActive(t.sessionId) : false
    if (t.promptId) {
      const ts = turnStateOf(msgs, t.promptId, t.baseline, { allowNextTurnDone: !steerActive })
      if (ts.superseded && !steerActive) return
    }
    const runningDetails = runningToolDetailsIn(scope)
    const now = Date.now()
    const qNow = runningDetails.some((d) => d.tool === "question")
    clock.questionWaiting = qNow
    setProgressWaiting(clock, permWaiting || formWaiting || qNow, now)
    if (clock.waiting) return
    const fp = progressFingerprintIn(scope)
    // 外部回合活跃续期：窗口观测到 running 工具（60 分钟豁免窗内）或指纹有进展即刷新 lastActiveAt，
    // 防「静默长工具 >30m 无 SSE」被 TTL 误过期（连带 countInflight/laneBusy 假空闲）；耗尽豁免窗的疑似卡死工具不无限续。
    if (t.lane === "external") {
      const graceMs = resolveToolGraceMs(process.env.QQ_BG_TOOL_GRACE_MS)
      const toolAliveInGrace = runningDetails.some((d) => d.startMs <= 0 || now - d.startMs <= graceMs)
      const advanced = clock.lastFingerprint !== null && fp !== clock.lastFingerprint
      if (toolAliveInGrace || advanced) externalTurns.mark(t.sessionId)
    }
    sampleProgressWindow(clock, fp, now)
    const decision = routineQuietNow ? "none" : decideRoutineNotice({
      nowMs: now,
      lastProgressNoticeAt: clock.lastNoticeAt,
      stallBaseAt: clock.stallBaseAt,
      stallCount: clock.stallCount,
      hasRunningTool: runningDetails.length > 0,
      heartbeatMs: BG_HEARTBEAT_MS,
      stallFirstMs: STALL_FIRST_NUDGE_MS,
      stallIntervalMs: STALL_NUDGE_INTERVAL_MS,
      maxStalls: STALL_NUDGE_MAX,
    })
    if (decision === "none") return
    const commitNow = Date.now()
    const metrics = progressMetricsIn(scope, progressPattern)
    const box = { guide: false, sent: false, gen: clock.gen, turnKey: clock.turnKey, aborted: false }
    const shouldStop = () => !progressTargetStillValid(t) || progressClocks.get(t.sessionId) !== clock || clock.gen !== box.gen || clock.turnKey !== box.turnKey
    if (tryBeginProgressNotice(clock, commitNow, BG_HEARTBEAT_MS, PROGRESS_RETRY_MS)) {
      try {
        box.guide = beginGuideIfNeeded(t.userId)
        const plan = planUnifiedProgressNotice({
          lane: clock.lane,
          noticeKind: decision,
          nowMs: commitNow,
          execStartAt: clock.turnStartAt,
          lastProgressAt: clock.lastProgressAt,
          runningDetails,
          actionFallback: lastActionIn(scope, commitNow),
          toolCalls: metrics.toolCalls,
          prevToolCalls: clock.prevToolCalls,
          failedTools: metrics.failedTools,
          ...(metrics.ratioText ? { ratioText: metrics.ratioText } : {}),
          stallSeq: clock.stallCount + 1,
          stallMax: STALL_NUDGE_MAX,
          showGuide: box.guide,
        })
        const rtU = rootTaskStore.getOpen(t.sessionId)
        const rootTail = rtU ? `\n原始任务累计：${formatDurationCn(Math.max(0, commitNow - rtU.originAt))}（${rootPhaseLabel(rtU.phase)}，自 ${fmtClockHm(rtU.originAt)} 发起持续计时）` : ""
        const text = formatLongTaskProgressNotice(plan.params) + rootTail + (plan.guideLine ? `\n${plan.guideLine}` : "")
        console.log(
          `[bridge] 过程通知 lane=${t.lane} kind=${decision} session=${shortId(t.sessionId)} elapsedMin=${Math.round((commitNow - clock.turnStartAt) / 60_000)} running=${runningDetails.length}`,
        )
        box.sent = await deliverBgNotice({ ...ctxForUser(t.userId), msgId: t.msgId, anchorSessionId: t.sessionId }, t.sessionId, text, { muteButton: true, shouldCancel: shouldStop })
      } finally {
        guideInFlight.delete(t.userId)
        box.aborted = shouldStop()
        finishProgressNotice(clock, decision, metrics.toolCalls, box.sent, Date.now(), box.gen, box.aborted)
        if (box.guide && box.sent) noticeOnboarding.markGuideShown(t.userId)
      }
    }
  }


  // ===== 逻辑原始任务守护（挂在 12s progressNoticeTick 内）：持续计时、缝隙补位心跳、受阻即报、完成结清 =====
  let rootMonitorRunning = false

  function rootGapLaneFree(sessionId: string): boolean {
    return !rootSettlingSessions.has(sessionId) && !bgWaits.has(sessionId) && !activeFgBySession.has(sessionId) && !steerSessionActive(sessionId) && !externalTurns.list().some((r) => r.sessionId === sessionId)
  }

  function fmtClockHm(ms: number): string {
    const d = new Date(ms)
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
  }

  function formatRootLine(rt: { phase: Parameters<typeof rootPhaseLabel>[0]; phaseReason: string; originAt: number; runningBgJobLabels: string[]; runningBgJobIds?: string[] }, nowMs = Date.now()): string {
    const noJobsWaiting = rt.phase === "waiting_job" && (rt.runningBgJobIds ?? []).length === 0
    const head = noJobsWaiting ? "等待自动接续（原始任务仍在计时）" : rootPhaseLabel(rt.phase)
    const extra = rt.phase === "waiting_job" && rt.runningBgJobLabels.length > 0 ? `；在等：${redactSecrets(rt.runningBgJobLabels.slice(0, 2).join("、"))}` : ""
    const why = rt.phase === "blocked" ? `；原因：${redactSecrets(rt.phaseReason)}` : ""
    return `原始任务：${head} · 累计执行 ${formatDurationCn(Math.max(0, nowMs - rt.originAt))}（自 ${fmtClockHm(rt.originAt)} 起持续计时${extra}${why}）`
  }

  function formatLastClosedRootLine(lastRt: { originAt: number; closedAt: number; closeReason?: string }): string {
    const label = lastRt.closeReason === "cancelled" ? "已终止" : "已完成"
    return `原始任务：${label}（${fmtClockHm(lastRt.originAt)} 发起，总用时 ${formatDurationCn(Math.max(0, lastRt.closedAt - lastRt.originAt))}）`
  }

  function formatRootLineForSession(sid: string): string | undefined {
    const rt = rootTaskStore.getOpen(sid)
    if (rt) return formatRootLine(rt)
    const lastRt = rootTaskStore.lastClosed(sid)
    if (lastRt && lastRt.closeReason === "completed" && Date.now() - lastRt.closedAt < 2 * 3600_000) return formatLastClosedRootLine(lastRt)
    return undefined
  }

  /** 外部/桌面或 steer 回合无未结 Root 时收养建账：起点取当前执行链原始发起 user，绝不用 synthetic/steer 或已结清任务的老起点。 */
  async function adoptRootFromWindow(sid: string, userId: string, msgs: Parameters<typeof evaluateRootTaskWindow>[0]): Promise<void> {
    const isQ = (tx: string) => isProgressQueryText(tx)
    let originUser = findTurnOriginUser(msgs, isQ)
    if (!originUser && Date.now() - (adoptDeepAt.get(sid) ?? 0) >= 5 * 60_000) {
      // 首页 200 条全是工具段找不到起点时，限频（每会话 5 分钟最多一次）向更旧深拉最多 5 页兜底
      adoptDeepAt.set(sid, Date.now())
      const deeper = await fetchSessionHistory(client.session, sid, { maxPages: 5 }).catch(() => null)
      if (deeper && !rootTaskStore.hasOpen(sid)) originUser = findTurnOriginUser(deeper as unknown as Parameters<typeof evaluateRootTaskWindow>[0], isQ)
    }
    if (!originUser || rootTaskStore.hasOpen(sid)) return
    const nowMs = Date.now()
    if (nowMs - originUser.created > 7 * 24 * 3600_000) return
    // 防 /stop 复活与无关 synthetic 错挂老起点：任何已被结清/取消过的同 id 或最后一次结清时刻之前的 user 都不再当新起点
    for (const c of rootTaskStore.closedList()) {
      if (c.sessionId === sid && ((originUser.id && c.originMsgId && originUser.id === c.originMsgId) || (c.closeReason === "cancelled" && originUser.created >= c.originAt - 2000 && originUser.created <= c.closedAt + 2000))) return
    }
    const lastC = rootTaskStore.lastClosed(sid)
    if (lastC && originUser.created < lastC.closedAt - 5000) return
    rootTaskStore.startRoot({
      sessionId: sid,
      userId,
      originAt: originUser.created,
      originMsgId: originUser.id,
      originPrompt: originUser.text,
    })
  }

  async function applyRootAssessment(sid: string, msgs: Parameters<typeof evaluateRootTaskWindow>[0], nowMs: number, opts?: { deferDone?: boolean; fromGap?: boolean }): Promise<RootTask | undefined> {
    const fresh = rootTaskStore.getOpen(sid)
    if (!fresh) return undefined
    // 空页/异常空窗一律视为「本次观测无效」，不据此改相位、不据此 done 关闭或 blocked 误报
    if (!msgs || msgs.length === 0) return fresh
    let effAss = evaluateRootTaskWindow(msgs, fresh)
    let ignoreOff = false
    // 跨窗口未确认 job 核验：账本记着在跑、但启动 part 不在本页且全窗口未见完成/取消的 job，绝不直接当「不存在」放行 done；
    // 在「无模型轮在跑」的非 deferDone 结算点每 60s 最多做一次深窗核验（完整因果状态机回放给出真实在跑/已完成/已取消）。
    if (effAss.offWindowUnconfirmed.length > 0) {
      if (!opts?.deferDone && !effAss.turnActive && nowMs - (offWindowDeepAt.get(sid) ?? 0) >= 60_000) {
        offWindowDeepAt.set(sid, nowMs)
        const deeper = await fetchSessionHistory(client.session, sid, { maxPages: 8 }).catch(() => null)
        if (!rootTaskStore.hasOpen(sid)) return undefined
        if (opts?.fromGap && (!rootGapLaneFree(sid) || !isBoundSession(fresh.userId, sid))) return rootTaskStore.getOpen(sid)
        if (deeper && deeper.length > 0) effAss = evaluateRootTaskWindow(deeper, fresh)
      }
      if (effAss.offWindowUnconfirmed.length > 0) {
        const since = offWindowUnknownSince.get(sid) ?? nowMs
        offWindowUnknownSince.set(sid, since)
        // 极端兜底：深窗仍查不到启动与完成证据且持续超 30m（窗口也已交付 idle）才允许释放不可考记录，防永久僵尸
        ignoreOff = nowMs - since >= 30 * 60_000
      } else {
        offWindowUnknownSince.delete(sid)
      }
    } else {
      offWindowUnknownSince.delete(sid)
    }

    // 写回账本的 job 集合 = 可见在跑 + 未忽略的跨窗口未确认项（保证 deferDone 车道刷新也不会把跨窗口 job 记忆抹掉）
    const ledgerSeen = new Set<string>()
    const jobIds: string[] = []
    const jobLabels: string[] = []
    const pushLedger = (id: string, label: string) => { if (id && !ledgerSeen.has(id)) { ledgerSeen.add(id); jobIds.push(id); jobLabels.push(label) } }
    for (const j of effAss.runningBgJobs) pushLedger(j.id, j.label)
    if (!ignoreOff) for (const u of effAss.offWindowUnconfirmed) pushLedger(u.id, u.label)

    let inboxPending = 0
    // 仅在非 deferDone 且相位已具备 done 候选时查引擎 inbox：inbox 尚有未投递触发项（排队 user / 待 promote 结果）则不结清
    if (!opts?.deferDone && assessRootPhase(effAss, nowMs, { ignoreOffWindowUnconfirmed: ignoreOff }).phase === "done") {
      if (typeof client.session.inboxList === "function") {
        const inbox = await client.session.inboxList({ path: { id: sid } }).catch(() => null)
        inboxPending = inbox ? (inbox.data ?? []).length : 1 // 查询失败保守按有待投递项处理，绝不冒进结清
      }
      if (!rootTaskStore.hasOpen(sid)) return undefined
      if (opts?.fromGap && (!rootGapLaneFree(sid) || !isBoundSession(fresh.userId, sid))) return rootTaskStore.getOpen(sid)
    }
    const ph = assessRootPhase(effAss, Date.now(), { inboxPending, unattendedGap: opts?.fromGap, ignoreOffWindowUnconfirmed: ignoreOff })
    if (ph.phase === "done") {
      if (opts?.deferDone) {
        rootDoneCandidate.delete(sid)
        return rootTaskStore.updateAssessment(sid, {
          phase: "settling",
          phaseReason: "结果已交付，车道结算确认中",
          runningBgJobIds: jobIds,
          runningBgJobLabels: jobLabels,
          runningBgOldestAt: effAss.runningBgJobs[0]?.startedAt ?? 0,
          lastActivityAt: effAss.lastActivityAt,
          nowMs,
        })
      }
      if (opts?.fromGap) {
        const prev = rootDoneCandidate.get(sid)
        const confirmed = Boolean(prev && prev.tailMsgId === effAss.tailMsgId && prev.lastIdleAt === effAss.lastIdleAt && nowMs - prev.at >= 10_000 && rootGapLaneFree(sid))
        if (!confirmed) {
          rootDoneCandidate.set(sid, { at: nowMs, tailMsgId: effAss.tailMsgId, lastIdleAt: effAss.lastIdleAt })
          return rootTaskStore.updateAssessment(sid, {
            phase: "settling",
            phaseReason: "结果已交付，收尾确认中（下一拍复核）",
            runningBgJobIds: jobIds,
            runningBgJobLabels: jobLabels,
            runningBgOldestAt: effAss.runningBgJobs[0]?.startedAt ?? 0,
            lastActivityAt: effAss.lastActivityAt,
            nowMs,
          })
        }
      }
      rootDoneCandidate.delete(sid)
      rootTaskStore.closeRoot(sid, "completed", nowMs)
      return undefined
    }
    rootDoneCandidate.delete(sid)
    return rootTaskStore.updateAssessment(sid, {
      phase: ph.phase,
      phaseReason: ph.reason,
      runningBgJobIds: jobIds,
      runningBgJobLabels: jobLabels,
      runningBgOldestAt: effAss.runningBgJobs[0]?.startedAt ?? 0,
      lastActivityAt: effAss.lastActivityAt,
      nowMs,
    })
  }

  /** 回合结束同步结算 Root：正常完成无后台 job/无 inbox 待投递则结清；失败/中止则标 blocked 且记已告警时刻（不重复推送）。 */
  async function settleRootAfterTurnEnd(sid: string, outcome?: { blocked: boolean; reason: string; notifiedAt: number }): Promise<void> {
    try {
      const cur = rootTaskStore.getOpen(sid)
      if (!cur) return
      if (outcome?.blocked) {
        rootDoneCandidate.delete(sid)
        rootTaskStore.updateAssessment(sid, {
          phase: "blocked",
          phaseReason: outcome.reason,
          runningBgJobIds: cur.runningBgJobIds,
          runningBgJobLabels: cur.runningBgJobLabels,
          runningBgOldestAt: cur.runningBgOldestAt,
          lastActivityAt: Date.now(),
          nowMs: Date.now(),
        })
        rootTaskStore.markBlockNotified(sid, outcome.notifiedAt, outcome.reason)
        return
      }
      if (bgWaits.has(sid)) return // 已交接后台等待：由 bgWaits 完成时结算
      // 只拉最新一页（≤200 条），不为找远古 origin 多页深翻放大 IO
      const msgs = await fetchSessionWindow(client.session, sid).catch(() => null)
      if (!msgs || msgs.length === 0 || !rootTaskStore.hasOpen(sid)) return
      await applyRootAssessment(sid, msgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0], Date.now())
    } catch (error) {
      console.warn("[root-task] 回合末 Root 结算异常（不影响回合）:", toErrorMessage(error))
    }
  }

  async function rootTaskMonitorTick(): Promise<void> {
    if (rootMonitorRunning) return
    rootMonitorRunning = true
    try {
      // A) 未被车道收养的外部/并入目标兜底（quiet/免打扰/审批等待导致车道跳过拉窗时仍正常建账，与推送偏好解耦）
      for (const t of progressLaneTargets()) {
        const sid = t.sessionId
        if (rootTaskStore.hasOpen(sid)) continue
        if (!isBoundSession(t.userId, sid)) continue
        const nowA = Date.now()
        if (nowA - (rootFetchAt.get(sid) ?? 0) < 60_000) continue
        rootFetchAt.set(sid, nowA)
        const msgs = await fetchSessionWindow(client.session, sid).catch(() => null)
        if (msgs && msgs.length > 0 && !rootTaskStore.hasOpen(sid)) {
          await adoptRootFromWindow(sid, t.userId, msgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0])
        }
      }

      // B) 未结 Root 在真缝隙期（无任何模型轮车道与结算占用）的监督
      for (const snap of rootTaskStore.openRoots()) {
        const sid = snap.sessionId
        if (!rootGapLaneFree(sid)) continue
        if (!isBoundSession(snap.userId, sid)) continue // 绑定切走期间零拉窗零推送（切回后新指令前也会做新鲜度结算）

        const nowMs = Date.now()
        // 15s 拉窗门（叠加 12s tick 实际约 24s 拉一次，车道拉过窗时共享 rootFetchAt 不重复拉）
        if (nowMs - (rootFetchAt.get(sid) ?? 0) >= 15_000) {
          rootFetchAt.set(sid, nowMs)
          const msgs = await fetchSessionWindow(client.session, sid).catch(() => null)
          if (msgs && msgs.length > 0 && rootTaskStore.hasOpen(sid) && rootGapLaneFree(sid)) {
            await applyRootAssessment(sid, msgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0], nowMs, { fromGap: true })
          }
        }

        const rt = rootTaskStore.getOpen(sid)
        if (!rt) continue
        if (!isBoundSession(rt.userId, sid) || !rootGapLaneFree(sid)) continue

        // B1) 缝隙受阻即报（外部/后台通知触发回合失败无人值守的出口；30 分钟固定去抖，不受短暂相位翻动清零）
        if (rt.phase === "blocked" && (nowMs - (rt.lastBlockNoticeAt ?? 0) >= ROOT_TASK_BLOCK_NOTICE_MIN_GAP_MS || rt.phaseReason !== rt.lastBlockReason)) {
          const clkB = progressClocks.get(sid)
          if (clkB?.inFlight) continue
          const isQuota = /quota|rate limit|usage limit|限额|5-hour/i.test(rt.phaseReason)
          const hint = isQuota
            ? "建议：等限额窗口重置后回复「继续推进」即可接着原任务继续（原起点不变、继续累计），也可随时发「进度如何了」只读查询。"
            : "建议：回复「继续推进」让它接着干（原计时起点不变），或发 /stop 终止本任务跟踪。"
          const body = [
            `⚠️ 原始任务受阻停摆（尚未完成，已累计运行 ${formatDurationCn(Math.max(0, nowMs - rt.originAt))}）`,
            `- 发起：${fmtClockHm(rt.originAt)}「${redactSecrets(rt.originPrompt.slice(0, 40))}」`,
            `- 状态：${rootPhaseLabel(rt.phase)}`,
            `- 原因：${redactSecrets(rt.phaseReason)}`,
            `- ${hint}`,
          ].join("\n")
          rootTaskStore.markBlockNotified(sid, nowMs, rt.phaseReason)
          rootSettlingSessions.add(sid)
          try {
            const ok = await safeDeliver({ ...ctxForUser(rt.userId), msgId: "", anchorSessionId: sid }, body).catch(() => false)
            if (ok && clkB) {
              clkB.lastNoticeAt = Math.max(clkB.lastNoticeAt, Date.now())
              clkB.lastAttemptAt = Math.max(clkB.lastAttemptAt, Date.now())
            } else if (!ok) {
              rootTaskStore.markBlockNotified(sid, nowMs - ROOT_TASK_BLOCK_NOTICE_MIN_GAP_MS + 60_000, rt.phaseReason)
            }
          } finally {
            rootSettlingSessions.delete(sid)
          }
          continue
        }

        // B2) 缝隙心跳：仅 waiting_job（等后台 job 永不报停滞）与无人接管但窗口未完结的 active 观察按 15m 节拍报告累计时长。
        // settling（done 候选收尾确认期）绝不发「仍在执行」简报；rootDoneCandidate 二次独立门防未来相位名调整导致误发。
        if ((rt.phase !== "waiting_job" && rt.phase !== "active") || rootDoneCandidate.has(sid)) continue
        const profile = notifyPrefs.profileOf(rt.userId)
        if (profile === "quiet" || routineNoticeSuppressed(profile, quietHoursSpec, nowMs)) continue
        let clock = progressClocks.get(sid)
        if (clock?.inFlight || clock?.waiting) continue
        if (!clock) {
          clock = createProgressNoticeClock(rt.rootId, rt.rootId, rt.originAt, nowMs, "bg")
          progressClocks.set(sid, clock)
        } else {
          if (clock.turnKey !== rt.rootId) {
            clock.turnKey = rt.rootId
            clock.gen += 1
          }
          reanchorProgressClock(clock, rt.rootId, rt.originAt, "bg")
          clock.turnStartAt = rt.originAt
          clock.lane = "bg"
        }
        const commitNow = Date.now()
        const box = { guide: false, sent: false, gen: clock.gen, aborted: false }
        const shouldCancel = () => !rootTaskStore.hasOpen(sid) || !rootGapLaneFree(sid) || !isBoundSession(rt.userId, sid) || clock!.gen !== box.gen
        if (tryBeginProgressNotice(clock, commitNow, BG_HEARTBEAT_MS, PROGRESS_RETRY_MS)) {
          try {
            box.guide = beginGuideIfNeeded(rt.userId)
            const safeLabels = rt.runningBgJobLabels.map((s) => redactSecrets(s))
            const jobLabel = safeLabels.length > 0
              ? `等待后台任务：${safeLabels.slice(0, 2).join("、")}${rt.runningBgJobIds.length > 2 ? ` 等 ${rt.runningBgJobIds.length} 个` : ""}${rt.runningBgOldestAt > 0 ? `（最早已跑 ${Math.max(0, Math.floor((commitNow - rt.runningBgOldestAt) / 60_000))} 分钟）` : ""}`
              : rt.phase === "active" ? "窗口显示有未完结触发，持续观察模型接续（原始任务未结束）" : "等待下一步自动接续触发（原始任务未结束）"
            const plan = planUnifiedProgressNotice({
              lane: "bg",
              noticeKind: "heartbeat",
              nowMs: commitNow,
              execStartAt: rt.originAt,
              lastProgressAt: commitNow,
              runningDetails: [],
              actionFallback: null,
              toolCalls: 0,
              prevToolCalls: clock.prevToolCalls,
              failedTools: 0,
              showGuide: box.guide,
            })
            plan.params = {
              title: "任务进度",
              progress: rt.runningBgJobIds.length > 0 ? "等待后台任务中" : "原始任务跟踪中",
              elapsedMs: Math.max(0, commitNow - rt.originAt),
              itemTitle: redactSecrets(jobLabel),
              resultText: rt.runningBgJobIds.length > 0
                ? `${rt.runningBgJobIds.length} 个后台任务在跑，模型等完成通知自动继续`
                : rt.phase === "active" ? "无车道接管的未完结回合观察中，若持续无活动将自动转受阻提醒" : "模型本轮暂歇，原始任务持续计时等待接续",
              overallText: `原始任务仍在执行 · ${redactSecrets(rt.phaseReason)}（自 ${fmtClockHm(rt.originAt)} 发起持续计时）`,
            }
            const text = formatLongTaskProgressNotice(plan.params) + (plan.guideLine ? `\n${plan.guideLine}` : "")
            console.log(`[root-task] 缝隙进度简报 root=${rt.rootId} elapsedMin=${Math.round((commitNow - rt.originAt) / 60_000)} bgJobs=${rt.runningBgJobIds.length}`)
            box.sent = await deliverBgNotice({ ...ctxForUser(rt.userId), msgId: "", anchorSessionId: sid }, sid, text, {
              muteButton: true,
              shouldCancel,
            })
          } finally {
            guideInFlight.delete(rt.userId)
            box.aborted = shouldCancel()
            finishProgressNotice(clock, "heartbeat", clock.prevToolCalls, box.sent, Date.now(), box.gen, box.aborted)
            if (box.guide && box.sent) noticeOnboarding.markGuideShown(rt.userId)
          }
        }
      }
    } finally {
      rootMonitorRunning = false
    }
  }

  async function progressNoticeTick(): Promise<void> {
    const targets = progressLaneTargets()
    // 跨会话并发、同会话由钟的 inFlight 互斥：某用户分钟配额满/网关慢不造成其他会话队头阻塞
    await Promise.all(
      targets.map((t) => notifyProgressLane(t).catch((error) => console.warn("[bridge] 过程通知异常（不影响回合）:", toErrorMessage(error)))),
    )
    await rootTaskMonitorTick().catch((error) => console.warn("[root-task] 监控异常（不影响回合）:", toErrorMessage(error)))
    // 摘除已无在途回合的会话钟（不摘正在投递的钟，避免与闭包引用脱钩）
    const alive = new Set<string>(targets.map((t) => t.sessionId))
    for (const sid of bgWaits.keys()) alive.add(sid)
    for (const rt of rootTaskStore.openRoots()) alive.add(rt.sessionId)
    for (const [sid, clock] of [...progressClocks.entries()]) {
      if (!alive.has(sid) && !clock.inFlight) progressClocks.delete(sid)
    }
  }

  async function interactionTick(): Promise<void> {
    try {
      // goal 状态轮询：piggyback 同一 12s tick，内部 5min 节流
      void goalWatchTick().catch(() => {})
      // 权限轮询兜底（SSE permission.asked 即时推送为主，轮询为断线兜底，双防线）。
      // DEF-qqbot-20261112-4（抄袭桌面形态）：改按会话端点（GET /session/:id/permission，
      // 引擎按会话自身实例路由）逐绑定会话轮询——零 directory 簿记；只有绑定会话才
      // 可能映射 QQ 用户（usersOfSession），未绑定会话的待审本就不该推 QQ。
      {
        const seen = new Map<string, PermissionRequest>()
        const entries = sessions.all() // 列表与条目按同一份快照对位（轮询对账用）
        const lists = await Promise.all(
          entries.map((entry) =>
            client.permission.forSession(entry.sessionId).then(
              (res) => {
                notePollResult(entry.userId, entry.sessionId, true)
                return res
              },
              (error: unknown) => {
                notePollResult(entry.userId, entry.sessionId, false, httpStatusOf(error))
                return undefined
              },
            ),
          ),
        )
        // 轮询对账（2026-12-20）：取到的待审列表里已没有本地仍在等的请求（展示槽 / 在等裁决的机器人回合 waiter）
        // = 已在别处处理（桌面端/引擎/账号规则）或 replied 事件没送到——放开该回合并清槽。否则它的回复永远
        // 发不出去（16:13 回合实证：卡 41 分钟，靠僵尸收割才兜底）。取列表失败或形状异常的会话不对账（fail-open）。
        for (let i = 0; i < entries.length; i++) {
          const data = lists[i]?.data
          if (!Array.isArray(data)) continue
          perm.reconcile(entries[i].sessionId, new Set(data.map((req) => req.id)))
        }
        for (const res of lists) {
          for (const req of res?.data ?? []) {
            if (!seen.has(req.id)) seen.set(req.id, req)
          }
        }
        for (const req of seen.values()) {
          for (const uid of usersOfSession(req.sessionID)) {
            if (perm.hasPending(uid)) continue // 单一槽：在挂起（含同 id）即跳过
            // 出站推送门：绑定已切走的用户不推审批卡（owner 2026-11-14；历史/桌面端可裁决）
            if (!isBoundSession(uid, req.sessionID)) {
              console.log(`[push-gate] 审批卡拦截（轮询兜底）：绑定已切走 uid=${uid.slice(0, 8)}… sid=${shortId(req.sessionID)}`)
              continue
            }
            // 统一发卡时序（2026-11-28 架构收口）：轮询兜底发现与 SSE asked 走同一延迟闸——
            // defer 窗内被桌面自动审批处置的请求不推卡（此前轮询直推绕过延迟闸，109ms 推卡实证，
            // 1000-1500ms 延迟带的决议会漏成死卡）；闸按 uid+requestID 去重，与 SSE 路径互不重复；
            // flushPermPush 内仍做悬置复查+回合归属标注，SSE 断线时本路径仍是兜底（REST 复查 fail-open）。
            console.log(
              `[perm-event] 轮询兜底发现待审（延迟 ${PERM_DEFER_MS}ms 判定）user=${uid.slice(0, 8)}… request=${req.id}`,
            )
            permPushGate.schedule(uid, req.id, () => void flushPermPush(uid, req))
          }
        }
      }
      // 表单轮询兜底与对账（REST 表单通道，form-bridge 承接渲染/回执/恢复续交）：
      // 按唯一 sessionId 拉取一次（同会话多绑定用户不重复打 HTTP）；拉取成功才 reconcile 对账（失败 fail-closed 保留本地槽）。
      {
        const allEntries = sessions.all()
        const bySid = new Map<string, typeof allEntries>()
        for (const e of allEntries) {
          const arr = bySid.get(e.sessionId) ?? []
          arr.push(e)
          bySid.set(e.sessionId, arr)
        }
        const sids = [...bySid.keys()]
        const lists = await Promise.all(
          sids.map((sid) => {
            const owners = bySid.get(sid)!
            return client.form.list({ sessionID: sid }).then(
              (res) => {
                if (!Array.isArray(res?.data)) {
                  for (const e of owners) notePollResult(e.userId, sid, false, undefined)
                  return { ok: false as const, forms: [] }
                }
                for (const e of owners) notePollResult(e.userId, sid, true)
                return { ok: true as const, forms: res.data }
              },
              (error: unknown) => {
                const st = httpStatusOf(error)
                for (const e of owners) notePollResult(e.userId, sid, false, st)
                return { ok: false as const, forms: [] }
              },
            )
          }),
        )
        for (let i = 0; i < sids.length; i++) {
          const sid = sids[i]!
          const r = lists[i]!
          if (r.ok) await formBridge.reconcile(sid, r.forms)
          for (const form of r.forms) {
            // 会话级列表返回 Form.Info（无 state）；带 state 时只推 pending
            const state = (form as { state?: { status?: string } }).state
            if (state && state.status !== "pending") continue
            for (const entry of bySid.get(sid)!) {
              if (!isBoundSession(entry.userId, sid)) {
                console.log(`[push-gate] 表单卡拦截（轮询兜底）：绑定已切走 uid=${entry.userId.slice(0, 8)}… sid=${shortId(sid)}`)
                continue
              }
              formBridge.pushForm(entry.userId, { ...ctxForUser(entry.userId), anchorSessionId: sid }, form)
            }
          }
        }
      }
    } catch (error) {
      console.error("[interaction-watch] 轮询失败:", error instanceof Error ? error.message : error)
    }
  }

  if (INTERACTION_WATCH_MS > 0) {
    setInterval(() => void interactionTick(), INTERACTION_WATCH_MS)
    console.log(`[interaction-watch] 常驻交互监听已启动（每 ${INTERACTION_WATCH_MS / 1000}s 轮询权限+表单）`)
  }

  // 过程通知独立固定 12 秒调度：不随权限/表单轮询开关（QQ_INTERACTION_WATCH_SECONDS）关闭而停摆；
  // 内部每会话每分钟至多一次窗口采样（sampleDue）与每回合一钟 15 分钟节流，回调返回 Promise 供测试直接 await。
  setInterval(() => progressNoticeTick().catch(() => {}), PROGRESS_TICK_MS)

  // 事件驱动权限推送（2026-11-08，DEF-qqbot-20261107-1 根因修复）。
  // 桌面端走 /api/event 的 permission.asked 即时弹窗，引擎会停在裁决前；
  // bot 原先只靠 12s 轮询，取到时请求常已被引擎自行放行。这里复用同一条 SSE：
  // 事件到达即推 QQ 卡，12s 轮询保留为断线兜底（双防线）。
  eventStream.subscribeAll((ev) => {
    if (ev.type === "permission.replied") {
      // 联动清槽（2026-11-09）：源头（桌面端/引擎/账号规则）已解决该请求 →
      // 同步撤销 QQ 挂起槽并回执，消除「桌面板了 QQ 卡悬空/TTL 误杀」的双通道孤岛。
      const d = (ev.data ?? {}) as { sessionID?: string; requestID?: string; reply?: unknown }
      if (d?.requestID) {
        // 弹卡延迟闸：asked 后 defer 窗口内被处置 → 撤定时器不推卡（与桌面静默放行一致）
        permPushGate.cancel(d.requestID)
        perm.clearIfResolved(d.sessionID, d.requestID, d.reply)
      }
      return
    }
    if (ev.type !== "permission.asked") return
    const req = ev.data as unknown as PermissionRequest | undefined
    if (!req?.id || !req.sessionID) return
    for (const uid of usersOfSession(req.sessionID)) {
      if (perm.hasPending(uid)) continue
      // 出站推送门：绑定已切走不推卡（owner 2026-11-14）——usersOfSession 按映射反查，
      // 未绑定会话自然不在列；此处防的是「映射还在但用户已切走」的残留窗口。
      if (!isBoundSession(uid, req.sessionID)) {
        console.log(`[push-gate] 审批卡拦截（SSE asked）：绑定已切走 uid=${uid.slice(0, 8)}… sid=${shortId(req.sessionID)} request=${req.id}`)
        continue
      }
      console.log(
        `[perm-event] permission.asked 即时推送（延迟 ${PERM_DEFER_MS}ms 判定）user=${uid.slice(0, 8)}… request=${req.id}`,
      )
      permPushGate.schedule(uid, req.id, () => void flushPermPush(uid, req))
    }
  })

  // 延迟闸到点：确认请求仍悬置才推卡。双保险=REST 查待审列表（防 SSE 漏事件）；
  // 查询失败按悬置处理继续推（展示面 fail-open，不吞真人裁决入口）。
  // DEF-qqbot-20261112-1：反查必须带会话自身目录——引擎待审按 location 实例分仓，
  // 裸查只命中服务端 cwd 实例，项目会话的请求永远查空 → 恒弃推（ZERO2 实证挂起 5h24m 被误弃）。
  async function flushPermPush(uid: string, req: PermissionRequest): Promise<void> {
    if (perm.wasResolvedRecently(req.id)) {
      console.log(`[perm-event] 延迟判定：请求近期已解决，弃推 user=${uid.slice(0, 8)}… request=${req.id}`)
      return
    }
    const bound = sessions.getSession(uid)
    try {
      const res = await client.permission.list({ directory: bound?.directory })
      const still = (res?.data ?? []).some((r) => r.id === req.id)
      if (!still) {
        console.log(`[perm-event] 延迟判定：请求已被处置，弃推 user=${uid.slice(0, 8)}… request=${req.id}`)
        return
      }
    } catch {
      /* 查询失败不阻断推卡 */
    }
    // DEF-qqbot-20261110-4（实战实证）：来源标注按回合归属判定——该会话正有 bot
    // 前台回合在跑（QQ 发起）时不得标「桌面端回合」（此前一律 external，回执
    // 「已由桌面端处理」与事实不符）；真·桌面回合（该会话 lane 未命中）才标 external。
    const origin: PermOrigin =
      bound?.sessionId === req.sessionID && busyUsers.has(laneOf(uid, req.sessionID)) ? "bot" : "external"
    perm.pushExternal(uid, ctxForUser(uid), req, req.sessionID, origin)
  }

  const mirrorApi: MirrorApi = mirror.api

  // Q1：队列/台账派生视图（三源 join：内存队列 + 磁盘台账 + 运行态）
  function queueViewFor(userId: string): QueueView {
    const journal = inflight.view()
    return deriveQueueView({
      entries: [...journal.inflight, ...journal.settled].filter((e) => e.userId === userId),
      jobs: msgQueue.listUser(userId),
      orphanMs: resolveOrphanMs(process.env.QQ_ORPHAN_MS),
      queueMax: QUEUE_MAX,
      runtime: {
        // 会话隔离：busyLanes 含 QQ 前台 lane 与 steer 并入未结 lane；running 按条目自身会话判定
        busyLanes: new Set([...busyUsers, ...steeredLanes(userId)]),
        draining: draining.size > 0,
        bgSessions: new Set(bgWaits.keys()),
      },
    })
  }

  // Q1：队列命令实现（2026-11-05：/queue 默认 join 台账，不再只看内存）
  const queueApi = {
    list: (userId: string): string => formatQueueReply(queueViewFor(userId), { limit: QUEUE_MAX }),
    listAll: (userId: string, page = 1): string =>
      formatQueueReply(queueViewFor(userId), { all: true, page, limit: QUEUE_MAX }),
    summary: (userId: string): string => {
      const sid = sessions.getSession(userId)?.sessionId
      const ext = externalTurns.list().filter((r) => !sid || r.sessionId === sid)
      const baseStatus = formatStatusLine(queueViewFor(userId), {
        externalActiveCount: ext.length,
        ...(ext.length > 0 ? { externalOldestSince: Math.min(...ext.map((r) => r.since)) } : {}),
      })
      const sidStatus = sessions.getSession(userId)?.sessionId ?? ""
      const rootLine = sidStatus ? formatRootLineForSession(sidStatus) : undefined
      return rootLine ? `${baseStatus}\n${rootLine}` : baseStatus
    },
    clear: (userId: string): number => {
      const jobs = [...msgQueue.listUser(userId)]
      for (const job of jobs) {
        if (job.ctx.msgId) inflight.settle(job.ctx.msgId, undefined, "cancelled")
      }
      // 忙时选择卡里等选择的消息一并清掉：它们不在内存队列里，但同样是「等着被处理」
      let heldCount = 0
      for (const choice of busyChoice.releaseUser(userId)) {
        for (const item of choice.items) {
          if (item.ctx.msgId) inflight.settle(item.ctx.msgId, undefined, "cancelled")
          heldCount++
        }
      }
      const n = msgQueue.clear(userId) + heldCount
      if (n > 0) console.log(`[queue] clear user=${userId.slice(0, 8)}… count=${n} settle=cancelled${heldCount ? `（含待选择 ${heldCount} 条）` : ""}`)
      return n
    },
    drop: (userId: string, id: number): string => {
      const job = msgQueue.find(userId, id)
      if (!job) return `队列里没有 #${id}`
      if (job.ctx.msgId) inflight.settle(job.ctx.msgId, undefined, "dropped")
      msgQueue.drop(userId, id)
      console.log(`[queue] drop user=${userId.slice(0, 8)}… qid=${id} settle=dropped`)
      return `已删除队列 #${id}（台账已结清）`
    },
  }

  // /stop：停止 + 撤销（owner 2026-12-17：QQ 机器人停止时 OpenCode 服务端与桌面端同步撤回）。
  // 清队列 → 中止绑定会话的在途回合 → 被停的是 QQ 派发且仍在途的回合时，对它暂存回滚
  //（官方 /undo 语义：会话与文件回到该回合发出前；/redo 可恢复现场，发新消息即提交）。
  // 桌面端发起的回合或空闲时只停止、不撤销。abort 之外还须复位 bot 侧悬挂的前台等待与
  // 残留台账（11-06 复现：cancel 后队列死锁 12 分钟直至重启）。
  async function stopAllForUser(userId: string): Promise<{
    cleared: number
    title: string | undefined
    /** 是否确有回合在运行（QQ 派发的在途回回合，或引擎回报 interrupted） */
    running: boolean
    /** 撤销结果；null=没有可撤销的 QQ 派发在途回回合（只停止，不动会话内容） */
    stopUndo: { ok: boolean; stillBusy: boolean; text: string } | null
    /** 任务级挂起物清理计数（2026-12-19 /stop 全量闭环）：审核挂起槽 + 表单桥挂起条目 + 序号选择槽 */
    stoppedPending: number
    /** 被停的会话是否有 QQ 侧（含 steer 并入）在途回合记录 */
    qqOwned: boolean
  }> {
    rootTaskStore.closeRootsForUser(userId, "cancelled", Date.now())
    const stopBoundSid = sessions.getSession(userId)?.sessionId
    if (stopBoundSid) rootTaskStore.closeRoot(stopBoundSid, "cancelled", Date.now())
    const cleared = queueApi.clear(userId)
    // /stop 是任务级显式终止（owner 2026-12-19「清理当前任务全部内容」）：QQ 侧挂起物随停全清——
    // 审核挂起槽（abort 已终结引擎侧权限，本地槽残留会吞后续消息）、表单桥挂起条目（同理）、
    // /sessions /models 序号选择槽（60s 内吞纯数字消息）。
    const permCleared = perm.clearUserSlot(userId)
    const formCleared = formBridge.cancelForUser(userId)
    const selectionCleared = pendingSelections.delete(userId)
    const stoppedPending = (permCleared ? 1 : 0) + (formCleared ? 1 : 0) + (selectionCleared ? 1 : 0)
    const session = sessions.getSession(userId)
    let running = false
    let ownedTurnsCount = 0
    let stopUndo: { ok: boolean; stillBusy: boolean; text: string } | null = null
    if (session) {
      const sid = session.sessionId
      const { turns, interrupted } = await abortOwnedTurns(userId, sid, "stop")
      ownedTurnsCount = turns.length
      running = turns.length > 0 || interrupted === true
      let settled = 0
      for (const e of inflight.pending()) {
        if (e.userId !== userId) continue
        inflight.settle(e.msgId, undefined, "cancelled")
        settled++
      }
      // 内存忙标志复位：清该用户全部 lane，并逐 lane 续排
      for (const k of [...busyUsers]) if (userIdOfLane(k) === userId) busyUsers.delete(k)
      for (const k of [...draining]) if (userIdOfLane(k) === userId) draining.delete(k)
      if (settled > 0) console.log(`[bridge] stopAll 结清在途账 user=${userId.slice(0, 8)}… count=${settled}`)
      // 撤销对象=该会话上最新一条独立 QQ 派发且已落 prompt 的在途回合，边界取其 promptId；
      // steer 并入条目是回合中途插话，不以其 promptId 做整回合文件回滚。
      const target = turns.find((e) => e.promptId && !e.steeredAt)
      if (target?.promptId) {
        const { outcome } = await revertTurn(userId, sid, target.promptId, "stop")
        const stillBusy = !outcome.ok && outcome.stillBusy
        console.log(
          `[bridge] stop 撤销 user=${userId.slice(0, 8)}… session=${shortId(sid)} boundary=${shortId(target.promptId)} ok=${outcome.ok} stillBusy=${stillBusy} attempts=${outcome.attempts}`,
        )
        if (!outcome.ok && !stillBusy) {
          // 非忙碌失败：清掉可能留下的半截暂存（409 路径未 stage，无需清）
          try {
            await client.session.revertDiscard({ path: { id: sid } })
          } catch {
            /* 无暂存可弃 */
          }
        }
        stopUndo = { ok: outcome.ok, stillBusy, text: target.text }
      }
      for (const lk of msgQueue.laneKeysOf(userId)) void drainQueue(userId, sessionIdOfLane(lk))
    }
    return { cleared, title: session?.title, running, stopUndo, stoppedPending, qqOwned: ownedTurnsCount > 0 }
  }

  // 台账诊断命令实现（/ledger /ledger check /ledger settle）
  const ledgerApi: LedgerApi = {
    view: async (userId: string, args: string): Promise<string> => {
      const view = queueViewFor(userId)
      const parts = args.trim().split(/\s+/).filter(Boolean)
      const sub = parts[0]?.toLowerCase() ?? ""
      if (/^\d+$/.test(sub)) {
        // DEF-qqbot-20261110-8：数字先按尾号消解（唯一命中→详情/多条→歧义），零命中才当页码
        const resolution = resolveLedgerNumericArg(sub, [...view.inflightEntries, ...view.settledRecent])
        if (resolution.kind === "detail") return formatLedgerReply(view, { detail: resolution.entry })
        if (resolution.kind === "ambiguous") return `尾号「${sub}」匹配到 ${resolution.count} 条，请给更长的尾号`
        return formatLedgerReply(view, { page: resolution.page })
      }
      if (sub === "orphan" || sub === "rejected" || sub === "inflight" || sub === "settled") {
        const page = Number(parts[1] ?? "1")
        return formatLedgerReply(view, {
          filter: sub,
          page: Number.isInteger(page) && page > 0 ? page : 1,
        })
      }
      if (sub && sub !== "all") {
        const pool = [...view.inflightEntries, ...view.settledRecent]
        const hit = pool.find((e) => e.msgId === sub || e.msgId.endsWith(sub) || shortId(e.msgId) === sub)
        if (!hit) return `台账里没有匹配「${sub}」的条目（发 /ledger 查看尾号）`
        return formatLedgerReply(view, { detail: hit })
      }
      return formatLedgerReply(view)
    },
    check: async (userId: string): Promise<string> => {
      const view = queueViewFor(userId)
      if (view.inflightEntries.length === 0) return "台账在途：0 条，无需对账"
      const lines = [`台账对账 · 在途 ${view.inflightEntries.length} 条`]
      let answered = 0
      let running = 0
      let lost = 0
      let failed = 0
      for (const e of view.inflightEntries.slice(0, 20)) {
        const label = `${shortId(e.msgId)}「${previewText(e.text, 20)}」`
        if (!e.sessionId) {
          lost++
          lines.push(` · ${label} → lost（从未进入会话；可 /ledger settle ${shortId(e.msgId)} confirm 结清）`)
          continue
        }
        try {
          const msgs = await fetchRecoveryMessages(client, e.sessionId)
          const cls = classifyInflight({ text: e.text, at: e.at }, msgs)
          if (cls.kind === "answered") {
            answered++
            lines.push(` · ${label} → answered（答案已在库里，重启会补投）`)
          } else if (cls.kind === "running") {
            running++
            lines.push(` · ${label} → running（回合在跑/未终结）`)
          } else {
            lost++
            lines.push(` · ${label} → lost（会话历史找不到；可重发或结清）`)
          }
        } catch (error) {
          failed++
          lines.push(` · ${label} → 对账失败：${toErrorMessage(error)}`)
        }
      }
      if (view.inflightEntries.length > 20) lines.push(` …其余 ${view.inflightEntries.length - 20} 条未展开`)
      lines.push(`汇总：answered ${answered} · running ${running} · lost ${lost}${failed ? ` · 失败 ${failed}` : ""}`)
      lines.push("修复：/ledger settle <尾号> confirm 人工结清；重启对账会自动补投/重挂")
      console.log(
        `[journal] check user=${userId.slice(0, 8)}… inflight=${view.inflightEntries.length} answered=${answered} running=${running} lost=${lost} failed=${failed}`,
      )
      return lines.join("\n")
    },
    settle: (userId: string, key: string, confirm: boolean): string => {
      const view = queueViewFor(userId)
      const hits = view.inflightEntries.filter(
        (e) =>
          e.msgId === key ||
          e.msgId.endsWith(key) ||
          // DEF-qqbot-20261112-6：QQ msgId 恒以 "!" 结尾，人工/Agent 抄尾号时极易
          // 丢 "!"（2026-11-12 实证：settle 三连"没有匹配"的根因）——容忍 bang 丢失
          e.msgId.endsWith(`${key}!`) ||
          shortId(e.msgId) === key,
      )
      if (hits.length === 0) return `台账在途里没有匹配「${key}」的条目`
      if (hits.length > 1) return `尾号「${key}」匹配到 ${hits.length} 条，请给更长的尾号`
      const hit = hits[0]
      if (!hit) return `台账在途里没有匹配「${key}」的条目`
      if (!confirm) {
        return `将结清：${shortId(hit.msgId)}「${previewText(hit.text, 30)}」\n确认请发 /ledger settle ${key} confirm`
      }
      const ok = inflight.settle(hit.msgId, undefined, "manual")
      const job = msgQueue.listUser(userId).find((j) => j.ctx.msgId === hit.msgId)
      if (job) msgQueue.drop(userId, job.id)
      console.log(`[journal] settle-manual user=${userId.slice(0, 8)}… msg=${shortId(hit.msgId)} ok=${ok}`)
      return ok ? `已结清：${shortId(hit.msgId)}（人工）` : "该条目已不在在途状态"
    },
  }

  // 孤儿巡检：每 60s 扫一次台账；仅对新增孤儿且距上次提醒 >10min 的用户发一条汇总。
  const ORPHAN_SCAN_MS = (() => {
    const n = Number(process.env.QQ_ORPHAN_SCAN_SECONDS ?? "60")
    return Number.isFinite(n) && n > 0 ? Math.floor(n * 1000) : 0
  })()
  const ORPHAN_NOTIFY_GAP_MS = 10 * 60_000
  const orphanNotifyState = new Map<string, OrphanNotifyState>()
  if (ORPHAN_SCAN_MS > 0) {
    setInterval(() => {
      try {
        const now = Date.now()
        const users = new Set(inflight.view().inflight.map((e) => e.userId))
        for (const uid of users) {
          const view = queueViewFor(uid)
          // design §3.4：仅新增孤儿且距上次提醒 >10min 发汇总（decideOrphanNotify 纯函数决策）
          const dec = decideOrphanNotify(
            orphanNotifyState.get(uid),
            view.orphan.map((o) => o.msgId),
            now,
            ORPHAN_NOTIFY_GAP_MS,
          )
          orphanNotifyState.set(uid, dec.state)
          if (!dec.notify) continue
          console.log(`[queue] orphan-scan user=${uid.slice(0, 8)}… count=${view.counts.orphan}`)
          void safeDeliver(
            ctxForUser(uid),
            `⚠️ 台账发现 ${view.counts.orphan} 条孤儿消息（受理后未入队/未派发）。发 /queue 查看；/ledger settle <尾号> confirm 可人工结清。`,
          ).catch(() => {})
        }
      } catch (error) {
        console.error("[queue] 孤儿巡检失败:", toErrorMessage(error))
      }
    }, ORPHAN_SCAN_MS)
  }

  // qq_send_file 工具的消费端（2026-11-23 owner 批准）：轮询 send-requests 文件队列——
  // 插件侧工具落请求，本进程复用 sendLocalFile 全量安全链发送并回写结果。
  // 权威白名单校验只在本进程（process.cwd() 语义与插件宿主不同，不在插件侧预判）。
  startSendRequestConsumer({
    appId: config.qq.appId,
    ctxForUser,
    getToken: () => getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret),
    log: (line) => console.log(line),
  })

  // 已发消息索引：所有出站消息（文字、选项卡、图片与文件）的回执经传输层的发送成功监听进索引——撤回的所有权判定、
  // 识别「用户引用的是机器人自己的消息」；撤回只作用于索引内、发给该用户自己的消息。
  getTransport().addSentMessageListener(recordSentReceipt)
  startRecallRequestConsumer({
    appId: config.qq.appId,
    ctxForUser,
    getToken: () => getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret),
    log: (line) => console.log(line),
  })

  // 僵尸收割（DEF-qqbot-20261112-02 修法②，owner 2026-11-14 授权）：60s 独立巡检，
  // 收割 busy lane 悬挂态——前台时限/bgWait 双层自保都漏过的形态（11-12 实证 busy 挂 27min）。
  // 决策核纯函数在 core/zombie-reaper.ts（三级门，宁漏杀勿误杀）；此处只做探针与动作。
  const REAPER_SCAN_MS = (() => {
    const n = Number(process.env.QQ_REAPER_SCAN_SECONDS ?? "60")
    return Number.isFinite(n) && n > 0 ? Math.floor(n * 1000) : 0
  })()
  const REAPER_MIN_AGE = resolveReaperMs(process.env.QQ_REAPER_MIN_AGE_MS, REAPER_MIN_AGE_MS)
  const REAPER_SILENCE = resolveReaperMs(process.env.QQ_REAPER_SILENCE_MS, REAPER_SILENCE_MS)
  const DISPATCH_STALL = (() => {
    const n = Number(process.env.QQ_DISPATCH_STALL_MS ?? String(DISPATCH_STALL_MS))
    return Number.isFinite(n) && n >= 30_000 && n <= 3_600_000 ? n : DISPATCH_STALL_MS
  })()
  const REAPER_LANE_COOLDOWN_MS = 5 * 60_000
  const reaperCooldown = new Map<string, number>()

  async function reaperTick(): Promise<void> {
    const now = Date.now()
    let budget = 1 // 单 tick 至多 1 收：收割器自己绝不制造风暴
    for (const lane of [...busyUsers]) {
      if (budget <= 0) break
      const uid = userIdOfLane(lane)
      const laneSid = sessionIdOfLane(lane)
      // QQ_LANE_SCOPE=per-peer（design §2.3）：lane 退化为 per-user 与 null lane 同形，
      // 不能按「无 sid 不收割」跳过——真实会话从在途账回填。
      const perPeer = laneScope() === "per-peer"
      // null lane=派发窗口极短不收割（仅 per-session-peer 档；per-peer 档 lane 恒为 per-peer 形）
      if (!perPeer && !laneSid) continue
      // 账已不在但 lane 忙=纯悬挂标志（27min 实证形态），清锁放行即完成使命
      const entry = inflight.pending().find(
        (e) => e.userId === uid && e.state === "inflight" && (perPeer || e.sessionId === laneSid),
      )
      if (!entry) {
        busyUsers.delete(lane)
        console.log(`[reaper] 悬挂标志清理（无在途账）user=${uid.slice(0, 8)}… lane=${laneSid ? shortId(laneSid) : "per-user"}`)
        void drainQueue(uid, laneSid)
        continue
      }
      // per-peer 档：探针/abort/补投一律用账的真实会话（lane 键里没有会话信息）
      const sid = entry.sessionId
      // bgWait 会话有自带 giveup/停滞保险网
      if (!sid || bgWaits.has(sid)) continue
      // 引擎探针：会话消息列表 + turnStateOf（与 bgWait finish 同判据）；失败=本轮不动手
      const msgs = await fetchSessionWindow(client.session, sid, { promptId: entry.promptId ?? "", baseline: entry.at }).catch(() => undefined)
      const lastMsgAt = msgs?.length ? Math.max(...msgs.map((m) => m.time?.created ?? 0)) : entry.at
      const turn = msgs ? turnStateOf(msgs, entry.promptId ?? "", entry.at) : null
      const dec = decideReap({
        entry,
        turn,
        lastMsgAt,
        cooldownUntil: reaperCooldown.get(lane) ?? 0,
        now,
        minAgeMs: REAPER_MIN_AGE,
        silenceMs: REAPER_SILENCE,
      })
      if (dec.kind !== "reap-completed" && dec.kind !== "reap-stalled") continue
      // L2：回合未完且静默超时 → 单会话精准 abort（失败容忍：账侧仍按清障处理）
      if (dec.kind === "reap-stalled") {
        await client.session.abort({ path: { id: sid } }).catch(() => undefined)
      }
      // 动作前重验：lane 仍忙 + 账仍 inflight + 同一 attemptId——防竞态杀到新生回合
      if (!busyUsers.has(lane)) continue
      const cur = inflight.pending().find((e) => e.msgId === entry.msgId)
      if (!cur || cur.attemptId !== entry.attemptId) continue
      busyUsers.delete(lane)
      const ctx: MessageContext = { ...ctxForUser(uid), anchorSessionId: sid }
      if (dec.kind === "reap-completed" && dec.endKind === "failed") {
        inflight.settle(entry.msgId, undefined, "error")
        await safeDeliver(ctx, redactSecrets(formatTurnFailureNotice(dec.errorInfo ?? {}, "background"))).catch(() => {})
      } else if (dec.kind === "reap-completed" && dec.endKind === "interrupted") {
        inflight.settle(entry.msgId, undefined, "cancelled")
        await safeDeliver(ctx, formatTurnInterruptedNotice("background")).catch(() => {})
      } else if (dec.kind === "reap-completed" && dec.text) {
        // L1：回合实已完成 → 终稿补投（delivery 去重天然防双投）+ answered
        inflight.settle(entry.msgId, undefined, "answered")
        await safeDeliver(ctx, `📤 你卡住的回合其实已完成，结果补投如下：\n\n${dec.text}`).catch(() => {})
      } else {
        // 完成无正文（被杀回合）或 L2 静默强杀 → expired + 可见交代
        inflight.settle(entry.msgId, undefined, "expired")
        await safeDeliver(ctx, NOTICE.reaperExpired()).catch(() => {})
      }
      console.log(
        `[reaper] ${dec.kind} user=${uid.slice(0, 8)}… lane=${shortId(sid)} msg=${shortId(entry.msgId)} age=${Math.round((now - entry.at) / 60_000)}m`,
      )
      reaperCooldown.set(lane, now + REAPER_LANE_COOLDOWN_MS)
      void drainQueue(uid, sid)
      budget--
    }
    // DEF-qqbot-20261114-04（派发悬挂哨兵）：stage=dispatched 且无 promptId、超龄的账——
    // 幽灵派发（会话不存在）/派发未达引擎会把 lane 挂死冻结全队列（00:57 seed 实证）。
    // 与 busy-lane 收割同预算/同冷却键；probe 失败（网络）不动手，下轮再判。
    for (const entry of inflight.pending()) {
      if (budget <= 0) break
      if (entry.state !== "inflight" || entry.stage !== "dispatched" || entry.promptId || !entry.sessionId) continue
      const lane = laneOf(entry.userId, entry.sessionId)
      const until = reaperCooldown.get(lane) ?? 0
      if (now < until) continue
      const probeErr = await fetchSessionWindow(client.session, entry.sessionId).then(() => undefined, (error: unknown) => error)
      const sessionExists = probeErr instanceof Error ? sessionExistsFromProbeError(probeErr.message) : true
      const dec = decideDispatchStall({ entry, sessionExists, now, stallMs: DISPATCH_STALL })
      if (dec.kind !== "reap-ghost" && dec.kind !== "reap-lost") continue
      // 动作前重验：账仍 inflight 同 attemptId；lane 若忙（该会话正被别的回合占用）一并释放
      const cur = inflight.pending().find((e) => e.msgId === entry.msgId)
      if (!cur || cur.attemptId !== entry.attemptId) continue
      busyUsers.delete(lane)
      inflight.settle(entry.msgId, undefined, "error")
      const ctx: MessageContext = { ...ctxForUser(entry.userId), anchorSessionId: entry.sessionId }
      await safeDeliver(
        ctx,
        `⚠️ 一条消息派发失败（${dec.kind === "reap-ghost" ? "目标会话已不存在" : "派发未到达引擎"}，已自动清理，不阻塞后续消息）。需要的话请重发：「${entry.text.length > 50 ? `${entry.text.slice(0, 50)}…` : entry.text}」`,
      ).catch(() => {})
      console.log(
        `[reaper] ${dec.kind} user=${entry.userId.slice(0, 8)}… lane=${shortId(entry.sessionId)} msg=${shortId(entry.msgId)} age=${Math.round((now - entry.at) / 1000)}s`,
      )
      reaperCooldown.set(lane, now + REAPER_LANE_COOLDOWN_MS)
      void drainQueue(entry.userId, entry.sessionId)
      budget--
    }
  }
  if (REAPER_SCAN_MS > 0) {
    setInterval(() => {
      void reaperTick().catch((error) => console.error("[reaper] 巡检失败:", toErrorMessage(error)))
    }, REAPER_SCAN_MS)
  }

  // Q2：手动进度查询（本地事件统计，零模型调用）
  const progressApi = {
    query: (userId: string): string => {
      const session = sessions.getSession(userId)
      if (!session) return "当前还没有会话，发消息即可开始"
      const st = turnStats.get(session.sessionId)
      const rtLine = formatRootLineForSession(session.sessionId)
      const busy = anyLaneBusy(userId) ? "处理中" : "空闲"
      const bg = bgWaits.has(session.sessionId) ? " · 后台等待在途" : ""
      const tail = st
        ? [
            `工具调用 ${st.tools} 次（失败 ${st.failed}）`,
            st.lastTool ? `最近：${st.lastTool}` : "",
            st.lastAt ? `最近活动：${agoLabel(st.lastAt)}` : "",
          ].filter(Boolean).join("\n")
        : "暂无工具调用记录（本会话新起或尚无动作类里程碑）"
      return [`当前会话：${busy}${bg}`, rtLine ?? "", tail].filter(Boolean).join("\n")
    },
  }

  /**
   * /amend：steer 降级版「并入当前任务」（owner 2026-11-22 裁定，参考 Hermes update_prompt:y/n）。
   * 引擎无在途注入能力（openapi 139 端点实证），落地形态=打断并以「原 prompt+补充」同会话续跑
   * （模型读历史接着做，与死回合自动续作同语义）。abort 顺序复用 stopAll 证毕的
   * cancel→abort 链：先杀后台监督再 abort，杜绝「判死→自动续作」race 双跑。
   */
  async function amendCurrentTurn(userId: string, amendment: string): Promise<string> {
    const add = amendment.trim()
    if (!add) {
      return "用法：/amend <补充指令>——打断当前任务，把你的补充并入原指令一起续跑（模型从历史接着做）"
    }
    const session = sessions.getSession(userId)
    // 活动 lane=该用户名下仍 busy 的 lane（stopAll 同款口径，不依赖队列条目存在）
    const activeLane = [...busyUsers].find((k) => userIdOfLane(k) === userId)
    if (!session || !activeLane) return "当前没有进行中的任务，直接发消息即可"
    // —— /amend v3：真 steer（2026-11-23 对齐官方 TUI「忙时 Enter steers」语义）——
    // 订正：steer 不在独立端点上，藏在 prompt body 的 delivery 枚举（Session.Inbox
    // .Delivery=steer|queue）——此前「引擎无 steer」结论系关键词检索漏判（教训同
    // form 命名空间事件，已入技能纪律）。steer=补充直达在途回合：无 abort、无 token
    // 沉没、死回合残骸为零。失败（引擎旧版/竞态）回落 v2 abort+revert 链。
    const steerOk = await steerIntoSession(
      { ...ctxForUser(userId), anchorSessionId: session.sessionId },
      session.sessionId,
      { bodyText: `【补充指令】${add}`, newLedgerEntry: true },
    )
    if (steerOk) {
      console.log(`[bridge] amend steer 已送达 user=${userId.slice(0, 8)}… session=${shortId(session.sessionId)}`)
      return "✅ 已把补充送进当前任务（官方 steer 语义：模型把这条指令并入正在跑的回合，完成照常回传）"
    }
    console.log(`[bridge] amend steer 被拒，回落 abort+revert 链`)
    // —— 回落链（v2，2026-11-22）：abort → revert 清残骸 → 合并重发 ——
    // 原 prompt 取在途账：本用户锚定会话里已落 promptId 的活动回合（stage running/background
    // 或 dispatched——只要 state=inflight 且有 promptId 即本回合；取最新一条）
    const entry = selectAmendEntry(inflight.pending(), userId, session.sessionId)
    if (!entry) {
      return "找不到可并入的原任务（可能由桌面端发起或已被结清）；请用 /stop 后重发完整指令"
    }
    // 1) 先杀后台监督（bgWait cancel=监督循环退出，resumeDead 不可能再触发）
    bgWaits.get(session.sessionId)?.cancel()
    // 1.5) 回落链即将 abort+revert 原任务并合并重发：清理引擎 inbox 里本 bot 未投递的残留 steer 并结清对应账，
    //      防止 revert 后被中止的旧 steer 留在 inbox 里下次复活执行（D3）。
    const staleSteersForAmend = inflight.pending().filter((e) => e.sessionId === session.sessionId && e.steeredAt !== undefined)
    await cancelInboxPrompts(session.sessionId, staleSteersForAmend.map((e) => e.promptId).filter((x): x is string => !!x))
    for (const e of staleSteersForAmend) inflight.settle(e.msgId, e.attemptId, "cancelled")
    teardownSteerWatch(session.sessionId)
    // 2) abort 当前回合（悬挂回合可能已自行终结，失败不阻断）
    try {
      await client.session.abort({ path: { id: session.sessionId } })
    } catch {
      /* 同 stopAll：abort 失败不阻断复位 */
    }
    // 3) 结清被并入回合的账（cancelled=用户主动中止语义，与 /stop 同口径）
    inflight.settle(entry.msgId, entry.attemptId, "cancelled")
    // 3.5) 官方 /undo 语义对齐（snapshots 文档）：abort 后会话不再 running——尝试把
    // 死回合连同原 prompt 一起 revert 出上下文（files:true=死回合改过的文件一并恢复），
    // 模型续跑时看到的是「任务从没开始」的干净历史。revert 失败（非 git 目录/旧引擎/
    // 竞态）回落 v1「读历史续跑」语义——不阻塞功能，只降级体感。
    let reverted = false
    try {
      await client.session.revertStage({ path: { id: session.sessionId }, body: { messageID: entry.promptId as string, files: true } })
      await client.session.revertCommit({ path: { id: session.sessionId } })
      reverted = true
    } catch (error) {
      try {
        await client.session.revertDiscard({ path: { id: session.sessionId } })
      } catch {
        /* 无暂存可弃（stage 即失败场景） */
      }
      console.log(`[bridge] amend revert 失败，回落读历史续跑 session=${shortId(session.sessionId)}: ${toErrorMessage(error)}`)
    }
    // 4) 合成并入消息入队：原 prompt + 补充指令，drain 在 lane 释放后续跑
    //（复用既有 FIFO/单飞/在途账全链；msgId 空=主动通道投递，同 reaper 合成 ctx 先例）
    const actx: MessageContext = { ...ctxForUser(userId), msgId: "", content: buildAmendPrompt(entry.text, add) }
    watchLane(session.sessionId, userId)
    // 入队桶与 drainQueue 出队 lane 对齐（drainQueue 按 laneOf(userId, session.sessionId) 出队；null-lane 的 activeLane 为 "u|" 桶会永远取不到）
    busyUsers.delete(laneOf(userId, session.sessionId))
    msgQueue.push(laneOf(userId, session.sessionId), userId, session.sessionId, actx)
    console.log(`[bridge] amend 并入 user=${userId.slice(0, 8)}… lane=${shortId(session.sessionId)} msg=${shortId(entry.msgId)}`)
    // 5) 手动释放 lane + drain（bgWait 已 cancel，监督不会复活抢 lane）
    busyUsers.delete(activeLane)
    void drainQueue(userId, session.sessionId)
    return reverted
      ? "✅ 已打断并清空该回合（含文件回滚），正带你的补充重新起跑"
      : "✅ 已打断当前任务，正把你的补充并入原指令续跑（模型从历史接着做，完成自动回复）"
  }

  /**
   * 中止该用户在指定会话上由 QQ 派发、仍在途的回合（/stop 与运行中 /undo 共用）：
   * 标记册先于中止（等待方收尾时不补发空回执）→ 杀后台等待 → 台账结清 cancelled →
   * interrupt → 等待方自行收尾（轮询间隔 1s 内）→ 仍未退出才复位忙标志（等待方卡在
   * 别处，典型：审批裁决——避免 lane 长期占忙挡住后续消息）。
   * 只认已派发/运行中/后台等待的回合；排队中的条目不动。turns 按派发时间新→旧。
   */
  async function abortOwnedTurns(
    userId: string,
    sid: string,
    by: "stop" | "undo",
  ): Promise<{ turns: ReturnType<typeof inflight.pending>; interrupted: boolean | null }> {
    const lane = laneOf(userId, sid)
    const turns = inflight
      .pending()
      .filter(
        (e) =>
          e.userId === userId &&
          e.sessionId === sid &&
          (e.stage === "running" || e.stage === "dispatched" || e.stage === "background"),
      )
      .sort((a, b) => b.at - a.at)
    // D3：先取本会话本 bot 未投递 steer 的 promptId（台账在下方即销为 cancelled，须在销账前采集），
    // 在引擎 abort 前先从 session_inbox 删除，防止引擎 interrupt 不清 inbox 导致旧指令下次唤醒复活执行。
    const steeredPromptsToCancel = pendingSteerPromptIdsOf(sid)
    abortMarks.mark(sid, turns.map((e) => e.msgId))
    bgWaits.get(sid)?.cancel()
    for (const e of turns) inflight.settle(e.msgId, e.attemptId, "cancelled")
    await cancelInboxPrompts(sid, steeredPromptsToCancel)
    let interrupted: boolean | null = null
    try {
      const r = (await client.session.abort({ path: { id: sid } })) as unknown as {
        data?: { interrupted?: boolean }
        interrupted?: boolean
      } | null
      interrupted = r?.data?.interrupted ?? r?.interrupted ?? null
      console.log(`[bridge] 中止在途回合 by=${by} sid=${shortId(sid)} interrupted=${interrupted ?? "?"} owned=${turns.length}`)
    } catch (error) {
      // 回合可能恰好已自行结束：中止调用失败不阻断后续处置
      console.log(`[bridge] 中止调用失败 by=${by}（回合可能已结束）: ${toErrorMessage(error)}`)
    }
    const graceUntil = Date.now() + 1500
    while (Date.now() < graceUntil && (busyUsers.has(lane) || draining.has(lane))) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    busyUsers.delete(lane)
    draining.delete(lane)
    // 被中止会话上的 steered 跟踪即刻同步摘除（不再走 checkSteerWatch 因 w.checking 而空返的弯路；
    // 在飞轮询由 checkSteerWatch 内 watch 实例一致性 + settle 返回值双重核验兜底，绝不补投）。
    teardownSteerWatch(sid)
    steerMarks.clearMarks(sid)
    return { turns, interrupted }
  }

  /**
   * 暂存回滚到指定消息边界（官方暂存模型：只 stage 不 commit——/redo 有恢复对象，
   * 下条 prompt 引擎自动 commit）。撤销期间持有该 lane 不出队，完成后续排。
   * 引擎回报会话仍忙时先中止再退避重试（编排见 core/undo-flow）。
   */
  async function revertTurn(
    userId: string,
    sid: string,
    boundary: string,
    by: "stop" | "undo",
  ): Promise<{ outcome: StageRevertOutcome; queued: number }> {
    const lane = laneOf(userId, sid)
    undoHolds.add(lane)
    try {
      const outcome = await stageRevertWithAbort({
        stage: async () => {
          await client.session.revertStage({ path: { id: sid }, body: { messageID: boundary, files: true } })
        },
        onAbort: async () => {
          await abortOwnedTurns(userId, sid, by)
        },
        log: (line) => console.log(line),
      })
      return { outcome, queued: msgQueue.size(lane) }
    } finally {
      // 先读队列长度再放行 drain：放行后下一条即被取走
      const queued = msgQueue.size(lane)
      undoHolds.delete(lane)
      if (queued > 0 && !bgWaits.has(sid)) void drainQueue(userId, sid)
    }
  }

  /**
   * /undo：对齐官方端撤销（owner 2026-12-06 透传基准：stage 暂存模型，不再一次性 commit）——
   * stage 到最后一条 user 消息边界（files:true 恢复该回合改动的文件）后停手：
   * /redo（DELETE /revert）可取消暂存恢复原样；下一条 prompt 由引擎自动 commit（官方语义）。
   * 回执带被撤 prompt（QQ 版「prompt 回盒」：用户改后可重发，或 /amend <补充> 带修改续跑）。
   * 运行中不再拒绝：引擎对运行中会话的 stage 返回 409 SessionBusyError，官方端撤销的
   * 语义是先中止再回滚——编排见 core/undo-flow（仅首次 409 中止、退避重试、有界失败）。
   */
  async function undoLastTurn(userId: string): Promise<string> {
    const session = sessions.getSession(userId)
    if (!session) return "没有绑定的会话，无事可撤销"
    const sid = session.sessionId
    let msgs: SessionMessage[] = []
    try {
      msgs = await fetchSessionWindow(client.session, sid)
    } catch (error) {
      return `读取会话失败：${toErrorMessage(error)}`
    }
    const boundary = lastUserMessageId(msgs)
    if (!boundary) return "会话里没有可撤销的用户消息"
    const removed = msgs.find((m) => m.id === boundary)
    const removedText = messageTextOf(removed ?? {}).trim()
    const { outcome, queued } = await revertTurn(userId, sid, boundary, "undo")
    const box = removedText ? `被撤回的指令：「${removedText.length > 80 ? `${removedText.slice(0, 80)}…` : removedText}」\n改好后重新发送即可，或 /amend <修改点> 带修改重跑。` : "改好后重新发送即可。"
    // 排队中的下一条开始时即提交本次撤销（引擎语义：下一条 prompt 自动 commit）
    const queueNote = queued > 0 ? `\n队列中还有 ${queued} 条，下一条开始时撤销即生效（提交），届时不能再 /redo。` : ""
    if (outcome.ok) {
      console.log(
        `[bridge] undo 已暂存回滚 user=${userId.slice(0, 8)}… session=${shortId(sid)} boundary=${shortId(boundary)} aborted=${outcome.aborted} attempts=${outcome.attempts}`,
      )
      const head = outcome.aborted
        ? "↩️ 已先中止运行中的任务，并撤销该回合（改动的文件已一并恢复，当前为暂存态）。"
        : "↩️ 已撤销上一回合（该回合改动的文件已一并恢复，当前为暂存态）。"
      return `${head}\n${box}\n反悔发 /redo 恢复原样；直接发新消息即生效（引擎自动提交）。${queueNote}`
    }
    if (outcome.stillBusy) {
      console.log(
        `[bridge] undo 未完成（会话仍忙） user=${userId.slice(0, 8)}… session=${shortId(sid)} aborted=${outcome.aborted} attempts=${outcome.attempts}`,
      )
      return outcome.aborted
        ? "⚠️ 运行中的任务已中止，但撤销未完成：该会话随后又忙起来（可能是队列下一条或桌面端的新回合已开始），会话内容未回滚。稍后再发 /undo。"
        : "⚠️ 撤销未完成：会话持续忙碌且未能中止（回合可能不在本进程），会话内容未回滚。稍后再试，或先 /stop。"
    }
    // 非忙碌失败：清掉可能留下的半截暂存，如实报错（409 路径不会走到这里，未 stage 无需清）
    try {
      await client.session.revertDiscard({ path: { id: sid } })
    } catch {
      /* 无暂存可弃 */
    }
    const prefix = outcome.aborted ? "运行中的任务已中止，但撤销失败" : "撤销失败"
    return `${prefix}：${toErrorMessage(outcome.error)}（引擎拒绝或快照缺失；会话内容未改动）`
  }

  /**
   * 显性入队（/queue <文本>，owner 2026-11-23）：steer 默认模式下把文本显式排进
   * FIFO（而非并入当前任务）。合成 ctx（msgId 空=主动通道投递，同恢复重派先例），
   * 走既有 msgQueue/drain 全链（单飞/台账/去重全继承）；当前空闲则入队即执行。
   */
  async function enqueueExplicit(ctx: MessageContext, text: string): Promise<string> {
    const session = sessions.getSession(ctx.userId)
    const sid = session?.sessionId
    if (!sid) return "没有绑定的会话，请先发消息建立会话再排队"
    const lane = laneKeyOf(ctx.userId, sid)
    const actx: MessageContext = { ...ctx, msgId: "", content: text }
    watchLane(sid, ctx.userId)
    const queued = msgQueue.push(lane, ctx.userId, sid, actx)
    if (!queued) return "队列已满，请等当前任务完成或 /queue clear 后重试"
    console.log(`[queue] 显性入队 user=${ctx.userId.slice(0, 8)}… qid=${queued.job.id} ahead=${queued.ahead}`)
    void drainQueue(ctx.userId, sid)
    if (queued.ahead === 0 && !laneBusy(lane, sid)) {
      return `📥 已入队 #${queued.job.id}，当前空闲，立即执行`
    }
    return `📥 已排队 #${queued.job.id}（第 ${queued.ahead + 1} 位），当前任务结束后自动执行`
  }

  /**
   * 引擎命令路由（2026-12-06 ISSUE 重修）：TUI 斜杠动作 ≠ 服务端命令——
   * /compact → POST /session/{id}/compact、/btw → POST /session/{id}/generate（专用端点）；
   * /goal 等仅放行 GET /command 注册表内名字（POST /session/{id}/command），注册表外
   * 直接明确报错，不再发请求靠 404 兜底。/redo → DELETE /session/{id}/revert
   * （取消暂存回滚；有无暂存由引擎判定，bot 不预设结果）。
   */
  let commandRegistryCache: { at: number; names: string[] } | null = null
  async function listCommandRegistry(): Promise<string[]> {
    if (commandRegistryCache && Date.now() - commandRegistryCache.at < 60_000) return commandRegistryCache.names
    try {
      const res = await client.command.list()
      const names = (res?.data ?? [])
        .map((c) => (typeof c === "string" ? c : (c as { name?: string })?.name))
        .filter((n): n is string => typeof n === "string" && n.length > 0)
      commandRegistryCache = { at: Date.now(), names }
      return names
    } catch {
      // 注册表不可达：只放行已确证的 goal，其余按未知处理（不放大故障面）
      return commandRegistryCache?.names ?? ["goal"]
    }
  }

  async function runEngineCommand(userId: string, name: string, text: string): Promise<string> {
    const session = sessions.getSession(userId)
    if (!session) return "没有绑定的会话；先在 QQ 里发一条消息建立会话"
    const route = routeEngineCommand(name, await listCommandRegistry())
    try {
      if (route === "compact") {
        await client.session.compact({ path: { id: session.sessionId }, body: {} })
        return "✅ 已请求压缩当前会话上下文（引擎无文本回执；完成后历史会被摘要替换）"
      }
      if (route === "generate") {
        const q = text.trim()
        if (!q) return ENGINE_COMMAND_USAGE.btw
        const res = (await client.session.generate({
          path: { id: session.sessionId },
          body: { prompt: q },
        })) as { data?: { text?: string }; text?: string }
        const answer = (res?.data?.text ?? res?.text ?? "").trim()
        return answer ? `💬 侧问（不写入会话历史）：\n${answer}` : "✅ 侧问已执行（引擎无文本回执）"
      }
      if (route === "revert-discard") {
        // 官方 /redo=取消暂存回滚（DELETE /session/{id}/revert）；有无暂存由引擎判定——
        // /undo 已回官方 stage 暂存模型（下条 prompt 引擎自动 commit），透传不预设结果。
        await client.session.revertDiscard({ path: { id: session.sessionId } })
        return "✅ 已恢复被撤销的内容（取消暂存回滚，文件回到撤销前状态）"
      }
      if (route === "unknown") {
        return unknownEngineCommandText(name, await listCommandRegistry())
      }
      // /review /init /automation 的结果靠摘要镜像推送：镜像关着时拒发并指引开启
      const gate = registryCommandGateText(name, mirror.api.isEnabled())
      if (gate) return gate
      const res = (await client.session.command({
        path: { id: session.sessionId },
        body: { name, text },
      })) as { data?: { text?: string; message?: string }; text?: string; message?: string }
      const reply = res?.data?.text ?? res?.text ?? res?.data?.message ?? res?.message
      if (reply) return reply
      // 引擎 command 端点对多数命令不回文本——给分命令的诚实兜底（真机实证 11-23：
      // /goal 设完静默执行多轮，用户误以为没生效）
      if (name === "goal") {
        const t = text.trim()
        if (/^clear/i.test(t)) {
          goalKickoffs.delete(session.sessionId)
          goalStates.delete(session.sessionId)
        } else if (t && !/^(pause|resume|status)?$/i.test(t)) {
          // 设定新目标：登记 kickoff 原文（镜像归属 bot 侧标记）+ 状态机入 active
          goalKickoffs.set(session.sessionId, { text: t, at: Date.now() })
          goalStates.set(session.sessionId, { state: "active", at: Date.now(), notified: false })
        } else if (/^resume/i.test(t)) {
          goalStates.set(session.sessionId, { state: "active", at: Date.now(), notified: false })
        }
        return "✅ goal 已执行（引擎无文本回执）。查状态再发 /goal；控制用 /goal pause|resume|clear。设定目标后会话自主续跑，进展会以普通回复推送到这里"
      }
      return registryCommandAcceptedText(name)
    } catch (error) {
      const msg = toErrorMessage(error)
      // 引擎把 goal 状态（paused/done 的完成度审计）走 500 CommandExecutionError
      // 通道返回（真机实证 11-23）——非真失败：优先读 error.body 的完整 JSON
      //（日志 excerpt 有 200 字截断，长审计会切断 JSON 使状态解析失配），统一走
      // parseGoalState 按状态报告呈现。
      if (name === "goal") {
        const full = (error as { body?: string }).body ?? msg
        const parsed = parseGoalState(full)
        if (parsed) {
          if (parsed.state === "active") goalStates.set(session.sessionId, { state: "active", at: Date.now(), notified: false })
          return `📋 目标状态（goal）：\n${parsed.message}`
        }
        return `引擎命令执行失败（/goal 需 OpenCode ≥ 2.2.1）：${msg}`
      }
      // 透传基准：失败如实呈现引擎错误（如 /redo 无暂存对象时引擎的拒绝），不包装成自家话术
      return `/${name} 执行失败：${msg}`
    }
  }

  // 后台通知偏好与按钮卡（用户级覆盖持久化在角色目录 notify-prefs.json；按钮只做只读查进度与偏好切换）
  const globalNotifyProfile = resolveNotifyProfile(process.env.QQ_NOTIFICATION_PROFILE)
  const notifyPrefs = createNotifyPrefStore(roleFile("notify-prefs.json"), globalNotifyProfile)
  const noticeOnboarding = createNoticeOnboardingStore(roleFile("notice-onboarding.json"))
  const quietHoursSpec = resolveQuietHoursSpec(process.env.QQ_NOTIFICATION_QUIET_HOURS)
  const progressPattern = resolveProgressPattern(process.env.QQ_PROGRESS_PATTERN)
  const notifyCards = createNotifyCardLedger()

  /** 投递后台过程通知；返回是否真实送达（发送失败或被推送门拦截均为 false）。一次性标记（如引导已展示）只应在 true 时落盘。 */
  const deliverBgNotice = async (
    ctx: MessageContext,
    sessionId: string,
    text: string,
    opts?: { muteButton?: boolean; shouldCancel?: () => boolean },
  ): Promise<boolean> => {
    try {
      if (opts?.shouldCancel?.()) return false
      if (!resolveNotifyButtonsEnabled(process.env.QQ_NOTIFY_CARD_BUTTONS)) {
        return await safeDeliver(ctx, text, undefined, opts?.shouldCancel ? { cancelled: opts.shouldCancel } : undefined)
      }
      const cardId = notifyCards.register({ userId: ctx.userId, sessionId, ctx })
      const keyboard = buildNotifyKeyboard(cardId, { muteButton: opts?.muteButton !== false })
      return await safeDeliver(ctx, text, undefined, { keyboard, ...(opts?.shouldCancel ? { cancelled: opts.shouldCancel } : {}) })
    } catch (error) {
      console.warn("[notify-card] 后台通知投递异常（不影响监督）:", toErrorMessage(error))
      return false
    }
  }

  function notifyActionTargetCtx(entry: { userId: string; ctx: MessageContext }, event: InteractionEvent): MessageContext {
    const clicker = event.user_openid ?? event.group_member_openid ?? entry.userId
    return entry.ctx.type === "group" && entry.ctx.groupId
      ? { type: "group", userId: clicker, groupId: entry.ctx.groupId, msgId: "", content: "" }
      : { type: "c2c", userId: clicker, msgId: "", content: "" }
  }

  async function deliverLiveSessionSnapshot(ctx: MessageContext, sessionId: string, opts?: { terse?: boolean }): Promise<void> {
    try {
      const msgs = await fetchSessionWindow(client.session, sessionId)
      const metrics = progressMetricsOf(msgs, "", 0, progressPattern)
      const action = describeLastAction(msgs, "", 0, Date.now())
      const pend = perm.getPending(ctx.userId)
      const formP = formBridge.hasPending(ctx.userId)
      const extRows = opts?.terse ? externalTurns.list().filter((r) => r.sessionId === sessionId) : []
      const lines = [
        "📊 当前会话实时状态（只读查询，零模型调用）",
        extRows.length > 0
          ? `当前在跑：外部任务（后台任务唤醒/桌面发起，已持续约 ${Math.max(0, Math.round((Date.now() - Math.min(...extRows.map((r) => r.since))) / 60_000))} 分钟）`
          : "",
        action ? `最近动作：${truncate(action, 110)}` : "最近动作：窗口内暂无工具调用",
        `窗口内工具 ${metrics.toolCalls} 次（失败 ${metrics.failedTools} 次，正在运行 ${metrics.runningCount} 个）`,
        pend ? "权限状态：有审批待裁决（请先点审批卡按钮或回复「允许 / 总是 / 拒绝」）" : formP ? "表单状态：有选择/提问待作答" : "权限/表单：无挂起",
        metrics.ratioText ? `进度参考：${metrics.ratioText}` : "",
        ...(opts?.terse ? [] : [
          "如需中止当前回合请发 /stop；调整后台提醒可发 /notify。",
        ]),
      ]
      if (rootTaskStore.hasOpen(sessionId)) {
        // 纯只读快照只刷新相位与在跑 job 缓存，绝不因查询动作本身触发 done 关闭（关闭只归回合末结算与缝隙监控）
        await applyRootAssessment(sessionId, msgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0], Date.now(), { deferDone: true })
      }
      const rtSnap = rootTaskStore.getOpen(sessionId)
      if (rtSnap) {
        lines.splice(1, 0, formatRootLine(rtSnap))
      } else {
        const lastRt = rootTaskStore.lastClosed(sessionId)
        if (lastRt && lastRt.closeReason === "completed" && Date.now() - lastRt.closedAt < 2 * 3600_000) {
          lines.splice(1, 0, formatLastClosedRootLine(lastRt))
        }
      }
      await safeDeliver(ctx, redactSecrets(lines.filter(Boolean).join("\n")))
    } catch (error) {
      console.warn("[notify-card] 实时状态回查失败:", toErrorMessage(error))
    }
  }

  const notifyApi: NotifyApi = {
    handle(userId, args) {
      const parsed = parseNotifyProfileArg(args)
      if (parsed === null) {
        return "用法：/notify 查看当前模式；/notify quiet 只发结果与审批；/notify normal 标准模式；/notify verbose 详细模式；/notify reset 恢复全局默认"
      }
      const label = (p: "quiet" | "normal" | "verbose") => NOTIFY_PROFILE_LABELS[p]
      if (parsed === "query") {
        const eff = notifyPrefs.profileOf(userId)
        return [
          `当前后台通知模式：${eff}（${label(eff)}）`,
          `来源：${notifyPrefs.hasOverride(userId) ? "你的个人设置（已落盘）" : `全局默认 QQ_NOTIFICATION_PROFILE=${globalNotifyProfile}`}`,
          `免打扰设置：${quietHoursSpec === "off" ? "未开启（默认正常推送所有通知）" : `已开启 ${quietHoursSpec} 点（仅你显式配置时生效；结果与审批始终照发）`}`,
          "可回：/notify quiet（静音）或 /notify normal（标准）或 /notify verbose（详细）或 /notify reset（恢复默认）",
        ].join("\n")
      }
      if (parsed === "reset") {
        const ok = notifyPrefs.setProfile(userId, null)
        return ok
          ? `已恢复全局默认模式：${globalNotifyProfile}（${label(globalNotifyProfile)}）`
          : "已恢复内存默认，但偏好文件落盘失败，重启后可能还原"
      }
      const ok = notifyPrefs.setProfile(userId, parsed)
      const extra = parsed === "quiet" ? "任务完成结果与权限审批通知仍会正常发送。" : ""
      return `${ok ? "已设置并保存" : "已临时生效（落盘失败）"}后台通知模式：${parsed}（${label(parsed)}）。${extra}`
    },
  }

  function handleNotifyCardInteraction(event: InteractionEvent): boolean {
    const button = decodeNotifyButtonData(event.data?.resolved?.button_data)
    if (!button) return false
    const clicker = event.user_openid ?? event.group_member_openid
    const found = clicker ? notifyCards.peek(button.r) : undefined
    if (!found || !clicker || found.userId !== clicker) {
      console.log(`[notify-card] 忽略失效或非本人按钮点击 r=${button.r.slice(0, 18)}`)
      const key = `${clicker ?? "anon"}:${button.r}`
      const nowMs = Date.now()
      if (nowMs - (notifyStaleNoticeAt.get(key) ?? 0) >= 60_000) {
        notifyStaleNoticeAt.set(key, nowMs)
        if (notifyStaleNoticeAt.size > 200) notifyStaleNoticeAt.delete(notifyStaleNoticeAt.keys().next().value as string)
        const staleCtx: MessageContext =
          event.group_openid
            ? { type: "group", userId: clicker ?? "unknown", groupId: event.group_openid, msgId: "", content: "" }
            : { type: "c2c", userId: clicker ?? "unknown", msgId: "", content: "" }
        void safeDeliver(
          staleCtx,
          "ℹ️ 这张通知按钮已失效（已点过或机器人重启过）。想看实时进度请发 /progress；调整提醒请发 /notify。",
        ).catch(() => {})
      }
      return true
    }
    const entry = notifyCards.take(button.r)!
    const targetCtx = notifyActionTargetCtx(entry, event)
    if (button.d === "mute") {
      // 先同步落盘再交给网关 ACK（dispatchInteraction 约定：业务同步前缀在回应之前完成）
      const ok = notifyPrefs.setProfile(clicker, "quiet")
      console.log(`[notify-card] 按钮开启静默 user=${clicker.slice(0, 8)}… persisted=${ok}`)
      void safeDeliver(
        targetCtx,
        ok
          ? "🔕 已开启你的静默通知模式（已落盘，重启不失效）：不再推送过程心跳和长工具简报；任务完成结果与权限审批卡仍会正常发送。\n恢复请发 /notify normal，想看更多过程细节可发 /notify verbose。"
          : "🔕 已临时开启静默通知（本次进程内有效），但偏好落盘失败、重启后可能还原。可稍后重试或发 /notify quiet。",
      ).catch(() => {})
      return true
    }
    console.log(`[notify-card] 按钮查询进度 user=${clicker.slice(0, 8)}… session=${shortId(entry.sessionId)}`)
    void deliverLiveSessionSnapshot(targetCtx, entry.sessionId).catch((e) => console.warn("[notify-card] 查进度失败:", toErrorMessage(e)))
    return true
  }

  const notifyStaleNoticeAt = new Map<string, number>()

  const commandContext: CommandContext = {
    config,
    client,
    sessions,
    getAccessToken: () => getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret),
    pendingSelections,
    watch: watchApi,
    mirror: mirrorApi,
    queue: queueApi,
    ledger: ledgerApi,
    progress: progressApi,
    notify: notifyApi,
    stopAll: stopAllForUser,
    amend: amendCurrentTurn,
    undo: undoLastTurn,
    enqueue: enqueueExplicit,
    engineCommand: runEngineCommand,
  }

  // R2 修复批次启动项（2026-10-14）
  if (config.allowedUsers.length === 0) {
    console.warn("[security] ALLOWED_USERS 为空 → 所有消息将被拒绝（fail-closed）；请在 ~/.openqq/.env 配置白名单")
  }
  // R2-P1-3：恢复持久化的 /watch 订阅（里程碑已改 /watch 专属，重启不得静默丢）
  {
    const saved = loadWatchedMap(storageAppId ? roleFile("watch.json") : undefined)
    const known = new Set(sessions.all().map((x) => x.sessionId))
    let pruned = false
    for (const [uid, sid] of Object.entries(saved)) {
      if (!known.has(sid)) {
        pruned = true
        continue
      }
      activeWatches.set(uid, sid)
      subscribeSession(sid, uid)
      console.log(`[watch] 恢复订阅 ${uid.slice(0, 8)}… → ${sid}`)
    }
    if (pruned) saveWatchedMap(activeWatches, storageAppId ? roleFile("watch.json") : undefined)
  }

  // O2（P2-4a）：恢复重启前挂起的审批（逻辑随 O7b 收进 core/permission.ts）
  perm.restore()

  // 表单跨重启恢复与首次服务端对账（补齐 restore/reconcile 已写但生产未接线的缺口）：
  // 先恢复 pending 槽使重启前的旧按钮与文字作答立即可用，再异步与服务端核对清理桌面已处理项、续交崩溃前 submitting。
  const restoredFormSessions = formBridge.restore()
  for (const sid of restoredFormSessions) void formBridge.reconcile(sid).catch(() => false)

  // 摘要镜像：启动时对全部映射会话挂常驻订阅
  mirror.ensureSubs()
  // 附件落盘：清理 7 天前的 QQ 图片与文件附件（原生附件接入）
  purgeOldQQImages()
  purgeOldQQFiles()

  const handleMessage = async (ctx: MessageContext): Promise<void> => {
    let claimedMsgId = ""
    const intentKey = intentKeyOf(ctx)
    // 会话隔离（owner 2026-11-14，DEF-qqbot-20261112-01 修法①）：锚定会话=入队快照
    // （drain 重入已带）或当前绑定；队列/忙锁按 (userId, 锚定会话) lane 粒度。
    // 声明于函数最顶：外层 catch 也引用 lane——放晚了错误路径会撞 TDZ；
    // 快照先于一切 await，之后绑定切走也不改本消息归属。
    const anchorSid = ctx.anchorSessionId ?? sessions.getSession(ctx.userId)?.sessionId ?? null
    const lane = laneOf(ctx.userId, anchorSid)
    // drain 重入/重启恢复的 ctx 已带受理账；若它在派发前的早退点（表单消费/命令/
    // 序号选择/审批挂起）被拦截，必须结清该账——否则台账残留 inflight，孤儿巡检
    // 会每 10 分钟刷一次告警（2026-11-05 实证：审批挂起导致队列 #1 卡成孤儿）。
    const releaseClaimed = (reason: SettleReason, note?: string): void => {
      if (!ctx.msgId || !claimedContexts.has(ctx)) return
      inflight.settle(ctx.msgId, undefined, reason)
      console.log(`[queue] release-early msg=${shortId(ctx.msgId)} reason=${reason}${note ? ` note=${note}` : ""}`)
    }
    const releaseAnchorClaim = (note: "anchor-conflict" | "anchor-unknown"): void => {
      if (ctx.msgId && claimedContexts.has(ctx)) {
        inflight.markStage(ctx.msgId, "claimed", { lastError: note }, { force: true })
      }
      releaseClaimed("blocked", note)
    }
    try {
      // P1 修复（2026-11-03，外部复盘核验）：拒绝时记录 openid——新用户无任何
      // 途径获取自己的 openid 填 ALLOWED_USERS，首配死锁；白名单内不打印（无需）。
      if (!isAllowedUser(ctx.userId, config.allowedUsers)) {
        console.log(`[security] 拒绝非白名单用户：openid=${ctx.userId}（把它加入 ~/.openqq/.env 的 ALLOWED_USERS 后重启即开通）`)
        await notifyUser(ctx, "你不在允许使用的名单里")
        return
      }

      const content = ctx.content.trim()
      // 纯图消息（无文字但有附件）同样放行；真空消息才丢。
      // DEF-qqbot-20261111-P2（owner 2026-11-12 裁定）：纯表情不回静默——有据提示。
      if (!content && !ctx.attachments?.length) {
        if (ctx.emojiOnly) {
          await notifyUser(ctx, "收到表情 🙂 纯表情我无法理解，请补充文字（表情+文字一起发也可以）")
        }
        return
      }
      // 记录最近消息上下文：观察/过程推送的通道选择（被动优先）
      lastCtx.set(ctx.userId, ctx)

      // 首条消息问候：跳过命令消息——/help 与问候语同源（buildHelpText），
      // 不跳过会双发相同内容（2026-11-02 用户实证：首次 /help 回复两次）。
      if (!greeted.has(ctx.userId) && !isCommand(content)) {
        greeted.add(ctx.userId)
        saveGreetedSet(greeted, storageAppId ? roleFile("greeted.json") : undefined)
        await notifyUser(ctx, buildHelpText())
      }

      // 权限审批决策优先于命令/普通消息：原 prompt 在 promptAndWait 里
      // 挂起等待该 promise（busy 检查也在其后，不会被"处理中"拒绝）。
      const decision = parsePermissionDecision(content)
      if (decision && perm.hasPending(ctx.userId)) {
        // 债务D2：不在这里发"已允许"——等 client 的 reply POST 成功回调
        //（onPermissionReplied）再确认；404（桌面已批）走 onPermissionConflict。
        perm.resolve(ctx.userId, decision)
        return
      }

      // L 项：表单作答消费（选择弹窗 A/B/C/D）。命令一律放行——表单挂起期间
      // /queue /stop 等管理命令不得被表单吞掉（DEF-qqbot-20261106-P3：表单
      // pending 曾把全部命令当答案消费，统一回「没看懂」且会话失能数分钟）。
      // 文字"允许"与表单答案的歧义：parsePermissionDecision 先行且要求存在
      // 待审权限才会消费；表单槽只消费非命令输入，互不串线。
      if (!isCommand(content) && formBridge.tryResolveText(ctx.userId, content, anchorSid ?? undefined)) {
        releaseClaimed("answered")
        return
      }

      // 2026-11-10 夜间 UAT 实证修复（135 实测「😀/status」落入聊天分支）：命令门判定
      // 前先经表情规范化——faceType 实体 + emoji 字符都剥，剥后形似命令则以命令受理。
      const gateContent = normalizeForCommandGate(content)
      if (isCommand(gateContent)) {
        const gateCtx = gateContent === content ? ctx : { ...ctx, content: gateContent }
        if (commandNeedsMirrorAnchorGate(gateContent)) {
          const decision = mirrorAnchorDecision(gateCtx, anchorSid)
          if (decision.kind === "conflict" || decision.kind === "unknown") {
            releaseAnchorClaim(decision.kind === "conflict" ? "anchor-conflict" : "anchor-unknown")
            await rejectMirrorAnchor(ctx, decision, anchorSid)
            return
          }
        }
        const reply = await handleCommand(gateCtx, commandContext)
        await notifyUser(ctx, reply)
        releaseClaimed("dropped")
        return
      }

      const pendingReply = await maybeHandlePendingSelection(ctx, commandContext)
      if (pendingReply !== null) {
        await notifyUser(ctx, pendingReply)
        releaseClaimed("dropped")
        return
      }

      // 审批待决时，同会话普通消息不进新 prompt（会话正阻塞在审批上）：
      // ① 按会话隔离——别的会话的审批不挡本会话；② 已投递过提示不重复堆卡，只明确告知未执行；
      // ③ 未投递过才经 reprompt 补发（带 origin / isCancelled）；④ 刚解决/无槽则放行到正常受理。
      const pendingPerm = perm.getPending(ctx.userId)
      if (pendingPerm && (!anchorSid || pendingPerm.request.sessionID === anchorSid)) {
        const permState = await perm.reprompt(ctx.userId, ctx)
        if (permState === "sent" || permState === "already-delivered") {
          await notifyUser(
            ctx,
            permState === "already-delivered"
              ? "⏳ 当前会话有一条审批待裁决（审批卡见上方），请先点按钮或回复「允许 / 总是 / 拒绝」。本条消息未执行；如需排在审批后执行，请用 /queue。"
              : "⏳ 当前会话有一条审批待裁决，已重发审批入口。本条消息未执行；如需排在审批后执行，请用 /queue。",
          )
          releaseClaimed("blocked", "审批挂起，消息未派发")
          return
        }
      }

      // Durable gate（修复①）：K1 跨进程 msgId 占位 + K2 同内容在途指纹——
      // 判定与写入在台账单临界区内原子完成（跨进程互斥读改写），
      // 多 believer 并发受理与「连发不同 msgId 同问」都在此拦下。
      // 回执纪律：duplicate-msgid 静默（最先放行的 believer 负责答案，本侧任何出站
      // 都是重复气泡）；duplicate-intent 给一句短提示（首投方不会发，不构成重复）。
      if (ctx.msgId) {
        if (!claimedContexts.has(ctx)) {
          const admitted = inflight.claimDetailed(
            { msgId: ctx.msgId, userId: ctx.userId, sessionId: "", text: content.slice(0, 300), at: Date.now() },
            { fingerprint: messageFingerprint(ctx.userId, intentKey) },
          )
          if (admitted === "duplicate-msgid") {
            console.log(`[bridge] 重复消息已跳过 msgId=${ctx.msgId}`)
            return
          }
          if (admitted === "duplicate-intent") {
            console.log(`[admit-dedupe] 同内容意图在途，本次重发已忽略 msgId=${ctx.msgId}`)
            // P3（2026-11-03，外部复盘核验 R4）：提示带在途内容摘要提升体感
            const pend = inflight.pending().find((e) => e.fingerprint === messageFingerprint(ctx.userId, intentKey))
            const digest = pend ? `（在途内容：${previewText(pend.text)}）` : ""
            await notifyUser(ctx, `你的相同问题正在处理中${digest}，本次重发已忽略`)
            return
          }
          claimedContexts.add(ctx)
        }
        claimedMsgId = ctx.msgId
      }

      const mirrorGate = mirrorAnchorDecision(ctx, anchorSid)
      if (mirrorGate.kind === "conflict" || mirrorGate.kind === "unknown") {
        releaseAnchorClaim(mirrorGate.kind === "conflict" ? "anchor-conflict" : "anchor-unknown")
        await rejectMirrorAnchor(ctx, mirrorGate, anchorSid)
        return
      }

      // 忙时判定：QQ 自己派发的回合与外部回合（引擎命令、桌面端、后台通知发起）一视同仁，
      // 该会话上有任一回合在途就算忙（owner 2026-12-20 裁定，缺省弹选择卡）
      const laneBusySid = anchorSid ?? sessions.getSession(ctx.userId)?.sessionId
      if (laneBusy(lane, laneBusySid) && !claimedContexts.has(ctx)) {
        const duplicateIntent = activeIntents.get(lane) === intentKey || msgQueue.hasIntent(lane, intentKey)
        if (duplicateIntent) {
          inflight.settle(ctx.msgId, undefined, "duplicate-intent") // 重复意图已有原回合负责，直接结清，禁止恢复时再跑
          console.log(`[bridge] 相同意图已在执行/队列，跳过 msgId=${ctx.msgId}`)
          return
        }
      }

      if (!ctx.attachments?.length && laneBusySid && (isProgressQueryText(ctx.content) || (rootTaskStore.hasOpen(laneBusySid) && isRootStatusQuery(ctx.content))) && (laneBusy(lane, laneBusySid) || rootTaskStore.hasOpen(laneBusySid))) {
        // 修②：纯进度/结果询问在忙时（含外部回合忙）不弹选择卡、不入队等待、不 steer 打断，立即只读回当前进度快照并结清认领账。
        console.log(`[bridge] 忙时纯进度询问只读直答 session=${shortId(laneBusySid)} msg=${shortId(ctx.msgId)}`)
        await deliverLiveSessionSnapshot(ctx, laneBusySid, { terse: true })
        releaseClaimed("answered", "progress-query-readonly")
        return
      }

      if (laneBusy(lane, laneBusySid)) {
        // 忙时行为（QQ_BUSY_DEFAULT，取值见 turn-correction.ts 的 resolveBusyMode）：
        // - ask（缺省）：文字消息先弹选择卡，点了「并入」或「排队」再处理（外部回合不被自动 steer 乱打断）；
        // - 纯外部回合导致弹卡时卡片正文标明当前跑的是外部任务及已持续时长，消除「以为上一条 QQ 任务没结束」的误认；
        // - steer：自动并入在途回合（官方 TUI「忙时 Enter steers」）；
        // - queue：直接排队，回合结束按序执行。
        // 附件消息不弹选择卡也不 steer（附件需完整派发管线下载加工），一律落排队。
        const busyMode = resolveBusyMode(process.env.QQ_BUSY_DEFAULT)
        const busySid = laneBusySid
        if (busyMode === "ask" && !ctx.attachments?.length && busySid) {
          // 待选消息的受理账保持打开（stage=held）：并入后保持 inflight 并标 steeredAt，回合真结束才结清；
          // 排队时转 queued；一直没点到时，当前回合一结束在 finally 里按排队放行，消息不丢。
          watchLane(busySid, ctx.userId)
        const choice = busyChoice.hold(lane, { ctx, anchorSid }, busySid)
          if (ctx.msgId) inflight.markStage(ctx.msgId, "held")
          if (choice.items.length === 1) {
            const extOnly = !busyUsers.has(lane) && !steeredLanes(ctx.userId).has(lane)
            const extRows = extOnly ? externalTurns.list().filter((r) => r.sessionId === busySid) : []
            const sent = await sendBusyChoiceCard(
              { appId: config.qq.appId, clientSecret: config.qq.clientSecret },
              ctx,
              choice.id,
              previewOf(ctx.content),
              0,
              extRows.length > 0 ? { externalOnly: true, externalSinceMs: Math.min(...extRows.map((r) => r.since)) } : undefined,
            )
            if (sent) return
            // 发卡失败：不再等选择，改走下面的排队路径（不丢消息）
            busyChoice.release(lane)
            if (ctx.msgId) inflight.markStage(ctx.msgId, "claimed")
            console.log(`[busy-choice] 选择卡未发出，改走排队 msg=${shortId(ctx.msgId)}`)
          } else {
            console.log(`[busy-choice] 并入待选 lane=${shortId(busySid)} msg=${shortId(ctx.msgId)} count=${choice.items.length}`)
            await notifyUser(ctx, `已加入待选（共 ${choice.items.length} 条），请点上一张卡片的按钮`)
            return
          }
        }
        if (busyMode === "steer" && !ctx.attachments?.length && busySid) {
          if (await steerIntoSession(ctx, busySid)) {
            await notifyUser(ctx, OWN_STEER_NOTICE)
            return
          }
          // steer 被拒（引擎竞态/旧版）：落回下方排队路径，不丢消息
        }
        // Q1（学习 pi-qqbot 队列 UX）：忙碌不再拒绝——FIFO 排队，回合结束自动执行
        // 自检补强：入队即下载附件——QQ 签名 URL 短时效，drain 时下载必过期
        if (ctx.attachments?.length && !ctx.preparedAttachments) {
          ctx.preparedAttachments = await prepareQQAttachments(ctx.attachments, () =>
            getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret),
          )
        }
        watchLane(anchorSid, ctx.userId)
        const queued = msgQueue.push(lane, ctx.userId, anchorSid ?? undefined, ctx)
        if (!queued) {
          if (claimedMsgId) inflight.settle(claimedMsgId, undefined, "queue-full") // 已满回执即终态，不能留账让启动对账再次执行
          console.log(`[queue] reject user=${ctx.userId.slice(0, 8)}… msg=${shortId(ctx.msgId)} reason=full size=${msgQueue.size(lane)}/${QUEUE_MAX}`)
          await notifyUser(ctx, formatQueueFullReceipt(QUEUE_MAX))
          return
        }
        if (ctx.msgId) {
          // 入队即锚定落账：queued 级也带 sessionId（重启恢复按 lane 归组）
          inflight.markStage(ctx.msgId, "queued", { queueId: queued.job.id, enqueuedAt: queued.job.enqueuedAt, ...(anchorSid ? { sessionId: anchorSid } : {}) })
        }
        console.log(
          `[queue] enqueue user=${ctx.userId.slice(0, 8)}… lane=${anchorSid ? shortId(anchorSid) : "∅"} qid=${queued.job.id} msg=${shortId(ctx.msgId)} ahead=${queued.ahead} size=${msgQueue.size(lane)}/${QUEUE_MAX}`,
        )
        // 入队前已由 claimInflight 落账；drain 重入时回填 sessionId，不重复写账。
        await notifyUser(
          ctx,
          `已排队 #${queued.job.id}（第 ${queued.ahead + 1} 位${queued.ahead > 0 ? `，前面还有 ${queued.ahead} 条` : ""}），当前任务结束后自动执行。\n发 /queue 查看队列，/stop 可中止当前任务并清空队列；想立刻把新消息并进当前任务：/amend <补充>（打断并以原指令+补充续跑）。`,
        )
        return
      }

      activeIntents.set(lane, intentKey)
      busyUsers.add(lane)

  // 修复⑦（2026-11-03）：受理即回执——前台回合立刻短句确认，消除静默期
  // （expA 实证：无受理回执时用户观感=「没有任何回复」）。Queue 路径此前
  // 已回「已排队 #N」、drain 重入已有「开始执行队列」、重派路径有「重启恢复」
  // 通知——这三处都不进本分支，同一 intent 不重复点头。
  // （同日迭代：改为开关制、默认不发——见顶部 ackReceiptEnabled。）
      if (ackReceiptEnabled && ctx.msgId && !drainReentries.has(ctx)) {
        await notifyUser(ctx, "✅ 已收到，正在处理，完成后自动回复你")
      }

      // B3（2026-10-29 同步升级）：C2C typing 指示——长回合处理中给用户
      // "对方正在输入"体感（官方 input_notify，仅 C2C；失败静默不阻塞主流程）
      // R 项：重派回合无真实 msgId（空串），跳过 typing 防无效请求
      if (ctx.type === "c2c" && ctx.msgId) {
        void getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret)
          .then((token) => getTransport().sendC2CInputNotify(token, ctx.userId, ctx.msgId, 60))
          .catch(() => {})
      }

      let sessionId = ""
      let turnStart = 0
      let trackId = "" // R 项：在途台账跟踪键（try/catch 跨块可见）
      let promptId = "" // 修复⑧：本回合 user 消息 id（直答归属锚点）
      let selfSteerTakeoverExit = false // D10：前台因自 steer 并入提前退出（finally 不在 steer 未结时提前放行其他待选）
      let anchorDirectory: string | undefined = undefined // 权限链目录（catch 转后台续作也要用，随 try 内赋值）
let rootCreatedByThisTurn = false
let promptAccepted = false
      try {
        // 会话隔离：派发跟锚定不跟漂移——锚定会话直发（哪怕绑定已切走）；
        // 无锚定（null lane，从未绑定）才 getOrCreate 解析并落新绑定。
        if (anchorSid) {
          sessionId = anchorSid
        } else {
          const session = await sessions.getOrCreate(ctx.userId)
          sessionId = session.sessionId
        }
        ctx.anchorSessionId = sessionId
        sessionLastActivity.set(sessionId, Date.now())
        // DEF-qqbot-20261112-1 同口径：权限链目录必须是「锚定会话自身」的目录——
        // 锚定≠绑定时映射缓存指向错会话，从服务端回读锚定会话目录（失败回落绑定缓存）。
        anchorDirectory = sessions.getSession(ctx.userId)?.directory
        if (sessions.getSession(ctx.userId)?.sessionId !== sessionId) {
          anchorDirectory =
            (await client.session.get({ path: { id: sessionId } }).catch(() => undefined))?.data?.location?.directory ??
            anchorDirectory
        }

        // 缺口 1（引用上下文，参考官方 quote-ref 中间件的解析思路）：本条消息的引用解析
        // 先于本条登记（顺序不可反：本条入缓存后才能被后续消息引用）
        // N 项（2026-10-30）：双通道——QQ 事件内嵌被引内容（message_type=103）
        // 为权威来源优先；缺失才回落本地缓存（跨重启/老消息引用也能解析）。
        const { quoted } = quoteContextOf(ctx)
        if (quoted) ctx.quoteText = quoted
        // 被引消息的附件（2026-12-20）：缓存命中用缓存的，否则看事件内嵌；没有就不带
        ctx.quoteAttachments = quotedAttachmentsOf(
          ctx.referencedMsgId ? resolveQuoteEntry(scopeKeyOf(ctx), ctx.referencedMsgId) : null,
          extractEmbeddedQuoteAttachments(ctx.rawEvent),
        )
        // 用户引用的是机器人自己发的消息：把它的消息 id 交给模型（撤回工具要用）
        const selfSent = ctx.referencedMsgId ? getSentIndex().find(sentTargetOf(ctx), ctx.referencedMsgId) : undefined
        if (selfSent) ctx.quotedSelfMessageId = selfSent.id
        recordMessage(scopeKeyOf(ctx), ctx.msgId, ctx.content, ctx.attachments)
        // 新回合取代旧的后台等待：仅对「窗口含自身 idle 且 settle 原子成功」的真完成补投，否则幂等 superseded 清账
        bgWaits.get(sessionId)?.cancel({ rescueCompleted: true })
        // 会话订阅通道（SSE 活性 + 同会话同用户 Set 去重不双发）；里程碑投递
        // 已改 /watch 专属（2026-10-14），此订阅只保通道不再隐式携带推送
        subscribeSession(sessionId, ctx.userId)
        // 摘要镜像：新映射会话补挂订阅；QQ 轮次在途标记（防完成后重复镜像）
        mirror.beginTurn(sessionId)
        turnStart = Date.now()
        // 原生附件接入（2026-10-14）：QQ 图片下载落盘 → prompt files；
        // 下载失败/类型不支持转成可见文字备注，绝不静默丢
        // Q1 自检补强：排队消息在入队时已预下载（防签名 URL 过期），直接复用
        const prepared = ctx.preparedAttachments ?? await prepareQQAttachments(ctx.attachments, () =>
          getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret),
        )
        const { text: promptBody, files } = augmentPromptWithAttachments(content, prepared)
        // 缺口 1：引用上文注入——让 AI 明确知道用户引用了哪条消息
        // Q4 回退（用户评审三连否）：远程备注注入会渲染成独立用户消息、造成"一事两交互"，
        // 画蛇添足。不再注入任何前缀；场景上下文如需要改走 opencode 隐式 instructions 通道。
        const quote = await quotedContextParts(ctx)
        const promptFiles = [...files, ...quote.files]
        const promptText =
          selfQuoteNote(ctx) + (quote.text ? `${quote.text}\n\n${promptBody}` : promptBody) + qqPromptHints()
        // R 项（2026-10-30）：在途台账落账——派发前记录，送达才销账；
        // 进程中途死亡时启动对账据此恢复。重派回合无真实 msgId，用合成键跟踪。
        trackId = ctx.msgId || `redispatch-${sessionId}-${turnStart}`
        inflight.record({ msgId: trackId, userId: ctx.userId, sessionId, text: content.slice(0, 300), at: Date.now() })
        inflight.markStage(trackId, "dispatched", { sessionId })
        // 原始任务归属：synthetic/后台续跑不经此处故绝不新建；纯进度查询不新建/不重置；实质任务已有未结 Root Task 时并入同一 originAt 计时
        rootSettlingSessions.add(sessionId)
        // 非纯进度询问的新实质指令：若已有未结 Root 先做新鲜度结算（已 done 的旧 Root 立即结清防跨天残留起点污染新指令）
        if (!isProgressQueryText(ctx.content) && !isRootStatusQuery(ctx.content)) {
          if (rootTaskStore.hasOpen(sessionId)) await settleRootAfterTurnEnd(sessionId)
          if (!rootTaskStore.hasOpen(sessionId)) {
            rootTaskStore.startRoot({ sessionId, userId: ctx.userId, originAt: turnStart, originMsgId: "", originPrompt: content, originTrackId: trackId })
            rootCreatedByThisTurn = true
          }
        }
        console.log(`[journal] dispatch user=${ctx.userId.slice(0, 8)}… msg=${shortId(trackId)} sid=${shortId(sessionId)}`)
        let replyText: string
        {
          replyText = await client.promptAndWait(sessionId, promptText, {
          files: promptFiles.length ? promptFiles : undefined,
          // DEF-qqbot-20261112-1：权限轮询/裁决携带会话项目目录（引擎待审按
          // location 实例分仓，裸查失明/裸 reply 404——见 design §3.6 权限实例上下文）。
          // 会话隔离：目录=锚定会话自身目录（锚定≠绑定时已从服务端回读）。
          directory: anchorDirectory,
          isSteerActive: () => steerSessionActive(sessionId),
          // D5：非自 steer 窗口封闭时由 durable.seq 连续性 + 无新 execution.started 证实「同一执行续跑」才跟随，
          // 避免把桌面端 steer 合并误判成「被新输入打断未产出」而提示用户重发。
          followMergedBoundary: () => isUnbrokenMergeContinuation(sessionId, promptId),
          onMergedTurnAnchor: (anchorUserId) => {
            if (anchorUserId) mirror.markQqPrompt(sessionId, anchorUserId)
            console.log(`[bridge] 外部并入合并回合直答完成（已登记镜像身份防摘要双发）session=${shortId(sessionId)} anchor=${shortId(anchorUserId ?? "")}`)
          },
          // 修复⑧：受领即落台账锚点 + 本地闭合变量（前台超时转后台等待要带上）
          onAccepted: (info) => {
          promptId = info.promptId
          inflight.markPromptId(trackId, info.promptId)
          promptAccepted = true
          rootTaskStore.bindOriginPrompt(sessionId, info.promptId, trackId)
          activeFgBySession.set(sessionId, { sessionId, msgId: trackId, userId: ctx.userId, promptId: info.promptId, at: turnStart })
            // DEF-20261118-P6 来源身份守卫：promptId=用户消息 id，入镜像 QQ 派发册——
            // 网关 RESUME 迟到重放的完成事件穿透时序锁后，仍被身份核对拦下（不重复摘要）。
            mirror.markQqPrompt(sessionId, info.promptId)
            console.log(`[journal] running msg=${shortId(trackId)} prompt=${shortId(info.promptId)}`)
          },
          onPermission: (req) => perm.waitForDecision(ctx, req, sessionId),
          onPermissionReplied: (d) => {
            // 拒绝与允许的后续语义不同：拒绝=该动作不执行，回合继续走其余步骤。
            const text = d === "reject"
              ? "已拒绝，该操作不会执行；AI 将继续其余步骤"
              : `已${DECISION_LABELS[d]}，AI 将继续执行…`
            void safeDeliver(ctx, text)
          },
          onPermissionConflict: (decision, req) => {
            // 门面自行放开的 waiter（桌面端已处理 / 轮询对账引擎侧已无此请求）：reply 404 属预期，
            // 不是用户点了裁决却被抢先——「拒绝却 404」告警与 10 分钟保险网都不该发。
            if (req && perm.wasReleasedByGate(req.id)) {
              console.log(`[bridge] 审批冲突（门面已放开，源头已处理），任务继续 msgId=${shortId(ctx.msgId)} request=${req.id}`)
              return
            }
            // 债务D2：请求已被其他端（桌面/自动规则）先处理——不是错误，任务继续。
            // 2026-11-05 实证修正：立即告警是净噪音（用户点击后任务正常完成仍收到
            // "状态不明请重发"的恐吓文案）。改为 10 分钟零进展保险网——届时会话仍
            // 无任何新消息才告警；任务正常产出时保持安静。
            // 2026-11-07 例外（DEF-qqbot-20261107-1）：用户点了「拒绝」却 404 =
            // 引擎先放行后执行，必须立刻明说，不能静默（否则用户误以为已阻断）。
            console.log(`[bridge] 审批冲突（他端已处理），任务继续 msgId=${shortId(ctx.msgId)} decision=${decision}`)
            const notice = formatPermissionConflictNotice(decision)
            if (notice) void safeDeliver(ctx, notice)
            const conflictAt = Date.now()
            setTimeout(() => {
              void (async () => {
                try {
                  const msgs = await fetchSessionWindow(client.session, sessionId)
                  const progressed = msgs.some((m) => (m.time?.created ?? 0) >= conflictAt)
                  if (!progressed) {
                    await safeDeliver(
                      ctx,
                      "⚠️ 该审批请求状态不明（可能在桌面端处理或已超时），且任务长时间无进展。如命令未执行，请重新发起原操作",
                    )
                  }
                } catch {
                  /* 保险网探测失败不打扰用户 */
                }
              })()
            }, 10 * 60_000).unref?.()
          },
          })
        }

        // 用户主动中止（/undo 运行中撤销；AbortMarks 按回合绑定一次性消费）：被中止回合
        // 不补发「(AI 未返回内容)」空回执，台账按 cancelled 结清（与 /stop 同口径）。
        if (abortMarks.consume(sessionId, trackId)) {
          console.log(`[bridge] 回合已被用户中止，不投递回执 msg=${shortId(trackId)} sid=${shortId(sessionId)}`)
          inflight.settle(trackId, undefined, "cancelled")
          rootTaskStore.closeRoot(sessionId, "cancelled", Date.now())
          return
        }
        let turnDelivered = false // DEF-qqbot-20261110-9：实际出站与否决定销账口径
        if (replyText.trim()) {
          // 缺口 4：AI 主动发文件——QQ_SEND_FILE 标记行拦截发送文件，剩余文本照送
          const extracted = extractSendFileMarkers(replyText)
          for (const p of extracted.paths) {
            try {
              const r = await sendLocalFileAiOnce(ctx, p, {
                getToken: () => getTransport().getAccessToken(config.qq.appId, config.qq.clientSecret),
              })
              // 跨通道去重命中（如模型已用 qq_send_file 工具发过同一文件）不再多发图片也不刷重复回执条
              if (!r.deduped) await safeDeliver(ctx, `📎 ${r.detail}`)
            } catch (error) {
              await safeDeliver(ctx, `⚠️ 发送文件失败（${p}）：${error instanceof Error ? error.message : error}`)
            }
          }
          // 超长回合可能已超被动窗口：deliver 被动失败自动降级主动，答案不丢
          // 直答出口统一脱敏（DEF-qqbot-20261106-2）：与 history/mirror/form 同一脱敏器，
          // 防 AI 复述的密钥/令牌经直答气泡明文外泄。
          // Y-1 cron 提醒（2026-11-23 学习参考 openclaw）：正文内嵌 QQBOT_PAYLOAD 标记
          // → 注册一次性提醒并剥离标记；剥净为空则以确认句回执（不留脚手架痕迹）。
          let outboundText = extracted.text
          const cronHit = parseCronReminder(extracted.text, Date.now())
          if (cronHit) {
            const okCron = registerCron(ctx.userId, cronHit)
            const when = new Date(cronHit.atMs).toLocaleString("zh-CN", { hour12: false })
            outboundText = cronHit.cleanedText ||
              (okCron ? `⏰ 好的，已设置提醒（${when}）：${cronHit.reminderText}` : "⚠️ 提醒设置失败（同时在册超限），请重试")
          }
          if (outboundText.trim()) turnDelivered = await safeDeliver(ctx, redactSecrets(outboundText))
        }
        // DEF-qqbot-20261110-9（2026-11-10 回归实证）：有正文但被 24h 去重拦截时
        // 不得记 answered——那是「台账假已答、用户侧零内容」。改记 error 并给用户交代。
        // 会话隔离（owner 2026-11-14）：推送门拦截≠未送达——结果已入锚定会话历史
        // （QQ 只呈现当前绑定会话），按 answered 结清；仅 24h 去重拦截记 error。
        if (replyText.trim() && !turnDelivered) {
          if (ctx.anchorSessionId && !isBoundSession(ctx.userId, ctx.anchorSessionId)) {
            console.log(`[push-gate] 回合结果按历史可回读结清 answered msg=${shortId(trackId)}`)
            inflight.settle(trackId, undefined, "answered")
          } else if (consumePartialFailure(ctx)) {
            // 部分失败告警已由 delivery 发出；不得再冒称「24h 同文去重」。
            inflight.settle(trackId, undefined, "error")
            console.log(`[journal] 分片部分失败结清 error msg=${shortId(trackId)}`)
          } else {
            await safeDeliver(ctx, "⚠️ 本轮结果与 24h 内已发送内容重复，已被防重拦截（未重复投递）。如非预期请重发或换个说法")
            inflight.settle(trackId, undefined, "error")
          }
        } else {
          inflight.settle(trackId, undefined, "answered")
        }
        await settleRootAfterTurnEnd(sessionId)
      } catch (error) {
        // 预建 Root 后引擎始终未受理（会话忙/网络/超限拒绝）：撤销预建 Root 不冒称任务已建，也绝不在 catch 里后续回填其他轮 promptId
        if (rootCreatedByThisTurn && !promptAccepted) rootTaskStore.discardRoot(sessionId)
        // 用户主动中止后的异常收尾同口径：不报错、不转后台，台账按 cancelled 结清
        if (abortMarks.consume(sessionId, trackId)) {
          console.log(`[bridge] 回合已被用户中止（异常收尾静默），不投递回执 msg=${shortId(trackId)} sid=${shortId(sessionId)}`)
          inflight.settle(trackId, undefined, "cancelled")
          rootTaskStore.closeRoot(sessionId, "cancelled", Date.now())
          return
        }
        if (error instanceof TurnInterruptedError) {
          // 非 bot /stop 发起的打断（桌面端中止/引擎 interrupt）：先原子销 cancelled 赢得结清权才提示，防与 /amend/reaper 已发提示双发
          if (!inflight.settle(trackId, undefined, "cancelled")) {
            console.log(`[bridge] 前台中止结清权已被他方取得，不重复投递 msg=${shortId(trackId)}`)
            return
          }
          await safeDeliver(ctx, formatTurnInterruptedNotice("foreground")).catch(() => {})
          await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: "回合被中止（未继续推进）", notifiedAt: Date.now() })
          return
        }
        if (error instanceof TurnFailedError) {
          // 模型回合显式失败（如 429 限额/401 鉴权）：先原子销 error 赢得结清权再发救援/失败话术，绝不冒充 answered 或重复提示
          const notice = error.partialText
            ? `${formatTurnFailureNotice(error.info, "foreground")}\n\n模型中断前已产出内容（可能不完整，仅供参考）：\n\n${error.partialText}`
            : formatTurnFailureNotice(error.info, "foreground")
          console.error(`[bridge] 模型回合执行失败 sid=${shortId(sessionId)} msg=${shortId(trackId)}: ${toErrorMessage(error)}`)
          if (!inflight.settle(trackId, undefined, "error")) {
            console.log(`[bridge] 前台失败结清权已被他方取得，不重复投递 msg=${shortId(trackId)}`)
            return
          }
          await safeDeliver(ctx, redactSecrets(notice)).catch(() => {})
          await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: error.info.errorMessage || toErrorMessage(error), notifiedAt: Date.now() })
          return
        }
        if (error instanceof SupersededError) {
          // D6 防线：自 steer 归属只认「切窗的下一 user id 是不是本 bot 发出的 steer promptId」（或跟踪器仍在途），
          // 不再用 10 分钟 TTL 粗标记猜——正常完成/被 stop 清掉的 steer 残留标记绝不吞后续真正的外部接管。
          let probeMsgs: SessionMessage[] = []
          let probeOk = false
          try {
            probeMsgs = await fetchSessionWindow(client.session, sessionId, { promptId })
            probeOk = true
          } catch {
            /* 探测失败按无 rescue 正文处理 */
          }
          let cuttingUserId: string | undefined
          if (probeOk) {
            const ordered = chronologicalMessages(probeMsgs, { reverseWhenUntimed: false })
            const uIdx = locatePromptAnchorIndex(ordered, promptId, 0)
            if (uIdx >= 0) {
              const { end } = slicePromptWindow(ordered, uIdx)
              cuttingUserId = end < ordered.length ? ordered[end]?.id : undefined
            }
          }
          const ownSteerTakeover =
            steerSessionActive(sessionId) ||
            (cuttingUserId !== undefined && steerMarks.hasSteerPrompt(sessionId, cuttingUserId))
          steerMarks.consume(sessionId) // 清理旧 TTL 标记，绝不留给下一次无关 SupersededError
          if (ownSteerTakeover) {
            selfSteerTakeoverExit = true
            console.log(`[bridge] 回合被自 steer 并入接管（合并终稿由 steer 跟踪统一回传）msg=${shortId(trackId)} sid=${shortId(sessionId)}`)
            inflight.settle(trackId, undefined, "superseded")
            return
          }
          // DEF-qqbot-20261107-P2：同会话新输入（桌面端/他端直注）接管了本回合——
          // runner 接管语义下本回合已被打断且不会有正文。给用户可见交代并按
          // superseded 销账：不转后台（任务已死，「继续执行」是谎言）、不占位符、
          // 不挂 30 分钟超时。账本结清后 finally 正常 drain 队列。
          // 自检加固（封闭边界判 superseded 后）：抢救补投只认 boundary 内有自身 idle 终结标记的真完成回合，
          // 严禁把被新 user 切开的半路纯文本进展冒称「上一回合已完成」。
          let rescuedText = ""
          if (probeOk) {
            const turn = turnStateOf(probeMsgs, promptId, 0)
            if (turn.hasIdle && turn.text && resolveTurnEndKind(turn) === "ok") rescuedText = turn.text
          }
          if (rescuedText) {
            console.log(`[bridge] 前台接管前抢救：回合已完成未投递，先补投 msg=${shortId(trackId)}`)
            await safeDeliver(ctx, `📤 你发来新消息前，上一回合已完成，结果如下：\n\n${rescuedText}`).catch(() => {})
            inflight.settle(trackId, undefined, "answered")
          } else {
            // 此处已到外部接管分支（ownSteerMarked=false 且无在途 steer），只发外部接管提示。
            const notice = supersedeNoticeFor("external")
            console.log(`[bridge] 回合被同会话新输入接管（superseded）msg=${shortId(trackId)} sid=${shortId(sessionId)} notice=${notice ? "external" : "own-steer-silent"}`)
            if (notice) await safeDeliver(ctx, notice)
            inflight.settle(trackId, undefined, "superseded")
          }
      } else if (sessionId && turnStart > 0 && error instanceof Error && error.message.includes("响应超时")) {
        // 前台时限到 ≠ 放弃：任务继续跑，转入后台等待（SSE + 1 分钟轮询兜底，最长 24 小时），完成时回传结果。
        // 交接提示「已转后台等待」也是过程消息，必须服从同一 15 分钟间隔：
        // - 距上一条过程消息已满 15 分钟 → 发出并把它记为一条过程消息（推进钟的 lastNoticeAt）；
        // - 不足 15 分钟（如刚发过前台心跳）→ 不单独发这条交接气泡，静默转后台，由原节拍继续；
        // - progressHandoffSessions 占位贯穿整个 await 与 startBackgroundWait（同步注册 bgWaits 后才在 finally 释放），
        //   防止统一 tick 在这段窗口内插发一条前台简报。
        progressHandoffSessions.add(sessionId)
        try {
          const clock = progressClocks.get(sessionId)
          // 在飞的前台简报（inFlight=true）正在送达途中：跳过交接泡让它自己送达，finish 会把共享钟 lastNoticeAt
          // 更新为该简报的真实完成时刻（bg reanchor 沿用），下一拍距它满 15 分钟再发——两条消息不会背靠背。
          if (!clock || (!clock.inFlight && Date.now() - clock.lastNoticeAt >= BG_HEARTBEAT_MS)) {
            if (clock) clock.lastAttemptAt = Date.now()
            const handoffSent = await safeDeliver(
              ctx,
              "⏳ 回合超过前台时限，已转后台等待：任务继续执行，完成即回传结果（最长 24 小时）。期间可用 /history 查看进展。",
            )
            if (clock && handoffSent) clock.lastNoticeAt = Date.now()
          }
          // R 项：不销账——bgWait 完成投递时才销（完成前死亡由启动对账接管）。
          startBackgroundWait(sessionId, ctx, turnStart, trackId, promptId, turnStart, anchorDirectory)
        } finally {
          progressHandoffSessions.delete(sessionId)
        }
        } else if (isSessionBusyError(error)) {
          // 会话被占用（-32603，可能来自桌面端/他端并发）。不再把 Internal error 原样
          // 甩给用户，给可操作路径；每用户串行队列已挡掉我方自撞，这条只兜他端占用。
          console.error(`[bridge] 会话被占用（active prompt）sid=${shortId(sessionId)}: ${toErrorMessage(error)}`)
          await safeDeliver(
            ctx,
            "⏳ 该会话正有回合在执行（可能是桌面端在跑，或上一轮尚未结束），本轮未重复发起。\n发 /stop 可中止当前回合后重试。",
          )
          inflight.settle(trackId, undefined, "error")
        } else {
          // Q3：额度/鉴权错误给救援话术（报类别+原文+恢复路径），不死胡同报错
          const errText = toErrorMessage(error)
          const rescue = rescueText(classifyProviderError(errText), errText)
          await safeDeliver(ctx, rescue ?? `处理失败：${errText}`)
          inflight.settle(trackId, undefined, "error") // R 项：失败反馈已送达 = 终态，销账
          if (promptAccepted) await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: errText, notifiedAt: Date.now() })
        }
      } finally {
        if (sessionId) unsubscribeSession(sessionId, ctx.userId) // /watch 若仍挂着则保留订阅
        // 镜像解锁：转后台的任务由 bgWait 完成时解锁，其余延迟 5 秒（SSE 事件宽限）
        if (sessionId && !bgWaits.has(sessionId)) mirror.scheduleUnlock(sessionId)
        // 会话隔离：释放本消息 lane；派发解析出的会话与锚定不同（null lane 新建会话）时一并释放
        busyUsers.delete(lane)
        if (sessionId && laneOf(ctx.userId, sessionId) !== lane) busyUsers.delete(laneOf(ctx.userId, sessionId))
        // 只删自己注册的句柄：避免旧回合迟到的 finally 误删新回合注册项
        if (sessionId && activeFgBySession.get(sessionId)?.msgId === trackId) activeFgBySession.delete(sessionId)
        if (sessionId) rootSettlingSessions.delete(sessionId)
        // 忙时选择：回合真结束而用户还没点按钮才按排队放行；
        // D10：若本次退出是自 steer 并入接管且合并回合仍在途，任务并未结束——保留待选槽与按钮卡给 steer 跟踪器收口放行。
        if (!(selfSteerTakeoverExit && steerSessionActive(sessionId))) await releaseHeldAsQueued(lane)
        if (activeIntents.get(lane) === intentKey) activeIntents.delete(lane)
        // 队列完成回执（默认关闭）：只对 drain 重入的条目发，普通消息不刷屏。
        const finishedQueueId = queueIdOfCtx.get(ctx)
        if (finishedQueueId !== undefined && QUEUE_RECEIPTS_ENABLED) {
          await notifyUser(ctx, `队列 #${finishedQueueId} 完成（剩余 ${msgQueue.sizeUser(ctx.userId)} 条）`)
        }
        // Q1：回合结束（成功/失败/转后台）→ 自动执行该 lane 下一条；
        // 转后台等待的会话保持串行——由 bgWait 完成时再 drain（不与前序后台任务并发）
        if (sessionId && !bgWaits.has(sessionId)) void drainQueue(ctx.userId, sessionId)
      }
    } catch (error) {
      // 认领后、内层回合兜底之前的异常（如排队附件预下载失败）也必须结清，
      // 否则重启对账会把已反馈失败的消息再执行一次。
      if (claimedMsgId) inflight.settle(claimedMsgId, undefined, "error")
      if (activeIntents.get(lane) === intentKey) activeIntents.delete(lane)
      console.error("[bridge] handleMessage failed:", error)
      try {
        await sendReply(ctx, `处理消息失败：${toErrorMessage(error)}`)
      } catch (replyError) {
        console.error("[bridge] failed to send error reply:", replyError)
      }
    }
  }

  // R 项（2026-10-30 重启丢消息事故修复）：启动对账——查在途台账里"已派发未销账"
  // 的回合，按会话历史分类处置：已有答案→补投；仍在执行→重挂后台等待；
  // 从未到达 opencode→窗口内自动重派（超期通知请用户重发）。
  // 2026-11-05（队列/台账可观测性）：从未进会话的在途账 = 重启前还在排队，
  // 先按 enqueuedAt/at 重建内存队列（保留 #id 与顺序），不再直接结清丢弃。
  async function recoverInflightRounds(): Promise<void> {
    const pending = inflight.pending()
    if (pending.length === 0) return
    console.log(`[bridge] 启动对账：${pending.length} 条在途消息待恢复`)

    const restoreWindow = redispatchMaxAgeMs()
    const restorable = new Set<string>()
    const queueCandidates = pending.filter(
      (e) => !e.sessionId && !e.promptId && Date.now() - e.at <= restoreWindow,
    )
    if (queueCandidates.length > 0) {
      // 会话隔离（owner 2026-11-14）：按 (userId, 锚定 sessionId) 分 lane 重建——
      // 2026-11-14 起 queued 级入队即落 sessionId 快照；旧账无 sessionId 归 null lane。
      const byLane = new Map<string, InflightEntry[]>()
      for (const e of queueCandidates) {
        const lk = laneOf(e.userId, e.sessionId)
        const list = byLane.get(lk) ?? []
        list.push(e)
        byLane.set(lk, list)
      }
      for (const [lk, list] of byLane) {
        const uid = userIdOfLane(lk)
        list.sort((a, b) => (a.enqueuedAt ?? a.at) - (b.enqueuedAt ?? b.at))
        const jobs = list.map((e) => ({
          ...(e.queueId !== undefined ? { id: e.queueId } : {}),
          // 锚定取条目自身会话（QQ_LANE_SCOPE=per-peer 时同 lane 混多会话，lane 级 sid 为空会丢锚）
          ...(e.sessionId ? { sessionId: e.sessionId } : {}),
          ctx: {
            type: "c2c" as const,
            userId: uid,
            msgId: e.msgId,
            content: e.text,
            timestamp: String(e.at),
            ...(e.sessionId ? { anchorSessionId: e.sessionId } : {}),
          },
          text: e.text,
          enqueuedAt: e.enqueuedAt ?? e.at,
        }))
        const restored = msgQueue.restore(lk, uid, sessionIdOfLane(lk), jobs)
        if (restored > 0) {
          const restoredJobs = msgQueue.list(lk).slice(-restored)
          for (const job of restoredJobs) {
            // drain 重入必须跳过重复认领，否则 duplicate-msgid 会把恢复条目静默丢掉。
            claimedContexts.add(job.ctx)
            // force：旧 stage（如 dispatched 空账）在进程换代后不再可信，恢复即回到 queued。
            // 会话回填取 job 锚定（QQ_LANE_SCOPE=user 时 lane 级 sid 为空，锚在 job 上）
            const jobSid = job.sessionId
            inflight.markStage(job.ctx.msgId, "queued", { queueId: job.id, enqueuedAt: job.enqueuedAt, ...(jobSid ? { sessionId: jobSid } : {}) }, { force: true })
            restorable.add(job.ctx.msgId)
          }
          console.log(
            `[queue] restore user=${uid.slice(0, 8)}… lane=${sessionIdOfLane(lk) ? shortId(sessionIdOfLane(lk)!) : "∅"} count=${restored} window=${Math.round(restoreWindow / 60_000)}m`,
          )
          await deliver(
            ctxForUser(uid),
            `🔄 重启恢复：${restored} 条排队消息已恢复（发 /queue 查看；/queue clear 可清空）`,
          )
        }
      }
    }

    // DEF 队列容量拒收文案误标修复（owner 2026-11-14「全修剩下缺陷」批，P6）：
    // 窗口内候选被 QUEUE_MAX 截断的真实原因=队列已满，非「超过恢复窗口」——先单独结清
    // queue-full + 准确文案，防止流进下方空账分支吃误标归因（00:24 seed 实测 27 进 20 截 7）。
    const capacityRejected = queueCandidates.filter((e) => !restorable.has(e.msgId))
    if (capacityRejected.length > 0) {
      const byUser = new Map<string, InflightEntry[]>()
      for (const e of capacityRejected) {
        const list = byUser.get(e.userId) ?? []
        list.push(e)
        byUser.set(e.userId, list)
      }
      for (const [uid, list] of byUser) {
        const first = list[0]!
        const preview = first.text.length > 50 ? `${first.text.slice(0, 50)}…` : first.text
        await deliver(
          ctxForUser(uid),
          `🔄 重启恢复：${list.length} 条排队消息因队列已满（上限 ${QUEUE_MAX} 条）未恢复（如「${preview}」）。等队列消化后再发，或 /queue clear 后重发`,
        )
      }
      for (const e of capacityRejected) {
        inflight.settle(e.msgId, undefined, "queue-full")
        console.log(`[bridge] 启动对账：容量拒收结清 queue-full msgId=${e.msgId}`)
      }
    }

    // D2 防线：steer 并入未结项（steeredAt）由 steer 跟踪器专管恢复，绝不走通用 classifyInflight 模糊对账。
    // 引擎 inbox 删除仅两条路径：projectDelivered（与 cH 消息插入同事务）与 projectCancelled（显式取消）。
    // 故某 steer promptId 在「消息表与 inbox 双侧均无」= 已被取消或撤销，绝非链路丢失——绝不自动重派（防双执行、
    // 尊重取消），按 cancelled 结清并如实告知；仍在 inbox / 已在消息表 / inbox 状态未知的，一律重挂 steer 跟踪器。
    const steeredHandled = new Set<string>()
    const steeredBySession = new Map<string, InflightEntry[]>()
    for (const e of pending) {
      if (e.steeredAt === undefined || !e.sessionId || restorable.has(e.msgId)) continue
      steeredHandled.add(e.msgId)
      const list = steeredBySession.get(e.sessionId) ?? []
      list.push(e)
      steeredBySession.set(e.sessionId, list)
    }
    for (const [sid, entries] of steeredBySession) {
      const freshEntries: InflightEntry[] = []
      for (const e of entries) {
        if (Date.now() - e.at > INFLIGHT_MAX_AGE_MS) {
          inflight.settle(e.msgId, e.attemptId, "expired")
        } else {
          freshEntries.push(e)
        }
      }
      if (freshEntries.length === 0) {
        await cancelInboxPrompts(sid, entries.map((e) => e.promptId).filter((x): x is string => !!x))
        continue
      }
      let msgs: SessionMessage[]
      try {
        msgs = await fetchSessionWindow(client.session, sid)
      } catch (error) {
        // 探针失败不动账不重派（保守保留在途账，防误杀/误补）
        console.error(`[bridge] 启动对账：steer 会话历史读取失败，保留原账不动 sid=${shortId(sid)}:`, toErrorMessage(error))
        continue
      }
      const inboxIds = await fetchInboxIdsSafe(sid)
      const messageUserIds = new Set(msgs.filter((m) => m.type === "user" && m.id).map((m) => m.id as string))
      const keepTrack: InflightEntry[] = []
      const confirmedGone: InflightEntry[] = []
      for (const e of freshEntries) {
        const pid = e.promptId ?? ""
        const inMessages = pid ? messageUserIds.has(pid) : false
        const inInbox = inboxIds !== undefined && pid ? inboxIds.includes(pid) : false
        if (pid && !inMessages && inboxIds !== undefined && !inInbox) confirmedGone.push(e)
        else keepTrack.push(e)
      }
      for (const e of confirmedGone) {
        inflight.settle(e.msgId, e.attemptId, "cancelled")
        const ctx: MessageContext = { type: "c2c", userId: e.userId, msgId: "", content: e.text }
        await deliver(
          ctx,
          `⚠️ 重启核对：你并入的一条指令已不在会话消息与引擎待投递队列中（可能已被取消或撤销），为避免重复执行未自动重发；如仍需处理请重发：「${e.text.length > 50 ? `${e.text.slice(0, 50)}…` : e.text}」`,
        )
        console.log(`[bridge] 启动对账：steer 双侧确认不在册（取消/撤销），按 cancelled 结清不重派 msgId=${e.msgId}`)
      }
      if (keepTrack.length > 0) {
        mirror.beginTurn(sid)
        for (const e of keepTrack) {
          if (e.promptId) mirror.markQqPrompt(sid, e.promptId)
          const trackCtx: MessageContext = {
            type: "c2c",
            userId: e.userId,
            msgId: e.msgId,
            content: e.text,
            timestamp: String(e.at),
            anchorSessionId: sid,
          }
          trackSteeredEntry(trackCtx, sid, e.promptId ?? "", e.steeredAt ?? e.at)
        }
        console.log(`[bridge] 启动对账：steer 在途项已重挂 steer 跟踪 session=${shortId(sid)} count=${keepTrack.length}`)
        void checkSteerWatch(sid)
      }
    }

    for (const entry of pending) {
      if (restorable.has(entry.msgId) || steeredHandled.has(entry.msgId)) continue
      const ageMs = Date.now() - entry.at
      if (ageMs > INFLIGHT_MAX_AGE_MS) {
        inflight.settle(entry.msgId, undefined, "expired") // 超 24h：清账不追溯
        continue
      }
      // 恢复投递走主动通道（原 msgId 的被动窗口早已过期）
      const ctx: MessageContext = { type: "c2c", userId: entry.userId, msgId: "", content: entry.text }
      // 修复③（2026-11-03）：排队空账治本——sessionId 为空=「从未进过会话」。
      // 2026-11-05：窗口内的已在上方恢复进队列；走到这里的只剩超窗空账，只清账通知。
      if (!entry.sessionId) {
        inflight.settle(entry.msgId, undefined, "expired")
        await deliver(
          ctx,
          `⚠️ 重启前队列里有一条消息超过恢复窗口未执行（「${entry.text.length > 50 ? `${entry.text.slice(0, 50)}…` : entry.text}」）。为避免执行陈旧意图未自动重派，需要的话请重发一次`,
        )
        console.log(`[bridge] 启动对账：超窗排队空账已通知销账 msgId=${entry.msgId}`)
        continue
      }
      try {
        const listJson = { data: await fetchRecoveryMessages(client, entry.sessionId) }
        const cls = classifyInflight(entry, listJson.data)
        if (cls.kind === "answered") {
          await deliver(ctx, `🔄 重启补投：你之前的消息已有答案\n\n${cls.answer}`)
          inflight.settle(entry.msgId, undefined, "answered")
          console.log(`[bridge] 启动对账：已补投答案 msgId=${entry.msgId}`)
        } else if (cls.kind === "running") {
          // 2026-11-09 透明度补强：原执行进程已死时，回合「存活」以服务端为准——
          // 后台等待有 REST 轮询兜底，但不再是「同一个活着的回合」，日志必须说清。
          if (entry.ownerPid !== undefined && !isPidAlive(entry.ownerPid)) {
            console.log(
              `[bridge] 启动对账：原执行进程 ${entry.ownerPid} 已退出，回合状态以服务端会话为准（后台等待+轮询兜底）msgId=${entry.msgId}`,
            )
          }
          // 跨重启也要保持 QQ 回合同一身份：后台直答完成时，镜像不得再投摘要。
          mirror.beginTurn(entry.sessionId)
          // DEF-20261118-P6：重挂的后台回合同属 QQ 派发来源，promptId 一并入册——
          // 重启后 RESUME 重放的完成事件同样被身份守卫拦下。
          if (entry.promptId) mirror.markQqPrompt(entry.sessionId, entry.promptId)
          // 不单独发“仍在执行”通知；完成时统一回传最终答案，避免通知也占一条回复。
          // 续作次数从台账 resumeCount 续算（重启不洗白 owner「单任务续作≤3次」裁定）。
          startBackgroundWait(
            entry.sessionId,
            ctx,
            entry.at,
            entry.msgId,
            entry.promptId ?? "",
            entry.at,
            sessions.getSession(entry.userId)?.directory,
            entry.resumeCount ?? 0,
          )
          console.log(`[bridge] 启动对账：在途任务已重挂后台等待 msgId=${entry.msgId}`)
        } else if (ageMs <= redispatchMaxAgeMs()) {
          inflight.settle(entry.msgId, undefined, "redispatch") // 旧账结清，重派回合走新账（合成 trackId）
          await deliver(ctx, `🔄 重启恢复：重新处理你之前的消息「${entry.text.length > 50 ? `${entry.text.slice(0, 50)}…` : entry.text}」`)
          // 会话隔离：非 steered 丢失重派也跟随台账原 sessionId（用户重启期间切了绑定也不漂到新会话）
          void handleMessage({ ...ctx, ...(entry.sessionId ? { anchorSessionId: entry.sessionId } : {}) })
          console.log(`[bridge] 启动对账：丢失消息已重派 msgId=${entry.msgId}`)
        } else {
          await deliver(ctx, `⚠️ 此前重启期间丢失一条你的消息「${entry.text.length > 50 ? `${entry.text.slice(0, 50)}…` : entry.text}」（超过自动重派窗口未重发），需要的话请重发一次`)
          inflight.settle(entry.msgId, undefined, "expired")
          console.log(`[bridge] 启动对账：超期消息仅通知 msgId=${entry.msgId}`)
        }
      } catch (error) {
        console.error(`[bridge] 启动对账单条失败 msgId=${entry.msgId}:`, error)
      }
    }
  }

  // Q1：队列 drain——取该 (用户,会话) lane 队首重走完整管线。draining 防重入；
  // handleMessage 自身的 finally 会继续 drain 下一条（链式）。
  // 会话隔离（owner 2026-11-14）：drain 只动指定 lane；锚定随 ctx 传递——
  // 排队期间绑定切走也按入队锚定派发（消息跟原会话，不跟漂移的绑定）。
  async function drainQueue(userId: string, sessionId?: string): Promise<void> {
    const lane = laneOf(userId, sessionId)
    // DEF-20261118-P5 可观测性补强（19:02–19:33 实证：lane「卡住」19 分钟零日志，
    // 事后归因只能靠读码——三道守卫静默 return 是排障黑洞）。守卫跳过分级打印：
    // draining=同 lane 排水未结束（正常并发，debug 级）；busy/pending=真阻塞信号。
    if (draining.has(lane)) {
      console.log(`[queue] drain-skip reason=draining user=${userId.slice(0, 8)}… lane=${sessionId ? shortId(sessionId) : "∅"}`)
      return
    }
    if (laneBusy(lane, sessionId ?? sessions.getSession(userId)?.sessionId)) {
      console.log(`[queue] drain-skip reason=busy user=${userId.slice(0, 8)}… lane=${sessionId ? shortId(sessionId) : "∅"}`)
      return
    }
    if (undoHolds.has(lane)) {
      console.log(`[queue] drain-skip reason=undo user=${userId.slice(0, 8)}… lane=${sessionId ? shortId(sessionId) : "∅"}`)
      return
    }
    // 审批挂起时不出队：此时出队只会被 handleMessage 的 pendingPerm 早退吞掉并结清
    // （消息白排队）。等挂起审批的回合走完 finally 自然会再次 drain。
    // 会话隔离：只有挂起审批属于本 lane 的会话才挡本 lane（其他会话的审批不挡）。
    const pending = perm.getPending(userId)
    if (pending && (!sessionId || pending.request.sessionID === sessionId)) {
      console.log(`[queue] drain-skip reason=pending-perm user=${userId.slice(0, 8)}… lane=${sessionId ? shortId(sessionId) : "∅"} request=${pending.request.id}`)
      return
    }
    const job = msgQueue.shift(lane)
    if (!job) return
    draining.add(lane)
    queueIdOfCtx.set(job.ctx, job.id)
    if (job.sessionId) job.ctx.anchorSessionId = job.ctx.anchorSessionId ?? job.sessionId
    if (job.ctx.msgId) inflight.markStage(job.ctx.msgId, "dispatched", { queueId: job.id })
    const remain = msgQueue.size(lane)
    console.log(`[queue] drain-start user=${userId.slice(0, 8)}… lane=${sessionId ? shortId(sessionId) : "∅"} qid=${job.id} remain=${remain}`)
    try {
      await notifyUser(job.ctx, `开始执行队列 #${job.id}（剩余 ${remain} 条）`)
      drainReentries.add(job.ctx) // 修复⑦：drain 重入跳过受理回执
      await handleMessage(job.ctx)
    } catch (error) {
      console.error("[bridge] 队列执行失败:", error)
    } finally {
      draining.delete(lane)
      console.log(`[queue] drain-done user=${userId.slice(0, 8)}… qid=${job.id} remain=${msgQueue.size(lane)}`)
      if (msgQueue.size(lane) > 0 && !laneBusy(lane, sessionId ?? sessions.getSession(userId)?.sessionId)) void drainQueue(userId, sessionId)
    }
  }

  const inboxReadWarnAt = new Map<string, number>()

  /** 读取引擎 inbox 未投递项 id：成功返回数组（含空数组）；接口不可用/瞬时失败返回 undefined（=未知，调用方保守不误判）。 */
  async function fetchInboxIdsSafe(sessionId: string): Promise<string[] | undefined> {
    const fn = client.session.inboxList
    if (typeof fn !== "function") return undefined
    try {
      const res = await fn({ path: { id: sessionId } })
      const list = Array.isArray(res?.data) ? res.data : []
      return list.map((it) => it?.id).filter((x): x is string => typeof x === "string" && x.length > 0)
    } catch (error) {
      const now = Date.now()
      if (now - (inboxReadWarnAt.get(sessionId) ?? 0) > 10 * 60_000) {
        inboxReadWarnAt.set(sessionId, now)
        console.log(`[bridge] 读取引擎 inbox 失败（按状态未知保守处理，不误判未投递）session=${shortId(sessionId)}: ${toErrorMessage(error)}`)
      }
      return undefined
    }
  }

  /** 取消仍滞留在引擎 inbox 的指定未投递项（先核对 inbox 名单只删仍滞留的，不动已投递回合；尽力而为不抛错）。 */
  async function cancelInboxPrompts(sessionId: string, promptIds: readonly string[]): Promise<number> {
    const cancelFn = client.session.inboxCancel
    if (typeof cancelFn !== "function") return 0
    const uniq = [...new Set(promptIds.filter((x): x is string => typeof x === "string" && x.length > 0))]
    if (uniq.length === 0) return 0
    const inboxIds = await fetchInboxIdsSafe(sessionId)
    if (inboxIds === undefined) return 0 // inbox 名单不可知时不盲删，避免误动他端项
    const targets = uniq.filter((id) => inboxIds.includes(id))
    let cancelled = 0
    for (const id of targets) {
      try {
        await cancelFn({ path: { id: sessionId, inboxID: id } })
        cancelled++
      } catch {
        // 并发已投递或已取消则忽略（引擎 projectCancelled 自带幂等保护）
      }
    }
    if (targets.length > 0) {
      console.log(`[bridge] 引擎 inbox 未投递 steer 清理 session=${shortId(sessionId)} targets=${targets.length} cancelled=${cancelled}`)
    }
    return cancelled
  }

  /** 收集本会话当前在册/在跟踪的本 bot steered promptId（供 /stop 等清理引擎 inbox 残留用）。 */
  function pendingSteerPromptIdsOf(sessionId: string): string[] {
    const ids = new Set<string>()
    for (const e of inflight.pending()) {
      if (e.sessionId === sessionId && e.steeredAt !== undefined && e.promptId) ids.add(e.promptId)
    }
    const w = steerWatches.get(sessionId)
    if (w) for (const item of w.items.values()) if (item.promptId) ids.add(item.promptId)
    return [...ids]
  }

  function releaseSteeredSessionQueues(sessionId: string): void {
    const watchers = new Set([...usersOfSession(sessionId), ...(laneWatchers.get(sessionId) ?? [])])
    for (const uid of watchers) {
      const lk = laneOf(uid, sessionId)
      void releaseHeldAsQueued(lk).then(() => drainQueue(uid, sessionId))
    }
  }

  function teardownSteerWatch(sessionId: string): void {
    const w = steerWatches.get(sessionId)
    if (!w) return
    clearInterval(w.timer)
    try { w.unsub() } catch { /* 退订失败不阻断收尾 */ }
    steerWatches.delete(sessionId)
  }

  function trackSteeredEntry(ctx: MessageContext, sessionId: string, promptId: string, baseline: number): void {
    if (!ctx.msgId) return
    const trackedCtx: MessageContext = { ...ctx, anchorSessionId: sessionId }
    const existing = steerWatches.get(sessionId)
    if (existing) {
      existing.items.set(ctx.msgId, { promptId, baseline, ctx: trackedCtx })
      // D3：新并入项加入时清掉旧 SSE 信号残留，防把上一次 idle 的 signalIdle 套到新的未投递项上
      existing.sseIdleAt = 0
      existing.sseOutcome = ""
      void checkSteerWatch(sessionId)
      return
    }
    const pollMs = resolveSteerPollMs(process.env.QQ_STEER_POLL_MS)
    const items = new Map<string, { promptId: string; baseline: number; ctx: MessageContext }>()
    items.set(ctx.msgId, { promptId, baseline, ctx: trackedCtx })
    const w: SteerSessionWatch = {
      items,
      timer: setInterval(() => void checkSteerWatch(sessionId), pollMs),
      unsub: () => {},
      checking: false,
      sseIdleAt: 0,
      sseOutcome: "",
    }
    w.unsub = eventStream.subscribe(sessionId, (ev) => {
      if (
        ev.type === "session.idle" ||
        ev.type === "session.execution.succeeded" ||
        ev.type === "session.execution.failed" ||
        ev.type === "session.execution.interrupted"
      ) {
        w.sseIdleAt = Date.now()
        w.sseOutcome =
          ev.type === "session.execution.interrupted"
            ? "interrupted"
            : ev.type === "session.execution.failed"
              ? "failed"
              : "succeeded"
        void checkSteerWatch(sessionId)
      }
    })
    w.timer.unref?.()
    steerWatches.set(sessionId, w)
    void checkSteerWatch(sessionId)
  }

  /**
   * steer 完成核对（SSE 触发 + 周期轮询）：只对仍在台账 in-flight 的 steered 条目结算。
   * 外部已销账（/stop cancelled、/ledger 人工结清等）只摘跟踪不重复投递。
   */
  async function checkSteerWatch(sessionId: string): Promise<void> {
    const w = steerWatches.get(sessionId)
    if (!w || w.checking) return
    w.checking = true
    try {
      const initialPending = inflight.pending().filter((e) => e.sessionId === sessionId && e.steeredAt !== undefined)
      if (initialPending.length === 0) {
        teardownSteerWatch(sessionId)
        releaseSteeredSessionQueues(sessionId)
        return
      }
      // 并行拉取消息窗口与引擎 inbox 名单；inbox 失败返回 undefined（按未知保守处理，不阻断消息核对）
      const [msgs, inboxIds] = await Promise.all([
        fetchSessionWindow(client.session, sessionId),
        fetchInboxIdsSafe(sessionId),
      ])
      // 自此处到全部 settle/teardown 去留决策完成为止严格无 await：在同一同步段内基于最新活账一次算完状态，
      // 杜绝「expired 投递 await 期间新加入的 steer 被旧快照长度误判为空而误拆跟踪」的异步重入窗口。
      if (steerWatches.get(sessionId) !== w) return
      let pendingSteered = inflight.pending().filter((e) => e.sessionId === sessionId && e.steeredAt !== undefined)
      const stillIds = new Set(pendingSteered.map((e) => e.msgId))
      for (const id of [...w.items.keys()]) if (!stillIds.has(id)) w.items.delete(id)
      if (pendingSteered.length === 0) {
        teardownSteerWatch(sessionId)
        releaseSteeredSessionQueues(sessionId)
        return
      }
      const trackItems = pendingSteered.map((e) => {
        const t = w.items.get(e.msgId)
        const promptId = t?.promptId || e.promptId || ""
        return { msgId: e.msgId, ...(promptId ? { promptId } : {}), baseline: t?.baseline ?? e.steeredAt ?? e.at, at: e.at }
      })
      const signalIdle = w.sseIdleAt > 0 && Date.now() - w.sseIdleAt >= 800
      const signalOutcome = w.sseOutcome
      // D3：每次消费后立即复位 SSE 信号，杜绝一次历史 idle 导致 signalIdle 永久恒真
      w.sseIdleAt = 0
      w.sseOutcome = ""
      const r = steerCompletion({
        messages: msgs,
        items: trackItems,
        signalIdle,
        ...(signalOutcome ? { signalOutcome } : {}),
        ...(inboxIds !== undefined ? { inboxItemIds: inboxIds } : {}),
      })

      // 同步状态提交段：收集待投递消息，只有 inflight.settle 返回 true（本次真正结清）才进入投递队列
      const deliveries: Array<{ ctx: MessageContext; text: string }> = []
      const expiredSet = new Set(r.expiredIds)
      for (const id of r.expiredIds) {
        const e = pendingSteered.find((x) => x.msgId === id)
        if (!e) continue
        const ctx = w.items.get(e.msgId)?.ctx ?? { ...ctxForUser(e.userId), anchorSessionId: sessionId }
        w.items.delete(e.msgId)
        if (inflight.settle(e.msgId, e.attemptId, "expired")) {
          deliveries.push({
            ctx,
            text: "⚠️ 并入任务的消息未确认完成（超时，或回合在并入投递前先结束），本条未自动重发；如需执行请重发，进展可用 /history 查看",
          })
        }
      }
      pendingSteered = pendingSteered.filter((e) => !expiredSet.has(e.msgId))

      if (pendingSteered.length === 0) {
        rootSettlingSessions.add(sessionId)
        try {
          teardownSteerWatch(sessionId)
          for (const d of deliveries) await safeDeliver(d.ctx, d.text).catch(() => {})
          if (expiredSet.size > 0) await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: "并入任务的消息超时未确认完成，已停止自动跟踪", notifiedAt: Date.now() })
        } finally {
          rootSettlingSessions.delete(sessionId)
        }
        releaseSteeredSessionQueues(sessionId)
        return
      }
      if (!r.done) {
        for (const d of deliveries) await safeDeliver(d.ctx, d.text).catch(() => {})
        return
      }

      const reason: SettleReason =
        r.outcome === "interrupted" ? "cancelled" : r.outcome === "failed" ? "error" : "answered"
      const doneEntries = pendingSteered.filter((e) => inflight.settle(e.msgId, e.attemptId, reason))
      console.log(
        `[bridge] steer 并入回合已终结 session=${shortId(sessionId)} count=${doneEntries.length}/${pendingSteered.length} outcome=${r.outcome ?? "?"} reason=${reason}`,
      )
      if (doneEntries.length > 0) {
        mirror.beginTurn(sessionId)
        for (const e of doneEntries) if (e.promptId) mirror.markQqPrompt(sessionId, e.promptId)
        const body =
          reason === "answered"
            ? r.answer
              ? `📤 你并入的消息已处理完成：\n\n${r.answer}`
              : "📤 你并入的消息已随当前回合处理完成（未返回文本正文），详情可用 /history 查看"
            : reason === "cancelled"
              ? "⏹️ 你并入的消息所在回合已被中止，本条未继续执行；如需处理请重新发送"
              : formatTurnFailureNotice(
                  {
                    outcome: r.outcome ?? "failed",
                    ...(r.errorMessage ? { errorMessage: r.errorMessage } : {}),
                    ...(r.errorStatus !== undefined ? { errorStatus: r.errorStatus } : {}),
                    ...(r.errorType ? { errorType: r.errorType } : {}),
                  },
                  "steer",
                ) + (r.answer ? `\n\n模型中断前已产出内容（可能不完整，仅供参考）：\n\n${r.answer}` : "")
        const byUser = new Map<string, MessageContext>()
        for (const e of doneEntries) {
          if (byUser.has(e.userId)) continue
          const t = w.items.get(e.msgId)
          byUser.set(e.userId, t?.ctx ?? { ...ctxForUser(e.userId), anchorSessionId: sessionId })
        }
        for (const ctx of byUser.values()) deliveries.push({ ctx, text: redactSecrets(body) })
      }
      mirror.scheduleUnlock(sessionId)
      // Root 结算占用先占位再摘除 steer 占用与投递：防「结果还没发完监控抢先补一张受阻卡」
      rootSettlingSessions.add(sessionId)
      try {
        teardownSteerWatch(sessionId)
        for (const d of deliveries) await safeDeliver(d.ctx, d.text).catch(() => {})
        if (reason === "answered") await settleRootAfterTurnEnd(sessionId)
        else if (reason === "error") await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: r.errorMessage || "并入回合失败", notifiedAt: Date.now() })
        else await settleRootAfterTurnEnd(sessionId, { blocked: true, reason: "并入回合被中止（未继续推进）", notifiedAt: Date.now() })
      } finally {
        rootSettlingSessions.delete(sessionId)
      }
      releaseSteeredSessionQueues(sessionId)
    } catch (error) {
      console.error(`[bridge] steer 跟踪轮询失败 session=${shortId(sessionId)}:`, toErrorMessage(error))
    } finally {
      w.checking = false
    }
  }

  /**
   * 把一条消息并入在途回合（官方 steer：delivery="steer" 在下一次模型调用前并入当前回合）。
   * 引擎受理成功 ≠ 回合结束：保持 inflight（stage=running、steeredAt、promptId），指纹仍在 K2 防重内；
   * 由 steer 跟踪器在会话回合真结束时结清并回传结果；失败返回 false，调用方改走排队。
   */
  async function steerIntoSession(
    ctx: MessageContext,
    sessionId: string,
    opts?: { bodyText?: string; newLedgerEntry?: boolean },
  ): Promise<boolean> {
    const bodyText = opts?.bodyText ?? ctx.content
    try {
      const res = await client.session.prompt({ path: { id: sessionId }, body: { text: bodyText, delivery: "steer" } })
      const promptId = res?.data?.id ?? ""
      const baseline = res?.data?.time?.created ?? Date.now()
      if (opts?.newLedgerEntry) {
        // /amend 等命令侧入口本身无持久在途条目可标 steered：以 steer 自身 promptId 建跟踪账并挂跟踪器，
        // 保证合并终稿有唯一回传方（与忙时选择卡并入共用同一 steerCompletion 出口）。
        const trackMsgId = promptId || `amend-steer-${Date.now().toString(36)}`
        inflight.record({ msgId: trackMsgId, userId: ctx.userId, sessionId, text: bodyText.slice(0, 300), at: baseline })
        inflight.markSteered(trackMsgId, sessionId, promptId)
        trackSteeredEntry({ ...ctx, msgId: trackMsgId }, sessionId, promptId, baseline)
      } else {
        let attached = false
        if (ctx.msgId && inflight.markSteered(ctx.msgId, sessionId, promptId)) {
          // markSteered 原子确认仍在途
          trackSteeredEntry(ctx, sessionId, promptId, baseline)
          attached = true
        }
        if (!attached) {
          // D11 兜底：引擎已受理 steer，但原账在 steer POST 在飞期间被并发 /stop 结清（或缺 ctx.msgId）时，
          // 补建独立跟踪账并挂跟踪器——保证「凡引擎已受理的 bot steer 必有唯一跟踪回传方」，不制造无人跟踪孤儿。
          const trackMsgId = promptId || `steer-track-${Date.now().toString(36)}`
          inflight.record({ msgId: trackMsgId, userId: ctx.userId, sessionId, text: bodyText.slice(0, 300), at: baseline })
          inflight.markSteered(trackMsgId, sessionId, promptId)
          trackSteeredEntry({ ...ctx, msgId: trackMsgId }, sessionId, promptId, baseline)
          console.log(`[bridge] steer 原账已不在途，已补建跟踪账接管回传 track=${shortId(trackMsgId)}`)
        }
      }
      // steer 一经引擎受理立即入镜像 QQ 身份册并保持 QQ 回合镜像锁：身份去重与镜像互斥从回合中途生效，不等回合结束才补
      if (promptId) {
        mirror.markQqPrompt(sessionId, promptId)
        mirror.beginTurn(sessionId)
      }
      steerMarks.mark(sessionId, promptId)
      // Root 归属：steer 并入已开 Root 自然沿用同一 originAt；尚无 Root（外部任务尚无账）按当前回合原始发起 user 建账
      try {
        const isQuerySteer = !opts?.newLedgerEntry && (isProgressQueryText(bodyText) || isRootStatusQuery(bodyText))
        if (!isQuerySteer && !rootTaskStore.hasOpen(sessionId)) {
          const wMsgs = await fetchSessionWindow(client.session, sessionId).catch(() => null)
          const ou = wMsgs ? findTurnOriginUser(wMsgs as unknown as Parameters<typeof evaluateRootTaskWindow>[0], (tx) => isProgressQueryText(tx)) : null
          if (!ou || rootTaskStore.lastClosed(sessionId) == null || ou.created >= (rootTaskStore.lastClosed(sessionId)!.closedAt - 5000)) {
            rootTaskStore.startRoot({
              sessionId,
              userId: ctx.userId,
              originAt: ou?.created || baseline,
              originMsgId: ou?.id || promptId,
              originPrompt: ou?.text || bodyText,
            })
          }
        }
      } catch {
        // Root 账本补充失败绝不改变已受理 steer 的返回值（防重复排队）
      }
      console.log(`[bridge] 忙时 steer 并入 lane=${shortId(sessionId)} msg=${shortId(ctx.msgId)}（回合结束再结清）`)
      return true
    } catch (error) {
      console.log(`[bridge] 忙时 steer 失败 msg=${shortId(ctx.msgId)}: ${toErrorMessage(error)}`)
      return false
    }
  }

  /** 把一条待选消息排进它所在 lane 的队列（不发「已排队」长回执，由调用方汇总一句）。队列满时结清并告知。 */
  async function enqueueHeld(item: HeldItem): Promise<boolean> {
    const lk = laneOf(item.ctx.userId, item.anchorSid)
    watchLane(item.anchorSid, item.ctx.userId)
    const queued = msgQueue.push(lk, item.ctx.userId, item.anchorSid ?? undefined, item.ctx)
    if (!queued) {
      if (item.ctx.msgId) inflight.settle(item.ctx.msgId, undefined, "queue-full") // 已回执即终态，不能留账让启动对账再次执行
      console.log(`[busy-choice] 排队已满，拒收 msg=${shortId(item.ctx.msgId)} size=${msgQueue.size(lk)}/${QUEUE_MAX}`)
      await notifyUser(item.ctx, formatQueueFullReceipt(QUEUE_MAX))
      return false
    }
    if (item.ctx.msgId) {
      inflight.markStage(item.ctx.msgId, "queued", { queueId: queued.job.id, enqueuedAt: queued.job.enqueuedAt, ...(item.anchorSid ? { sessionId: item.anchorSid } : {}) })
    }
    return true
  }

  /** 回合结束后的待选放行：还没点按钮的待选消息按排队放行。QQ 回合与外部回合结束共用这一个出口。 */
  async function releaseHeldAsQueued(lane: string): Promise<void> {
    const leftover = busyChoice.release(lane)
    if (!leftover) return
    let released = 0
    for (const item of leftover.items) if (await enqueueHeld(item)) released++
    console.log(`[busy-choice] 回合结束放行 lane=${shortId(leftover.sessionId)} count=${leftover.items.length} queued=${released}`)
    if (released > 0) await notifyUser(leftover.items[0]!.ctx, `当前任务已结束，你刚才的 ${released} 条消息按先后顺序继续处理`)
  }

  /** 选择卡的按钮点击 → 并入当前任务或排队。返回 true=本域事件（失效点击也消费，不再交给别的域）。 */
  function handleBusyChoiceInteraction(event: InteractionEvent): boolean {
    const button = decodeBusyButtonData(event.data?.resolved?.button_data)
    if (!button) return false
    const clicker = event.user_openid ?? event.group_member_openid
    // 先核对再取走：别人点了不能把主人的待选消息带走
    const found = busyChoice.peek(button.r)
    if (!found || found.userId !== clicker) {
      // 没有待选（当前回合已结束、消息已放行）或点的不是待选消息的主人：卡片已失效，拒识
      console.log(`[busy-choice] 忽略失效点击 choice=${shortId(button.r)} decision=${button.d}`)
      return true
    }
    const choice = busyChoice.take(button.r)!
    void (async () => {
      const first = choice.items[0]!.ctx
      if (button.d === "steer") {
        let steered = 0
        for (const item of choice.items) {
          if (await steerIntoSession(item.ctx, choice.sessionId)) steered++
          else await enqueueHeld(item) // 并入被拒：改排队，不丢消息
        }
        console.log(`[busy-choice] 并入 ${steered}/${choice.items.length} lane=${shortId(choice.sessionId)}`)
        if (steered < choice.items.length) await notifyUser(first, `有 ${choice.items.length - steered} 条没能并入当前任务，已改为排队`)
      } else {
        let queued = 0
        for (const item of choice.items) if (await enqueueHeld(item)) queued++
        console.log(`[busy-choice] 排队 ${queued}/${choice.items.length} lane=${shortId(choice.sessionId)}`)
        await notifyUser(first, queued > 0 ? `已排队 ${queued} 条，当前任务结束后按顺序处理` : formatQueueFullReceipt(QUEUE_MAX))
      }
    })().catch((error) => console.error("[busy-choice] 处理点击失败:", error))
    return true
  }

  const staleCardNoticeAt = new Map<string, number>()
  return {
    handleMessage,
    eventStream,
    recoverInflightRounds,
    handleInteraction: (event) => {
      if (
        handleApprovalInteraction(event, perm, (userId, requestId, ev) => {
          // QQ 点击即渲染 visited_label；旧卡/死卡拒识必须补一句说明，防「✓ 已拒绝」被当成命令已阻断
          const key = `${userId} ${requestId}`
          const now = Date.now()
          if (now - (staleCardNoticeAt.get(key) ?? 0) < 60_000) return
          staleCardNoticeAt.set(key, now)
          if (staleCardNoticeAt.size > 200) staleCardNoticeAt.delete(staleCardNoticeAt.keys().next().value as string)
          const staleCtx: MessageContext = ev.group_member_openid
            ? { type: "group", userId, groupId: ev.group_openid, msgId: ev.id, content: "" }
            : { type: "c2c", userId, msgId: ev.id, content: "" }
          void safeDeliver(
            staleCtx,
            "ℹ️ 该审批已处理或已失效，卡片上的勾选回显不代表实际执行结果；请以最新一条审批或回合结果为准。",
          ).catch(() => {})
        })
      ) return
      if (handleBusyChoiceInteraction(event)) return
      if (handleNotifyCardInteraction(event)) return
      void formBridge.handleButton(event)
    },
  }
}

export async function fetchRecoveryMessages(client: OpencodeClient, sessionId: string): Promise<SessionMessage[]> {
  // 多页历史抓取统一委托 opencode/message-fetch.ts 出口（200/页、上限 10 页、按 id 去重）
  return fetchSessionHistory(client.session, sessionId)
}

async function maybeHandlePendingSelection(
  ctx: MessageContext,
  commandContext: CommandContext,
): Promise<string | null> {
  const pending = commandContext.pendingSelections.get(ctx.userId)
  if (!pending) {
    return null
  }

  if (pending.expiresAt <= Date.now()) {
    commandContext.pendingSelections.delete(ctx.userId)
    return null
  }

  // 裸数字回复=选序号；序号后带 #强度（3#high）只对模型列表有意义，待选择的是会话列表时不算选择。其余内容取消待选择、照常进聊天。
  // 两种正则都必须带捕获组：下面统一用 numeric[1] 取序号（2026-12-20 回归实证：会话分支曾写成无捕获组的 /^\d+$/，
  // numeric[1] 为 undefined → NaN → 回复序号一律「序号无效」）。
  const numeric = (pending.type === "model" ? /^(\d+)(?:#(\S+))?$/ : /^(\d+)$/).exec(ctx.content.trim())
  if (!numeric) {
    commandContext.pendingSelections.delete(ctx.userId)
    return null
  }

  return handlePendingSelection(ctx.userId, Number(numeric[1]), commandContext, numeric[2] ?? undefined)
}

// R2-P1-1（2026-10-14）：空名单 fail-closed——配置缺失时宁可全拒，不静默
// 全开（首轮 P0-2 只闭了配置层，本次闭结构层）。
export function isAllowedUser(userId: string, allowedUsers: string[]): boolean {
  if (allowedUsers.length === 0) return false
  return allowedUsers.includes(userId)
}

// R2-P1-3（2026-10-14）：/watch 持久化——里程碑已改 /watch 专属，重启静默丢
// 订阅不可接受；与 greeted.json 同款风格（损坏即空、文件名参数化供单测）。
const WATCH_FILE = storageFile("watch.json")

export function loadWatchedMap(file: string = WATCH_FILE): Record<string, string> {
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf-8")
      const obj = JSON.parse(raw)
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const out: Record<string, string> = {}
        for (const [k, v] of Object.entries(obj)) if (typeof v === "string" && v) out[k] = v
        return out
      }
    }
  } catch {
    // 损坏即空
  }
  return {}
}

export function saveWatchedMap(m: ReadonlyMap<string, string>, file: string = WATCH_FILE): void {
  try {
    writeFileSync(file, JSON.stringify(Object.fromEntries(m), null, 2))
  } catch (error) {
    console.warn("[watch] 持久化失败:", error instanceof Error ? error.message : error)
  }
}

const GREETED_FILE = storageFile("greeted.json")

function loadGreetedSet(file: string = GREETED_FILE): Set<string> {
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf-8")
      const arr = JSON.parse(raw)
      if (Array.isArray(arr)) {
        return new Set(arr.filter((x): x is string => typeof x === "string"))
      }
    }
  } catch {
    // fall through to empty set
  }
  return new Set<string>()
}

function saveGreetedSet(set: Set<string>, file: string = GREETED_FILE): void {
  try {
    mkdirSync(join(homedir(), ".openqq"), { recursive: true })
    writeFileSync(file, JSON.stringify([...set]))
  } catch (error) {
    console.error("[bridge] 保存 greeted 失败:", error)
  }
}

// 里程碑映射（事件载荷实测 2026-10-13）：
//   tool.called.data.input{command,...} → 动作可见
//   tool.success.data.metadata.exit     → 非零退出码才提示（成功静默，避免刷屏）
//   execution.succeeded/failed          → 轮次收尾
// 纯函数（导出供测试；生产路径经 onSessionEvent → enqueuePush）。
// calls: 可选的 callID→命令摘要缓存——tool.success 的载荷可能不含 input，
// 失败行靠缓存补上命令上下文（仅"上条命令 exit N"无从对号入座，用户误以为大量报错）。
export function formatMilestone(ev: V2Event, calls?: Map<string, string>): string | null {
  const d = (ev.data ?? {}) as Record<string, any>
  switch (ev.type) {
    case "session.tool.called": {
      const line = truncate(redactSecrets(summarizeInput(d.input)), 140)
      if (d.id && calls) {
        calls.set(String(d.id), line)
        if (calls.size > 100) {
          const oldest = calls.keys().next().value
          if (oldest !== undefined) calls.delete(oldest)
        }
      }
      // 2026-10-14 用户反馈：纯文件类工具（read/edit/write/grep…）推送裸路径没有
      // 意义——只保留动作类里程碑（input.command 的 shell 命令，或 input 即命令串）；
      // 文件类静默，过程内容由摘要镜像 /history 承载。⚠️失败行不受影响（走 calls 缓存）。
      const cmd = typeof d.input === "string" ? d.input : d.input?.command
      if (!(typeof cmd === "string" && cmd.trim())) return null
      return `🔧 ${line}`
    }
    case "session.tool.success": {
      const exit = d.metadata?.exit
      if (typeof exit !== "number" || exit === 0) return null
      const what =
        (d.id ? calls?.get(String(d.id)) : undefined) ??
        (d.input ? truncate(redactSecrets(summarizeInput(d.input)), 80) : "")
      return what ? `⚠️ exit ${exit}：${what}` : `⚠️ exit ${exit}`
    }
    case "session.execution.succeeded":
      return "✅ 本轮完成"
    case "session.execution.failed":
      return "❌ 执行失败"
    default:
      return null
  }
}

// 里程碑投递目标（纯函数，供单测）：只认 /watch 显式订阅（activeWatches）。
// 2026-10-14 拍板：推不推完全由用户显式控制；sessionSubs（自身回合/镜像等
// 来源）不再隐式携带里程碑，避免"没开观察（/status watch on）却在收"的噪声。
export function milestoneTargets(
  activeWatches: ReadonlyMap<string, string>,
  sessionID: string,
): string[] {
  const out: string[] = []
  for (const [userId, sid] of activeWatches) {
    if (sid === sessionID) out.push(userId)
  }
  return out
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
