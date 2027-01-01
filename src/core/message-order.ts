// @input:  会话消息列表（结构最小约束 MessageLike；不依赖任何 opencode 类型，无反向跨层引用）
// @output: 时序归一（chronologicalMessages / newestFirstMessages）、边界与锚点（locatePromptAnchorIndex /
//          slicePromptWindow / lastTriggerBoundaryIndex）、回合状态与文本（TurnState / SupersededError / turnStateOf /
//          collectReplyText / finalAnswerText / mergedTurnStateOf / MergedTurnState / fallbackAnswerStolen）、锚点选择（lastUserMessageId）、
//          分页补抓判定纯函数（needOlderMessagesPage）
// @pos:    core - 会话消息域纯函数唯一出口（零 IO、零网络）：时序、锚点、边界、回合状态/终稿全部单点定义
//
// 边界与分页事实（引擎 OpenAPI 与实测）：GET /session/:id/message 缺省降序（最新在前），默认页 50，limit 上限 200。
// 本模块所有函数都不假设输入数组方向；需要「用户 prompt 轮次边界」（user）与「回合触发边界」（user 或 synthetic，
// 后者含引擎后台通知/目标续跑注入）两种边界时分别用显式命名的判定，不混用。

export interface MessagePartLike {
  type?: string
  text?: string
  tool?: string
  /** 新版引擎工具 part 的工具名字段（与 tool 二选一出现，优先读 tool 再回落 name） */
  name?: string
  /** 工具/消息 part 时间（引擎实测为 created/ran/completed，兼容旧版 start/end） */
  time?: { start?: number; end?: number; created?: number; ran?: number; completed?: number }
  state?: unknown
}

export interface MessageLike {
  id?: string
  type?: string
  text?: string
  outcome?: string
  /** 引擎 StructuredError（idle 与 assistant 均可携带；形状扁平或 data 嵌套） */
  error?: unknown
  finish?: string
  time?: { created?: number; firstToken?: number; streamed?: number; completed?: number }
  content?: MessagePartLike[]
  parts?: MessagePartLike[]
}

/** 工具 part 名称单点出口：优先旧字段 tool，兼容新引擎字段 name；均无则返回 "tool" */
export function toolNameOfPart(p: { tool?: unknown; name?: unknown } | null | undefined): string {
  if (!p) return "tool"
  if (typeof p.tool === "string" && p.tool.trim()) return p.tool.trim()
  if (typeof p.name === "string" && p.name.trim()) return p.name.trim()
  return "tool"
}

/**
 * 工具 part 起跑时刻单点出口：依次尝试 state.time.start、part.time.start、part.time.ran（真实执行时刻）、
 * part.time.created、part.time.start 兼容、state.time.created，全部缺失才回落消息 created（fallbackMs）。
 */
export function toolStartMsOfPart(p: unknown, fallbackMs = 0): number {
  if (!p || typeof p !== "object") return fallbackMs
  const r = p as { time?: unknown; state?: unknown }
  const t = r.time && typeof r.time === "object" ? (r.time as Record<string, unknown>) : undefined
  const st = r.state && typeof r.state === "object" ? (r.state as Record<string, unknown>) : undefined
  const stt = st && st.time && typeof st.time === "object" ? (st.time as Record<string, unknown>) : undefined
  const candidates = [stt?.start, t?.start, t?.ran, t?.created, stt?.created]
  for (const v of candidates) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v
  }
  return fallbackMs
}

const ANCHOR_BASELINE_TOLERANCE_MS = 200

// ── 时序归一 ──

/**
 * 归一为时间升序（旧在前、新在后）的新数组，不修改入参：
 * - 任一项带正数 time.created → 按 time.created 稳定升序排序（同毫秒保持原相对序），与输入升/降/乱序无关；
 * - 全部无时间戳（极简测试数据）→ 按 reverseWhenUntimed 翻转（默认 true 适配 REST 降序输入）或保持原序（false）。
 */
export function chronologicalMessages<T extends MessageLike>(
  messages: readonly T[],
  opts?: { reverseWhenUntimed?: boolean },
): T[] {
  const copy = [...messages]
  const hasTime = copy.some((m) => (m.time?.created ?? 0) > 0)
  if (hasTime) return copy.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
  return opts?.reverseWhenUntimed === false ? copy : copy.reverse()
}

