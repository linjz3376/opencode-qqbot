// @input:  ./message-order (chronologicalMessages, locatePromptAnchorIndex, slicePromptWindow, MessageLike),
//          ./util (truncate), ../opencode/history (redactSecrets, summarizeInput)
// @output: BgNotifyProfile, BgTurnKind, resolveNotifyProfile, heartbeatMsForProfile, resolveQuietHoursSpec,
//          isInQuietHours, routineNoticeSuppressed, resolveProgressPattern, extractProgressRatio,
//          progressFingerprintOf, progressMetricsOf, findLastToolActivity, collectRunningToolDetails,
//          describeLastAction, formatToolAction, buildLongToolSignature, classifyBgTurn, shouldTreatAsStartDead,
//          formatLongToolNotice, formatActiveHeartbeat, formatSlowResponseNotice, formatManualInterventionNotice,
//          formatWorkItemProgressNotice, formatLongTaskProgressNotice, formatCaseCountsText,
//          formatDurationCn, WorkItemProgressNoticeInput, LongTaskProgressNoticeInput, SixStateCounts,
//          decideRoutineNotice, RoutineNoticeKind, RoutineNoticeDecisionInput, planUnifiedProgressNotice, UnifiedProgressNoticePlan,
//          ProgressLane, PROGRESS_LANE_TEXT, progressFingerprintIn, progressMetricsIn, runningToolDetailsIn, lastActionIn,
//          NORMAL_HEARTBEAT_MS, VERBOSE_HEARTBEAT_MS, DEFAULT_QUIET_HOURS_SPEC
// @pos:    core - 后台任务通知纯逻辑：状态分类、服务端快照进展指纹、动作摘要、通知文案（零 IO）
//
// 口径：
// - 「回合未终结」不是「停滞」。停滞提醒只对「无在飞工具 + 窗口指纹长时间不变 + 模型流无输出」给出。
// - 进展指纹来自服务端拉回的窗口快照（part 数、消息与工具时间/状态），不依赖会丢帧的本地事件统计。
// - 动作摘要统一脱敏并剥掉 PowerShell 编码设置等样板行，不直接外贴原始脚本头。

import {
  chronologicalMessages,
  locatePromptAnchorIndex,
  slicePromptWindow,
  toolNameOfPart,
  toolStartMsOfPart,
  type MessageLike,
} from "./message-order.js"
import { truncate } from "./util.js"
import { redactSecrets, summarizeInput } from "../opencode/history.js"

export type BgNotifyProfile = "quiet" | "normal" | "verbose"
export type BgTurnKind = "done" | "wait_user" | "long_tool" | "active" | "dead"
export type BgProbeState = "alive" | "dead" | "dead-tool" | "none"

export const NORMAL_HEARTBEAT_MS = 20 * 60_000
export const VERBOSE_HEARTBEAT_MS = 15 * 60_000
export const DEFAULT_QUIET_HOURS_SPEC = "off"

/** QQ_NOTIFICATION_PROFILE：quiet=静默（不发过程简报）、normal=标准（默认）、verbose=详细。 */
export function resolveNotifyProfile(envValue?: string | null): BgNotifyProfile {
  const raw = (envValue ?? "").trim().toLowerCase()
  if (raw === "quiet" || raw === "0" || raw === "off") return "quiet"
  if (raw === "verbose" || raw === "debug" || raw === "2") return "verbose"
  return "normal"
}

/** 各模式的常规进度心跳间隔；quiet 返回 null（不发常规进度心跳）。 */
export function heartbeatMsForProfile(profile: BgNotifyProfile): number | null {
  if (profile === "quiet") return null
  if (profile === "verbose") return VERBOSE_HEARTBEAT_MS
  return NORMAL_HEARTBEAT_MS
}

/** QQ_NOTIFICATION_QUIET_HOURS：默认 off（不免打扰、默认推送）；仅显式配置形如 "23-8" 时才开启时段免打扰。 */
export function resolveQuietHoursSpec(envValue?: string | null): string {
  const raw = (envValue ?? "").trim().toLowerCase()
  if (raw === "off" || raw === "none" || raw === "0" || raw === "") return "off"
  if (/^([01]?\d|2[0-3])-([01]?\d|2[0-3])$/.test(raw)) return raw
  return DEFAULT_QUIET_HOURS_SPEC
}

/** 本地时间小时是否落在免打扰区间 [start, end)；支持跨夜（如 23-8）。 */
export function isInQuietHours(nowMs: number, spec: string = DEFAULT_QUIET_HOURS_SPEC): boolean {
  if (spec === "off") return false
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(spec.trim())
  if (!m) return isInQuietHours(nowMs, DEFAULT_QUIET_HOURS_SPEC)
  const s = Number(m[1])
  const e = Number(m[2])
  if (s === e) return false
  const h = new Date(nowMs).getHours()
  return s < e ? h >= s && h < e : h >= s || h < e
}

