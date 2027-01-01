// @input:  ./config, ./qq/types, ./core/model-ref, ./opencode/* (client, sessions)
// @output: isCommand, handleCommand, handlePendingSelection, CommandContext, PendingSelection
// @pos:    根层 - 命令系统: /new /stop /status /sessions /help /models /agents /rename /history /send /progress /queue /ledger /goal /compact /redo /btw /undo /amend /review /init /automation
import type { Config } from "./config.js"
import type { MessageContext } from "./qq/types.js"
import type { OpencodeClient } from "./opencode/client.js"
import { fetchSessionWindow } from "./opencode/message-fetch.js"
import { renderHistory } from "./opencode/history.js"
import { SessionManager } from "./opencode/sessions.js"
import { sendLocalFile } from "./core/send-media.js"
import { fileLogStatus } from "./core/file-log.js"
import { formatSupervisorStatus, readSupervisorLease } from "./core/supervisor-election.js"
import { allGatewayStatuses, formatGatewayStatus } from "./qq/gateway.js"
import { readPackageVersion } from "./core/version-upgrade.js"
import {
  type ModelRef,
  parseModelRef,
  modelRefId,
  resolveModelVariant,
  variantSwitchNote,
  variantRefusalText,
} from "./core/model-ref.js"

const SELECTION_TTL_MS = 60_000

// 观察模式 API（bridge 实现：SSE 订阅 + 里程碑推送）
export interface WatchApi {
  start: (userId: string, sessionID: string, ctx: MessageContext) => string
  stop: (userId: string) => string
  status: (userId: string) => string
}

// 摘要镜像 API（bridge 实现：订阅 + 摘要卡投递 + 持久开关）
export interface MirrorApi {
  set: (enabled: boolean) => string
  status: () => string
  /** 当前是否开启（引擎注册表命令 /review /init /automation 的结果靠镜像推送） */
  isEnabled: () => boolean
}

// Q1：忙碌队列 API（bridge 实现：FIFO + drain + 控制命令）
export interface QueueApi {
  list: (userId: string) => string
  /** 全量/分页视图（/queue all [页码]） */
  listAll: (userId: string, page?: number) => string
  /** /status 摘要行（排队/在途/执行中/孤儿/最近拒绝） */
  summary: (userId: string) => string
  /** 清空队列，返回清掉的条数（/stop 与 /queue clear 共用；同时结清台账） */
  clear: (userId: string) => number
  drop: (userId: string, id: number) => string
}

// 台账诊断 API（bridge 实现：磁盘台账 + 会话历史对账）
export interface LedgerApi {
  view: (userId: string, args: string) => Promise<string>
  check: (userId: string) => Promise<string>
  settle: (userId: string, key: string, confirm: boolean) => string
}

// Q2：手动进度查询 API（bridge 实现：本地事件统计，零模型调用）
export interface ProgressApi {
  query: (userId: string) => string
}

/** /notify 后台通知偏好查询与设置（bridge 实现，持久化用户级偏好） */
export interface NotifyApi {
  handle: (userId: string, args: string) => string
}

export interface CommandContext {
  config: Config
  client: OpencodeClient
  sessions: SessionManager
  getAccessToken: () => Promise<string>
  pendingSelections: Map<string, PendingSelection>
  watch: WatchApi
  mirror: MirrorApi
  queue: QueueApi
  ledger: LedgerApi
  progress: ProgressApi
  /** /notify 后台通知模式查询/切换（可选：缺省时不开放该命令处理） */
  notify?: NotifyApi
  /**
   * /stop 彻底复位（清队列+abort+杀后台等待+结清在途账+drain）；被停的是 QQ 派发的
   * 在途回合时一并撤销（官方 /undo 暂存语义）。任务级挂起物（审核槽/表单条目）随停全清。
   * 返回 stopUndo=撤销结果（null=没有可撤销的 QQ 派发在途回回合）；running=是否确有回合在运行；
   * stoppedPending=随停清理的挂起物计数（审核槽+表单条目）。
   */
  stopAll: (userId: string) => Promise<{
    cleared: number
    title: string | undefined
    stopUndo?: { ok: boolean; stillBusy: boolean; text: string } | null
    running?: boolean
    stoppedPending?: number
    /** 被停的会话是否有 QQ 侧（含 steer 并入）在途回合记录 */
    qqOwned?: boolean
  }>
  /** /amend <补充>：忙时插话——优先以官方 steer 并入在途回合，被拒时回落「中止+暂存回滚+合并原指令续跑」。 */
  amend: (userId: string, amendment: string) => Promise<string>
  /** /undo：按官方暂存回滚撤销最后一条 user 消息边界并恢复文件（运行中先中止）；/redo 取消暂存，发新消息提交。 */
  undo: (userId: string) => Promise<string>
  /** /queue <文本>：显式排进当前绑定会话 FIFO（不弹选择卡）；当前空闲即执行，忙时等前序任务结束自动执行。 */
  enqueue: (ctx: MessageContext, text: string) => Promise<string>
  /** 引擎命令路由（owner 2026-11-23；2026-12-06 重修）：/goal 走注册表命令直通，
   *  /compact /btw 走专用端点，与桌面端同语义 */
  engineCommand: (userId: string, name: string, text: string) => Promise<string>
}