/** 归一为时间降序（新在前、旧在后）：带时间戳按 created 降序，无时间戳保持输入序列。 */
export function newestFirstMessages<T extends MessageLike>(messages: readonly T[]): T[] {
  const copy = [...messages]
  if (!copy.some((m) => (m.time?.created ?? 0) > 0)) return copy
  return copy.sort((a, b) => (b.time?.created ?? 0) - (a.time?.created ?? 0))
}

// ── 边界与锚点（显式区分 prompt 轮次边界与触发边界） ──

/** 用户 prompt 轮次边界：真人 user 消息（turnStateOf / /undo / 对账切轮口径）。 */
export function isPromptBoundary(m: MessageLike): boolean {
  return m.type === "user"
}

/** 回合触发边界：真人 user 或引擎 synthetic 注入（摘要镜像口径，二者触发一段新的执行）。 */
export function isTriggerBoundary(m: MessageLike): boolean {
  return m.type === "user" || (m.type as string | undefined) === "synthetic"
}

/** 在已升序列表上找最后一个回合触发边界下标；无则 -1（摘要三函数共用出口）。 */
export function lastTriggerBoundaryIndex(ordered: readonly MessageLike[]): number {
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (isTriggerBoundary(ordered[i])) return i
  }
  return -1
}

/** 在已升序列表上定位 prompt 锚点 user 下标：promptId 精确 id 优先 > baseline（±200ms）最近 user；无则 -1。 */
export function locatePromptAnchorIndex(
  ordered: readonly MessageLike[],
  promptId: string,
  baseline: number,
): number {
  if (promptId) {
    const hit = ordered.findIndex((m) => isPromptBoundary(m) && m.id === promptId)
    if (hit >= 0) return hit
  }
  if (baseline > 0) {
    let best = -1
    let bestDelta = Number.POSITIVE_INFINITY
    for (let i = ordered.length - 1; i >= 0; i--) {
      if (!isPromptBoundary(ordered[i])) continue
      const delta = Math.abs((ordered[i].time?.created ?? 0) - baseline)
      if (delta < bestDelta) {
        bestDelta = delta
        best = i
      }
    }
    if (best >= 0 && bestDelta <= ANCHOR_BASELINE_TOLERANCE_MS) return best
  }
  return -1
}

export interface PromptSlice<T extends MessageLike> {
  /** 边界外下一条 user 行的下标（无则 ordered.length） */
  end: number
  /** 本 user 行之后、下一 user 行之前的消息切片 */
  boundary: T[]
}

/** 按 prompt 轮次边界切出 `userIdx` 之后到下一 `user` 之前的窗口（turnStateOf / 对账共用切片口径）。 */
export function slicePromptWindow<T extends MessageLike>(ordered: readonly T[], userIdx: number): PromptSlice<T> {
  let end = ordered.length
  for (let i = userIdx + 1; i < ordered.length; i++) {
    if (isPromptBoundary(ordered[i])) {
      end = i
      break
    }
  }
  return { end, boundary: ordered.slice(userIdx + 1, end) }
}

function assistantTextOf(m: MessageLike): string {
  return (m.content ?? [])
    .filter((p) => p.type === "text" && p.text?.trim())
    .map((p) => p.text ?? "")
    .join("\n")
    .trim()
}

function hasToolPart(m: MessageLike): boolean {
  return (
    (m.parts ?? []).some((p) => p.type === "tool") ||
    (m.content ?? []).some((p) => p.type === "tool")
  )
}

export interface StructuredErrorInfo {
  message?: string
  status?: number
  type?: string
}

function recOf(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined
}

function nonEmptyStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined
}

function finiteStatus(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599) return v
  if (typeof v === "string" && /^[1-5]\d{2}$/.test(v.trim())) return Number(v.trim())
  return undefined
}

/**
 * 从引擎 StructuredError（扁平 {type,message,status}、{data:{...}} 嵌套、字符串 error 或字符串本身）提取可展示摘要。
 * 只取结构化字段与 response.body JSON 内层 message，绝不外抛 response.body 原文（防工作区元数据外泄）。
 */
