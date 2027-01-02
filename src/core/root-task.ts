// @input:  node:fs/node:path, ./message-order（isTriggerBoundary/toolNameOfPart/structuredErrorInfo/MessageLike），./bg-notify（partsOfMessage），./busy-choice（isProgressQueryText）
// @output: RootTaskPhase, RootAssessedPhase, RootJobKind, RootTask, ClosedRootTask, RootBgJobInfo, RootWindowAssessment, RootPhaseResult,
//          RootTaskStore, createRootTaskStore, evaluateRootTaskWindow, assessRootPhase, rootPhaseLabel, isRootStatusQuery,
//          findChainOriginUser, findTurnOriginUser, parseBgResultJobId, shortCmdLabel,
//          ROOT_TASK_IDLE_GRACE_MS, ROOT_TASK_BLOCK_NOTICE_MIN_GAP_MS, ROOT_ACTIVE_UNATTENDED_STALL_MS
// @pos:    core - 逻辑原始任务（Root Task）账本与纯函数判定：一个用户任务跨前台/后台/外部/并入/synthetic 全程同一计时起点

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import {
  isTriggerBoundary,
  structuredErrorInfo,
  toolNameOfPart,
  type MessageLike,
} from "./message-order.js"
import { partsOfMessage } from "./bg-notify.js"
import { isProgressQueryText } from "./busy-choice.js"

/** 已持久化的未结相位：active=模型轮推进中；waiting_job=等后台任务/待投递触发/接续中（仍算任务在执行、持续计时）；
 * settling=已判完成候选的收尾确认期（车道结算中或缝隙 10s 二次确认中；保持未结持续计时供状态查询，但绝不发「仍在执行」过程简报）；
 * blocked=受阻停摆（未完成、保留累计时长）。 */
export type RootTaskPhase = "active" | "waiting_job" | "settling" | "blocked"

/** 相位评估结果：done 为瞬态结清信号（调用方按规则结清，绝不把 done 写回未结相位字段）。 */
export type RootAssessedPhase = RootTaskPhase | "done"

/** 引擎后台工作类别（与 <background-result kind="..."> 标签 kind 对齐；metadata.source 的 generate_image/video 映射归 image/video）。 */
export type RootJobKind = "shell" | "subagent" | "codemode" | "image" | "video"

/** 未结逻辑原始任务：originAt 一经创建永不因 synthetic、steer 并入、转后台、进度查询、跨车道而重置。 */
export interface RootTask {
  rootId: string
  sessionId: string
  userId: string
  /** 原始发起时刻（累计执行时长的唯一起点） */
  originAt: number
  /** 原始发起用户消息在引擎内的消息 id（只准由 originTrackId 对应的那次 onAccepted 回填） */
  originMsgId: string
  /** 原始发起 QQ 消息在本地在途台账的 trackId：originMsgId 只准由这一条消息的 onAccepted 回填 */
  originTrackId?: string
  originPrompt: string
  phase: RootTaskPhase
  phaseReason: string
  /** 最近一次确认的窗口活跃时刻（模型/工具消息活动时间；用于无车道缝隙的疑似卡死判据） */
  lastActiveAt: number
  /** 当前仍在运行、未收到完成通知且未取消的后台任务 id 列表 */
  runningBgJobIds: string[]
  runningBgJobLabels: string[]
  runningBgOldestAt: number
  /** 上次受阻告警时刻（30 分钟固定去抖，不因短暂 synthetic 触发相位翻动而清零） */
  lastBlockNoticeAt?: number
  /** 上次受阻告警的原因签名：新出现的不同受阻原因（如新一次限额失败）允许突破旧去抖立即告警 */
  lastBlockReason?: string
  updatedAt: number
}

export interface ClosedRootTask extends RootTask {
  closedAt: number
  closeReason: string
}

/** 无模型轮、无后台 job 且未落链内 succeeded idle 时的「待接续宽限」（超期仍未结按受阻待查处理）。 */
export const ROOT_TASK_IDLE_GRACE_MS = 10 * 60_000
/** 受阻告警固定去抖窗口：同一未结 Root 两次受阻告警至少间隔 30 分钟（即使中间短暂 synthetic 触发也不清零防 5 分钟重刷）。 */
export const ROOT_TASK_BLOCK_NOTICE_MIN_GAP_MS = 30 * 60_000
/** 缝隙期（无任何车道接管）turnActive 但长期零新消息活动的上限：引擎 shutdown 中断不写 idle 也不标 finish=error，靠它收口为受阻。 */
export const ROOT_ACTIVE_UNATTENDED_STALL_MS = 30 * 60_000

