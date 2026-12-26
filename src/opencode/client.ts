// V2-compatible OpenCode client (fetch-based).
// The bundled V1 @opencode-ai/sdk is incompatible with the V2 server API:
//   - its client-side payload validation rejects session.create({}) before the
//     request is even sent, and
//   - its SSE event model differs from V2.
// So we talk to the V2 REST API directly instead. Endpoint contract (base = .../api):
//   POST   /session                     -> { data: { id } }
//   GET    /session                     -> { data: [...] }
//   POST   /session/{id}/prompt {text}  -> { data: { time.created } }
//        (v2 body additionalProperties:false —— model/agent 字段会被 zod 静默剥离，
//         模型/agent 是 session 级设置，见下面 /model /agent 端点)
//   GET    /session/{id}/message        -> { data: [...] }
//   POST   /session/{id}/interrupt   (v2: /abort 不存在，返回 404)
//   POST   /session/{id}/model {model:{providerID,id}}   -> 204 (session 级切模型)
//   POST   /session/{id}/agent {agent}                   -> 204 (session 级切 agent)
//   GET    /permission/request          -> { data: PermissionRequest[] } (全局待审批)
//   POST   /session/{id}/permission/{requestID}/reply {decision} -> 204
//   GET    /agent                       -> { data: [...] }
//   GET    /model                       -> { data: [ { providerID, modelID } ] } (flat)
import { chronologicalMessages } from "../core/message-order.js"

export type PermissionDecision = "once" | "always" | "reject"

// L 项（2026-10-30）：V2 Form（选择表单）类型——P0 实证 openapi Form.* schema。
// MultiselectField/StringField.options 即 "A/B/C/D 选择弹窗"的选项模型。
export interface FormOption {
  value: string
  label: string
  description?: string
}

export type FormField =
  | { key: string; type: "string"; title?: string; description?: string; required?: boolean; options?: FormOption[]; placeholder?: string }
  | { key: string; type: "number" | "integer"; title?: string; description?: string; required?: boolean; minimum?: number; maximum?: number }
  | { key: string; type: "boolean"; title?: string; description?: string; required?: boolean }
  | { key: string; type: "multiselect"; title?: string; description?: string; required?: boolean; options: FormOption[]; minItems?: number; maxItems?: number; custom?: boolean }
  | { key: string; type: string; title?: string; description?: string; required?: boolean }

export interface FormInfo {
  id: string
  sessionID: string
  title: string
  fields: FormField[]
}

export interface PermissionRequest {
  id: string
  sessionID: string
  action: string
  resources: string[]
  save?: string[]
  message?: string
}

export interface PromptOptions {
  model?: { providerID: string; modelID: string }
  agent?: string
  /** 投递语义（Session.Inbox.Delivery，官方枚举 steer|queue）：steer=并入在途回合
   *  （官方 TUI 忙时 Enter 同款），queue=引擎侧排队。缺省=引擎默认。 */
  delivery?: "steer" | "queue"
}

export interface PromptAndWaitOptions extends PromptOptions {
  // 原生附件（2026-10-14）：prompt body 的 files（v2 PromptInput schema 内
  // 字段，additionalProperties:false 不会剥它；model/agent 才会被剥）
  files?: Array<{ uri: string; name?: string }>
  // 修复⑧（2026-11-03）：受领回调——prompt 落库即回传 { promptId, baseline }。
  // promptId = 本回合 user 消息 id，是「直答归属本回合」的精确锚点（共享会话下
  // 「baseline 后第一条 assistant」会抓到别回合的产物）。
  onAccepted?: (info: { promptId: string; baseline: number }) => void
  // DEF-qqbot-20261112-1：本回合会话的项目目录——权限轮询 list 与裁决 reply 的
  // x-opencode-directory 值；引擎待审按 location 实例分仓，不带必查空/404。
  // ★ 头链路边界（2026-11-17 固化）：全链仅本文件 4 处注入（list/reply ×2 组），
  // 新增引擎调用若涉权限/待审数据，必须评估是否带 directory——「漏带」的失效
  // 模式是静默查空（404 被 catch 吞），不留痕——审计靠 grep 本字段的全量命中点。
  // 锚定≠绑定时目录必须来自锚定会话服务端回读（bridge.ts 1461-1466），禁沿用绑定缓存。
  directory?: string
  // 轮询中发现待审批权限时调用；返回用户的审批决策后，promptAndWait 负责
  // POST reply 并继续等待 idle。审批等待时间不计入 5 分钟超时。
  onPermission?: (req: PermissionRequest) => Promise<PermissionDecision>
  // reply POST 成功后回调（确认消息在服务端受理后再发，避免误导）
  onPermissionReplied?: (decision: PermissionDecision) => void
  // reply 404 = 请求已在其他端（桌面/引擎自动放行）被处理：不致命，任务继续。
  // 2026-11-07：回调带裁决值——「拒绝」遇 404 说明动作可能已执行，须告警（DEF-qqbot-20261107-1）。
  // 2026-12-20：回调带请求本身——裁决若来自审批门面的代答（桌面端已处理/轮询对账放开），调用方据此不告警。
  onPermissionConflict?: (decision: PermissionDecision, request?: PermissionRequest) => void
}