export function structuredErrorInfo(err: unknown): StructuredErrorInfo {
  if (typeof err === "string") return err.trim() ? { message: err.trim() } : {}
  const r = recOf(err)
  if (!r) return {}
  const data = recOf(r.data)
  const dataErr = data ? recOf(data.error) : undefined
  const topErr = recOf(r.error)
  const status = finiteStatus(r.status) ?? finiteStatus(data?.status) ?? finiteStatus(data?.statusCode) ?? finiteStatus(r.statusCode)
  const type = nonEmptyStr(r.type) ?? nonEmptyStr(r.name) ?? nonEmptyStr(data?.type)
  let message =
    nonEmptyStr(r.message) ??
    nonEmptyStr(data?.message) ??
    nonEmptyStr(dataErr?.message) ??
    nonEmptyStr(topErr?.message) ??
    nonEmptyStr(r.error) ??
    (data ? nonEmptyStr(data.error) : undefined)
  if (!message) {
    const resp = recOf(r.response)
    const body = resp ? resp.body : undefined
    if (typeof body === "string" && body.trim().startsWith("{")) {
      try {
        const parsed = recOf(JSON.parse(body))
        const pErr = parsed ? recOf(parsed.error) : undefined
        message = nonEmptyStr(pErr?.message) ?? (parsed ? nonEmptyStr(parsed.message) ?? nonEmptyStr(parsed.error) : undefined)
      } catch {
        /* 非 JSON 响应体忽略，绝不原文外抛 */
      }
    }
  }
  return {
    ...(message ? { message } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(type ? { type } : {}),
  }
}

interface TerminalOutcomeFields {
  outcome?: string
  errorMessage?: string
  errorStatus?: number
  errorType?: string
}

/**
 * 从含 idle 的消息切片提取终结结局与错误摘要：取最后一条 idle 为准；
 * outcome=succeeded 显式成功时不附错误（防把重试前的瞬时错误当失败）；interrupted 不附错误详情；
 * idle 缺 error 且非 interrupted 时，只向前找最近的 assistant error，遇到无 error 的正文 assistant 或更早 idle 即停。
 */
function extractIdleTerminalFields(items: readonly MessageLike[]): TerminalOutcomeFields {
  let idleIdx = -1
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.type === "idle") {
      idleIdx = i
      break
    }
  }
  if (idleIdx < 0) {
    // 无 idle 行时仅认「末条 assistant 已被引擎标 finish=error（或末条即带 error 的 assistant）」的硬失败证据；
    // 若其后已有更新的 assistant 推进（重试/换工具），不把早期瞬时错误误判为失败。
    let lastAsstIdx = -1
    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i]!
      if (m.type === "user") break
      if (m.type === "idle") break
      if (m.type === "assistant") {
        lastAsstIdx = i
        break
      }
    }
    if (lastAsstIdx < 0) return {}
    const lastAsst = items[lastAsstIdx]!
    const isHardErr = lastAsst.finish === "error" || (lastAsst.error != null && lastAsstIdx === items.length - 1)
    if (!isHardErr) return {}
    const e = structuredErrorInfo(lastAsst.error)
    const msg = e.message ?? (lastAsst.finish === "error" ? "模型本轮返回 finish=error（未附错误详情）" : undefined)
    return {
      ...(msg ? { errorMessage: msg } : {}),
      ...(e.status !== undefined ? { errorStatus: e.status } : {}),
      ...(e.type ? { errorType: e.type } : {}),
    }
  }
  const idleMsg = items[idleIdx]!
  const outcome = typeof idleMsg.outcome === "string" && idleMsg.outcome ? idleMsg.outcome : undefined
  if (outcome === "succeeded") return { outcome: "succeeded" }
  if (outcome === "interrupted") return { outcome: "interrupted" }
  const fromIdle = structuredErrorInfo(idleMsg.error)
  let msg = fromIdle.message
  let status = fromIdle.status
  let type = fromIdle.type
  if (!msg || status === undefined) {
    for (let i = idleIdx - 1; i >= 0; i--) {
      const m = items[i]!
      if (m.type === "idle") break
      if (m.type !== "assistant") continue
      if (!m.error && assistantTextOf(m)) break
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
    ...(outcome !== undefined ? { outcome } : {}),
    ...(msg ? { errorMessage: msg } : {}),
    ...(status !== undefined ? { errorStatus: status } : {}),
    ...(type ? { errorType: type } : {}),
  }
}

/**
 * 窗口正文选取（turnStateOf 锚定分支与 finalAnswerText 共用同一实现，保证两处结果恒等）：
 * 1. 首选最后一条无 tool 段的非空 assistant 正文；
 * 2. 仅当窗口已落 idle（回合确已终结）且首选为空时，回退取最后一条带非空 text 的 assistant（即便含 tool 段）——
 *    未终结窗口不回退，守住「调工具前导语工作稿不误投」边界。
 */