function rec(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

function str(v: unknown): string {
  return typeof v === "string" ? v : ""
}

function normalizeKind(raw: string): RootJobKind {
  if (raw === "subagent") return "subagent"
  if (raw === "codemode") return "codemode"
  if (raw === "image" || raw === "generate_image") return "image"
  if (raw === "video" || raw === "generate_video") return "video"
  return "shell"
}

function textOfContentLike(c: unknown): string {
  if (typeof c === "string") return c
  if (Array.isArray(c)) {
    return c.map((x) => (typeof x === "string" ? x : str(rec(x)?.text) || str(rec(x)?.output))).filter(Boolean).join("\n")
  }
  return ""
}

function textOfStateContent(st: Record<string, unknown> | undefined): string {
  if (!st) return ""
  return textOfContentLike(st.content) || textOfContentLike(st.output)
}

function textOfMessage(m: MessageLike): string {
  const r = m as Record<string, unknown>
  const pieces: string[] = []
  if (str(r.text)) pieces.push(str(r.text))
  for (const p of partsOfMessage(m)) {
    const t = str(rec(p)?.text) || textOfStateContent(rec(p.state))
    if (t) pieces.push(t)
  }
  return pieces.join("\n")
}

/** 服务端插入因果序还原：/session/:id/message 服务端按追加顺序倒序返回（message-fetch 原样拼接各页），
 * 只判断整体升降方向并整组翻转一次，不按 time.created 逐项重排——避免 synthetic/user 的 time.created
 * 比上一轮 idle 早几百毫秒（或同毫秒 tie 或缺时间戳）时被排到上一轮 idle 之前误判回合终结。 */
function causalMessages(msgs: readonly MessageLike[]): MessageLike[] {
  let asc = 0
  let desc = 0
  for (let i = 1; i < msgs.length; i++) {
    const a = num(msgs[i - 1]?.time?.created)
    const b = num(msgs[i]?.time?.created)
    if (!a || !b) continue
    if (b > a) asc++
    else if (b < a) desc++
  }
  return desc > asc ? [...msgs].reverse() : [...msgs]
}

/** 把 shell 启动命令压缩成可读短标签（去掉 PowerShell 编码样板，长路径只保留文件名）。 */
export function shortCmdLabel(raw: string): string {
  const clean = (raw ?? "").replace(/\s+/g, " ").trim()
  if (!clean) return "后台命令"
  const m = /(python3?|npm|pnpm|bun|node)\s+[^|;&]{1,120}/i.exec(clean)
  const seg = (m ? m[0] : clean).replace(/^Set-Location\s+\S+\s*/i, "").trim()
  const compact = seg.replace(/([A-Za-z]:\\[^\s"']+|\/[^\s"']{20,})/g, (full) => {
    const parts = full.split(/[\\/]/).filter(Boolean)
    return parts.length > 0 ? parts[parts.length - 1]! : full
  })
  return compact.length > 42 ? compact.slice(0, 42) + "…" : compact
}

/** 从 synthetic 消息提取后台完成通知的主标识（供外部调用/单测；内部清运行表用 parseBgResultCandidates 全键清）。 */
export function parseBgResultJobId(m: MessageLike): { id: string; kind: RootJobKind } | null {
  return parseBgResultCandidates(m)[0] ?? null
}

/** 一条完成通知可对应的全部候选键（shell 的 jobID 与 shellID 可能不等、tag id 取 jobID??shellID；subagent 的 childID 与 tag sessionID）。 */
function parseBgResultCandidates(m: MessageLike): Array<{ id: string; kind: RootJobKind }> {
  const meta = rec((m as Record<string, unknown>).metadata)
  const source = str(meta?.source)
  const text = textOfMessage(m)
  const kindTagM = /<background-result\s+kind="([^"]+)"/.exec(text)
  const looksResult = Boolean(kindTagM) || text.includes("<background-result") || Boolean(source)
  if (!looksResult) return []

  const kind = normalizeKind(kindTagM?.[1] || source || "shell")
  const out: Array<{ id: string; kind: RootJobKind }> = []
  const push = (id: string, k: RootJobKind = kind) => {
    if (id && !out.some((x) => x.kind === k && x.id === id)) out.push({ id, kind: k })
  }

  const idAttrM = /\bid="([^"]+)"/.exec(text)
  const sessionAttrM = /sessionID="([^"]+)"/.exec(text)
  if (kind === "subagent") {
    push(str(meta?.childID), "subagent")
    push(sessionAttrM?.[1] ?? "", "subagent")
  } else {
    push(str(meta?.jobID), kind)
    push(str(meta?.shellID), kind)
    push(idAttrM?.[1] ?? "", kind)
  }
  return out
}

function cancelledJobIdsOfPart(p: Record<string, unknown>): string[] {
  const st = rec(p.state)
  if (!st || str(st.status) !== "completed") return []
  const input = rec(st.input)
  const ids = Array.isArray(input?.ids) ? input!.ids.map((x) => str(x)).filter(Boolean) : []
  if (ids.length === 0) return []
  const outText = textOfStateContent(st)
  if (!outText) return []
  // 引擎 cancel 四种结局均表示「此刻不再在跑」；只有 Cancelled X. 保证不发 <background-result>，
  // 其余三种（早已结束/已空闲/无此后台任务）同样不应继续计入 runningBgJobs。
  return ids.filter((id) =>
    outText.includes(`Cancelled ${id}.`) ||
    outText.includes(`${id} had already finished.`) ||
    outText.includes(`${id} is already idle.`) ||
    outText.includes(`No running background work with id ${id}.`),
  )
}