// ── 原版双轨过程通知决策与全四字模板计划（15min 进度心跳 + 30min 零进展停滞提示，互不连发） ──

export type RoutineNoticeKind = "heartbeat" | "stall" | "none"

/** 过程通知车道：只决定文案（标题、完成去向），节拍规则三道完全同源。 */
export type ProgressLane = "fg" | "bg" | "external" | "steered"

/** 车道文案：{k}/{max} 为停滞提示序号占位；ratioNote 为带进度比例时的完成去向。后台为既有字面量。 */
export const PROGRESS_LANE_TEXT: Record<ProgressLane, { title: string; stallTitle: string; doneNote: string; ratioNote: string; stallOverall: string }> = {
  fg: { title: "任务进度", stallTitle: "任务无进展提示", doneNote: "完成后直接回复结果", ratioNote: "完成后直接回复结果", stallOverall: "持续跟进中（第 {k}/{max} 次提示），有进展或完成自动通知" },
  bg: { title: "后台任务进度", stallTitle: "后台任务无进展提示", doneNote: "完成后自动回传结果", ratioNote: "完成后自动回传", stallOverall: "持续监督中（第 {k}/{max} 次提示），有进展或完成自动通知" },
  external: { title: "外部任务进度", stallTitle: "外部任务无进展提示", doneNote: "外部回合结束后经摘要镜像回传结果", ratioNote: "外部回合结束后经摘要镜像回传结果", stallOverall: "持续观察中（第 {k}/{max} 次提示），有进展或完成自动通知" },
  steered: { title: "并入任务进度", stallTitle: "并入任务无进展提示", doneNote: "合并回合结束后统一回传结果", ratioNote: "合并回合结束后统一回传结果", stallOverall: "持续跟进中（第 {k}/{max} 次提示），有进展或完成自动通知" },
}

export interface RoutineNoticeDecisionInput {
  nowMs: number
  /** 最近一次过程类消息（心跳或停滞提示）发出时刻；初值为挂起时刻 */
  lastProgressNoticeAt: number
  /** 当前零进展段的起算时刻（窗口指纹有进展或发出一次停滞提示时刷新） */
  stallBaseAt: number
  /** 当前零进展段已发出的停滞提示次数 */
  stallCount: number
  /** 当前是否有 running 工具：true 时永不触发停滞提示 */
  hasRunningTool: boolean
  heartbeatMs: number
  stallFirstMs: number
  stallIntervalMs: number
  maxStalls: number
}

/**
 * 原版双轨节拍判定（纯函数）：
 * - 停滞轨只在「无 running 工具 + 当前零进展段满 30min（首报与后续间隔均 30min）+ 次数未超上限」且距上条过程消息满 15min 时触发；
 * - 心跳轨距上条过程消息满 15min 到点即发（不设总次数上限）；同一 tick 停滞优先，任何两条过程消息间隔至少满一个心跳周期。
 */
export function decideRoutineNotice(input: RoutineNoticeDecisionInput): RoutineNoticeKind {
  const sinceNoticeMs = input.nowMs - input.lastProgressNoticeAt
  const noticeGapOk = sinceNoticeMs >= input.heartbeatMs
  if (!noticeGapOk) return "none"
  if (
    !input.hasRunningTool &&
    input.stallCount < input.maxStalls
  ) {
    const stallNeed = input.stallCount === 0 ? input.stallFirstMs : input.stallIntervalMs
    if (input.nowMs - input.stallBaseAt >= stallNeed) return "stall"
  }
  return "heartbeat"
}

export interface UnifiedProgressNoticePlan {
  kind: Exclude<RoutineNoticeKind, "none">
  params: LongTaskProgressNoticeInput
  guideLine: string
  includedGuide: boolean
}

/**
 * 双轨进度/停滞提示参数计划（配合 formatLongTaskProgressNotice 输出全四字固定标签卡片）：
 * 两轨共用统一四字标签与简洁指标，不发旧版长段说教；引导行仅在 showGuide=true 时给 1 行。
 */