function selectWindowText(items: readonly MessageLike[], hasIdle: boolean): { text: string; textCompleted: boolean } {
  let lastIdleIdx = -1
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.type === "idle") {
      lastIdleIdx = i
      break
    }
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i]!
    if (m.type !== "assistant" || hasToolPart(m)) continue
    const joined = assistantTextOf(m)
    if (joined) return { text: joined, textCompleted: Boolean(m.time?.completed) }
  }
  // 回退只扫最后一条 idle 之前的消息：绝不跨到该 idle 之后 synthetic 续跑段的进行中工具前导语。
  if (hasIdle && lastIdleIdx > 0) {
    for (let i = lastIdleIdx - 1; i >= 0; i--) {
      const m = items[i]!
      if (m.type !== "assistant") continue
      const joined = assistantTextOf(m)
      if (joined) return { text: joined, textCompleted: Boolean(m.time?.completed) }
    }
  }
  return { text: "", textCompleted: false }
}

// ── 回合状态与文本纯函数 ──

export interface TurnState {
  /** true=已按回合边界定位（text/hasIdle 只关乎本回合）；false=回落旧判据 */
  anchored: boolean
  /** 本回合（或回落窗口内）是否已出现 idle 终结标记 */
  hasIdle: boolean
  /** 本回合（或回落窗口内）最终 assistant 正文；无正文为空串 */
  text: string
  /** 本回合已被同会话新 user 输入接管（runner 打断，不会再产生本回合 idle/正文） */
  superseded: boolean
  /** text 所在 assistant 消息是否已终结（time.completed） */
  textCompleted: boolean
  /** 窗口内最后一条 idle 的 outcome（succeeded/failed/interrupted；无 idle 或引擎未标时按规则缺省） */
  outcome?: string
  /** 终结错误摘要 message（非 succeeded/interrupted 时提取） */
  errorMessage?: string
  /** 终结错误 HTTP 状态码（如 429/401） */
  errorStatus?: number
  /** 终结错误类型标识（如 provider.go-active） */
  errorType?: string
}

export class SupersededError extends Error {
  constructor(readonly sessionId: string) {
    super(`superseded: 会话 ${sessionId} 的回合被同会话新输入接管`)
    this.name = "SupersededError"
  }
}

/** 取 baseline 之后最新一条有正文的 assistant 消息正文（丢弃 reasoning/tool 与阶段前导语）。 */
export function collectReplyText(msgs: readonly MessageLike[], baseline: number): string {
  const latest = msgs
    .filter((x) => x.type === "assistant" && (x.time?.created ?? 0) >= baseline)
    .sort((a, b) => (b.time?.created ?? 0) - (a.time?.created ?? 0))
    .find((x) => (x.content ?? []).some((p) => p.type === "text" && p.text?.trim()))
  return (latest?.content ?? [])
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("\n")
    .trim()
}

/**
 * 锚定回合状态。
 * opts.allowNextTurnDone（缺省 true）= 允许「下一 user 接替」作为完成判据（仅非 steer 的串行接替场景）。
 * 官方 delivery:"steer" 会把并入指令作为 user 行插入在途回合、原执行继续合并推进（回合整体 idle 在最后才落），
 * 因此 steer 在途时调用方必须传 false：下一 user 行不是本回合终结，只是合并段边界。
 */