export interface RootBgJobInfo {
  id: string
  kind: RootJobKind
  label: string
  startedAt: number
}

/**
 * 从工具 part 识别「新启动/续派的后台任务」：
 * - shell：input.background=true 且拿到 shellID，或返回文本含 Command moved to the background (shell ID: sh_…)；
 * - subagent：返回文本含 "subagent is working in the background (sessionID: ses_…)"（每轮续派均带此文本，重派同 childID 会覆盖状态）；
 * - codemode（execute）：input.background 或返回含 "Script X is still running; its result will arrive" 或 "You'll be notified when it finishes. Don't poll, sleep"，id 取 metadata.jobID（cm_…）；
 * - image/video（generate_image / generate_video）：返回文本含 "Image job X started in the background" / "Video job X started in the background" 或 input.background=true，id 取 metadata.jobID。
 */
function backgroundJobOfToolPart(p: Record<string, unknown>, msgCreated: number): RootBgJobInfo | null {
  const tname = toolNameOfPart(p as { tool?: unknown; name?: unknown })
  const st = rec(p.state)
  const input = rec(st?.input)
  const meta = rec(st?.metadata)
  const stateText = textOfStateContent(st)
  const stTime = rec(st?.time)
  const startedAt = num(stTime?.start) || num(stTime?.created) || msgCreated

  if (tname === "shell") {
    const bgFlag = input?.background === true
    const mText = /Command moved to the background \(shell ID:\s*(sh_[A-Za-z0-9_]+)\)/.exec(stateText)
      ?? (bgFlag ? /shell ID:\s*(sh_[A-Za-z0-9_]+)/.exec(stateText) : null)
    if (!bgFlag && !mText) return null
    const metaShell = str(meta?.shellID)
    const id = mText?.[1] || (metaShell.startsWith("sh_") ? metaShell : "") || str(meta?.jobID)
    if (!id) return null
    return { id, kind: "shell", label: shortCmdLabel(str(input?.command)), startedAt }
  }

  if (tname === "subagent") {
    const bgTextM = /subagent is working in the background \(sessionID:\s*(ses_[A-Za-z0-9]+)\)/.exec(stateText)
    const metaSid = str(meta?.sessionID)
    const id = bgTextM?.[1] || ((input?.background === true || bgTextM) && metaSid.startsWith("ses_") ? metaSid : "")
    if (!id) return null
    const desc = str(input?.description).replace(/\s+/g, " ").trim()
    const label = desc ? (desc.length > 26 ? desc.slice(0, 26) + "…" : desc) : "后台子代理"
    return { id, kind: "subagent", label, startedAt }
  }

  if (tname === "execute") {
    const mText = /Script\s+(\S+)\s+is still running; its result will arrive/.exec(stateText)
    const metaJob = str(meta?.jobID)
    const bgByText = Boolean(mText) || stateText.includes("You'll be notified when it finishes. Don't poll, sleep")
    if (!bgByText && !(input?.background === true && metaJob.startsWith("cm"))) return null
    const id = mText?.[1] || metaJob
    if (!id) return null
    return { id, kind: "codemode", label: `Code Mode 后台脚本`, startedAt }
  }

  if (tname === "generate_image" || tname === "generate_video") {
    const kind: RootJobKind = tname === "generate_image" ? "image" : "video"
    const noun = kind === "image" ? "Image" : "Video"
    const mText = new RegExp(`${noun} job (\\S+) started in the background`).exec(stateText)
    const metaJob = str(meta?.jobID)
    if (!mText && !(input?.background === true && metaJob)) return null
    const id = metaJob || mText?.[1] || ""
    if (!id) return null
    return { id, kind, label: kind === "image" ? "后台生成图片" : "后台生成视频", startedAt }
  }

  return null
}

export interface RootWindowAssessment {
  /** 最后一个触发边界（user/synthetic）在最后一条 idle 之后且末段无硬失败（模型轮仍在跑） */
  turnActive: boolean
  /** 窗口内是否存在属于本 Root 的任务链消息 */
  hasChain: boolean
  /** 链内最后一条 idle 在最后一条触发边界之后 */
  idleAfterTrigger: boolean
  /** 仍在运行、未收到完成通知且未被 cancel 的后台 job（按插入因果序状态机回放，支持同 id 多轮续派与取消） */
  runningBgJobs: RootBgJobInfo[]
  /** 当前触发边界之后窗口内 state.status 为 running/pending 的工具数（防把静默长工具误判为「无工具无活动卡死」） */
  runningToolCount: number
  /** 账本记着在跑、但启动 part 不在本窗口且全窗口未见完成/取消通知的 job（仅用于阻止冒进 done 并触发定向核验，不冒充可见在跑） */
  offWindowUnconfirmed: Array<{ id: string; label: string }>
  lastIdleOutcome: string
  lastIdleError: string
  lastIdleAt: number
  lastIdleAfterOrigin: boolean
  lastActivityAt: number
  /** 因果序窗口最后一条消息 id（用于 done 二次复核确认窗口未发生新推进） */
  tailMsgId: string
}