export interface MessagePart {
  type: string
  text?: string
  tool?: string
  state?: unknown
}

export interface SessionMessage {
  id?: string
  type?: string
  time?: { created?: number; firstToken?: number; streamed?: number; completed?: number }
  content?: MessagePart[]
  /** 运行时工具段（REST 实际返回 tool parts；类型补录 2026-11-10 终稿提取用） */
  parts?: Array<{ type?: string; tool?: string; state?: { status?: string } }>
  finish?: string
  text?: string
  /** assistant 消息的模型元数据（Model.Ref；variant=推理强度变体） */
    model?: { id?: string; providerID?: string; variant?: string }
}

export interface OpencodeClient {
  baseUrl: string
  // HC2（2026-10-26）：运行中热换基（端口漂移自愈）。原地改闭包 base，
  // 引用不变——sessions/bridge 等持有方零感知。
  rebase(url: string): void
  session: {
    create(body?: Record<string, unknown>): Promise<{ data?: { id: string; title?: string } }>
    list(opts?: { archived?: boolean }): Promise<{ data?: unknown[] }>
    /** 会话详情（location.directory=项目归属；model/agent=会话级设置，切换回读/显示锚点用） */
    get(opts: { path: { id: string } }): Promise<{
      data?: {
        id?: string
        title?: string
        location?: { directory?: string }
        model?: { id?: string; providerID?: string; variant?: string }
        agent?: string
      }
    }>
    /** 设置会话项目归属（POST /session/{id}/move；directory=绝对路径） */
    move(opts: { path: { id: string }; body: { directory: string } }): Promise<unknown>
    abort(opts: { path: { id: string } }): Promise<unknown>
    /** 服务端命令直通（仅 GET /command 注册表内的名字，实测 2.4.4=init/review/goal/automation）：
     *  POST /session/{id}/command——与桌面端同一语义（goal 审查器/轮数上限在引擎侧）。
     *  注意：TUI 斜杠动作 ≠ 服务端命令——compact/btw/redo 各有专用端点（见下）。 */
    command(opts: { path: { id: string }; body: { name: string; text: string } }): Promise<unknown>
    /** 压缩会话上下文（POST /session/{id}/compact，2.4.4 专用端点；body 可空，默认 steer） */
    compact(opts: { path: { id: string }; body?: { id?: string; delivery?: "steer" | "queue" } }): Promise<unknown>
    /** 侧问（POST /session/{id}/generate）：基于当前会话上下文生成一次性文本，不写入会话历史 */
    generate(opts: { path: { id: string }; body: { prompt: string } }): Promise<unknown>
    /**
     * 会话回滚（官方 /undo 语义，opencode.ai/docs/snapshots 为准）：
     * stage=在指定消息处立可逆边界（files=true 恢复边界后 assistant 改动的文件）；
     * commit=提交暂存回滚；delete=取消暂存。会话运行中引擎拒绝（409 SessionBusyError，须先中止）。
     */
    revertStage(opts: { path: { id: string }; body: { messageID: string; files?: boolean } }): Promise<unknown>
    revertCommit(opts: { path: { id: string } }): Promise<unknown>
    revertDiscard(opts: { path: { id: string } }): Promise<unknown>
    messages(opts: {
      path: { id: string }
      query?: { limit?: number; cursor?: string }
    }): Promise<{ data?: SessionMessage[]; cursor?: { next?: string } }>
    prompt(opts: { path: { id: string }; body: { text: string } & PromptOptions }): Promise<{ data?: { id?: string; time?: { created?: number } } }>
    setModel(opts: { path: { id: string }; body: { model: { providerID: string; id: string; variant?: string } } }): Promise<unknown>
    setAgent(opts: { path: { id: string }; body: { agent: string } }): Promise<unknown>
  }
  permission: {
    /** DEF-qqbot-20261112-1：引擎待审批按 location 实例分仓，裸查只命中服务端 cwd
     *  实例——必须带会话自身目录（x-opencode-directory）；缺省=裸查（旧行为兼容） */
    list(opts?: { directory?: string }): Promise<{ data?: PermissionRequest[] }>
    /** DEF-qqbot-20261112-4（抄袭桌面形态）：引擎对该端点按会话自身实例路由
     *  （FormLocationMiddleware 同款模式）——跨实例天然正确，零 directory 簿记 */
    forSession(sessionID: string): Promise<{ data?: PermissionRequest[] }>
    reply(opts: {
      path: { sessionID: string; requestID: string }
      body: { decision: PermissionDecision }
      /** 同 list：reply 端点按调用方上下文实例解析请求，不带目录对项目会话必 404 */
      directory?: string
    }): Promise<unknown>
  }
  // L 项（2026-10-30）：V2 Form API——按会话列表（实测 GET /api/form 是 location 维度，
  // bot 进程 cwd 与会话项目不一致会漏；会话级列表才可靠）+ 作答
  form: {
    list(input: { sessionID: string }): Promise<{ data?: FormInfo[] }>
    reply(opts: { path: { sessionID: string; formID: string }; body: { answer: Record<string, unknown> } }): Promise<unknown>
    cancel(opts: { path: { sessionID: string; formID: string } }): Promise<unknown>
  }
  app: {
    agents(): Promise<{ data?: unknown[] }>
  }
  command: {
    /** 服务端命令注册表（GET /command）：只有表内名字才能走 session.command 直通 */
    list(): Promise<{ data?: unknown[] }>
    /** 服务信息（GET /info）：引擎版本等；/status 展示用。原始响应不带 data 包装，两种形状都认 */
    info(): Promise<{ data?: { version?: string } }>
  }
  config: {
    providers(): Promise<{ data?: unknown[] }>
    /** 全局默认模型（GET /config 分层文档，末层优先）；无配置或引擎不返回时为 null */
    defaultModel(): Promise<{ providerID: string; model: string } | null>
  }
  // Send a prompt and poll until the assistant reply for THIS prompt is done.
  promptAndWait(sessionId: string, text: string, options?: PromptAndWaitOptions): Promise<string>
}