export interface PendingSelection {
  type: "session" | "model"
  items: Array<{ id: string; label: string; directory?: string; variants?: string[] }>
  expiresAt: number
}

interface ParsedCommand {
  name: string
  args: string
}

interface ListedSession {
  id: string
  title: string
  /** location.directory（官方会话列表语义：每条会话自带 cwd，load 必须用它） */
  directory?: string
}

interface ListedModel {
  id: string
  label: string
  /** 推理强度变体 id（模型目录 variants[].id）；模型没有变体时缺省 */
  variants?: string[]
}

interface ListedAgent {
  id: string
  label: string
}

export function isCommand(content: string): boolean {
  return content.trim().startsWith("/")
}

export async function handleCommand(ctx: MessageContext, cmdCtx: CommandContext): Promise<string> {
  const parsed = parseCommand(ctx.content)
  if (!parsed) {
    return "不是有效命令"
  }
  // 新命令到达即作废待选择的序号列表；唯一例外是「/models <序号>」且待选择的正是模型列表（可带 #强度）——
  // 它本身就是在选。待选择的是会话列表时不清：否则 /models 2 会被当成选会话。
  const selectingPendingModelList =
    parsed.name === "models" &&
    /^\d+(?:#|\s|$)/.test(parsed.args) &&
    cmdCtx.pendingSelections.get(ctx.userId)?.type === "model"
  if (!selectingPendingModelList) {
    cmdCtx.pendingSelections.delete(ctx.userId)
  }

  switch (parsed.name) {
    case "new":
      return handleNew(ctx, cmdCtx)
    case "stop": // 唯一中止命令（owner 2026-12-06 命名基准：TUI 无中止 slash → QQ 官方插件 /stop）
      return handleStop(ctx, cmdCtx)
    case "amend": // 忙时插话：steer 优先并入在途回合，被拒回落中止重跑
      return cmdCtx.amend(ctx.userId, parsed.args)
    case "undo": // 对齐官方 TUI /undo：回滚上一回合+恢复文件（prompt 回盒由回执承担）
      return cmdCtx.undo(ctx.userId)
    case "goal": // 官方引擎内置（v2.2.1+，PR#59437）：目标模式直通——审查器/50轮上限在引擎侧
      return cmdCtx.engineCommand(ctx.userId, "goal", parsed.args)
    case "compact": // 官方专用端点：会话压缩（POST /session/{id}/compact）
      return cmdCtx.engineCommand(ctx.userId, "compact", parsed.args)
    case "redo": // 官方专用端点：取消暂存回滚（DELETE /session/{id}/revert；透传基准 2026-12-06）
      return cmdCtx.engineCommand(ctx.userId, "redo", parsed.args)
    case "btw": // 官方专用端点：侧问（POST /session/{id}/generate，不写入会话历史）
      return cmdCtx.engineCommand(ctx.userId, "btw", parsed.args)
    // 引擎注册表命令（官方 TUI 同名；owner 2026-12-06 透传基准：不改语义）：由引擎在当前会话跑一轮，
    // 结果经摘要镜像推送到 QQ（镜像关着时 bridge 拒发并指引开启，不让用户等一个不会来的结果）
    case "review": // 审查代码改动 [commit|分支|PR]，缺省未提交改动
    case "init": // 引导式生成项目的 AGENTS.md
    case "automation": // 创建/查看/更新/暂停/恢复/删除本项目的自动化定时任务
      return cmdCtx.engineCommand(ctx.userId, parsed.name, parsed.args)
    case "queue":
      return handleQueue(ctx, parsed.args, cmdCtx)
    case "ledger":
      return handleLedger(ctx, parsed.args, cmdCtx)
    case "progress":
      return cmdCtx.progress.query(ctx.userId)
    case "notify":
      return cmdCtx.notify ? cmdCtx.notify.handle(ctx.userId, parsed.args) : "通知偏好设置暂不可用，请稍后重试"
    case "status":
      return handleStatus(ctx, parsed.args, cmdCtx)
    case "watch": // 已退役（owner 2026-11-23 定案）：开关迁入 /status 驾驶舱
      return "⌛ /watch 已退役：观察开关请用 /status watch on|off（盯当前绑定会话）。原 /watch <会话ID> 跨会话观察能力已随命令下线（owner 2026-11-23 裁决不保留）"
    case "mirror": // 已退役：迁入 /status 驾驶舱
      return "⌛ /mirror 已退役：镜像开关请用 /status mirror on|off"
    case "sessions":
      return handleSessions(ctx, cmdCtx)
    case "help":
      return buildHelpText()
    case "models": // 官方 TUI 同名（owner 2026-11-23：严格对齐官方，单数别名已收编不留负担）
      return handleModel(ctx, parsed.args, cmdCtx)
    case "agents": // 官方 TUI 同名
      return handleAgent(ctx, parsed.args, cmdCtx)
    case "rename":
      return handleRename(ctx, parsed.args, cmdCtx)
    case "history":
      return handleHistory(ctx, parsed.args, cmdCtx)
    case "send":
      return handleSend(ctx, parsed.args, cmdCtx)
    // ── 退役命令 ──
    case "cancel": // 已退役（owner 2026-12-06 命名基准：TUI 无中止 slash → QQ 官方插件 /stop）
      return "⌛ /cancel 已退役：中止命令请用 /stop（TUI 无中止 slash，对齐 QQ 官方插件命名）"
    default:
      return `不支持的命令：/${parsed.name}\n发送 /help 查看可用命令`
  }
}

export async function handlePendingSelection(
  userId: string,
  selection: number,
  cmdCtx: CommandContext,
  requestedVariant?: string,
): Promise<string | null> {
  const pending = cmdCtx.pendingSelections.get(userId)
  if (!pending) {
    return null
  }

  if (pending.expiresAt <= Date.now()) {
    cmdCtx.pendingSelections.delete(userId)
    return null
  }

  const item = pending.items[selection - 1]
  if (!item) {
    return `序号无效，请回复 1-${pending.items.length}`
  }

  cmdCtx.pendingSelections.delete(userId)

  if (pending.type === "session") {
    cmdCtx.sessions.switchSession(userId, item.id, item.label, item.directory)
    return `已切换到会话：${item.label}`
  }

  const model = parseModelRef(item.id)
  if (!model) {
    return `模型项无效：${item.label}`
  }

  // 序号后带 #强度（/models 3#high）：只调推理强度，模型仍是序号对应的那个
  return applyModelSwitch(userId, model, requestedVariant, item.variants, cmdCtx)
}

/** 模型切换的唯一出口（序号选择与 /models <provider/model[#强度]> 共用）：先校验推理强度，再写会话。 */
async function applyModelSwitch(
  userId: string,
  model: ModelRef,
  requestedVariant: string | undefined,
  catalogVariants: readonly string[] | undefined,
  cmdCtx: CommandContext,
): Promise<string> {
  // 引擎写入时不校验变体（未知变体要到下一次模型请求才失败），所以在这里对照模型目录拦
  const resolved = resolveModelVariant(requestedVariant, catalogVariants)
  if (!resolved.ok) return variantRefusalText(model, resolved, requestedVariant ?? "")
  await ensureSession(userId, cmdCtx)
  await cmdCtx.sessions.setModel(userId, model.providerId, model.modelId, resolved.variant)
  return `已切换模型：${model.providerId} / ${model.modelId}${variantSwitchNote(resolved.variant, catalogVariants)}`
}

function parseCommand(content: string): ParsedCommand | null {
  const trimmed = content.trim()
  if (!trimmed.startsWith("/")) {
    return null
  }

  const [rawName, ...rest] = trimmed.slice(1).split(/\s+/)
  const name = rawName?.toLowerCase()
  if (!name) {
    return null
  }

  return {
    name,
    args: rest.join(" ").trim(),
  }
}

async function handleNew(ctx: MessageContext, cmdCtx: CommandContext): Promise<string> {
  const sessionId = (await cmdCtx.sessions.createNew(ctx.userId)).sessionId
  return ["已创建新会话", `ID：${sessionId}`].join("\n")
}

// 缺口 4：/send <路径>——把本地文件/图片发到 QQ（路径白名单内）
async function handleSend(ctx: MessageContext, args: string, cmdCtx: CommandContext): Promise<string> {
  const path = args.trim()
  if (!path) {
    return "用法：/send <本地文件路径>（仅允许白名单目录：QQ 图片缓存、bot 工作目录与数据目录 ~/.openqq）"
  }
  try {
    const done = await sendLocalFile(ctx, path, { getToken: cmdCtx.getAccessToken })
    return `📎 ${done}`
  } catch (error) {
    return `⚠️ 发送失败：${error instanceof Error ? error.message : error}`
  }
}

async function handleStop(ctx: MessageContext, cmdCtx: CommandContext): Promise<string> {
  const hadSession = !!cmdCtx.sessions.getSession(ctx.userId)
  const { cleared, title, stopUndo, running, qqOwned, stoppedPending: stoppedPendingRaw } = await cmdCtx.stopAll(ctx.userId)
  const stoppedPending = stoppedPendingRaw ?? 0
  const suffix = cleared > 0 ? `，队列中的 ${cleared} 条已清空` : ""
  const queueNote = cleared > 0 ? `\n队列中的 ${cleared} 条已清空。` : ""
  const pendingNote =
    stoppedPending > 0
      ? `\n挂起的审核/表单/序号选择（${stoppedPending} 项）已随停止一并取消，后续消息恢复正常。`
      : ""
  if (!hadSession && !title) {
    return cleared > 0 ? `当前没有会话可停止${suffix}` : "当前还没有会话可停止"
  }
  const target = title?.trim() ? title : cmdCtx.sessions.getSession(ctx.userId)?.sessionId ?? ""
  if (stopUndo?.ok) {
    // 停止 + 撤销：官方 /undo 暂存语义——会话与该回合改动的文件回到任务发出前，
    // 服务端与桌面端同步撤回；/redo 可恢复现场，发新消息即提交
    const box = stopUndo.text
      ? `被撤回的指令：「${stopUndo.text.length > 80 ? `${stopUndo.text.slice(0, 80)}…` : stopUndo.text}」\n改好后重新发送即可，或 /amend <修改点> 带修改重跑。`
      : "改好后重新发送即可。"
    return `⏹️ 已停止并撤销「${target}」上的任务：会话与该回合改动的文件已回到任务发出前（暂存态，桌面端同步撤回）。\n${box}\n想保留现场发 /redo 恢复；直接发新消息即生效（引擎自动提交）。${queueNote}${pendingNote}`
  }
  if (stopUndo) {
    return stopUndo.stillBusy
      ? `任务已停止，但撤销未完成：会话随后仍在忙（可能是桌面端的新回合已开始），会话内容未回滚。稍后可发 /undo。${queueNote}${pendingNote}`
      : `任务已停止，但撤销失败（引擎拒绝或快照缺失），会话内容未回滚。稍后可发 /undo。${queueNote}${pendingNote}`
  }
  if (running === false) {
    // 没有 QQ 派发的在途回回合、引擎也无运行中的执行：只清了队列，未撤销任何回合
    return cleared > 0
      ? `当前没有正在执行的任务，队列中的 ${cleared} 条已清空。要撤销上一回合请发 /undo`
      : "当前没有正在执行的任务。要撤销上一回合请发 /undo"
  }
  // 已发出引擎中止（abort/interrupt）：明确说「已中止模型回合」，与「回滚文件（undo）」分开表述
  const originNote =
    qqOwned === false
      ? "（该回合不是从 QQ 发起的，未回滚文件；要回滚请发 /undo）"
      : "（未回滚已写文件；要回滚请发 /undo）"
  return `⏹️ 已中止当前正在执行的模型回合：${target}${suffix}${originNote}${pendingNote}`
}

// Q1：/queue 查看与管理忙碌队列（2026-11-05：默认视图 join 台账，不再只看内存）
function handleQueue(ctx: MessageContext, args: string, cmdCtx: CommandContext): string | Promise<string> {
  const parts = args.trim().split(/\s+/).filter(Boolean)
  const sub = parts[0]?.toLowerCase() ?? ""
  if (sub === "clear") {
    const n = cmdCtx.queue.clear(ctx.userId)
    return n > 0 ? `已清空队列（${n} 条）` : "队列本来就是空的"
  }
  if (sub === "drop") {
    const id = Number(parts[1])
    if (!Number.isInteger(id) || id <= 0) return "用法：/queue drop <编号>"
    return cmdCtx.queue.drop(ctx.userId, id)
  }
  if (sub === "all") {
    const page = Number(parts[1] ?? "1")
    return cmdCtx.queue.listAll(ctx.userId, Number.isInteger(page) && page > 0 ? page : 1)
  }
  if (/^\d+$/.test(sub)) {
    return cmdCtx.queue.listAll(ctx.userId, Math.max(1, Number(sub)))
  }
  // /queue <文本> 是显式入队动词：直接排进 FIFO（不弹忙时选择卡），由 lane 忙闲决定立即或后续执行。
  if (args.trim()) {
    return cmdCtx.enqueue(ctx, args.trim())
  }
  return cmdCtx.queue.list(ctx.userId)
}

// 2026-11-05：/ledger——台账诊断（快照 / 对账 / 人工结清）
async function handleLedger(ctx: MessageContext, args: string, cmdCtx: CommandContext): Promise<string> {
  const parts = args.trim().split(/\s+/).filter(Boolean)
  const sub = parts[0]?.toLowerCase() ?? ""
  if (sub === "check") {
    return cmdCtx.ledger.check(ctx.userId)
  }
  if (sub === "settle") {
    const key = parts[1] ?? ""
    const confirm = (parts[2] ?? "").toLowerCase() === "confirm"
    if (!key) return "用法：/ledger settle <msgId尾号> confirm"
    return cmdCtx.ledger.settle(ctx.userId, key, confirm)
  }
  return cmdCtx.ledger.view(ctx.userId, args)
}

/**
 * /status 会话行标题解析（2026-11-09 陈旧缓存显示缺陷修复）：
 * 实证「/status 显示 QQBot开发、/sessions 显示 [当前]近三日任务与设计评估」——
 * 桌面端/TUI 改名后 sessions.json 缓存不跟随（SessionManager 只在创建与 /rename 时写 title）。
 * 修复：/status 输出前用 session.get 取实时标题并回写缓存（同 id 不触发设置重放）；
 * OpenCode 不可达时回落缓存标题，不阻断 /status。
 */
export async function resolveStatusSessionTitle(
  sessions: SessionManager,
  client: OpencodeClient,
  userId: string,
): Promise<{ title?: string; sessionId?: string }> {
  const session = sessions.getSession(userId)
  if (!session) return {}
  try {
    const detail = await client.session.get({ path: { id: session.sessionId } })
    const liveTitle = detail?.data?.title
    if (liveTitle && liveTitle !== session.title) {
      sessions.switchSession(userId, session.sessionId, liveTitle, session.directory)
      return { title: liveTitle, sessionId: session.sessionId }
    }
  } catch {
    /* OpenCode 不可达：回落缓存标题 */
  }
  return { title: session.title, sessionId: session.sessionId }
}

async function handleStatus(ctx: MessageContext, args: string, cmdCtx: CommandContext): Promise<string> {
  // 驾驶舱开关（owner 2026-11-23 定案）：/status watch|mirror on|off = 观察/镜像唯一开关
  // 入口（/watch /mirror 命令已退役）；裸 /status 保持纯读。
  const parts = args.trim().split(/\s+/).filter(Boolean)
  if (parts.length > 0) {
    const target = parts[0].toLowerCase()
    const sw = parts[1]?.toLowerCase()
    if ((target === "watch" || target === "mirror") && (sw === "on" || sw === "off")) {
      if (target === "mirror") return cmdCtx.mirror.set(sw === "on")
      if (sw === "on") {
        const session = await cmdCtx.sessions.getOrCreate(ctx.userId)
        return cmdCtx.watch.start(ctx.userId, session.sessionId, ctx)
      }
      return cmdCtx.watch.stop(ctx.userId)
    }
    return "用法：/status 查看状态｜/status watch on|off 观察开关｜/status mirror on|off 镜像开关"
  }

  const sessionInfo = await resolveStatusSessionTitle(cmdCtx.sessions, cmdCtx.client, ctx.userId)
  const effective = await resolveEffectiveModel(cmdCtx, ctx.userId)
  const agentId = cmdCtx.sessions.getAgent(ctx.userId)
  // 模型行：带推理强度时写成 provider/model#high
  const modelLine = effective
    ? `${effective.variant ? `${effective.id}#${effective.variant}` : effective.id}${effective.source === "default" ? "（全局默认）" : ""}`
    : "未知（引擎未返回默认模型）"

  const openCodeStatus = await getOpenCodeStatus(cmdCtx.client)
  const engineInfo = await fetchEngineInfo(cmdCtx.client)
  const qqStatus = await getQQStatus(cmdCtx)
  const log = fileLogStatus()
  const logLine = log
    ? (() => {
        const ageSec = log.lastWriteAt ? Math.round((Date.now() - log.lastWriteAt) / 1000) : -1
        const stale = ageSec > 300 ? " ⚠️ 日志停滞" : ""
        return `日志：${log.path} · ${ageSec >= 0 ? `最后写入 ${ageSec}s 前` : "尚未写入"}${stale}`
      })()
    : "日志：未启用（QQ_LOG_FILE=off）"

  return [
    `插件：opencode-qqbot ${readPackageVersion(import.meta.url) ? `v${readPackageVersion(import.meta.url)}` : "版本未知"}（进程已运行 ${uptimeText(process.uptime())}）`,
    "OpenCode 状态",
    `服务器：${openCodeStatus}${engineInfo.version ? `（引擎 v${engineInfo.version}，${engineInfo.rttMs}ms）` : ""}`,
    `QQ 鉴权：${qqStatus}`,
    `网关：${allGatewayStatuses().map((item) => formatGatewayStatus(item)).join("；") || "未启动"}`,
    `会话：${sessionInfo.sessionId ? `${sessionInfo.title ?? "未命名会话"} (${sessionInfo.sessionId})` : "未创建"}`,
    `模型：${modelLine}`,
    `Agent：${agentId ?? "默认"}`,
    cmdCtx.watch.status(ctx.userId),
    cmdCtx.mirror.status(),
    cmdCtx.queue.summary(ctx.userId),
    formatSupervisorStatus(readSupervisorLease()),
    logLine,
  ].join("\n")
}

async function handleSessions(ctx: MessageContext, cmdCtx: CommandContext): Promise<string> {
  const sessions = await listSessions(cmdCtx.client)
  if (sessions.length === 0) {
    return "当前没有可切换的历史会话"
  }

  const currentSessionId = cmdCtx.sessions.getSession(ctx.userId)?.sessionId
  cmdCtx.pendingSelections.set(ctx.userId, {
    type: "session",
    items: sessions.map((session) => ({ id: session.id, label: session.title, directory: session.directory })),
    expiresAt: Date.now() + SELECTION_TTL_MS,
  })

  const lines = sessions.map((session, index) => {
    const prefix = session.id === currentSessionId ? "[当前] " : ""
    return `${index + 1}. ${prefix}${session.title}`
  })

  return ["会话列表：", ...lines, "回复序号切换会话（60 秒内有效）"].join("\n")
}

async function handleModel(ctx: MessageContext, args: string, cmdCtx: CommandContext): Promise<string> {
  if (!args) {
    let listed: ListedModelsResult
    try {
      listed = await listModels(cmdCtx.client)
    } catch {
      const cached = peekModelsCache()
      if (!cached) return "无法从引擎获取模型列表（引擎不可达），请稍后重试"
      listed = { models: cached, fromCache: true }
    }
    const { models, fromCache } = listed
    if (models.length === 0) {
      // 服务重载窗口 GET /model 会瞬时空（ISSUE-6）：不报死「没有可用模型」
      return "当前没有可用模型（若引擎刚启动或重载配置，请 10 至 30 秒后重试）"
    }

    const effective = await resolveEffectiveModel(cmdCtx, ctx.userId)
    cmdCtx.pendingSelections.set(ctx.userId, {
      type: "model",
      items: models.map((model) => ({ id: model.id, label: model.label, ...(model.variants ? { variants: model.variants } : {}) })),
      expiresAt: Date.now() + SELECTION_TTL_MS,
    })

    const lines = models.map((model, index) => {
      const isCurrent = effective?.id === model.id
      const tag = isCurrent ? (effective.source === "default" ? "[当前·默认] " : "[当前] ") : ""
      // 当前模型带出推理强度（provider/model#high）；有变体的模型列出可选强度
      const currentVariant = isCurrent ? effective.variant : undefined
      const variants = model.variants?.length ? `（强度 ${model.variants.join("、")}）` : ""
      return `${index + 1}. ${tag}${model.label}${currentVariant ? `#${currentVariant}` : ""}${variants}`
    })

    const header = fromCache ? "可用模型（引擎可能在重载，以下为最近一次成功列表）：" : "可用模型："
    return [
      header,
      ...lines,
      "回复序号或 /models <provider/model[#强度]> 切换（60 秒内有效）；只调强度回复 <序号>#<强度>，如 3#high",
    ].join("\n")
  }

  // 序号，可带 #强度：/models 3、/models 3#high
  const numeric = /^(\d+)(?:#(\S+)|\s+(\S+))?$/.exec(args)
  if (numeric) {
    const result = await handlePendingSelection(ctx.userId, Number(numeric[1]), cmdCtx, numeric[2] ?? numeric[3])
    return result ?? "没有待选择的模型列表，请先发送 /models"
  }

  const model = parseModelRef(args)
  if (!model) {
    return "模型格式不对，请使用 /models <provider/model> 或 /models <provider/model#推理强度>"
  }

  // DEF-qqbot-20261111-01：存在性校验——此前仅校格式直写映射，假模型也回「已切换成功」误导用户
  let listed: ListedModelsResult
  try {
    listed = await listModels(cmdCtx.client)
  } catch {
    return "无法从引擎获取模型列表（引擎不可达），本次未切换，请稍后重试"
  }
  if (listed.fromCache || listed.models.length === 0) {
    // 重载窗口的瞬态空/缓存列表不足以判定存在性，也不该直写映射（ISSUE-6）
    return "引擎可能正在重载，模型列表暂不可信，本次未切换，请 10 至 30 秒后重试"
  }
  const wanted = modelRefId(model)
  const target = listed.models.find((m) => m.id === wanted)
  if (!target) {
    return `模型不存在：${wanted}。发 /models 查看可用列表（注意区分大小写与 provider 前缀）`
  }

  return applyModelSwitch(ctx.userId, model, model.variant, target.variants, cmdCtx)
}

async function handleAgent(ctx: MessageContext, args: string, cmdCtx: CommandContext): Promise<string> {
  const agents = await listAgents(cmdCtx.client)
  if (!args) {
    if (agents.length === 0) {
      return "当前没有可用 Agent"
    }

    const currentAgent = cmdCtx.sessions.getAgent(ctx.userId)
    const lines = agents.map((agent, index) => {
      const isCurrent = currentAgent === agent.id
      return `${index + 1}. ${isCurrent ? "[当前] " : ""}${agent.label}`
    })

    return ["可用 Agent：", ...lines, "回复 /agents <name> 切换"].join("\n")
  }

  const normalized = args.trim().toLowerCase()
  const matched = agents.find((agent) => agent.id.toLowerCase() === normalized)
  if (!matched) {
    return `未找到 Agent：${args}`
  }

  await ensureSession(ctx.userId, cmdCtx)
  await cmdCtx.sessions.setAgent(ctx.userId, matched.id)
  return `已切换 Agent：${matched.id}`
}

async function handleRename(ctx: MessageContext, args: string, cmdCtx: CommandContext): Promise<string> {
  const title = args.trim()
  if (!title) {
    return "用法：/rename <新名称>"
  }

  const session = cmdCtx.sessions.getSession(ctx.userId)
  if (!session) {
    return "当前还没有会话可重命名"
  }

  cmdCtx.sessions.switchSession(ctx.userId, session.sessionId, title, session.directory)
  return `已重命名当前会话：${title}`
}

async function handleHistory(ctx: MessageContext, args: string, cmdCtx: CommandContext): Promise<string> {
  const session = cmdCtx.sessions.getSession(ctx.userId)
  if (!session) {
    return "当前还没有会话"
  }

  const n = /^\d+$/.test(args.trim()) ? Math.min(Math.max(Number(args.trim()), 1), 10) : 3
  const messages = await fetchSessionWindow(cmdCtx.client.session, session.sessionId)
  const body = renderHistory(messages, n)
  if (!body) {
    return "该会话暂无历史消息"
  }
  return `📜 ${session.title ?? session.sessionId} · 最近 ${n} 轮\n\n${body}`
}

async function ensureSession(userId: string, cmdCtx: CommandContext): Promise<void> {
  await cmdCtx.sessions.getOrCreate(userId)
}

/** 进程运行时长的中文表述（/status 展示） */
export function uptimeText(seconds: number): string {
  const mins = Math.max(0, Math.floor(seconds / 60))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分`
}

/** 引擎信息（GET /info）：版本与往返耗时；取不到都为 null（/status 不因它失败） */
async function fetchEngineInfo(client: OpencodeClient): Promise<{ version: string | null; rttMs: number | null }> {
  try {
    const t0 = Date.now()
    const res = await client.command?.info?.()
    return { version: typeof res?.data?.version === "string" ? res.data.version : null, rttMs: Date.now() - t0 }
  } catch {
    return { version: null, rttMs: null }
  }
}

async function getOpenCodeStatus(client: OpencodeClient): Promise<string> {
  try {
    await client.session.list()
    return "运行中"
  } catch (error) {
    return `异常（${toErrorMessage(error)}）`
  }
}

async function getQQStatus(cmdCtx: CommandContext): Promise<string> {
  try {
    await cmdCtx.getAccessToken()
    return "正常"
  } catch (error) {
    return `异常（${toErrorMessage(error)}）`
  }
}

async function listSessions(client: OpencodeClient): Promise<ListedSession[]> {
  // 默认隐藏已归档与子代理会话：服务端传 archived=false 避免归档刷新 updated 占满分页，
  // 客户端再兜底过滤 time.archived 与 parentID（兼容未过滤的旧端/活跃子代理）。
  const result = await client.session.list({ archived: false })
  const rawItems = extractArray(result)
  const items = rawItems.length > 0 ? rawItems : extractArray(extractProperty(result, "data"))

  return items
    .map((item) => {
      const id = getString(item, "id")
      if (!id) {
        return null
      }
      if (getString(item, "parentID")) {
        return null
      }
      const time = extractProperty(item, "time")
      const archivedAt = time && typeof time === "object" ? (time as Record<string, unknown>).archived : undefined
      if (typeof archivedAt === "number" && archivedAt > 0) {
        return null
      }
      const location = extractProperty(item, "location")
      const directory = location ? getString(location, "directory") : undefined
      return {
        id,
        title: getString(item, "title") ?? id,
        ...(directory !== undefined ? { directory } : {}),
      }
    })
    .filter((item): item is ListedSession => item !== null)
}

export interface ListedModelsResult {
  models: ListedModel[]
  /** true=引擎瞬时空/失败，返回的是最近一次成功缓存（重载窗口兜底，ISSUE-6） */
  fromCache: boolean
}

let modelsCache: ListedModel[] | null = null
// 重载窗口重试节奏（ISSUE-6）：即时 + 500ms + 1500ms，总预算 ~2s 不拖累命令体感
const MODEL_LIST_RETRY_DELAYS_MS = [0, 500, 1500]

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function peekModelsCache(): ListedModel[] | null {
  return modelsCache
}

async function fetchModelsOnce(client: OpencodeClient): Promise<ListedModel[]> {
  const configApi = extractProperty(client, "config")
  const providersFn = typeof configApi === "object" && configApi !== null ? Reflect.get(configApi, "providers") : undefined
  const response = typeof providersFn === "function" ? await Promise.resolve(providersFn.call(configApi)) : []

  const providers = extractArray(response)
  const resolvedProviders = providers.length > 0 ? providers : extractArray(extractProperty(response, "data"))
  const models: ListedModel[] = []

  for (const provider of resolvedProviders) {
    const providerId = getString(provider, "id") ?? getString(provider, "providerID")
    const rawModels = extractArray(extractProperty(provider, "models"))
    for (const model of rawModels) {
      const modelId = getString(model, "id") ?? getString(model, "modelID")
      if (!providerId || !modelId) {
        continue
      }
      // 推理强度变体：本项目的客户端归组时已是 id 字符串，引擎原始形状是 { id } 对象，两种都认。
      // /models 据此归一与校验，引擎写入时不校验
      const rawVariants = extractProperty(model, "variants")
      const variants = (Array.isArray(rawVariants) ? rawVariants : [])
        .map((variant) => (typeof variant === "string" ? variant : getString(variant, "id")))
        .filter((id): id is string => !!id)
      models.push({
        id: `${providerId}/${modelId}`,
        label: `${providerId} / ${modelId}`,
        ...(variants.length ? { variants } : {}),
      })
    }
  }

  return models
}

export async function listModels(client: OpencodeClient, retryDelays: number[] = MODEL_LIST_RETRY_DELAYS_MS): Promise<ListedModelsResult> {
  let sawEmpty = false
  let lastError: unknown
  for (const delay of retryDelays) {
    if (delay > 0) await sleep(delay)
    try {
      const models = await fetchModelsOnce(client)
      if (models.length > 0) {
        modelsCache = models
        return { models, fromCache: false }
      }
      sawEmpty = true
    } catch (error) {
      lastError = error
    }
  }
  // 全部尝试都抛错才上抛（调用方按「引擎不可达」处理）；有空响应即按瞬态空处理
  if (!sawEmpty && lastError) throw lastError
  if (modelsCache) return { models: modelsCache, fromCache: true }
  return { models: [], fromCache: false }
}

// ── 生效模型解析（ISSUE-2）：本地会话覆盖 → 全局默认；v2.4.4 会话详情不返回 model，
//    无覆盖时必须能标出全局默认，不得留「无标记」。 ──
export interface EffectiveModel {
  id: string
  source: "session" | "default"
  /** 推理强度变体；未设置=模型默认 */
  variant?: string
}

const DEFAULT_MODEL_CACHE_TTL_MS = 60_000
let defaultModelCache: { at: number; value: { providerID: string; model: string } | null } | null = null

async function getDefaultModel(client: OpencodeClient): Promise<{ providerID: string; model: string } | null> {
  if (defaultModelCache && Date.now() - defaultModelCache.at < DEFAULT_MODEL_CACHE_TTL_MS) {
    return defaultModelCache.value
  }
  try {
    const value = await client.config.defaultModel()
    defaultModelCache = { at: Date.now(), value }
    return value
  } catch {
    // 引擎不可达时用陈旧缓存兜底；从未成功过则如实返回 null
    return defaultModelCache?.value ?? null
  }
}

export async function resolveEffectiveModel(cmdCtx: CommandContext, userId: string): Promise<EffectiveModel | null> {
  // 2026-12-19（owner 需求：当前模型实时查引擎）：绑定台账是快照——模型可在桌面端/
  // 引擎侧被切换而绑定不跟新（135 实证：/status 报 kimi、引擎实际 opencode-go/deepseek）。
  // 先回读引擎会话级设置（model 缺失时回退 assistant 消息元数据）再读绑定；
  // 引擎不可达 → 回落绑定快照 → 全局默认。
  try {
    await cmdCtx.sessions.refreshSettingsFromServer?.(userId)
  } catch {
    /* 回读失败回落快照 */
  }
  const local = cmdCtx.sessions.getModel(userId)
  if (local.providerId && local.modelId) {
    return { id: `${local.providerId}/${local.modelId}`, source: "session", ...(local.variant ? { variant: local.variant } : {}) }
  }
  const def = await getDefaultModel(cmdCtx.client)
  return def ? { id: `${def.providerID}/${def.model}`, source: "default" } : null
}

async function listAgents(client: OpencodeClient): Promise<ListedAgent[]> {
  const response = await client.app.agents()
  const rawAgents = extractArray(response)
  const agents = rawAgents.length > 0 ? rawAgents : extractArray(extractProperty(response, "data"))

  return agents
    .map((agent) => {
      const id = getString(agent, "id") ?? getString(agent, "name")
      if (!id) {
        return null
      }

      const description = getString(agent, "description")
      return {
        id,
        label: description ? `${id} - ${description}` : id,
      }
    })
    .filter((agent): agent is ListedAgent => agent !== null)
}

export function buildHelpText(): string {
  return [
    "可用命令：",
    "/new - 创建新会话",
    "/stop - 停止当前任务：清队列与挂起物并中止回合；QQ 独立在途回合同步暂存撤销（/redo 可恢复），桌面/外部/steered 回合或空闲只停不撤",
    "/status - 驾驶舱：服务器/会话/模型/Agent/观察/镜像/队列/日志；/status watch on|off 观察开关；/status mirror on|off 镜像开关",
    "/sessions - 列出历史会话并回复序号切换",
    "/help - 查看帮助",
    "/models - 列出可用模型｜/models <provider/model[#强度]> 切换（session 级）｜/models <序号>#<强度> 只调推理强度",
    "/agents - 列出可用 Agent｜/agents <name> 切换",
    "/review [commit|分支|PR] - 审查代码改动（缺省未提交改动；引擎注册表命令，结果经摘要镜像推送，需 /status mirror on）",
    "/init - 引导式生成项目的 AGENTS.md（引擎注册表命令，结果同样经摘要镜像推送）",
    "/automation <要求> - 创建/查看/更新/暂停/恢复/删除本项目的自动化定时任务（引擎注册表命令，结果同样经摘要镜像推送）",
    "/rename <name> - 重命名当前会话",
    "/history [N] - 查看当前会话最近 N 轮历史（默认 3，最多 10）",
    "/send <路径> - 把白名单目录内的文件/图片发到 QQ",
    "/progress - 手动进度查询（工具调用/失败统计、在途状态，本地事件源零模型调用）",
    "/notify [quiet|normal|verbose|reset] - 后台通知偏好（默认推送、默认无免打扰）：查看当前模式｜quiet 手动静音（只发结果与审批）｜normal 标准定时心跳｜verbose 详细｜reset 恢复默认",
    "/queue - 队列与台账对账视图；/queue all [页码] 全量；/queue clear 清空；/queue drop <编号> 定点删除；/queue <文本> 显式入队 FIFO（空闲即执行，忙时排队）",
    "/goal <目标> - 官方目标模式（引擎内置 v2.2.1+）；/goal 查状态；pause/resume/clear 控制",
    "/compact /redo /btw - 官方引擎端点直通（压缩会话 / 恢复撤销 / 侧问不写入历史）",
    "/ledger - 台账快照（在途/孤儿/最近拒绝）；/ledger check 对账会话历史；/ledger settle <尾号> confirm 人工结清",
    "/undo - 对齐官方：撤销上一回合并恢复文件（运行中先中止）",
    "/amend <补充> - 忙时插话并入当前任务（官方 steer 语义）",
    "",
    "已退役命令（仍受理，给迁移提示）：",
    "/watch /mirror 已退役 → 请用 /status watch on|off、/status mirror on|off",
    "/cancel 已退役 → /stop（TUI 无中止 slash，对齐 QQ 官方插件命名）",
    "",
    "权限审批（AI 请求权限时）：",
    "点卡片按钮（允许一次 / 总是允许 / 拒绝；不点即忽略），或回复「允许」= 本次允许｜「总是」= 总是允许｜「拒绝」= 拒绝",
    "（30 分钟无响应自动拒绝）",
  ].join("\n")
}

function extractArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter(isRecord)
}

function extractProperty(value: unknown, key: string): unknown {
  if (!isRecord(value)) {
    return undefined
  }
  return value[key]
}

function getString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const resolved = value[key]
  return typeof resolved === "string" && resolved.trim() ? resolved : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