/**
 * 纯函数：从会话消息窗口评估 Root Task 的真实运行事实。
 * - 因果序（服务端插入序）判定触发边界与 idle 先后，不受 time.created 毫秒偏斜/同毫秒/缺失影响；
 * - chain 严格从 originMsgId（或 originAt 容差时刻）起切，绝不混入 originAt 之前的历史 job 与旧 idle；
 * - 后台 job 按插入顺序回放状态机：启动置 running、<background-result> 删 running、cancel 工具终态删 running——
 *   支持子代理同 childID 多轮续派、跨轮复用、取消任务（取消不发完成通知），且无跨窗口缓存自维持僵尸。
 */
export function evaluateRootTaskWindow(msgs: readonly MessageLike[], root: RootTask): RootWindowAssessment {
  const ordered = causalMessages(msgs)
  let startIdx = -1
  if (root.originMsgId) startIdx = ordered.findIndex((m) => m.id === root.originMsgId)
  if (startIdx < 0 && root.originAt > 0) {
    startIdx = ordered.findIndex((m) => {
      const t = num(m.time?.created)
      return t > 0 && t >= root.originAt
    })
  }
  const chain = startIdx >= 0 ? ordered.slice(startIdx) : []

  let bi = -1
  let ii = -1
  for (let i = 0; i < chain.length; i++) {
    if (isTriggerBoundary(chain[i]!)) bi = i
    if (chain[i]!.type === "idle") ii = i
  }
  const boundaryAfterIdle = bi > ii

  // 无新 idle 行时的硬失败兜底（与 message-order.ts extractIdleTerminalFields 同口径）
  let hardFailError = ""
  if (boundaryAfterIdle) {
    for (let i = chain.length - 1; i > bi; i--) {
      const m = chain[i]!
      if (isTriggerBoundary(m) || m.type === "idle") break
      if (m.type === "assistant") {
        const isHardErr = m.finish === "error" || (m.error != null && i === chain.length - 1)
        if (isHardErr) {
          const info = structuredErrorInfo(m.error)
          const msg = info.message ?? (m.finish === "error" ? "模型本轮返回 finish=error（未附错误详情）" : "")
          hardFailError = `${info.type && !msg.includes(info.type) ? info.type + ": " : ""}${msg}`.slice(0, 140)
        }
        break
      }
    }
  }
  const turnActive = boundaryAfterIdle && !hardFailError

  // 按因果插入顺序回放后台工作状态机（launch → running；background-result → remove；cancel → remove）
  const running = new Map<string, RootBgJobInfo>()
  const seenLaunchIds = new Set<string>()
  for (const m of chain) {
    const created = num(m.time?.created)
    if (m.type === "synthetic") {
      for (const c of parseBgResultCandidates(m)) {
        running.delete(`${c.kind}:${c.id}`)
      }
      continue
    }
    if (m.type !== "assistant") continue
    for (const p of partsOfMessage(m)) {
      const pr = p as Record<string, unknown>
      const ptype = str(pr.type)
      if (ptype !== "tool" && ptype !== "") continue
      if (toolNameOfPart(pr as { tool?: unknown; name?: unknown }) === "cancel") {
        for (const cid of cancelledJobIdsOfPart(pr)) {
          for (const k of [...running.keys()]) {
            if (k.endsWith(`:${cid}`)) running.delete(k)
          }
        }
        continue
      }
      const job = backgroundJobOfToolPart(pr, created)
      if (job) {
        seenLaunchIds.add(job.id)
        running.set(`${job.kind}:${job.id}`, job)
      }
    }
  }

  const runningBgJobs = [...running.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))

  // 全窗口（不限 chain）已见完成通知或 cancel 终态的 job id：用于判定账本里「启动滑出本窗口」的 job 是否其实已终结
  const resolvedAllIds = new Set<string>()
  for (const m of ordered) {
    if (m.type === "synthetic") {
      for (const c of parseBgResultCandidates(m)) resolvedAllIds.add(c.id)
      continue
    }
    if (m.type !== "assistant") continue
    for (const p of partsOfMessage(m)) {
      const pr = p as Record<string, unknown>
      const ptype = str(pr.type)
      if (ptype !== "tool" && ptype !== "") continue
      if (toolNameOfPart(pr as { tool?: unknown; name?: unknown }) !== "cancel") continue
      for (const cid of cancelledJobIdsOfPart(pr)) resolvedAllIds.add(cid)
    }
  }
  const offWindowUnconfirmed = root.runningBgJobIds
    .map((jid, idx) => ({ id: jid, label: root.runningBgJobLabels[idx] || "后台任务" }))
    .filter((x) => x.id && !seenLaunchIds.has(x.id) && !resolvedAllIds.has(x.id))

  // 当前活跃触发边界之后的在跑工具计数：静默长工具（无新消息落库）也在跑，不得误判「无模型/工具活动」
  let runningToolCount = 0
  if (turnActive) {
    for (let i = bi + 1; i < chain.length; i++) {
      const m = chain[i]!
      if (m.type !== "assistant") continue
      for (const p of partsOfMessage(m)) {
        const pr = p as Record<string, unknown>
        const ptype = str(pr.type)
        if (ptype !== "tool" && ptype !== "") continue
        const stStatus = str(rec(pr.state)?.status)
        if (stStatus === "running" || stStatus === "pending") runningToolCount++
      }
    }
  }

  const lastIdle = ii >= 0 ? chain[ii]! : undefined
  let lastIdleError = ""
  if (lastIdle) {
    const info = structuredErrorInfo(lastIdle.error)
    const msg = info.message ?? ""
    const prefix = info.type && !msg.includes(info.type) ? `${info.type}: ` : ""
    lastIdleError = msg || info.type ? `${prefix}${msg}` : ""
    if (!lastIdleError && info.status) lastIdleError = `HTTP ${info.status}`
    if (lastIdleError.length > 140) lastIdleError = lastIdleError.slice(0, 140) + "…"
  }
  const lastIdleOutcome = hardFailError
    ? "failed"
    : lastIdle ? (str(lastIdle?.outcome) || (lastIdleError ? "failed" : "succeeded")) : ""
  const lastIdleAt = lastIdle ? (num(lastIdle.time?.created) || num(ii > 0 ? chain[ii - 1]!.time?.created : 0) || root.originAt) : 0
  const finalIdleError = hardFailError || lastIdleError

  let lastActivityAt = root.lastActiveAt || root.originAt
  for (const m of chain) {
    const t = m.time ?? {}
    lastActivityAt = Math.max(lastActivityAt, num(t.created), num(t.streamed), num(t.completed))
  }

  return {
    turnActive,
    hasChain: chain.length > 0,
    idleAfterTrigger: ii >= 0 && bi >= 0 && ii > bi,
    runningBgJobs,
    runningToolCount,
    offWindowUnconfirmed,
    lastIdleOutcome,
    lastIdleError: finalIdleError,
    lastIdleAt,
    lastIdleAfterOrigin: lastIdleAt > 0 && lastIdleAt >= root.originAt,
    lastActivityAt,
    tailMsgId: ordered.length > 0 ? (ordered[ordered.length - 1]!.id ?? "") : "",
  }
}