export function planUnifiedProgressNotice(input: {
  noticeKind: Exclude<RoutineNoticeKind, "none">
  nowMs: number
  execStartAt: number
  lastProgressAt: number
  runningDetails: readonly RunningToolDetail[]
  actionFallback: string | null
  toolCalls: number
  prevToolCalls: number
  failedTools: number
  ratioText?: string | null
  stallSeq?: number
  stallMax?: number
  showGuide: boolean
  /** 车道：缺省后台（兼容既有调用）；前台/外部/并入由统一调度传入 */
  lane?: ProgressLane
}): UnifiedProgressNoticePlan {
  const isStall = input.noticeKind === "stall"
  const laneText = PROGRESS_LANE_TEXT[input.lane ?? "bg"]
  const stallSeq = input.stallSeq ?? 1
  const stallMax = input.stallMax ?? 3
  const runningStarts = input.runningDetails.map((d) => d.startMs).filter((s) => s > 0)
  const oldestStart = runningStarts.length > 0 ? Math.min(...runningStarts) : 0
  const delta = Math.max(0, input.toolCalls - Math.max(0, input.prevToolCalls))
  const failPart = input.failedTools > 0 ? `、失败 ${input.failedTools} 次` : ""
  const idleMin = Math.max(0, Math.floor((input.nowMs - input.lastProgressAt) / 60_000))

  const resultText = isStall
    ? `已约 ${idleMin} 分钟无新进展（当前无正在运行的工具）`
    : (input.prevToolCalls > 0
      ? `本段新增调用 ${delta} 次、累计 ${input.toolCalls} 次${failPart}`
      : `累计调用工具 ${input.toolCalls} 次${failPart}`)
  const overallText = isStall
    ? laneText.stallOverall.replace("{k}", String(stallSeq)).replace("{max}", String(stallMax))
    : (input.ratioText ? `进度约 ${input.ratioText}，${laneText.ratioNote}` : `持续推进中，${laneText.doneNote}`)
  const guideLine = input.showGuide
    ? "使用说明：点下方【查看进度】看实时细节、【静音提醒】关闭过程提醒（本说明后续简报不再重复）。"
    : ""
  return {
    kind: input.noticeKind,
    params: {
      title: isStall ? laneText.stallTitle : laneText.title,
      progress: isStall ? "当前无工具运行" : (input.runningDetails.length > 0 ? "工具执行中" : "模型推进中"),
      elapsedMs: Math.max(0, input.nowMs - input.execStartAt),
      itemTitle: input.runningDetails[0]?.label ?? input.actionFallback ?? (isStall ? "等待模型响应" : "模型正在推进当前回合"),
      ...(!isStall && oldestStart > 0 ? { itemDurationMs: Math.max(0, input.nowMs - oldestStart) } : {}),
      resultText,
      overallText,
    },
    guideLine,
    includedGuide: Boolean(guideLine),
  }
}

/** 常规过程通知（进度心跳 / 长工具简报 / 响应偏慢提示）是否在当前时刻静默。结果与审批类通知永不走此开关。 */
export function routineNoticeSuppressed(profile: BgNotifyProfile, quietSpec: string, nowMs: number): boolean {
  if (profile === "quiet") return true
  if (profile === "verbose") return false
  return isInQuietHours(nowMs, quietSpec)
}

/** QQ_PROGRESS_PATTERN：可选进度比例正则（命名组 cur/total 或捕获组 1/2）；空值/非法正则返回 null。 */
export function resolveProgressPattern(envValue?: string | null): RegExp | null {
  const raw = (envValue ?? "").trim()
  if (!raw) return null
  try {
    return new RegExp(raw, "g")
  } catch {
    return null
  }
}

/** 从文本尾部提取最后一个形如 cur/total 的进度比例（cur<=total、total>0 才采纳，防把异常文本当进度）。 */
export function extractProgressRatio(text: string | undefined, pattern: RegExp | null): string | null {
  if (!pattern || !text) return null
  const scan = text.slice(-12_000)
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g")
  let found: string | null = null
  for (const m of scan.matchAll(re)) {
    const groups = m.groups as { cur?: string; total?: string } | undefined
    const curRaw = groups?.cur ?? m[1]
    const totalRaw = groups?.total ?? m[2]
    if (curRaw === undefined || totalRaw === undefined) continue
    const cur = Number(curRaw)
    const total = Number(totalRaw)
    if (!Number.isFinite(cur) || !Number.isFinite(total) || total <= 0 || cur < 0 || cur > total) continue
    found = `${Math.trunc(cur)}/${Math.trunc(total)}`
  }
  return found
}

// ── 窗口范围与 part 工具（只读归一，不修改入参） ──