// 回合超时：原 5 分钟与 QQ 被动回复窗口绑定，但真实长任务（写码+多轮工具）
// 常超 5 分钟——超时后答案永久丢失（实测 2026-10-13）。最终回复现已有主动
// 消息兜底（bridge.deliver 被动失败→主动），已解耦。默认 30 分钟，
// 可用 env OPENCODE_TURN_TIMEOUT_MINUTES 覆盖。
// ★ P0 同族修复（2026-11-03）：静态 const 在模块加载期捕获 env，.env 运行时才
//    注入——发布包装后 OVERRIDE 永远赶不上。改惰性函数：每次调用现场取值。
function turnTimeoutMinutes(): number {
  const n = Number(process.env.OPENCODE_TURN_TIMEOUT_MINUTES ?? "30")
  return Number.isFinite(n) && n > 0 ? n : 30
}
function responseTimeoutMs(): number {
  return turnTimeoutMinutes() * 60 * 1000
}
// DEF-20261119-P11：单 API 调用超时（req 层 AbortSignal.timeout）。须显著小于
// 回合 deadline，保证「挂起的调用先抛错、deadline 判定仍可达」。env 可覆盖。
function apiCallTimeoutMs(): number {
  const n = Number(process.env.QQ_API_CALL_TIMEOUT_MS ?? "30000")
  return Number.isFinite(n) && n > 0 ? n : 30_000
}
const API_CALL_TIMEOUT_MS = apiCallTimeoutMs()