export interface RootPhaseResult {
  phase: RootAssessedPhase
  reason: string
  label: string
}

/**
 * 纯函数：由窗口评估结果推导原始任务相位。
 * 优先级：无链消息（保持未结观察）→ 模型在跑（无人接管缝隙期超 30m 零活动转受阻）→ 显式失败/中止 →
 * 在跑后台 job 或引擎 inbox 待投递触发 → waiting_job → 链内触发后 succeeded idle 且无遗留 → done。
 */
export function assessRootPhase(
  ass: RootWindowAssessment,
  nowMs: number,
  opts?: { inboxPending?: number; unattendedGap?: boolean; ignoreOffWindowUnconfirmed?: boolean },
): RootPhaseResult {
  const inboxPending = Math.max(0, opts?.inboxPending ?? 0)
  const unconfirmedOff = opts?.ignoreOffWindowUnconfirmed ? [] : ass.offWindowUnconfirmed
  if (!ass.hasChain) {
    return { phase: "waiting_job", reason: "当前窗口未覆盖本任务链消息（保持未结持续计时）", label: "待接续（持续计时中）" }
  }
  if (ass.turnActive) {
    if (opts?.unattendedGap && ass.runningToolCount === 0 && nowMs - ass.lastActivityAt >= ROOT_ACTIVE_UNATTENDED_STALL_MS) {
      return {
        phase: "blocked",
        reason: `回合触发后超过 ${Math.round(ROOT_ACTIVE_UNATTENDED_STALL_MS / 60_000)} 分钟无任何模型或工具活动且无车道接管（疑似引擎重启中断或流卡死）`,
        label: "受阻停摆：回合疑似中断",
      }
    }
    return { phase: "active", reason: "模型轮推进中", label: "模型推进中（原始任务执行中）" }
  }
  if (ass.lastIdleOutcome === "failed") {
    const bgNote = ass.runningBgJobs.length > 0 ? `（另有 ${ass.runningBgJobs.length} 个后台任务尚未回传，但模型已因错误停摆）` : ""
    const why = ass.lastIdleError ? `回合失败：${ass.lastIdleError}${bgNote}` : `回合失败（outcome=failed）${bgNote}`
    return { phase: "blocked", reason: why, label: "受阻停摆：模型回合失败" }
  }
  if (ass.lastIdleOutcome === "interrupted") {
    return { phase: "blocked", reason: "回合被中止（未继续推进）", label: "受阻停摆：回合被中止" }
  }
  if (ass.runningBgJobs.length > 0 || inboxPending > 0 || unconfirmedOff.length > 0) {
    const parts: string[] = []
    if (ass.runningBgJobs.length > 0) parts.push(`${ass.runningBgJobs.length} 个后台任务完成后自动继续`)
    if (inboxPending > 0) parts.push(`引擎队列 ${inboxPending} 条待自动投递触发项`)
    if (unconfirmedOff.length > 0) parts.push(`${unconfirmedOff.length} 个超出当前窗口的早期后台任务待核验`)
    return {
      phase: "waiting_job",
      reason: `等待 ${parts.join(" 与 ")}`,
      label: "后台任务执行中（原始任务未结束）",
    }
  }
  if (ass.lastIdleOutcome === "succeeded" && ass.idleAfterTrigger && ass.lastIdleAt > 0 && ass.lastIdleAfterOrigin) {
    return { phase: "done", reason: "模型已交付结果且无未完成后台任务或待投递触发", label: "已完成" }
  }
  const idleAnchor = ass.lastIdleAt || ass.lastActivityAt || nowMs
  if (nowMs - idleAnchor < ROOT_TASK_IDLE_GRACE_MS) {
    return { phase: "waiting_job", reason: "等待下一段自动触发（接续间隙）", label: "待接续（原始任务持续计时中）" }
  }
  return {
    phase: "blocked",
    reason: "未观察到模型轮在跑且无在跑后台任务，超过宽限仍无后续触发",
    label: "停摆待查（超宽限无接续）",
  }
}