export function turnStateOf(
  msgs: readonly MessageLike[],
  promptId: string,
  baseline: number,
  opts?: { allowNextTurnDone?: boolean },
): TurnState {
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  const userIdx = locatePromptAnchorIndex(ordered, promptId, baseline)
  if (userIdx < 0) {
    const idle = ordered.find((x) => x.type === "idle" && (x.time?.created ?? 0) >= baseline)
    const term = extractIdleTerminalFields(ordered.filter((x) => (x.time?.created ?? 0) >= baseline))
    return {
      anchored: false,
      hasIdle: Boolean(idle),
      text: collectReplyText(ordered, baseline),
      superseded: false,
      textCompleted: true,
      ...term,
    }
  }
  const allowNextTurnDone = opts?.allowNextTurnDone ?? true
  const { end, boundary } = slicePromptWindow(ordered, userIdx)
  // 终稿首选口径：跳过含 tool 段的 assistant 工作稿取纯文本；仅窗口落 idle 后允许回退带工具段的非空 text。
  const hasBoundaryIdle = boundary.some((m) => m.type === "idle")
  const { text, textCompleted } = selectWindowText(boundary, hasBoundaryIdle)
  const lastBoundaryMsg = boundary.length > 0 ? boundary[boundary.length - 1] : undefined
  // 接替判 done 的守卫：boundary 末条消息本身就是已终结（time.completed）且无 tool 的纯文本终稿。
  // 末条仍是工具工作稿或正文未 completed（流式中）时，下一 user 出现不等于本回合已产出终稿。
  const nextTurnStarted = Boolean(
    allowNextTurnDone &&
      end < ordered.length &&
      lastBoundaryMsg &&
      lastBoundaryMsg.type === "assistant" &&
      !hasToolPart(lastBoundaryMsg) &&
      Boolean(assistantTextOf(lastBoundaryMsg)) &&
      lastBoundaryMsg.time?.completed,
  )
  // 只追加不变量：一旦出现下一 user 行（end < ordered.length），当前 boundary 已被永久封闭，
  // 此后任何新 idle/assistant 都只落在 u2 之后、绝不会再插入 boundary。因此除「自身已有 idle」或
  // 「非 steer 接替且末条已是 completed 纯文本终稿」之外，本窗口永不会在本回合内产出完成——
  // 必须判 superseded 让调用方退出等待，不能返回 hasIdle:false 且 superseded:false 死等到超时。
  const superseded = !hasBoundaryIdle && !nextTurnStarted && end < ordered.length
  const term = extractIdleTerminalFields(boundary)
  return {
    anchored: true,
    hasIdle: hasBoundaryIdle || nextTurnStarted,
    text,
    superseded,
    textCompleted,
    ...(!term.outcome && nextTurnStarted ? { ...term, outcome: "succeeded" } : term),
  }
}

/**
 * 终稿提取：锚点窗口内优先取最后一条无工具段的非空 assistant 正文；窗口已落 idle 且纯文本为空时，
 * 回退取最后一条含非空 text 的 assistant（即便含 tool 段）；窗口未终结仍只取纯文本（与工作稿防线一致）。
 * 严格按 slicePromptWindow 在下一 user 处封口，绝不越过边界把后续回合正文捞进本回合。
 */
export function finalAnswerText(msgs: readonly MessageLike[], promptId: string, baseline: number): string {
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  const userIdx = locatePromptAnchorIndex(ordered, promptId, baseline)
  if (userIdx >= 0) {
    const { boundary } = slicePromptWindow(ordered, userIdx)
    return selectWindowText(boundary, boundary.some((m) => m.type === "idle")).text
  }
  let text = ""
  for (let i = 0; i < ordered.length; i++) {
    const m = ordered[i]
    if (m.type !== "assistant") continue
    const inScope = (m.time?.created ?? 0) >= baseline
    if (!inScope) continue
    const t = assistantTextOf(m)
    if (t && !hasToolPart(m)) text = t
  }
  return text
}

export interface MergedTurnState {
  /** 是否按 promptId/baseline 精确定位到锚点 user 行 */
  anchored: boolean
  /** 锚点 user 之后（第一处 idle 之前）是否已出现 idle 终结标记 */
  hasIdle: boolean
  /** 该合并执行窗口内最终正文（首选纯文本 assistant；有 idle 时回退带非空 text 的工具消息） */
  text: string
  /** 窗口内（含锚点自身）最后一个触发边界（user 或 synthetic）的 id，与镜像 digestAnchorUserId 同口径 */
  anchorUserId?: string
  /** idle 行的 outcome（无 idle 或引擎未标时为 undefined） */
  outcome?: string
  /** 终结错误摘要 message（outcome 非 succeeded/interrupted 时提取） */
  errorMessage?: string
  /** 终结错误 HTTP 状态码 */
  errorStatus?: number
  /** 终结错误类型标识 */
  errorType?: string
}

/**
 * 合并执行窗口状态（D5 专用）：官方 steer / BetweenTurns 队列项并入时，runner 在同一执行内插入 user 行、
 * 直到整段执行结束才落一个 idle。此函数以「锚点 user 之后第一处 idle」为执行终点（而非下一 user），
 * 供确认「同一执行未被打断」的调用方等待合并终稿，不拿被切开的半路切片冒称或误报死亡。
 */