function rec(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

/** 合并 m.parts 与 m.content（按对象引用去重，防同一 part 同时出现在两个字段里被重复计数）。 */
export function partsOfMessage(m: MessageLike): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const seen = new Set<object>()
  for (const raw of [...(m.parts ?? []), ...(m.content ?? [])]) {
    const p = rec(raw)
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

/** 锚定回合窗口（锚点 user 之后、下一 user 之前）；未锚定时取 baseline 之后的非 user 消息。 */
export function turnScopeMessages<T extends MessageLike>(msgs: readonly T[], promptId: string, baseline: number): T[] {
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  const userIdx = locatePromptAnchorIndex(ordered, promptId, baseline)
  if (userIdx >= 0) return slicePromptWindow(ordered, userIdx).boundary
  return ordered.filter((m) => m.type !== "user" && num(m.time?.created) >= baseline)
}

function partTimeSig(p: Record<string, unknown>): string {
  const pt = rec(p.time)
  const st = rec(p.state)
  const stt = rec(st?.time)
  return `${num(pt?.created)}.${num(pt?.start)}.${num(pt?.ran)}.${num(pt?.end)}.${num(pt?.completed)}.${num(stt?.start)}.${num(stt?.end)}`
}

/**
 * 服务端快照进展指纹：覆盖窗口内每条消息的时间/结束原因与每个 part 的类型、工具名、状态和起止时间。
 * 同一消息内新增工具 part、工具 running→completed、流式 streamed 推进都会改变指纹；
 * 而单条长 shell 工具运行期间指纹保持稳定——这段时间由 LONG_TOOL 分支豁免，不走停滞判定。
 */
export function progressFingerprintOf(msgs: readonly MessageLike[], promptId: string, baseline: number): string {
  return progressFingerprintIn(turnScopeMessages(msgs, promptId, baseline))
}

/** 已切好窗口的进展指纹（外部回合按触发边界切窗时与 prompt 锚点路径同口径，单源实现）。 */
export function progressFingerprintIn(scope: readonly MessageLike[]): string {
  const rows: string[] = []
  for (const m of scope) {
    const parts = partsOfMessage(m)
    const ps = parts
      .map((p) => {
        const st = rec(p.state)
        return `${String(p.type ?? "")}:${toolNameOfPart(p)}:${String(st?.status ?? "")}:${partTimeSig(p)}`
      })
      .join(",")
    rows.push(`${m.type ?? ""}#${m.id ?? ""}#${num(m.time?.created)}#${num(m.time?.streamed)}#${num(m.time?.completed)}#${String(rec(m)?.finish ?? "")}[${ps}]`)
  }
  return rows.join("\n")
}

export interface ToolProgressMetrics {
  toolCalls: number
  failedTools: number
  runningCount: number
  assistantSteps: number
  ratioText: string | null
}

function toolOutputText(st: Record<string, unknown>): string {
  for (const key of ["content", "output"]) {
    const v = st[key]
    if (typeof v === "string" && v.trim()) return v
    if (Array.isArray(v)) {
      const joined = v
        .map((x) => (typeof x === "string" ? x : String(rec(x)?.text ?? "")))
        .join("\n")
      if (joined.trim()) return joined
    }
  }
  return ""
}

/** 本回合可核实的工作量指标（只统计窗口内真实 part；ratioText 仅在显式配置正则时给出，绝不编数）。 */
export function progressMetricsOf(
  msgs: readonly MessageLike[],
  promptId: string,
  baseline: number,
  pattern: RegExp | null = null,
): ToolProgressMetrics {
  return progressMetricsIn(turnScopeMessages(msgs, promptId, baseline), pattern)
}

/** 已切好窗口的工作量指标（单源实现）。 */
export function progressMetricsIn(scope: readonly MessageLike[], pattern: RegExp | null = null): ToolProgressMetrics {
  let toolCalls = 0
  let failedTools = 0
  let runningCount = 0
  let assistantSteps = 0
  let lastOutputs: string[] = []
  for (const m of scope) {
    if (m.type !== "assistant") continue
    assistantSteps++
    for (const p of partsOfMessage(m)) {
      const st = rec(p.state) ?? {}
      const isTool = (p.type === undefined || p.type === "tool") && (st.status !== undefined || p.tool !== undefined || p.name !== undefined)
      if (!isTool) continue
      toolCalls++
      const status = String(st.status ?? "")
      if (status === "running") runningCount++
      const exit = rec(st.metadata)?.exit
      if (status === "error" || (typeof exit === "number" && exit !== 0)) failedTools++
      const out = toolOutputText(st)
      if (out) lastOutputs.push(out)
    }
  }
  let ratioText: string | null = null
  if (pattern) {
    lastOutputs = lastOutputs.slice(-20)
    ratioText = extractProgressRatio(lastOutputs.join("\n"), pattern)
  }
  return { toolCalls, failedTools, runningCount, assistantSteps, ratioText }
}

// ── 动作人话摘要（剥样板、脱敏、优先注释意图） ──

const TOOL_ZH: Record<string, string> = {
  shell: "运行命令",
  bash: "运行命令",
  powershell: "运行命令",
  read: "读取文件",
  edit: "修改文件",
  write: "写入文件",
  apply_patch: "修改文件",
  grep: "搜索代码",
  glob: "查找文件",
  list: "列出目录",
  ls: "列出目录",
  subagent: "子代理协作",
  task: "子代理协作",
  question: "提问等待回答",
  skill: "加载技能",
  websearch: "联网搜索",
  fetch: "读取网页",
  qq_send_file: "发送文件",
  send_file: "发送文件",
  qq_recall_message: "撤回消息",
}

function baseNameOf(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] || p
}

function isShellTool(tool: string | undefined): boolean {
  const t = (tool ?? "").toLowerCase()
  return t === "shell" || t === "bash" || t === "powershell" || t === "cmd"
}

/** 剥 PowerShell/终端样板行与 here-string 定界符；返回非空有效行。 */
export function cleanCommandLines(raw: string): string[] {
  const all = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^\[Console\]::OutputEncoding\s*=/i.test(l))
    .filter((l) => !/^\$OutputEncoding\s*=/i.test(l))
    .filter((l) => !/^chcp\b/i.test(l))
    .filter((l) => l !== "@'" && l !== '@"' && l !== "'@" && l !== '"@')
  const nonLoc = all.filter((l) => !/^(Push-Location|Set-Location)\b/i.test(l))
  return nonLoc.length > 0 ? nonLoc : all
}