export function rootPhaseLabel(phase: RootTaskPhase): string {
  if (phase === "active") return "模型推进中（原始任务执行中）"
  if (phase === "waiting_job") return "等待后台任务（原始任务仍在执行）"
  if (phase === "settling") return "收尾确认中（结果已产出，待确认结清）"
  return "受阻停摆（原始任务未完成）"
}

/**
 * 纯状态询问判定（严格单句整句白名单，防任何「询问+动作」复合句被只读直答吞掉）：
 * - 按句中/句尾标点与换行切成子句，超过 1 个子句一律判 false（「做到哪了？继续呢」「还在跑吗？顺便发报告」直接排除）；
 * - 单子句去内空白后只匹配少量完整锚定模板，不剥离句中标点后强行拼接、不收「呢/吧」等可接动作的宽尾。
 */
export function isRootStatusQuery(text: string): boolean {
  const raw = (text ?? "").trim()
  if (!raw || raw.length > 24) return false
  const clauses = raw.split(/[。！!？?；;，,、:：\n\r]/).map((s) => s.replace(/\s+/g, "")).filter(Boolean)
  if (clauses.length !== 1) return false
  const s = clauses[0]!
  if (s.length > 16) return false
  return (
    /^(任务)?还在(跑|执行|运行)(吗|么|不)?$/.test(s) ||
    /^(现在|目前|当前)?(跑到|做到|干到)哪(一步)?了?$/.test(s) ||
    /^(现在|目前|当前)到哪了$/.test(s) ||
    /^(查一下|查下|看一下|看下|汇报一下|汇报下)(任务|当前|目前)?(的)?进度$/.test(s) ||
    /^(目前|现在|当前)(什么|啥)?进度$/.test(s) ||
    /^任务状态$/.test(s)
  )
}

function isQueryLike(text: string, isQuery?: (text: string) => boolean): boolean {
  if (isRootStatusQuery(text)) return true
  return isQuery ? isQuery(text) : isProgressQueryText(text)
}

function textAndCreatedOfUser(m: MessageLike, fallbackCreated: number): { id: string; created: number; text: string } | null {
  const text = textOfMessage(m).trim()
  if (!text) return null
  const created = num(m.time?.created) || fallbackCreated
  if (created <= 0) return null
  return { id: m.id ?? "", created, text }
}

function fallbackCreatedBefore(ordered: readonly MessageLike[], idx: number): number {
  for (let j = idx - 1; j >= 0; j--) {
    const t = num(ordered[j]?.time?.created)
    if (t > 0) return t
  }
  return 0
}

/** 从因果序窗口反查最后一条实质非查询 user 消息（跳过 synthetic 与进度询问）。 */
export function findChainOriginUser(
  msgs: readonly MessageLike[],
  isQuery?: (text: string) => boolean,
): { id: string; created: number; text: string } | null {
  const ordered = causalMessages(msgs)
  for (let i = ordered.length - 1; i >= 0; i--) {
    const m = ordered[i]!
    if (m.type !== "user") continue
    const item = textAndCreatedOfUser(m, fallbackCreatedBefore(ordered, i))
    if (!item) continue
    if (isQueryLike(item.text, isQuery)) continue
    return item
  }
  return null
}