// 取 baseline 之后最后一个有正文的 assistant 消息，丢弃 reasoning/tool 与阶段前导语。
// 长回合会产生多条“正在检查/进度总结”assistant 文本；全部拼接会把过程包装成多条
// 相近答案。promptAndWait 与后台等待都只应交付最终回答。
export function collectReplyText(msgs: SessionMessage[], baseline: number): string {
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

// 修复⑧（2026-11-03 定案）：回合边界归属——共享会话错误源实证（expA 等 21 分钟
// 拿到桌面排障报告）：collectReplyText 的「baseline 后最新 assistant」在共享会话
// 会抓到别回合产物。正确口径=只取本回合自己：
//   ① 定位本回合 user 行——promptId 精确匹配（prompt API 受理返回值）；
//   ② 兜底时间锚：created == baseline 的 user 行（受理即落库，±1s 容差错 skew）；
//   ③ 边界=该 user 行 → 下一条 user 行之前；hasIdle/text 都只看边界内。
// 锚点全部失配（形状变化/兼容旧数据）→ 回落旧 baseline 判据（anchored=false）。
export interface TurnState {
  /** true=已按回合边界定位（text/hasIdle 只关乎本回合）；false=回落旧判据 */
  anchored: boolean
  /** 本回合（或旧判据窗口内）是否已出现 idle 终结标记 */
  hasIdle: boolean
  /** 本回合（或旧判据窗口内）最终 assistant 正文；无正文为空串 */
  text: string
  /** DEF-qqbot-20261107-P2：本回合已被同会话新输入接管（runner 接管语义，
   *  回合已死，idle/正文永远不会到来）；前台/后台等待方据此按「被打断」终态结算 */
  superseded: boolean
  /** DEF-qqbot-20261112-2：text 所在 assistant 消息是否已终结（time.completed）。
   *  正文可能已流式落库但消息未完成（典型=工具阻塞在权限审批）——此时正文≠回合已完，
   *  完成判定必须继续等 idle/正文终结；引擎 step.ended/failed/interrupted 均落 completed，
   *  被杀回合不受影响。未锚定回落路径不应用该守卫，恒 true。 */
  textCompleted: boolean
}

/** DEF-qqbot-20261107-P2（2026-11-07）：本回合被同会话新输入接管。
 *  前台/后台等待方捕获后给用户可见交代并按 superseded 销账——不等 30 分钟超时、
 *  不谎称「转后台继续执行」、不再交付占位符。 */
export class SupersededError extends Error {
  constructor(readonly sessionId: string) {
    super(`superseded: 会话 ${sessionId} 的回合被同会话新输入接管`)
    this.name = "SupersededError"
  }
}

export function turnStateOf(msgs: SessionMessage[], promptId: string, baseline: number): TurnState {
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  let userIdx = -1
  if (promptId) userIdx = ordered.findIndex((m) => m.type === "user" && m.id === promptId)
  if (userIdx < 0 && baseline > 0) {
    // 修复⑧时间锚兜底：baseline 即本回合 user 行 created（受理即落库），取最近命中；
    // 容差 200ms 仅吸收毫秒级落库偏差，防同窗紧邻行误绑（17:37 定案：5 连发行距 ms 级，锚必最准）。
    let best = -1
    let bestDelta = Number.POSITIVE_INFINITY
    for (let i = ordered.length - 1; i >= 0; i--) {
      if (ordered[i].type !== "user") continue
      const delta = Math.abs((ordered[i].time?.created ?? 0) - baseline)
      if (delta < bestDelta) {
        bestDelta = delta
        best = i
      }
    }
    if (best >= 0 && bestDelta <= 200) userIdx = best
  }
  if (userIdx < 0) {
    // 回落旧判据：在升序序列上取最早一条 >= baseline 的 idle，与输入数组顺序无关
    const idle = ordered.find((x) => x.type === "idle" && (x.time?.created ?? 0) >= baseline)
    return {
      anchored: false,
      hasIdle: Boolean(idle),
      text: collectReplyText(msgs, baseline),
      superseded: false,
      textCompleted: true, // 回落路径不应用 textCompleted 守卫（后台 finish 只信 anchored）
    }
  }
  let end = ordered.length
  for (let i = userIdx + 1; i < ordered.length; i++) {
    if (ordered[i].type === "user") {
      end = i
      break
    }
  }
  const boundary = ordered.slice(userIdx + 1, end)
  let text = ""
  let textCompleted = false
  for (let i = boundary.length - 1; i >= 0; i--) {
    const m = boundary[i]
    if (m.type !== "assistant") continue
    const joined = (m.content ?? [])
      .filter((p) => p.type === "text" && p.text?.trim())
      .map((p) => p.text ?? "")
      .join("\n")
      .trim()
    if (joined) {
      text = joined
      // DEF-qqbot-20261112-2：正文消息是否已终结——权限挂起中消息 streamed 但无
      // completed，正文已见而回合未完（2026-11-12 ZERO2 实证：此类回合被误结、
      // 交付「无文本产出」假完成）
      textCompleted = Boolean(m.time?.completed)
      break
    }
  }
  // 防线 A 修正（2026-11-07 第二版，实测早交后钉死）：下一 user 接替判 done 必须
  // 以「本回合正文已落库」为守卫——POST /prompt 受理即建 user 行（排队消息不等
  // 前回合结束），无守卫会把「正文未生成的进行中回合」判 done，交付
  // (AI 未返回内容) 且丢失真实答案（11-07 10:16 实证）。正文在=回合实质已完，
  // 接替判据才安全；正文空则继续等 idle/正文。
  const nextTurnStarted = end < ordered.length && Boolean(text)
  // DEF-qqbot-20261107-P2（11-07 10:16/10:29 实证 ×2）：OpenCode V2 runner 对忙会话的
  // 新 /prompt 是「接管」语义——新 user 行受理即在途回合被 打断（消息链实证：assistant
  // finish=tool_calls 后无第二步，死回合）。防线 A 守卫只防早交占位符，防不了「等一个
  // 永远不会来的 idle/正文」：死回合会挂到前台 30 分钟超时，转后台还谎称任务继续执行。
  // 判定口径：边界内无正文、无 idle（回合未完），但边界外（下一条 user 行之后）已出现
  // assistant/idle 活动 → runner 已在推进后续回合，本回合死亡。正文已落库或本回合 idle
  // 已现时不适用（superseded 仅在 !text 下计算，正常终结维持原判定）。
  let superseded = false
  if (!text && end < ordered.length) {
    const lastBoundaryCreated = boundary.length
      ? (boundary[boundary.length - 1].time?.created ?? 0)
      : (ordered[userIdx].time?.created ?? 0)
    superseded = ordered
      .slice(end + 1)
      .some((m) => (m.type === "assistant" || m.type === "idle") && (m.time?.created ?? 0) > lastBoundaryCreated)
  }
  return {
    anchored: true,
    hasIdle: boundary.some((m) => m.type === "idle") || nextTurnStarted,
    text,
    superseded,
    textCompleted,
  }
}

let client: OpencodeClient | null = null

/**
 * DEF-qqbot-20261110-9 归属守卫（纯函数，导出供测试）：
 * anchored=false 的回落命中是否属于「邻回合答案」——命中的 assistant 正文若位于
 * 消息窗口中最后一条 user 行之前，则它属于更早的回合（本回合 user 尚未落库），
 * 回落不得取用它（否则该回合被假完成，内容再被 24h 去重拦截后无声消失）。
 */
export function fallbackAnswerStolen(
  msgs: Array<{ type?: string; time?: { created?: number }; content?: Array<{ type?: string; text?: string }> }>,
  text: string,
): boolean {
  if (!text.trim()) return false
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  let lastUserIdx = -1
  ordered.forEach((m, i) => {
    if (m.type === "user") lastUserIdx = i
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
 * 回合窗口是否因分页截断缺少本回合锚点 user 行、需要向更早分页补抓。
 * 判据：本窗口既无 promptId 精确命中，也无 baseline（±200ms）时间锚命中，
 * 且窗口内最老消息晚于 baseline（本回合 user 行的 created 等于 baseline，必比窗口内所有项都旧 → 属分页截断；
 * 若窗口最老项早于 baseline，说明窗口只是尚未看到本回合 user 行，继续轮询本页即可，不浪费补抓）。
 * 引擎 `/message` limit 上限为 200。
 */
export function needOlderMessagesPage(
  pageItems: ReadonlyArray<{ id?: string; type?: string; time?: { created?: number } }>,
  promptId: string,
  baseline: number,
  nextCursor: string | undefined,
): boolean {
  if (!nextCursor || pageItems.length === 0 || baseline <= 0) return false
  if (promptId && pageItems.some((m) => m.type === "user" && m.id === promptId)) return false
  if (pageItems.some((m) => m.type === "user" && Math.abs((m.time?.created ?? 0) - baseline) <= 200)) return false
  const oldestCreated = Math.min(...pageItems.map((m) => m.time?.created ?? 0))
  return oldestCreated > baseline
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createClient(baseUrl: string): OpencodeClient {
  // HC2：let 而非 const —— rebase 热换基需要
  let base = baseUrl.replace(/\/+$/, "")
  const password = process.env.OPENCODE_PASSWORD
  const authHeaders: Record<string, string> = { "Content-Type": "application/json" }
  if (password) {
    // V2 desktop API is protected by Basic Auth (opencode:<service.json password>).
    // fetch() forbids credentials in the URL, so inject via the Authorization header.
    authHeaders.Authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  }

  async function req(path: string, init?: RequestInit): Promise<Response> {
    return fetch(base + path, {
      ...init,
      // DEF-20261119-P11：per-call 超时兜底——引擎挂起时裸 fetch 无限等，把
      // promptAndWait 的 deadline 判定彻底封死（10:00 实证：/message 挂 33 分钟，
      // 转后台/停滞提醒/对账全链停摆；亦是 DEF-20261119-P7 僵尸 bgWait 的同根候选）。
      // 显式 signal 优先；AbortSignal.timeout 缺失（旧运行时）静默降级为原行为。
      signal: init?.signal ?? AbortSignal.timeout?.(API_CALL_TIMEOUT_MS),
      headers: { ...authHeaders, ...((init?.headers as Record<string, string>) ?? {}) },
    })
  }

  async function json(res: Response): Promise<any> {
    if (!res.ok) {
      const txt = await res.text().catch(() => "")
      const excerpt = txt.length > 200 ? `${txt.substring(0, 200)}…` : txt
      // DEF-20261119-P9：429 带 Retry-After 时把暗示值透出（机器可读标记），
      // 让上层退避按服务端节奏走，而非固定 20s（UAT SY-004 注入实证）。
      const retryAfter = res.status === 429 ? res.headers.get("retry-after") : null
      const err = new Error(
        `OpenCode API ${res.status}: ${excerpt}${retryAfter ? ` [retry-after:${retryAfter}]` : ""}`,
      )
      // 完整响应体挂 error.body（不截断）——错误通道的结构化状态（如 goal 的
      // CommandExecutionError 审计长文）由上层按 body 解析；截断的 excerpt 仅供日志
      //（真机实证 11-23：200 字截断切断长 JSON，上层状态解析失配退化成失败文案）。
      ;(err as { body?: string }).body = txt
      throw err
    }
    // 204 (如 /model /agent /permission reply) 无 body；res.json() 会抛错。
    if (res.status === 204) return null
    const txt = await res.text()
    if (!txt.trim()) return null
    return JSON.parse(txt)
  }

  const oc: OpencodeClient = {
    get baseUrl() {
      return base
    },

    rebase(nextUrl: string) {
      const next = nextUrl.replace(/\/+$/, "")
      if (next !== base) {
        console.log(`[opencode] 热换基：${base} → ${next}`)
        base = next
      }
    },

    session: {
      async create(body = {}) {
        return json(await req("/session", { method: "POST", body: JSON.stringify(body) }))
      },
      async list(opts) {
        const suffix = opts?.archived !== undefined ? `?archived=${opts.archived}` : ""
        return json(await req(`/session${suffix}`))
      },
      async get(opts) {
        return json(await req(`/session/${opts.path.id}`))
      },
      async move(opts) {
        return json(await req(`/session/${opts.path.id}/move`, { method: "POST", body: JSON.stringify(opts.body) }))
      },
      async abort(opts) {
        return json(await req(`/session/${opts.path.id}/interrupt`, { method: "POST", body: "{}" }))
      },
      async command(opts) {
        return json(await req(`/session/${opts.path.id}/command`, { method: "POST", body: JSON.stringify(opts.body) }))
      },
      async compact(opts) {
        return json(await req(`/session/${opts.path.id}/compact`, { method: "POST", body: JSON.stringify(opts.body ?? {}) }))
      },
      async generate(opts) {
        return json(await req(`/session/${opts.path.id}/generate`, { method: "POST", body: JSON.stringify(opts.body) }))
      },
      async revertStage(opts) {
        return json(await req(`/session/${opts.path.id}/revert/stage`, { method: "POST", body: JSON.stringify(opts.body) }))
      },
      async revertCommit(opts) {
        return json(await req(`/session/${opts.path.id}/revert/commit`, { method: "POST", body: "{}" }))
      },
      async revertDiscard(opts) {
        return json(await req(`/session/${opts.path.id}/revert`, { method: "DELETE" }))
      },
      async messages(opts) {
        const query = new URLSearchParams()
        if (opts.query?.limit !== undefined) query.set("limit", String(opts.query.limit))
        if (opts.query?.cursor) query.set("cursor", opts.query.cursor)
        const suffix = query.size > 0 ? `?${query.toString()}` : ""
        return json(await req(`/session/${opts.path.id}/message${suffix}`))
      },
      async prompt(opts) {
        return json(await req(`/session/${opts.path.id}/prompt`, { method: "POST", body: JSON.stringify(opts.body) }))
      },
      async setModel(opts) {
        return json(await req(`/session/${opts.path.id}/model`, { method: "POST", body: JSON.stringify(opts.body) }))
      },
      async setAgent(opts) {
        return json(await req(`/session/${opts.path.id}/agent`, { method: "POST", body: JSON.stringify(opts.body) }))
      },
    },

    permission: {
      async list(opts) {
        return json(
          await req("/permission/request", {
            headers: opts?.directory ? { "x-opencode-directory": opts.directory } : undefined,
          }),
        )
      },
      async forSession(sessionID) {
        return json(await req(`/session/${sessionID}/permission`))
      },
      async reply(opts) {
        return json(
          await req(`/session/${opts.path.sessionID}/permission/${opts.path.requestID}/reply`, {
            method: "POST",
            body: JSON.stringify(opts.body),
            headers: opts.directory ? { "x-opencode-directory": opts.directory } : undefined,
          }),
        )
      },
    },

    form: {
      async list(input) {
        return json(await req(`/session/${input.sessionID}/form`))
      },
      async reply(opts) {
        return json(
          await req(`/session/${opts.path.sessionID}/form/${opts.path.formID}/reply`, {
            method: "POST",
            body: JSON.stringify(opts.body),
          }),
        )
      },
      async cancel(opts) {
        return json(await req(`/session/${opts.path.sessionID}/form/${opts.path.formID}`, { method: "DELETE" }))
      },
    },

    app: {
      async agents() {
        return json(await req("/agent"))
      },
    },

    command: {
      async list() {
        return json(await req("/command"))
      },
      async info() {
        // /info 的原始响应是不带 data 包装的 { version, pid, … }；统一成 { data: { version } }
        const body = (await json(await req("/info"))) as { version?: string; data?: { version?: string } }
        return { data: { version: typeof body?.version === "string" ? body.version : body?.data?.version } }
      },
    },

    config: {
      async providers() {
        // V2 exposes a flat model list at GET /model. Group by provider to match
        // the shape the /model command expects: { data: [ { id, models: [ { id } ] } ] }.
        const res = await json(await req("/model"))
        const models = (res?.data ?? []) as Array<{ providerID?: string; modelID?: string; id?: string; variants?: Array<{ id?: string }> }>
        const byProvider = new Map<string, { id: string; models: { id: string; variants?: string[] }[] }>()
        for (const m of models) {
          const pid = m.providerID
          const mid = m.modelID ?? m.id
          if (!pid || !mid) continue
          if (!byProvider.has(pid)) byProvider.set(pid, { id: pid, models: [] })
          // 推理强度变体（Model.Variant.id）一并带出；/models 据此归一与校验，引擎写入时不校验
          const variants = (m.variants ?? []).map((v) => v.id).filter((v): v is string => typeof v === "string" && !!v)
          byProvider.get(pid)!.models.push({ id: mid, ...(variants.length ? { variants } : {}) })
        }
        return { data: [...byProvider.values()] }
      },
      async defaultModel() {
        // GET /config 返回分层文档数组（内置默认→全局配置→项目配置），model 取末层定义。
        // v2.4.4 实测形状：{ type:"document", info:{ model:{ providerID, model } } }。
        const docs = await json(await req("/config"))
        const list = Array.isArray(docs) ? docs : []
        for (let i = list.length - 1; i >= 0; i--) {
          const m = (list[i] as { info?: { model?: { providerID?: string; model?: string } } })?.info?.model
          if (m && typeof m.providerID === "string" && typeof m.model === "string") {
            return { providerID: m.providerID, model: m.model }
          }
        }
        return null
      },
    },

    async promptAndWait(sessionId, text, options) {
      // v2: model/agent 会被 additionalProperties:false 静默剥离 —— 不往 body 里塞；
      // 模型/agent 由 SessionManager 走 session 级端点。
      // delivery:"steer"（SDK V2SessionPromptData.body 已实证支持）：声明前台在场，
      // 引擎审批门据此闭合（design §3.2/§4「steer 前台在场语义」）。
      const body: { text: string; files?: Array<{ uri: string; name?: string }>; delivery: "steer" } = {
        text,
        delivery: "steer",
      }
      if (options?.files?.length) body.files = options.files

      // 债务D1：子会话（subagent）审批检测——session 详情带 parentID
      //（2026-10-13 探针实证：task 工具的子会话 parentID 精确指向主会话）。
      // 只做父链精确匹配，不做全局猜测；parentID 永不变，负缓存安全。
      const childLinkCache = new Map<string, boolean>()
      async function isChildSession(childId: string, parentId: string): Promise<boolean> {
        const key = `${parentId}->${childId}`
        const cached = childLinkCache.get(key)
        if (cached !== undefined) return cached
        let result = false
        try {
          const detail = await json(await req(`/session/${childId}`))
          result = detail?.data?.parentID === parentId
        } catch {
          result = false
        }
        if (childLinkCache.size > 500) childLinkCache.clear()
        childLinkCache.set(key, result)
        return result
      }

      // The prompt call returns as soon as the user message is created (~ms);
      // the assistant reply streams in over the next few seconds.
      const promptJson = await json(
        await req(`/session/${sessionId}/prompt`, { method: "POST", body: JSON.stringify(body) }),
      )
      // Only accept assistant messages created at/after this prompt, so a prior
      // turn's completed reply is never mistaken for this turn's answer.
      const baseline = promptJson?.data?.time?.created ?? 0
      const promptId = promptJson?.data?.id ?? ""
      // 修复⑧：受领即回传锚点（调用方存台账/挑选直答归属用）
      if (options?.onAccepted) options.onAccepted({ promptId, baseline })
      // LLM 入口实证：user 记录可核对每次真实 /prompt 受理，不再由 QQ 出站反推执行次数。
      console.log(`[opencode] LLM prompt 已受理 pid=${process.pid} session=${sessionId} user=${promptJson?.data?.id ?? "?"} baseline=${baseline}`)

      const deadline = Date.now() + responseTimeoutMs()
      let permissionWaitMs = 0 // 审批等待时间不计入 5 分钟超时（用户可能几分钟才回复）
      const handledPermissions = new Set<string>()
      // 已取得用户裁决、但 reply POST 尚未成功的请求：下轮只重发 reply，绝不重复 onPermission 推卡
      const pendingReplies = new Map<string, { request: PermissionRequest; decision: PermissionDecision }>()
      let consecutivePollFails = 0 // P11：引擎瞬时挂起按次容错，连续 N 次才按超时终态抛

      while (Date.now() - permissionWaitMs < deadline) {
        await sleep(1000)

        // 审批检测：会话阻塞在权限请求上时不会产生 idle，必须先放行。
        if (options?.onPermission) {
          // reply 用请求自带的 sessionID（与轮询会话 id 在同会话时相同，
          // 但若请求来自子会话则必须用请求的归属会话，否则 404）。
          const submitReply = async (requestId: string): Promise<void> => {
            const pr = pendingReplies.get(requestId)
            if (!pr) return
            const replyRes = await req(`/session/${pr.request.sessionID}/permission/${requestId}/reply`, {
              method: "POST",
              body: JSON.stringify({ decision: pr.decision }),
              headers: options.directory ? { "x-opencode-directory": options.directory } : undefined,
            })
            if (replyRes.status === 404) {
              // 债务D2：请求已被其他端（桌面）先处理——不是错误，任务继续
              pendingReplies.delete(requestId)
              options?.onPermissionConflict?.(pr.decision, pr.request)
            } else {
              await json(replyRes)
              pendingReplies.delete(requestId)
              options?.onPermissionReplied?.(pr.decision)
            }
          }
          // 上轮 reply 遇网络/5xx 失败的裁决优先重发；失败不污染 handledPermissions 语义，也不重复推卡
          for (const reqId of [...pendingReplies.keys()]) {
            try {
              await submitReply(reqId)
            } catch (error) {
              console.error(`[opencode] 权限裁决 reply 重试失败 request=${reqId}:`, error)
            }
          }
          try {
            const permJson = await json(
              await req("/permission/request", {
                headers: options.directory ? { "x-opencode-directory": options.directory } : undefined,
              }),
            )
            const all = (permJson?.data ?? []) as PermissionRequest[]
            // 债务D1：主会话请求 + 子会话（subagent，parentID 指向本会话）请求
            const pending: PermissionRequest[] = []
            for (const r of all) {
              if (handledPermissions.has(r.id)) continue
              if (r.sessionID === sessionId) {
                pending.push(r)
                continue
              }
              if (await isChildSession(r.sessionID, sessionId)) pending.push(r)
            }
            if (pending.length > 0) {
              const request = pending[0]
              handledPermissions.add(request.id)
              const waitStart = Date.now()
              const decision = await options.onPermission(request)
              permissionWaitMs += Date.now() - waitStart
              pendingReplies.set(request.id, { request, decision })
              try {
                await submitReply(request.id)
              } catch (error) {
                console.error(`[opencode] 权限裁决 reply 失败，下轮重试 request=${request.id}:`, error)
              }
              continue // 决策已提交（或留待下轮重发），重新进入轮询
            }
          } catch (error) {
            // 审批链路故障不能杀死本轮对话。请求在回调前已标记 handled：
            // 不会重复推送 QQ，reply 失败由 pendingReplies 下轮重发；持续失败由 5 分钟超时暴露。
            console.error("[opencode] 权限审批轮询失败:", error)
          }
        }

        // DEF-qqbot-20261105-P1 防线 A 配套（2026-11-07）：裸 /message 默认只回
        // 50 条——长会话里占回合之后的 idle/下一 user 证据被窗口截断，回合
        // 完成却判不出 done，悬挂至 30 分钟超时（11-07 实证 6 分钟悬挂+完整
        // 消息链取证）。显式 limit=200 扩大判定窗口（与 fetchRecoveryMessages
        // 同档；极端长会话由防线 A 的「下一 user 接替」判据兜住边界）。
        // P11（2026-11-19）：整个判定迭代包在容错里——req 层 AbortSignal.timeout
        // 会抛错，瞬时挂起计入连续失败次数后继续轮询；连续 3 次才按「引擎持续
        // 无响应」终态抛错（走调用方响应超时→转后台路径接管）。SupersededError
        // 是正常终态不是故障，必须穿透不计数。
        try {
          const listJson = await json(await req(`/session/${sessionId}/message?limit=200`))
          consecutivePollFails = 0
          const msgs: SessionMessage[] = [...(listJson?.data ?? [])]
          // 超 200 条消息的长回合锚点 user 行可能被挤出首页：仅在窗口内无法锚定且游标存在时向更早翻页补抓（有界）
          let nextCursor: string | undefined = listJson?.cursor?.next
          let extraPages = 0
          const seenIds = new Set(msgs.map((m) => m.id).filter((id): id is string => Boolean(id)))
          while (needOlderMessagesPage(msgs, promptId, baseline, nextCursor) && extraPages < 5) {
            const moreJson = await json(
              await req(`/session/${sessionId}/message?limit=200&cursor=${encodeURIComponent(nextCursor as string)}`),
            )
            const items: SessionMessage[] = moreJson?.data ?? []
            for (const it of items) {
              if (it.id && seenIds.has(it.id)) continue
              if (it.id) seenIds.add(it.id)
              msgs.push(it)
            }
            extraPages++
            nextCursor = moreJson?.cursor?.next
            if (items.length === 0) break
          }
          // Completion = the idle marker of THIS turn (修复⑧ 回合边界归属)。
          // Tool-using turns emit several assistant messages (reasoning+tool) before
          // the final text one, so "first completed assistant" would return an empty
          // tool message. 共享会话下别回合的 idle/assistant 都不再计入本回合判定。
          const turn = turnStateOf(msgs, promptId, baseline)
          if (turn.hasIdle) {
            // DEF-qqbot-20261110-9（2026-11-10 回归实证）：anchored=false 回落命中时
            // 必须校验答案归属——若命中正文属于「最后一条 user 行之前」的更早回合
            //（本回合 user 尚未落库、回落把邻回合答案亮出来），不得张冠李戴，
            // 继续等本回合落库；否则该回合会被邻回合答案"假完成"并在去重拦截后
            // 无声消失。
            if (!turn.anchored && turn.text && fallbackAnswerStolen(msgs, turn.text)) {
              console.log(`[opencode] 回落答案归属邻回合，弃用继续等 prompt=${promptId}`)
            } else {
              // Aggregate text parts from ALL assistant messages of this turn,
              // dropping reasoning/tool parts. In practice only the final assistant
              // carries text; earlier ones are reasoning+tool.
              return turn.text || "(AI 未返回内容)"
            }
          }
          if (turn.superseded) throw new SupersededError(sessionId)
        } catch (error) {
          if (error instanceof SupersededError) throw error
          consecutivePollFails++
          console.error(`[opencode] 回合轮询失败(第${consecutivePollFails}次):`, error instanceof Error ? error.message : error)
          if (consecutivePollFails >= 3) {
            throw new Error(`AI 响应超时（引擎连续 ${consecutivePollFails} 次无响应）`)
          }
        }
      }
      throw new Error(`AI 响应超时（${turnTimeoutMinutes()} 分钟）`)
    },
  }

  client = oc
  return oc
}

export function getClient(): OpencodeClient {
  if (!client) throw new Error("OpenCode client not initialized")
  return client
}

export async function healthCheck(oc: OpencodeClient, quiet = false): Promise<void> {
  try {
    await oc.session.list()
    if (!quiet) console.log("[opencode] 连接正常")
  } catch (error) {
    throw new Error(`OpenCode 连接失败: ${error instanceof Error ? error.message : String(error)}`)
  }
}