function containsHan(s: string): boolean {
  return /[一-鿿]/.test(s)
}

/** 代码语句行判据：多行内嵌脚本的 import/def/const 等行不直接当作用户可读命令标题。 */
function isCodeStatementLine(l: string): boolean {
  return /^(import\s|from\s+\S+\s+import\b|def\s|class\s|const\s|let\s|var\s|try\s*:|except\b|for\s+.+\s+in\s)/i.test(l)
}

/** 工具入参 → 简短人话动作（全量经 redactSecrets 脱敏；只认前 2 行内的中文说明注释，绝不抽英文代码注释冒充标题）。 */
export function formatToolAction(tool: string | undefined, input: unknown): string {
  const t = (tool ?? "tool").trim() || "tool"
  const label = TOOL_ZH[t] ?? t
  const summaryRaw = typeof summarizeInput(input) === "string" ? summarizeInput(input) : String(summarizeInput(input))
  if (isShellTool(t) || (rec(input)?.command !== undefined && typeof rec(input)?.command === "string")) {
    const lines = cleanCommandLines(summaryRaw)
    // 显式意图注释仅在「前 2 条有效行内且含中文」时采纳：屏蔽脚本深处的英文 # 注释误当标题（实测 Python 英文注释被当动作名）
    const headWindow = lines.slice(0, 2)
    const comment = headWindow.find((l) => /^#\s*\S/.test(l) && containsHan(l.replace(/^#\s*/, "")))
    if (comment) return `执行脚本：${truncate(redactSecrets(comment.replace(/^#\s*/, "")), 48)}`

    const isHereString = /@'|@"/.test(summaryRaw)
    const scriptCall = lines.find((l) => /^(?:python|python3|node|bun)\s+/i.test(l) || /^(?:python|python3|node|bun)\b/i.test(l.replace(/^["']|["']$/g, "")))
    if (scriptCall) {
      const m = scriptCall.match(/^(python3?|node|bun)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i)
      const target = m ? m[2] || m[3] || m[4] || "" : ""
      const base = target ? baseNameOf(target) : ""
      const runtimeLabel = m && /python/i.test(m[1]!) ? "Python" : "Node"
      if (base) return `执行${runtimeLabel}脚本：${truncate(base, 40)}`
    }
    const first = lines[0] ?? ""
    if (!first) return "执行命令"
    if (isHereString || isCodeStatementLine(first)) return "执行内嵌脚本"
    return `运行命令：${truncate(redactSecrets(first), 52)}`
  }
  const clean = truncate(redactSecrets(summaryRaw).replace(/[`]/g, "'"), 48)
  if (!clean || clean === "(无输入)") return label
  const pathVal = typeof rec(input)?.path === "string" ? String(rec(input)!.path) : ""
  if (t === "read" || t === "edit" || t === "write") {
    const fn = pathVal ? baseNameOf(pathVal) : baseNameOf(clean)
    return `${label}：${truncate(fn, 40)}`
  }
  return `${label}：${clean}`
}

export interface LastToolActivity {
  tool: string
  status: string
  label: string
}

/** 窗口内最近一次工具调用（按消息时序取末条消息里的末个工具 part；不依赖事件流统计）。 */
export function findLastToolActivity(
  msgs: readonly MessageLike[],
  promptId: string,
  baseline: number,
): LastToolActivity | null {
  const scope = turnScopeMessages(msgs, promptId, baseline)
  for (let i = scope.length - 1; i >= 0; i--) {
    const m = scope[i]
    if (m.type !== "assistant") continue
    const parts = partsOfMessage(m)
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j]
      const st = rec(p.state) ?? {}
      if (p.type !== "tool" && p.type !== undefined) continue
      if (!p.tool && !p.name && st.status === undefined) continue
      const tool = toolNameOfPart(p)
      const status = String(st.status ?? "unknown")
      return { tool, status, label: formatToolAction(tool, st.input) }
    }
  }
  return null
}

export interface RunningToolDetail {
  tool: string
  label: string
  startMs: number
}

/** 窗口内当前 running 状态的工具明细（startMs 取工具起止时间，缺失回落所在消息 created）。 */
export function collectRunningToolDetails(
  msgs: readonly MessageLike[],
  promptId: string,
  baseline: number,
): RunningToolDetail[] {
  return runningToolDetailsIn(turnScopeMessages(msgs, promptId, baseline))
}

/** 已切好窗口的 running 工具明细（单源实现；不受窗口外历史 idle 或后续窗口影响）。 */
export function runningToolDetailsIn(scope: readonly MessageLike[]): RunningToolDetail[] {
  const out: RunningToolDetail[] = []
  for (const m of scope) {
    if (m.type !== "assistant") continue
    for (const p of partsOfMessage(m)) {
      const st = rec(p.state) ?? {}
      if (st.status !== "running") continue
      const tool = toolNameOfPart(p)
      const startMs = toolStartMsOfPart(p, num(m.time?.created))
      out.push({ tool, label: formatToolAction(tool, st.input), startMs })
    }
  }
  return out
}

/** 一句话最近动作（供 ACTIVE 心跳展示）：优先取当前 running 工具，否则取最近一个工具。 */
export function describeLastAction(
  msgs: readonly MessageLike[],
  promptId: string,
  baseline: number,
  nowMs?: number,
): string | null {
  return lastActionIn(turnScopeMessages(msgs, promptId, baseline), nowMs)
}

/** 已切好窗口的一句话最近动作（单源实现）。 */
export function lastActionIn(scope: readonly MessageLike[], nowMs?: number): string | null {
  const running = runningToolDetailsIn(scope)
  if (running.length > 0) {
    const first = running[0]!
    const ageMin = nowMs && first.startMs > 0 ? Math.max(0, Math.round((nowMs - first.startMs) / 60_000)) : null
    return ageMin !== null && ageMin >= 1 ? `${first.label}（已跑约 ${ageMin} 分钟）` : `${first.label}（正在执行）`
  }
  for (let i = scope.length - 1; i >= 0; i--) {
    const m = scope[i]!
    if (m.type !== "assistant") continue
    const parts = partsOfMessage(m)
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j]!
      const st = rec(p.state) ?? {}
      if (p.type !== "tool" && p.type !== undefined) continue
      if (!p.tool && !p.name && st.status === undefined) continue
      const tool = toolNameOfPart(p)
      const label = formatToolAction(tool, st.input)
      const status = String(st.status ?? "unknown")
      return status === "error" ? `${label}（上一步报错，正在处理）` : label
    }
  }
  return null
}

/** 长工具阶段签名：同一批工具与同一命令摘要保持同一签名，跨命令/换工具才变化。 */
export function buildLongToolSignature(details: readonly RunningToolDetail[]): string {
  return details
    .map((d) => `${d.tool}:${d.label}`)
    .sort()
    .join("|")
}

// ── 状态分类（自上而下短路） ──

export interface BgClassifyInput {
  turnHasIdle: boolean
  permPending: boolean
  formPending: boolean
  probeState: BgProbeState
  runningTools: readonly string[]
}

/**
 * 后台回合通知状态分类：
 * done > wait_user（权限/表单/question 挂起，给既有交互卡让贤）> dead（超判死阈，交自动续作）
 * > long_tool（有在飞工具且在豁免窗内，豁免停滞提醒）> active。
 */
export function classifyBgTurn(input: BgClassifyInput): BgTurnKind {
  if (input.turnHasIdle) return "done"
  if (input.permPending || input.formPending || input.runningTools.includes("question")) return "wait_user"
  if (input.probeState === "dead" || input.probeState === "dead-tool") return "dead"
  if (input.runningTools.length > 0) return "long_tool"
  return "active"
}

/** probeState=none（锚定 prompt 之后连 assistant 首段都未出现）在死阈内不受 streamLiveness 判死覆盖，这里补齐超时兜底。 */
export function shouldTreatAsStartDead(input: {
  probeState: BgProbeState
  anchored: boolean
  idleMs: number
  deadMs: number
}): boolean {
  return input.probeState === "none" && input.anchored && input.idleMs >= input.deadMs
}

// ── 用户可见通知文案（QQ markdown 安全：不用代码符号与 # 标题语法） ──

export interface LongToolNoticeInput {
  execMin: number
  runningMin?: number
  action?: string
  toolCalls: number
  failedTools: number
  ratioText?: string | null
}

export function formatLongToolNotice(input: LongToolNoticeInput): string {
  const lines = ["⏳ 正在执行耗时较长的命令（运行正常，无需操作）"]
  const timeLine =
    input.runningMin !== undefined
      ? `已用时 ${input.execMin} 分钟 · 当前命令已跑约 ${input.runningMin} 分钟`
      : `已用时 ${input.execMin} 分钟`
  lines.push(timeLine)
  if (input.action) lines.push(`正在做：${truncate(input.action, 110)}`)
  const metric = metricLine(input.toolCalls, input.failedTools, input.ratioText)
  if (metric) lines.push(metric)
  lines.push("命令运行期间暂时没有新消息属正常，我不会按“停滞”提醒。完成后会自动把结果发给你。")
  lines.push("想看实时细节回 /progress，调整过程提醒回 /notify。")
  return lines.join("\n")
}

export interface ActiveHeartbeatInput {
  execMin: number
  action?: string
  toolCalls: number
  failedTools: number
  ratioText?: string | null
  /** 距上次有变化的无进展分钟数：给出时按「仍在执行、近 N 分钟暂无新输出」据实汇报，不冒称正在推进 */
  unchangedMin?: number
}

export function formatActiveHeartbeat(input: ActiveHeartbeatInput): string {
  const hasUnchanged = input.unchangedMin !== undefined && input.unchangedMin >= 1
  const lines = [hasUnchanged ? `⏳ 任务仍在执行（已用时 ${input.execMin} 分钟）` : `⏳ 任务正在推进（已用时 ${input.execMin} 分钟）`]
  if (input.action) lines.push(`${hasUnchanged ? "当前阶段" : "刚才在做"}：${truncate(input.action, 110)}`)
  if (hasUnchanged) lines.push(`近 ${input.unchangedMin} 分钟暂无新输出，但我仍在持续盯着，不会漏掉结果。`)
  const metric = metricLine(input.toolCalls, input.failedTools, input.ratioText)
  if (metric) lines.push(metric)
  lines.push("完成后会自动把结果发给你。想看实时细节回 /progress，关闭过程提醒回 /notify quiet。")
  return lines.join("\n")
}

function metricLine(toolCalls: number, failedTools: number, ratioText?: string | null): string | null {
  const parts: string[] = []
  if (toolCalls > 0) parts.push(`本回合已调用工具 ${toolCalls} 次（失败 ${failedTools} 次）`)
  if (ratioText) parts.push(`已核对进度 ${ratioText}`)
  return parts.length > 0 ? parts.join(" · ") : null
}

export type SixStateKey = "pass" | "fail" | "partial" | "blocked" | "skip" | "hold"
export type SixStateCounts = Partial<Record<SixStateKey, number>>

/** 时长中文展示：不足 1 小时显示「N 分钟」，满 1 小时显示「X 小时 Y 分」（四舍五入到整分钟，非负）。 */
export function formatDurationCn(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000))
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分钟`
}

/** 测试场景六态计数 → 文本（仅非零项按固定顺序拼「pass=x / fail=y」；供调用方拼 resultText/overallText 参数，非通用模板内置规则）。 */
export function formatCaseCountsText(s: SixStateCounts): string {
  const parts: string[] = []
  for (const k of ["pass", "fail", "partial", "blocked", "skip", "hold"] as const) {
    const v = s[k] ?? 0
    if (v > 0) parts.push(`${k}=${v}`)
  }
  return parts.join(" / ") || "无"
}
const formatSixCounts = formatCaseCountsText

export interface WorkItemProgressNoticeInput {
  workItemId: string
  /** 已落链工作项数 */
  landedItems: number
  /** 计划工作项总数 */
  totalItems: number
  /** 本轮累计已运行毫秒 */
  elapsedTotalMs: number
  /** 起跑时刻标签（如 "10:35:32 起跑"），可选 */
  runStartLabel?: string
  /** 本工作项用时毫秒（缺省或 <=0 时不显示该行） */
  itemDurationMs?: number
  /** 本工作项落判用例数 */
  itemTotal: number
  itemCounts: SixStateCounts
  /** 本工作项失败用例 ID（最多列前 3 条；无失败时不显示该行） */
  failCaseIds?: readonly string[]
  judgedTotal: number
  targetTotal: number
  totalCounts: SixStateCounts
}

/**
 * 工作项进度简报标准模板（owner 审定的对齐版式，唯一固化出口）：
 * - 标签：本轮已运行 / 工作项用时 / 工作项结果（5 字）与 失败用例 / 全轮累计（4 字，不加全角空格硬凑）；
 * - 中文冒号「：」；失败用例最多列前 3 条、无失败整行省略；明细行不加宽度不一的 emoji 前缀。
 */
export function formatWorkItemProgressNotice(input: WorkItemProgressNoticeInput): string {
  const segLine =
    input.itemDurationMs !== undefined && input.itemDurationMs > 0
      ? `工作项用时：${formatDurationCn(input.itemDurationMs)}`
      : ""
  const fails = (input.failCaseIds ?? []).filter(Boolean).slice(0, 3).join("、")
  const failLine = fails ? `失败用例：${fails}` : ""
  const runLine = input.runStartLabel
    ? `本轮已运行：${formatDurationCn(input.elapsedTotalMs)}（${input.runStartLabel}）`
    : `本轮已运行：${formatDurationCn(input.elapsedTotalMs)}`
  return [
    `📊 ${input.workItemId} 已完成（进度 ${input.landedItems}/${input.totalItems} 个工作项）`,
    runLine,
    segLine,
    `工作项结果：${input.itemTotal} 条（${formatSixCounts(input.itemCounts)}）`,
    failLine,
    `全轮累计：已判 ${input.judgedTotal}/${input.targetTotal} 条（${formatSixCounts(input.totalCounts)}）`,
  ]
    .filter(Boolean)
    .join("\n")
}

export interface LongTaskProgressNoticeInput {
  /** 首行标题（自由文本，如 "WI-0005" 或 "登录模块重构"） */
  title: string
  /** 首行括号内进度短语（自由文本，如 "5/8 个阶段" 或 "第 3/8 步"） */
  progress: string
  /** 本轮累计运行毫秒 */
  elapsedMs: number
  /** 起跑时间标签（如 "10:35:32 起跑"），可选 */
  runStartLabel?: string
  /** 当前/刚完成的事项描述（自由文本） */
  itemTitle: string
  /** 本项用时毫秒（可选；缺省或 <=0 时「本项用时」整行不显示） */
  itemDurationMs?: number
  /** 本步结果摘要（自由文本——测试方传「15 条（pass=7）」、开发方传「改动 4 文件编译通过」，由调用方给） */
  resultText: string
  /** 问题/备注列表（自由文本；过滤空项后非空才显示「问题备注」整行，多项以「、」连接） */
  notes?: readonly string[]
  /** 整体进度摘要（自由文本——测试方传「已判 41/88…」、开发方传「8 模块已完成 3 个」，由调用方给） */
  overallText: string
}

/**
 * 通用长链任务进度简报唯一标准模板（不绑定用例/WI/开发任何领域）：
 * - 全四字固定标签 + 全角冒号「：」，天然 100% 对齐，不加全角空格硬凑、明细行不加 emoji；
 * - 标签固定，业务内容全部来自传入字符串参数（只有 本项用时 / 问题备注 两行按参数存在性条件显示）。
 */
export function formatLongTaskProgressNotice(input: LongTaskProgressNoticeInput): string {
  const segLine =
    input.itemDurationMs !== undefined && input.itemDurationMs > 0
      ? `本项用时：${formatDurationCn(input.itemDurationMs)}`
      : ""
  const notes = (input.notes ?? []).map((x) => String(x ?? "").trim()).filter(Boolean).join("、")
  const noteLine = notes ? `问题备注：${notes}` : ""
  const timeLine = input.runStartLabel
    ? `运行时间：${formatDurationCn(input.elapsedMs)}（${input.runStartLabel}）`
    : `运行时间：${formatDurationCn(input.elapsedMs)}`
  return [
    `📊 ${input.title}（${input.progress}）`,
    timeLine,
    `当前事项：${input.itemTitle}`,
    segLine,
    `本步结果：${input.resultText}`,
    noteLine,
    `整体进度：${input.overallText}`,
  ]
    .filter(Boolean)
    .join("\n")
}

export interface SlowResponseNoticeInput {
  execMin: number
  idleMin: number
  deadAfterMin: number
  autoResumeMax: number
}

export function formatSlowResponseNotice(input: SlowResponseNoticeInput): string {
  const lines = [`⏳ 模型响应偏慢（约 ${input.idleMin} 分钟没有新输出，当前未在跑工具）`, `已用时 ${input.execMin} 分钟。`]
  if (input.autoResumeMax > 0) {
    lines.push(
      `若超过约 ${input.deadAfterMin} 分钟仍无响应，我会自动中止并断点续作（最多 ${input.autoResumeMax} 次），你不用手动 /stop。完成后会自动把结果发给你。`,
    )
  } else {
    lines.push("当前已关闭自动续作；如需人工干预可发 /stop 中止后重发，也可以直接发「继续」跟进。")
  }
  return lines.join("\n")
}

/** 自动续作全部失败、停止跟进时的人工接管卡正文（与按钮降级文字给同一组事实）。 */
export function formatManualInterventionNotice(resumeCount: number): string {
  return [
    `❌ 后台任务已自动恢复 ${resumeCount} 次仍未成功，需要你来定夺`,
    "我已停止自动重试并放行排队消息，在途台账已结清。",
    "你可以任选一种方式继续：",
    "· 直接回复「继续」让我接着处理（无需再发 /stop）",
    "· 点下方按钮【查看进度】看当前会话实时状态",
    "· 点下方按钮【静音提醒】关闭过程提醒（结果与审批通知仍照发）",
    "也可以用文字命令 /progress 或 /notify quiet。",
  ].join("\n")
}

/** 审批/表单挂起时后台监督完全让贤的说明：不叠第二张卡，进度与停滞提醒全部暂停。 */
export const QUIET_REASON_WAIT_USER = "等待权限审批或表单作答，既有交互卡负责提醒"