/**
 * 找当前未完成回合链的「原始发起 user」：优先取最后一条 idle 之后第一条非查询实质 user
 * （同一执行内 steer 并入插进来的 user 排在其后，绝不抢当任务起点）；若该段只有 synthetic 触发，再回溯最后实质 user。
 */
export function findTurnOriginUser(
  msgs: readonly MessageLike[],
  isQuery?: (text: string) => boolean,
): { id: string; created: number; text: string } | null {
  const ordered = causalMessages(msgs)
  let ii = -1
  for (let i = 0; i < ordered.length; i++) if (ordered[i]!.type === "idle") ii = i
  for (let i = ii + 1; i < ordered.length; i++) {
    const m = ordered[i]!
    if (m.type !== "user") continue
    const item = textAndCreatedOfUser(m, fallbackCreatedBefore(ordered, i))
    if (!item) continue
    if (isQueryLike(item.text, isQuery)) continue
    return item
  }
  return findChainOriginUser(ordered, isQuery)
}

export interface RootTaskStore {
  getOpen: (sessionId: string) => RootTask | undefined
  hasOpen: (sessionId: string) => boolean
  openRoots: () => RootTask[]
  lastClosed: (sessionId: string) => ClosedRootTask | undefined
  closedList: () => ClosedRootTask[]
  startRoot: (input: { sessionId: string; userId: string; originAt: number; originMsgId: string; originPrompt: string; originTrackId?: string }) => RootTask
  closeRoot: (sessionId: string, reason: string, nowMs: number) => RootTask | undefined
  /** 撤销从未被引擎受理的预建 Root（不写入 closed 历史，避免「未跑任务」污染结清展示）。 */
  discardRoot: (sessionId: string) => void
  closeRootsForUser: (userId: string, reason: string, nowMs: number) => number
  bindOriginPrompt: (sessionId: string, promptId: string, trackId?: string) => void
  ownerOfJob: (jobId: string) => string | undefined
  updateAssessment: (sessionId: string, input: { phase: RootTaskPhase; phaseReason: string; runningBgJobIds: readonly string[]; runningBgJobLabels: readonly string[]; runningBgOldestAt: number; lastActivityAt: number; nowMs: number }) => RootTask | undefined
  markBlockNotified: (sessionId: string, nowMs: number, reason?: string) => void
}

interface PersistedRootDoc {
  version: 1
  open: Record<string, RootTask>
  closed: ClosedRootTask[]
  jobOwners: Record<string, string>
  jobOrder: string[]
}

const MAX_CLOSED_KEEP = 12
const MAX_JOB_OWNERS = 300