export function mergedTurnStateOf(
  msgs: readonly MessageLike[],
  promptId: string,
  baseline: number,
): MergedTurnState {
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  const userIdx = locatePromptAnchorIndex(ordered, promptId, baseline)
  if (userIdx < 0) return { anchored: false, hasIdle: false, text: "" }
  let idleIdx = -1
  for (let i = userIdx + 1; i < ordered.length; i++) {
    if (ordered[i].type === "idle") {
      idleIdx = i
      break
    }
  }
  const hasIdle = idleIdx >= 0
  const end = hasIdle ? idleIdx : ordered.length
  const window = ordered.slice(userIdx + 1, end)
  let text = ""
  for (const m of window) {
    if (m.type !== "assistant" || hasToolPart(m)) continue
    const t = assistantTextOf(m)
    if (t && (m.time?.completed || hasIdle)) text = t
  }
  if (!text && hasIdle) {
    for (let i = window.length - 1; i >= 0; i--) {
      const m = window[i]!
      if (m.type !== "assistant") continue
      const t = assistantTextOf(m)
      if (t) {
        text = t
        break
      }
    }
  }
  const triggerIdx = lastTriggerBoundaryIndex(ordered.slice(0, end))
  const anchorUserId = triggerIdx >= 0 ? ordered[triggerIdx]?.id : undefined
  const outcome = hasIdle ? ordered[idleIdx]?.outcome : undefined
  const term = hasIdle ? extractIdleTerminalFields(ordered.slice(userIdx + 1, idleIdx + 1)) : {}
  return {
    anchored: true,
    hasIdle,
    text,
    anchorUserId,
    ...(outcome !== undefined ? { outcome } : {}),
    ...(term.errorMessage ? { errorMessage: term.errorMessage } : {}),
    ...(term.errorStatus !== undefined ? { errorStatus: term.errorStatus } : {}),
    ...(term.errorType ? { errorType: term.errorType } : {}),
  }
}

/** 回落答案归属守卫：命中正文位于「最新一条 user 行之前」= 属更早回合产物，判偷（与输入顺序无关）。 */
export function fallbackAnswerStolen(msgs: readonly MessageLike[], text: string): boolean {
  if (!text.trim()) return false
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  let lastUserIdx = -1
  ordered.forEach((m, i) => {
    if (isPromptBoundary(m)) lastUserIdx = i
  })
  if (lastUserIdx < 0) return false
  const needle = text.trim()
  const idx = ordered.findIndex(
    (m, i) =>
      m.type === "assistant" &&
      i < lastUserIdx &&
      (m.content ?? []).some((p) => p.type === "text" && typeof p.text === "string" && p.text.trim() === needle),
  )
  return idx >= 0
}

/**
 * 取会话消息列表中时间最新一条 user 消息的 id（回滚边界）。
 * 带 time.created 时按时间排序后取最后一条 user；全无时间戳时按输入序列最后一条 user 处理。
 */
export function lastUserMessageId(msgs: readonly MessageLike[]): string | null {
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (isPromptBoundary(ordered[i]) && ordered[i].id) return ordered[i].id as string
  }
  return null
}

// ── 分页补抓纯判定 ──

/**
 * 回合窗口是否因分页截断缺少本回合锚点 user 行、需要向更早分页补抓。
 * 判据：窗口内既无 promptId 精确命中，也无 baseline（±200ms）user 锚点命中，
 * 且窗口内最老消息晚于 baseline（本回合 user 行 created=baseline，必比窗口所有项更旧 → 属截断）。
 */
export function needOlderMessagesPage(
  pageItems: readonly MessageLike[],
  promptId: string,
  baseline: number,
  nextCursor: string | undefined,
): boolean {
  if (!nextCursor || pageItems.length === 0 || baseline <= 0) return false
  if (promptId && pageItems.some((m) => isPromptBoundary(m) && m.id === promptId)) return false
  if (
    pageItems.some(
      (m) => isPromptBoundary(m) && Math.abs((m.time?.created ?? 0) - baseline) <= ANCHOR_BASELINE_TOLERANCE_MS,
    )
  ) {
    return false
  }
  const oldestCreated = Math.min(...pageItems.map((m) => m.time?.created ?? 0))
  return oldestCreated > baseline
}