export function createRootTaskStore(file: string, nowFn: () => number = Date.now): RootTaskStore {
  const open = new Map<string, RootTask>()
  let closed: ClosedRootTask[] = []
  const jobOwners = new Map<string, string>()
  let jobOrder: string[] = []

  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf-8")) as PersistedRootDoc
      if (parsed && parsed.version === 1 && parsed.open && typeof parsed.open === "object") {
        for (const [sid, r] of Object.entries(parsed.open)) {
          if (r && r.rootId && typeof r.originAt === "number" && r.originAt > 0) {
            open.set(sid, {
              ...r,
              originMsgId: typeof r.originMsgId === "string" ? r.originMsgId : "",
              runningBgJobIds: Array.isArray(r.runningBgJobIds) ? r.runningBgJobIds : [],
              runningBgJobLabels: Array.isArray(r.runningBgJobLabels) ? r.runningBgJobLabels : [],
            })
          }
        }
        if (Array.isArray(parsed.closed)) closed = parsed.closed.slice(-MAX_CLOSED_KEEP)
        if (parsed.jobOwners) for (const [k, v] of Object.entries(parsed.jobOwners)) jobOwners.set(k, v)
        if (Array.isArray(parsed.jobOrder)) jobOrder = parsed.jobOrder.filter((k) => jobOwners.has(k)).slice(-MAX_JOB_OWNERS)
      }
    }
  } catch (error) {
    console.warn("[root-task] 原始任务账本读取异常，按空账启动:", error instanceof Error ? error.message : error)
  }

  function persist(): void {
    const doc: PersistedRootDoc = {
      version: 1,
      open: Object.fromEntries(open),
      closed: closed.slice(-MAX_CLOSED_KEEP),
      jobOwners: Object.fromEntries(jobOwners),
      jobOrder: jobOrder.slice(-MAX_JOB_OWNERS),
    }
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(doc), "utf-8")
      renameSync(tmp, file)
    } catch (error) {
      console.error("[root-task] 原始任务账本落盘失败:", error instanceof Error ? error.message : error)
    }
  }

  const clone = (r: RootTask): RootTask => ({
    ...r,
    runningBgJobIds: [...r.runningBgJobIds],
    runningBgJobLabels: [...r.runningBgJobLabels],
  })

  function closeOne(sid: string, reason: string, nowMs: number): RootTask | undefined {
    const r = open.get(sid)
    if (!r) return undefined
    open.delete(sid)
    closed.push({ ...clone(r), closedAt: nowMs, closeReason: reason })
    closed = closed.slice(-MAX_CLOSED_KEEP)
    persist()
    console.log(`[root-task] 原始任务结清 root=${r.rootId} reason=${reason} elapsedMin=${Math.round((nowMs - r.originAt) / 60_000)}`)
    return clone(r)
  }

  return {
    getOpen: (sid) => (open.has(sid) ? clone(open.get(sid)!) : undefined),
    hasOpen: (sid) => open.has(sid),
    openRoots: () => [...open.values()].map(clone),
    lastClosed: (sid) => {
      for (let i = closed.length - 1; i >= 0; i--) {
        if (closed[i]!.sessionId === sid) return { ...closed[i]! }
      }
      return undefined
    },
    closedList: () => closed.map((c) => ({ ...c })),
    startRoot: ({ sessionId, userId, originAt, originMsgId, originPrompt, originTrackId }) => {
      const existing = open.get(sessionId)
      if (existing) return clone(existing)
      const r: RootTask = {
        rootId: `rt_${originAt.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        userId,
        originAt,
        originMsgId,
        ...(originTrackId ? { originTrackId } : {}),
        originPrompt: (originPrompt || "外部任务").replace(/\s+/g, " ").trim().slice(0, 120),
        phase: "active",
        phaseReason: "任务已发起",
        lastActiveAt: originAt,
        runningBgJobIds: [],
        runningBgJobLabels: [],
        runningBgOldestAt: 0,
        updatedAt: nowFn(),
      }
      open.set(sessionId, r)
      persist()
      console.log(`[root-task] 建立原始任务 root=${r.rootId} session=${sessionId.slice(-6)} originAt=${originAt}`)
      return clone(r)
    },
    closeRoot: closeOne,
    discardRoot: (sid) => {
      const r = open.get(sid)
      if (!r) return
      open.delete(sid)
      persist()
      console.log(`[root-task] 撤销未受理预建 Root root=${r.rootId}（不入结清历史）`)
    },
    closeRootsForUser: (userId, reason, nowMs) => {
      let n = 0
      for (const [sid, r] of [...open.entries()]) {
        if (r.userId !== userId) continue
        closeOne(sid, reason, nowMs)
        n++
      }
      return n
    },
    bindOriginPrompt: (sid, promptId, trackId) => {
      const r = open.get(sid)
      if (!r || !promptId || r.originMsgId) return
      // 若建账时记录了发起方 trackId，只准该条原始消息的 onAccepted 回填（防后续查询/steer 轮抢绑 originMsgId 截断任务链）
      if (r.originTrackId && trackId !== r.originTrackId) return
      r.originMsgId = promptId
      persist()
    },
    ownerOfJob: (jid) => jobOwners.get(jid),
    updateAssessment: (sid, input) => {
      const r = open.get(sid)
      if (!r) return undefined
      const idsChanged = input.runningBgJobIds.join("|") !== r.runningBgJobIds.join("|")
      const labelsChanged = input.runningBgJobLabels.join("|") !== r.runningBgJobLabels.join("|")
      const phaseChanged = r.phase !== input.phase || r.phaseReason !== input.phaseReason
      const oldestChanged = r.runningBgOldestAt !== input.runningBgOldestAt
      const activeAdvanced = input.lastActivityAt > r.lastActiveAt
      if (activeAdvanced) r.lastActiveAt = input.lastActivityAt
      r.phase = input.phase
      r.phaseReason = input.phaseReason
      // 30 分钟受阻固定去抖：不在相位短暂变化时清 lastBlockNoticeAt（防 synthetic 空触发后 5 分钟重刷 429 告警）
      r.runningBgJobIds = [...input.runningBgJobIds]
      r.runningBgJobLabels = [...input.runningBgJobLabels]
      r.runningBgOldestAt = input.runningBgOldestAt

      if (phaseChanged || idsChanged || labelsChanged || oldestChanged || activeAdvanced) {
        r.updatedAt = input.nowMs
        for (const jid of input.runningBgJobIds) {
          if (!jid || jobOwners.get(jid) === r.rootId) continue
          jobOwners.set(jid, r.rootId)
          jobOrder = jobOrder.filter((x) => x !== jid)
          jobOrder.push(jid)
        }
        while (jobOrder.length > MAX_JOB_OWNERS) {
          const drop = jobOrder.shift()!
          jobOwners.delete(drop)
        }
        persist()
      }
      return clone(r)
    },
    markBlockNotified: (sid, nowMs, reason) => {
      const r = open.get(sid)
      if (!r) return
      r.lastBlockNoticeAt = nowMs
      r.lastBlockReason = reason ?? r.phaseReason
      r.updatedAt = nowMs
      persist()
    },
  }
}
