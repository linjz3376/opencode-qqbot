// @input:  ../opencode/client, ../qq/types, fs/path/os
// @output: createPermissionGate, parsePermissionDecision, formatPermissionPrompt, DECISION_LABELS,
//          PERM_PROMPT_TTL_MS, PERM_NUDGE_MS, createPushGate（弹卡延迟闸）,
//          classifyApprovalReplyError, formatPermissionConflictNotice（纯函数供测试）, ApprovalReplyFailure
// @pos:    根层/core - 审批域（O7b 2026-10-15 自 bridge.ts 拆出：挂起槽、等待/
//          裁决、跨重启恢复、自然语言决策解析、菜单格式化、中断态落盘）
//
// ★ 链路契约（2026-11-17 owner 批注固化——改动本文件前必读）：
// 引擎对【所有连接客户端】SSE 广播 permission.asked（桌面端弹原生窗，bot 走本域）；
// 全生命周期四不变量：①挂起槽 per-userId 单槽，跨角色/跨用户物理隔离
//   （pending-permissions.json 按 roles/<appId>/ 分桶，多角色改造后不得回退共享）；
// ②轮询/裁决必带会话项目目录头（DEF-qqbot-20261112-1：x-opencode-directory 快照于建槽，
//   裸查/裸 reply=404 失明）；③裁决先 ACK 引擎 deferred 再清槽（reject=DeclinedError 自释放）；
// ④桌面端先决时 QQ 侧自动关槽（clearIfResolved，双向同步不双发）。
// 失效模式锚点：11-13 DEF-20261113-P1（引擎 fail-open 不发 ask=本域无事件可收，
//   非本域缺陷）；11-17 20:17 实测全生命周期 ✅（Remove-Item 触发→卡→QQ 裁决→回验）。
// 双实证日：2026-11-17（17:29 桌面源裁决同步 / 20:17 QQ 源全生命周期）。
import { storageFile } from "./storage.js"
import { existsSync, readFileSync, writeFileSync } from "fs"
import type { MessageContext } from "../qq/types.js"
import type { OpencodeClient, PermissionDecision, PermissionRequest } from "../opencode/client.js"
import { truncate } from "./util.js"

// 用户级单槽：一次只有一个待审批请求在等该用户回复
export interface PendingPermission {
  request: PermissionRequest
  mainSessionId: string // 审批发起时的主会话（子会话请求需要它做来源标注）
  resolve: (decision: PermissionDecision) => void
  timer: ReturnType<typeof setTimeout> | null
  /** design §3.6 保险网：10min 无裁决告警计时器（裁决/TTL/清槽即取消；只报一次） */
  alertTimer?: ReturnType<typeof setTimeout> | null
  /** 卡片与文字菜单双投递失败后的重试计时器（随 clearTimers 一并取消） */
  retryTimer?: ReturnType<typeof setTimeout> | null
  /** 已排队的双失败重试次数 */
  promptAttempts?: number
  ctx: MessageContext // O2：落盘快照，跨重启直答用
  createdAt: number // O2：TTL 基准（落盘与恢复共用）
  restored?: boolean // O2：无活 waiter 槽（裁决走直连 reply）——restore() 与 pushExternal() 都会置位
  /** DEF-qqbot-20261110-7：真跨重启恢复标记，仅 restore() 置位。
   *  restored 表达的是"无活 waiter、裁决走直连 reply"的行为语义，实时推送（pushExternal）
   *  同样置位；但实时审批的卡片/文字菜单在点击后已有选择回显，再补一条"跨重启"回执
   *  属误报，只在从磁盘恢复的条目上投递。 */
  resumedFromDisk?: boolean
  origin?: PermOrigin // 2026-11-09：回合归属标注——bot=机器人回合，external=桌面端发起（镜像推送）
  /** 2026-11-28：审批提示（卡片或文字菜单）已实际投递到 QQ。clearIfResolved 仅在此置位
   *  （或 resumedFromDisk）时发「自动关闭」回执——延迟判定窗/发送窗内清槽时无卡可关，
   *  回执属误报（owner 实证：无卡却收「QQ 审批自动关闭」）。 */
  promptDelivered?: boolean
  /** DEF-qqbot-20261112-1：裁决 reply 的 x-opencode-directory 值（建槽时快照；
   *  引擎待审批按 location 实例分仓，裁决/超时拒答不带目录会对项目会话 404） */
  directory?: string
  /** 已投递审批卡的 QQ 消息 id（仅卡片通道记录；文字菜单无 id 时撤回按不可用降级回执） */
  promptMessageId?: string
}

/** 审批发起来源（卡片/文字菜单标注 + 联动清槽决策用） */
export type PermOrigin = "bot" | "external"

export const PERM_PROMPT_TTL_MS = 30 * 60 * 1000

/** design §3.6 权限保险网：挂起 10 分钟仍无裁决则告警提醒（TTL 30min 自动拒前的兜底） */
export const PERM_NUDGE_MS = 10 * 60 * 1000

/**
 * 弹卡延迟闸（owner 2026-11-10 拍板）：SSE permission.asked 到达后不立即推 QQ 卡，
 * 延迟 deferMs 判定——桌面端 autoApprove 实测 20~500ms 内秒回 once，窗口内被处置的
 * ask 不再推卡（与桌面「静默放行不打扰」表现一致）；超时仍悬置才推。
 * cancel 按 requestID 撤定时器（replied 事件到达即弃推）；schedule 同键去重。
 */
export interface PushGate {
  schedule: (userId: string, requestID: string, run: () => void) => void
  /** 按 requestID 撤掉所有待决 schedule（不关心 uid） */
  cancel: (requestID: string) => void
  dispose: () => void
}

export function createPushGate(deferMs: number): PushGate {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  return {
    schedule(userId, requestID, run) {
      const key = `${userId}\u0000${requestID}`
      if (timers.has(key)) return
      const timer = setTimeout(() => {
        timers.delete(key)
        run()
      }, deferMs)
      timer.unref?.()
      timers.set(key, timer)
    },
    cancel(requestID) {
      for (const [key, timer] of timers) {
        if (key.endsWith(`\u0000${requestID}`)) {
          clearTimeout(timer)
          timers.delete(key)
        }
      }
    },
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    },
  }
}

/** QQ_PERM_DEFER_MS 解析（owner 拍板默认 500ms）：空值/非法回退默认——
 *  注意 Number("")===0，必须先判空再 Number（2026-11-10 回归实证默认值曾因此失效为 0）。 */
export function resolvePermDeferMs(envValue: string | undefined): number {
  if (envValue === undefined || envValue.trim() === "") return 500
  const n = Number(envValue)
  return Number.isFinite(n) && n >= 0 && n <= 10_000 ? n : 500
}

/** QQ_PERM_SEND_GRACE_MS 解析（默认 1000ms，0=关闭）：审批卡真正调 QQ API 前的可取消发送窗。
 *  默认 1000ms 与延迟判定窗 500ms 合计 1500ms 总可取消窗口（2026-11-28 owner 裁定：
 *  覆盖桌面自动审批实测延迟分布 <500-933ms 并留余量；用户按习惯经 config.json 微调）。 */
export function resolvePermSendGraceMs(envValue: string | undefined): number {
  if (envValue === undefined || envValue.trim() === "") return 1000
  const n = Number(envValue)
  return Number.isFinite(n) && n >= 0 && n <= 10_000 ? n : 1000
}

export const DECISION_LABELS: Record<PermissionDecision, string> = {
  once: "允许（本次）",
  always: "总是允许（已存入项目白名单）",
  reject: "拒绝",
}

/**
 * 拒绝裁决遇到「他端已处理（404）」时的用户告警（纯函数，供单测）。
 * 2026-11-07 DEF-qqbot-20261107-1：引擎 ask fail-open 下，用户点「拒绝」时
 * 操作可能已被服务端先行放行并执行。此时静默继续=用户误以为已阻断，
 * 必须给出明确告警；允许类冲突仍走 10 分钟保险网，不在此处噪音。
 */
export function formatPermissionConflictNotice(decision: PermissionDecision): string | null {
  if (decision !== "reject") return null
  return "⚠️ 已收到「拒绝」，但服务端在该裁决前已放行此操作（引擎 ask fail-open），命令可能已执行。本条结果请勿视为已授权；若为破坏性命令请立即核对现场。"
}

/**
 * 跨重启审批转发失败的分类（纯函数，供单测）。
 * - expired：404/410——请求已不在服务端（等待超时已被自动拒绝/已裁决），
 *   用户点的是"重启后恢复的过期副本"，重试无意义，只能重新发起原操作；
 * - transient：网络错误/5xx 等——可能只是服务端暂时不可达，可稍后重试。
 * 错误形状来自 opencode/client.ts 的 `OpenCode API {status}: {excerpt}`。
 */
export type ApprovalReplyFailure = "expired" | "transient"
export function classifyApprovalReplyError(error: unknown): ApprovalReplyFailure {
  const msg = error instanceof Error ? error.message : String(error)
  return /\bAPI\s+(404|410)\b/.test(msg) ? "expired" : "transient"
}

// O2（2026-10-15，P2-4a）：审批中断态落盘——重启前挂起的审批重启后仍可
// 处置（直连 reply 或明确回执），不再出现"回复允许灌进会话当普通消息"的
// 误导路径。与 greeted/watch.json 同款风格（损坏即空）。
const PENDING_PERM_FILE = storageFile("pending-permissions.json")

export type PersistedPermission = {
  request: PermissionRequest
  mainSessionId: string
  createdAt: number
  ctx: MessageContext
  origin?: PermOrigin
  /** 建槽时快照的项目目录（跨重启恢复直连 reply 仍按原会话 location 路由） */
  directory?: string
  /** 已投递审批卡的 QQ 消息 id（桌面端先审时精确撤回用） */
  promptMessageId?: string
}

function loadPendingPermMap(file: string = PENDING_PERM_FILE): Record<string, PersistedPermission> {
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf-8")
      const obj = JSON.parse(raw)
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const out: Record<string, PersistedPermission> = {}
        for (const [k, v] of Object.entries(obj)) {
          const e = v as PersistedPermission
          if (e && e.request?.id && e.ctx?.userId && typeof e.createdAt === "number") out[k] = e
        }
        return out
      }
    }
  } catch {
    // 损坏即空
  }
  return {}
}

function savePendingPermMap(m: ReadonlyMap<string, PendingPermission>, file: string = PENDING_PERM_FILE): void {
  try {
    const out: Record<string, PersistedPermission> = {}
    for (const [uid, e] of m) {
      if (!e.ctx) continue
      out[uid] = {
        request: e.request,
        mainSessionId: e.mainSessionId,
        createdAt: e.createdAt,
        ctx: e.ctx,
        ...(e.origin ? { origin: e.origin } : {}),
        ...(e.directory ? { directory: e.directory } : {}),
        ...(e.promptMessageId ? { promptMessageId: e.promptMessageId } : {}),
      }
    }
    writeFileSync(file, JSON.stringify(out))
  } catch (error) {
    console.warn("[perm] 审批态落盘失败:", error instanceof Error ? error.message : error)
  }
}

export interface PermissionGateDeps {
  client: OpencodeClient
  sendReply: (ctx: MessageContext, text: string) => Promise<void>
  safeDeliver: (ctx: MessageContext, text: string) => Promise<boolean>
  /** A 项（2026-10-29）：卡片按钮审批发送通道；返回 false 时本域自动降级文字菜单。
   *  isCancelled：发卡途中槽位被清/请求已解决时返回 true，发送层必须在 QQ API 前放弃。 */
  sendApprovalPrompt?: (
    ctx: MessageContext,
    request: PermissionRequest,
    mainSessionId: string,
    origin?: PermOrigin,
    isCancelled?: () => boolean,
    onSentId?: (messageId: string) => void,
  ) => Promise<boolean>
  /** 桌面端先审/轮询对账清槽时撤回已投递的单聊审批卡：true=已撤回（不再发「自动关闭」回执），
   *  false=群聊/超 2 分钟/无 id/撤回失败（调用方补发原回执）。 */
  recallPrompt?: (ctx: MessageContext, messageId: string) => Promise<boolean>
  /** 槽位清空的唤醒钩子（用户裁决/TTL 自动拒绝均触发）：审批挂起期间 drainQueue 被守卫
   *  挡回，裁决后须由调用方重新放行队列——否则挂起期间入队的消息要等用户再发一条才动
   *  （2026-11-05 举一反三：permission 域的"终态无人唤醒"漏洞）。 */
  onDecision?: (userId: string) => void
  /** 10min 无裁决告警间隔（测试注入小值；缺省 PERM_NUDGE_MS） */
  nudgeMs?: number
  /** 审批卡发送窗（测试注入；缺省 QQ_PERM_SEND_GRACE_MS/500ms，0=关闭） */
  sendGraceMs?: number
  /** 轮询对账的最小槽龄（测试注入；缺省 QQ_PERM_RECONCILE_MIN_AGE_MS/20s） */
  reconcileMinAgeMs?: number
  /** 卡片+文字双失败后的退避重试间隔序列（测试注入；缺省 15s/60s/180s，空数组=不重试） */
  promptRetryMs?: number[]
  /** 跨重启恢复读盘入口（测试注入；缺省读 legacy 全局 pending-permissions.json） */
  loadPending?: () => Record<string, PersistedPermission>
  /** 多角色：落盘文件（缺省 legacy 全局 pending-permissions.json） */
  persistFile?: string
  /** DEF-qqbot-20261112-1：按用户查会话项目目录——裁决/超时拒答 reply 的
   *  x-opencode-directory（引擎待审按 location 实例分仓；bridge 注入 sessions 映射） */
  directoryOf?: (userId: string, sessionId?: string) => string | undefined
}

export interface PermissionGate {
  hasPending: (userId: string) => boolean
  getPending: (userId: string) => PendingPermission | undefined
  waitForDecision: (
    ctx: MessageContext,
    request: PermissionRequest,
    mainSessionId: string,
  ) => Promise<PermissionDecision>
  resolve: (userId: string, decision: PermissionDecision) => void
  restore: () => void
  // L 项（2026-10-30）：常驻监听器发现的外部审批（如桌面端回合发起）——注册
  // "无活 waiter"槽（restored 语义：裁决走直连 reply），推卡片/文字菜单
  pushExternal: (userId: string, ctx: MessageContext, request: PermissionRequest, mainSessionId: string, origin?: PermOrigin) => void
  /** 联动清槽（2026-11-09）：SSE permission.replied={sessionID,requestID,reply} 到达时，
   *  若该 requestID 在挂起槽中（无论来源 bot/external），清槽 + QQ 回执「源头已处理」，
   *  并唤醒队列。返回 true=确有槽被清。无匹配槽返回 false（正常：QQ 已先裁决）。 */
  clearIfResolved: (sessionID: string | undefined, requestID: string, reply: unknown) => boolean
  /** 请求近期已被解决（清槽/裁决/TTL）——发卡全链取消判据，防在飞死卡。 */
  wasResolvedRecently: (requestID: string) => boolean
  /** 轮询对账（2026-12-20）：某会话在引擎侧的待审列表已取到时调用。本地仍在等的请求（展示槽、或在等的
   *  机器人回合 waiter）已不在列表 = 已在别处处理，或 replied 事件没送到——放开 waiter 并清槽。
   *  防误杀：连续两次取到都没有它、且已存在超过最小年龄才动手（避开 asked 刚建、列表还没跟上的竞态）。
   *  返回放开的 waiter 数。 */
  reconcile: (sessionId: string, pendingIds: ReadonlySet<string>, now?: number) => number
  /** 该请求的机器人回合 waiter 是门面自行放开的（源头已解决 / 轮询对账），不是用户在 QQ 裁决：
   *  promptAndWait 随后的 reply 404 属预期，桥接层据此不按「他端抢先处理」告警。 */
  wasReleasedByGate: (requestID: string) => boolean
  /** 用户级清槽（2026-12-19 /stop 任务级终止闭环）：被停回合的引擎侧权限已随 abort
   *  终结，无需 reply；本地槽不清会吞该用户后续消息（审核弹窗残留）。同时记
   *  resolvedRecently 防同请求卡片复推。返回 true=确有槽被清。 */
  clearUserSlot: (userId: string) => boolean
  /** 用户在审批挂起期间发来普通消息时调用：已投递过提示则只回状态（不重复堆卡）；
   *  未投递过（此前双失败）则带取消检查补发；近期已解决/无槽返回对应状态，调用方据此放行消息。 */
  reprompt: (userId: string, ctx: MessageContext) => Promise<"sent" | "already-delivered" | "resolved" | "none">
}

// 审批域门面：挂起槽 + 等待/裁决 + 跨重启恢复。所有状态与文件读写收在本域。
export function createPermissionGate(deps: PermissionGateDeps): PermissionGate {
  // 多角色（2026-11-17）：审批态落盘文件可按角色注入；缺省 legacy 全局路径
  const PERSIST_FILE = deps.persistFile ?? PENDING_PERM_FILE
  const SEND_GRACE_MS = deps.sendGraceMs ?? resolvePermSendGraceMs(process.env.QQ_PERM_SEND_GRACE_MS)
  // 轮询对账的动手门槛（2026-12-20）：连续两次列表里没有 + 已存在超过最小年龄（deps/env 可调，测试用小值）
  const RECONCILE_MISSES = 2
  const RECONCILE_MIN_AGE_MS =
    deps.reconcileMinAgeMs ??
    (() => {
      const n = Number(process.env.QQ_PERM_RECONCILE_MIN_AGE_MS ?? "20000")
      return Number.isFinite(n) && n >= 0 ? n : 20_000
    })()
  const reconcileMisses = new Map<string, number>()
  // 在等裁决的机器人回合 waiter 登记（按 request id）。waiter 的生死只认这里，不认展示槽：
  // 槽会被联动清槽清掉、会被同一用户的下一条审批顶掉（单一挂起槽）；以前 waiter 跟着槽一起丢，
  // promptAndWait 从此永远卡在等裁决上，回合的回复发不出去、台账不结清
  //（2026-12-20 16:13 回合实证：卡 41 分钟，靠僵尸收割才兜底）。
  interface LiveWaiter {
    userId: string
    request: PermissionRequest
    createdAt: number
    resolve: (decision: PermissionDecision) => void
    clearTimers: () => void
  }
  const liveWaiters = new Map<string, LiveWaiter>()
  /** 门面自行放开（非用户裁决）的 waiter 记名：桥接层据此把紧随其后的 reply 404 当预期，不按冲突告警。 */
  const GATE_RELEASED_TTL_MS = 5 * 60_000
  const gateReleased = new Map<string, number>()
  function markGateReleased(requestID: string): void {
    gateReleased.set(requestID, Date.now() + GATE_RELEASED_TTL_MS)
    if (gateReleased.size > 500) gateReleased.delete(gateReleased.keys().next().value as string)
  }
  function wasReleasedByGate(requestID: string): boolean {
    const exp = gateReleased.get(requestID)
    if (exp === undefined) return false
    if (exp <= Date.now()) {
      gateReleased.delete(requestID)
      return false
    }
    return true
  }
  /** waiter 终态统一出口（用户裁决 / 源头已解决 / 轮询对账 / TTL）：幂等，同一 waiter 只放一次。 */
  function settleWaiter(requestID: string, decision: PermissionDecision): boolean {
    const w = liveWaiters.get(requestID)
    if (!w) return false
    liveWaiters.delete(requestID)
    w.clearTimers()
    w.resolve(decision)
    return true
  }
  /** 放开在等的机器人回合 waiter 并记名（不是用户裁决：随后的 reply 404 属预期）。 */
  function releaseWaiter(requestID: string, decision: PermissionDecision): boolean {
    if (!settleWaiter(requestID, decision)) return false
    markResolvedRecently(requestID)
    markGateReleased(requestID)
    console.log(`[perm] 已放开在等裁决的机器人回合 request=${requestID} 代答=${decision}`)
    return true
  }
  /** 槽若还在展示该请求则清掉并唤醒队列；已被别的请求顶掉时为 no-op。 */
  function dropSlotIfShowing(userId: string, requestID: string): void {
    const cur = pendingPermissions.get(userId)
    if (cur?.request.id !== requestID) return
    clearTimers(cur)
    pendingPermissions.delete(userId)
    savePendingPermMap(pendingPermissions, PERSIST_FILE)
    deps.onDecision?.(userId)
  }
  const { client, sendReply, safeDeliver } = deps
  const pendingPermissions = new Map<string, PendingPermission>()
  // 发卡取消语义（2026-11-28 死卡竞态修复）：请求被清槽/裁决/TTL 后短 TTL 记名——
  // clearIfResolved 只能清槽，不能撤回已在飞的 sendApprovalPrompt；发卡全链据此放弃。
  const RESOLVED_RECENT_TTL_MS = 5 * 60_000
  /** 清槽时提示未投递 → 「自动关闭」回执挂起；卡若随后迟到投递成功（死卡）由发卡路径补发。 */
  type StashedNotice = { text: string; ctx: MessageContext; messageId?: string }
  const resolvedRecently = new Map<string, { exp: number; notice?: StashedNotice }>()
  function markResolvedRecently(requestID: string): void {
    const prev = resolvedRecently.get(requestID)
    resolvedRecently.set(requestID, {
      exp: Date.now() + RESOLVED_RECENT_TTL_MS,
      ...(prev?.notice ? { notice: prev.notice } : {}),
    })
    if (resolvedRecently.size > 500) {
      const now = Date.now()
      for (const [id, e] of resolvedRecently) if (e.exp <= now) resolvedRecently.delete(id)
      while (resolvedRecently.size > 500) {
        const first = resolvedRecently.keys().next().value
        if (first === undefined) break
        resolvedRecently.delete(first)
      }
    }
  }
  function wasResolvedRecently(requestID: string): boolean {
    const e = resolvedRecently.get(requestID)
    if (e === undefined) return false
    if (e.exp <= Date.now()) {
      resolvedRecently.delete(requestID)
      return false
    }
    return true
  }
  /** 桌面端先审/对账清槽的提示收尾：有明确卡片消息 id 时先尝试撤回——撤回成功不补发任何消息；
   *  不可撤回或撤回失败（群聊、超 2 分钟、接口报错）才补发「🔄 审批 xxx … QQ 审批自动关闭」。 */
  async function finishResolvedPrompt(ctx: MessageContext, messageId: string | undefined, receipt: string): Promise<void> {
    if (messageId && deps.recallPrompt) {
      try {
        if (await deps.recallPrompt(ctx, messageId)) {
          console.log(`[perm] 审批提示已撤回，不补发自动关闭回执 msg=${messageId.slice(0, 12)}…`)
          return
        }
      } catch {
        /* 撤回异常按失败处理，落到补发回执 */
      }
    }
    await safeDeliver(ctx, receipt).catch(() => {})
  }
  /** 提示（卡片/文字菜单）实际投递后置标；若清槽回执因「无卡可关」被挂起且卡已迟到投递，先尝试撤回、失败再补发回执。 */
  function markPromptDelivered(userId: string, requestID: string, messageId?: string): void {
    const cur = pendingPermissions.get(userId)
    if (cur?.request.id === requestID) {
      cur.promptDelivered = true
      if (messageId) cur.promptMessageId = messageId
    }
    const e = resolvedRecently.get(requestID)
    if (!e?.notice) return
    const n = e.notice
    e.notice = undefined
    void finishResolvedPrompt(n.ctx, messageId ?? n.messageId, n.text)
  }
  /** 发送窗：给 replied/resolve 一个取消在飞发卡的窗口；仅 SEND_GRACE_MS>0 才等待，0 保持原同步路径。 */
  async function waitSendGrace(): Promise<void> {
    if (SEND_GRACE_MS <= 0) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, SEND_GRACE_MS)
      timer.unref?.()
    })
  }
  // DEF-qqbot-20261112-5（2026-11-12 ZERO4 实测卡风暴实证）：同一回合并联发起多个
  // ask（异 request id）时，单挂槽跨请求覆写 + 双推送路径竞态会让先到的请求被重复
  // 推卡（A 卡×2/B 卡×1 实证）。已推卡请求 id 环：同步认领（check+mark 原子，闭掉
  // 双路径并发 race），推过的请求绝不再推。进程内有效——跨重启 restore 的重推送是
  // 有意重通知（新进程集合自然为空），不受影响。
  const pushedCardIds = new Set<string>()
  function claimCardPush(requestId: string): boolean {
    if (pushedCardIds.has(requestId)) return false
    if (pushedCardIds.size >= 500) pushedCardIds.delete(pushedCardIds.values().next().value as string)
    pushedCardIds.add(requestId)
    return true
  }

  function hasPending(userId: string): boolean {
    return pendingPermissions.has(userId)
  }

  function getPending(userId: string): PendingPermission | undefined {
    return pendingPermissions.get(userId)
  }

  // design §3.6 权限保险网：10min 无裁决告警。只报一次（计时器随建槽设置、
  // 随裁决/TTL/清槽取消）；到点时槽位仍属于同一请求才发，防误报旧请求。
  function startNudgeTimer(userId: string, requestId: string, ctx: MessageContext): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      if (pendingPermissions.get(userId)?.request.id !== requestId) return
      console.log(`[perm] 10min 无裁决告警 user=${userId.slice(0, 8)}… request=${requestId}`)
      void safeDeliver(
        ctx,
        "⏳ 一条审批已等待 10 分钟未裁决，30 分钟到期将自动拒绝。如需继续请尽快裁决（允许/总是/拒绝）。",
      ).catch(() => {})
    }, deps.nudgeMs ?? PERM_NUDGE_MS)
    t.unref?.()
    return t
  }

  function clearTimers(entry: PendingPermission): void {
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.alertTimer) clearTimeout(entry.alertTimer)
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
  }

  /** 统一的审批提示投递：卡片优先，失败降级文字菜单；双通道都没送到时按退避重试。
   *  重试计时器挂在槽上，裁决/清槽/顶槽/TTL 经 clearTimers 一并取消，绝不发迟到死卡。 */
  async function deliverPrompt(entry: PendingPermission, userId: string, waitGrace: boolean): Promise<void> {
    const { request, mainSessionId, ctx, origin } = entry
    const isCancelled = () =>
      wasResolvedRecently(request.id) || pendingPermissions.get(userId)?.request.id !== request.id
    if (isCancelled()) {
      console.log(`[perm] 发卡前复查：槽已清，放弃发卡 request=${request.id}`)
      return
    }
    if (waitGrace && SEND_GRACE_MS > 0) {
      await waitSendGrace()
      if (isCancelled()) {
        console.log(`[perm] 发送窗内请求已解决，放弃发卡 request=${request.id}`)
        return
      }
    }
    let sentCardId: string | undefined
    const sentByCard = deps.sendApprovalPrompt
      ? await deps.sendApprovalPrompt(ctx, request, mainSessionId, origin, isCancelled, (id) => {
          sentCardId = id
        }).catch(() => false)
      : false
    if (sentByCard) {
      if (sentCardId && pendingPermissions.get(userId)?.request.id === request.id) {
        entry.promptMessageId = sentCardId
        savePendingPermMap(pendingPermissions, PERSIST_FILE)
      }
      markPromptDelivered(userId, request.id, sentCardId)
    }
    if (isCancelled()) {
      console.log(`[perm] 发卡途中槽被清：卡片将迟到（死卡，平台无撤回），request=${request.id}`)
      return
    }
    if (sentByCard) return
    try {
      await sendReply(ctx, formatPermissionPrompt(request, mainSessionId, origin))
      markPromptDelivered(userId, request.id)
      return
    } catch (error) {
      console.error("[bridge] 发送审批请求失败:", error)
    }
    if (isCancelled()) return
    const retryPlan = deps.promptRetryMs ?? [15_000, 60_000, 180_000]
    const attempt = entry.promptAttempts ?? 0
    entry.promptAttempts = attempt + 1
    if (attempt >= retryPlan.length) {
      console.error(`[perm] 审批提示双通道重试 ${retryPlan.length} 次仍失败，停止重试 request=${request.id}`)
      return
    }
    const delay = retryPlan[attempt]
    console.warn(`[perm] 审批提示双通道投递失败，${delay}ms 后重试（第 ${attempt + 1}/${retryPlan.length} 次）request=${request.id}`)
    const retryTimer = setTimeout(() => {
      if (isCancelled()) return
      void deliverPrompt(entry, userId, false)
    }, delay)
    retryTimer.unref?.()
    entry.retryTimer = retryTimer
  }

  async function reprompt(
    userId: string,
    ctx: MessageContext,
  ): Promise<"sent" | "already-delivered" | "resolved" | "none"> {
    const entry = pendingPermissions.get(userId)
    if (!entry) return "none"
    if (wasResolvedRecently(entry.request.id)) return "resolved"
    if (entry.promptDelivered) return "already-delivered"
    await deliverPrompt({ ...entry, ctx }, userId, false)
    return "sent"
  }

  // promptAndWait 的 onPermission 回调：推 QQ 审批菜单，挂起等待用户回复。
  // resolve 的四条路径：用户回复 / 30 分钟 TTL 自动拒绝 / 源头已处理（联动清槽按源头裁决代答）/
  // 轮询对账（引擎侧已无此请求）。后三条都经 settleWaiter，waiter 不会无人放开。
  function waitForDecision(
    ctx: MessageContext,
    request: PermissionRequest,
    mainSessionId: string,
  ): Promise<PermissionDecision> {
    return new Promise<PermissionDecision>((resolve) => {
      const userId = ctx.userId
      let timer: ReturnType<typeof setTimeout> | null = null
      let alertTimer: ReturnType<typeof setTimeout> | null = null
      // waiter 进登记：此后无论展示槽被清掉还是被顶掉，放开路径（用户裁决/源头已解决/轮询对账/TTL）都找得到它。
      const chained = liveWaiters.get(request.id) // 同请求已有在等的 waiter（罕见）：一并放开，不丢
      liveWaiters.set(request.id, {
        userId,
        request,
        createdAt: Date.now(),
        resolve: (decision) => {
          resolve(decision)
          chained?.resolve(decision)
        },
        clearTimers: () => {
          if (timer) clearTimeout(timer)
          if (alertTimer) clearTimeout(alertTimer)
        },
      })
      const settle = (decision: PermissionDecision) => settleWaiter(request.id, decision)
      // TTL 到点只认登记（不认槽——槽可能已被别的审批顶掉）；槽若还展示本请求则一并清掉
      const armTimers = (): void => {
        if (timer) clearTimeout(timer)
        if (alertTimer) clearTimeout(alertTimer)
        alertTimer = startNudgeTimer(userId, request.id, ctx)
        timer = setTimeout(() => {
          if (!liveWaiters.has(request.id)) return
          markResolvedRecently(request.id)
          dropSlotIfShowing(userId, request.id)
          settleWaiter(request.id, "reject")
          // 2026-11-04 修复（DEF-qqbot-20261104-3）：超时回执改走 safeDeliver——
          // 原裸 sendReply 投递失败被 .catch 静默吞掉，用户收不到任何超时通知。
          void safeDeliver(ctx, "审批超时（30 分钟），已自动拒绝该权限请求").catch(() => {})
        }, PERM_PROMPT_TTL_MS)
        timer.unref?.() // 不阻塞进程退出（测试链收尾；生产为长驻进程无影响）
      }
      // DEF-qqbot-20261112-3（2026-11-12 ZERO3 实测双卡实证）：SSE 即时推送路径
      // （flushPermPush→pushExternal）可能已为同一请求建槽推卡——promptAndWait 轮询
      // 路径随后发现同请求再进 waitForDecision 时，必须收养既有槽（换真 resolver、
      // 刷 TTL、清 restored），绝不再推第二张卡。修复前轮询失明掩盖了该竞态。
      const existing = pendingPermissions.get(userId)
      if (existing && existing.request.id === request.id) {
        clearTimers(existing)
        armTimers()
        const adopted: PendingPermission = {
          ...existing,
          resolve: settle,
          mainSessionId,
          ctx,
          createdAt: Date.now(),
          restored: false, // 收养后裁决走 entry.resolve（真 waiter），非直连 reply
          directory: existing.directory ?? deps.directoryOf?.(userId, request.sessionID),
          origin: "bot",
          timer,
          alertTimer,
        }
        pendingPermissions.set(userId, adopted)
        savePendingPermMap(pendingPermissions, PERSIST_FILE)
        console.log(`[perm] 同请求收养既有审批槽（不重复推卡）user=${userId.slice(0, 8)}… request=${request.id}`)
        return
      }
      const createdAt = Date.now()
      // DEF-qqbot-20261110-3（P2，2026-11-10 实战实证）：覆写单一槽前必须先清旧槽
      // 计时器——SSE pushExternal 先建的 external 槽被本 waiter 覆写后，其 TTL/告警
      // 计时器仍按同 request.id 挂表，30min 到点会误删新 waiter 槽、把正在等的
      // 回合自动拒绝（旧 restored 槽 resolve 为 noop，无需代答）。
      // 旧槽若是在等裁决的另一回合 waiter（同一用户两条 lane 同时要审批）：只顶展示槽，
      // 它的 waiter 仍在登记里，由 TTL / 联动清槽 / 轮询对账放开，不随槽丢失。
      const stale = pendingPermissions.get(userId)
      if (stale) clearTimers(stale)
      armTimers()
      const entry: PendingPermission = {
        request,
        mainSessionId,
        resolve: settle,
        timer,
        alertTimer,
        ctx,
        createdAt,
        origin: "bot", // 机器人自己回合的权限（bridge onPermission 直答路径）
        directory: deps.directoryOf?.(userId, request.sessionID),
      }
      pendingPermissions.set(userId, entry)
      savePendingPermMap(pendingPermissions, PERSIST_FILE) // O2：落盘，重启不丢
      // DEF-5：同步认领制——已推过的请求（并发异请求覆写场景被其他路径推过）不再重复推卡。
      if (claimCardPush(request.id)) {
        void deliverPrompt(entry, userId, true)
      }
    })
  }

  function resolve(userId: string, decision: PermissionDecision): void {
    const entry = pendingPermissions.get(userId)
    if (!entry) return
    markResolvedRecently(entry.request.id)
    clearTimers(entry)
    pendingPermissions.delete(userId)
    savePendingPermMap(pendingPermissions, PERSIST_FILE)
    deps.onDecision?.(userId) // 裁决即唤醒队列（drainQueue 的 pendingPerm 守卫此刻已放行）
    if (entry.restored) {
      // O2（P2-4a）：跨重启——原 waiter 已随进程消失，直连 POST reply 争取
      // 原位生效；会话已不在等待则明确回执"重新发起"，绝不灌会话当普通消息
      void (async () => {
        const label = decision === "always" ? "总是允许" : decision === "once" ? "允许" : "拒绝"
        try {
          await client.permission.reply({
            path: { sessionID: entry.request.sessionID, requestID: entry.request.id },
            body: { decision },
            directory: entry.directory,
          })
          // DEF-qqbot-20261110-7：只有真跨重启恢复的条目才补回执。实时推送
          // （pushExternal）的审批在 QQ 点击后卡片/菜单本身已有选择回显，
          // 再发"已跨重启完成"既是误报也会重复刷屏。
          if (entry.resumedFromDisk) {
            await safeDeliver(entry.ctx, `✅ 审批已跨重启完成（${label}），原会话已继续`)
          } else {
            console.log(
              `[perm] 实时审批已裁决 user=${userId.slice(0, 8)}… request=${entry.request.id} decision=${decision}`,
            )
          }
        } catch (error) {
          // 2026-11-05 用户拍板：失败按类型区分文案——过期副本（点的是旧卡片）明确说
          // "重新发起"，服务异常才说"稍后重试"，不再一句"可能已失效"糊在一起。
          if (classifyApprovalReplyError(error) === "expired") {
            await safeDeliver(
              entry.ctx,
              "⚠️ 审批等待超时：服务端已自动拒绝。请重新发起原操作，新审批会正常生效",
            )
          } else {
            await safeDeliver(
              entry.ctx,
              `⚠️ 审批转发失败（${error instanceof Error ? error.message : String(error)}），请稍后重试；若仍未生效请重新发起原操作`,
            )
          }
        }
      })()
      return
    }
    entry.resolve(decision)
  }

  // O2（P2-4a）：恢复重启前挂起的审批（30min TTL 内有效）；恢复条目超时则
  // 直连 reject 解阻塞会话（原 waiter 已不存在，无人代答）
  function restore(): void {
    const saved = (deps.loadPending ?? loadPendingPermMap)()
    for (const [uid, e] of Object.entries(saved)) {
      const left = PERM_PROMPT_TTL_MS - (Date.now() - e.createdAt)
      if (left <= 0) continue
      // 保险网告警按 createdAt 对齐：恢复时若 10min 点已过则不再补报
      const nudgeLeft = PERM_NUDGE_MS - (Date.now() - e.createdAt)
      const alertTimer = nudgeLeft > 0 ? startNudgeTimer(uid, e.request.id, e.ctx) : null
      const directory = e.directory ?? deps.directoryOf?.(uid, e.request.sessionID)
      const timer = setTimeout(() => {
        if (pendingPermissions.get(uid)?.request.id === e.request.id) {
          markResolvedRecently(e.request.id)
          pendingPermissions.delete(uid)
          savePendingPermMap(pendingPermissions, PERSIST_FILE)
          void client.permission
            .reply({
              path: { sessionID: e.request.sessionID, requestID: e.request.id },
              body: { decision: "reject" },
              directory,
            })
            .catch(() => {})
          void safeDeliver(e.ctx, "审批超时（30 分钟），已自动拒绝该权限请求").catch(() => {})
          deps.onDecision?.(uid) // 恢复槽 TTL 拒绝也要唤醒队列
        }
      }, left)
      timer.unref?.()
      const entry: PendingPermission = {
        request: e.request,
        mainSessionId: e.mainSessionId,
        resolve: () => {},
        timer,
        alertTimer,
        ctx: e.ctx,
        createdAt: e.createdAt,
        restored: true,
        resumedFromDisk: true, // DEF-qqbot-20261110-7：真跨重启条目，裁决后补回执
        ...(e.origin ? { origin: e.origin } : {}),
        directory,
        ...(e.promptMessageId ? { promptMessageId: e.promptMessageId } : {}),
      }
      pendingPermissions.set(uid, entry)
      savePendingPermMap(pendingPermissions, PERSIST_FILE)
      console.log(`[perm] 恢复重启前挂起的审批 ${uid.slice(0, 8)}… request=${e.request.id}`)
      // 恢复即重推审批卡片（重启后用户必须能重新看到可点按钮）；不再等发送窗。
      void deliverPrompt(entry, uid, false)
    }
  }

  // L 项（2026-10-30）：常驻交互监听器发现外部审批时的注册入口。与 restore() 同款
  // "无活 waiter"槽：用户在 QQ 裁决后 resolve() 走直连 POST reply（restored 路径），
  // 并回执"已从 QQ 批准"。同 request.id 已在挂起则去重。
  function pushExternalImpl(
    userId: string,
    ctx: MessageContext,
    request: PermissionRequest,
    mainSessionId: string,
    origin: PermOrigin = "external",
  ): void {
    if (pendingPermissions.get(userId)?.request.id === request.id) return
    // 单一挂起槽：新审批取代旧槽——但在等裁决的机器人回合槽不能顶：顶掉等于丢掉它的 resolve 与
    // TTL 计时器，promptAndWait 从此永远卡在等裁决上，回合的回复发不出去（2026-12-20 16:13 回合实证）。
    // 等它被裁决/对账放开后，轮询兜底会再推这条外部审批。
    const prev = pendingPermissions.get(userId)
    if (prev && !prev.restored) {
      console.log(`[perm] 外部审批不顶替在等裁决的机器人回合槽 user=${userId.slice(0, 8)}… request=${request.id}`)
      return
    }
    if (prev) clearTimers(prev)

    const alertTimer = startNudgeTimer(userId, request.id, ctx)
    const directory = deps.directoryOf?.(userId, request.sessionID)
    const timer = setTimeout(() => {
      if (pendingPermissions.get(userId)?.request.id !== request.id) return
      markResolvedRecently(request.id)
      pendingPermissions.delete(userId)
      savePendingPermMap(pendingPermissions, PERSIST_FILE)
      deps.onDecision?.(userId) // 外部审批 TTL 拒绝也要唤醒队列
      void client.permission
        .reply({ path: { sessionID: request.sessionID, requestID: request.id }, body: { decision: "reject" }, directory })
        .catch(() => {})
      void safeDeliver(ctx, "审批超时（30 分钟），已自动拒绝该权限请求").catch(() => {})
    }, PERM_PROMPT_TTL_MS)
    timer.unref?.()

    const entry: PendingPermission = {
      request,
      mainSessionId,
      resolve: () => {},
      timer,
      alertTimer,
      ctx,
      createdAt: Date.now(),
      restored: true,
      origin, // DEF-qqbot-20261110-4：来源按回合归属传入（bot=QQ 回合 / external=桌面回合），不再一律桌面
      directory,
    }
    pendingPermissions.set(userId, entry)
    savePendingPermMap(pendingPermissions, PERSIST_FILE)
    console.log(`[perm] 外部审批已推送 user=${userId.slice(0, 8)}… request=${request.id} action=${request.action} origin=${origin}`)
    // DEF-5：同步认领制，防并发异请求覆写场景下本请求已被他路推过而重复推卡。
    if (claimCardPush(request.id)) {
      void deliverPrompt(entry, userId, true)
    }
  }

  // 联动清槽（2026-11-09）：SSE permission.replied={sessionID,requestID,reply} 到达时，
  // 若该 requestID 在挂起槽中（无论来源 bot/external），清槽 + QQ 回执「源头已处理」，
  // 并唤醒队列。返回 true=确有槽被清；无匹配槽返回 false（正常：QQ 已先裁决 兜底 TTL 已走）。
  /** 源头的裁决 → 本地 waiter 的代答值（随后 promptAndWait 的 reply 会因请求已不在而 404，桥接层按门面放行处理，不告警）。 */
  function decisionOfReply(reply: unknown): PermissionDecision {
    return reply === "always" ? "always" : reply === "allow" || reply === "once" ? "once" : "reject"
  }

  /** 清展示槽的统一出口（联动清槽 / 轮询对账共用）：只管槽与回执；waiter 不在这里放开（waiter 只认登记）。 */
  function releaseSlot(uid: string, e: PendingPermission, reply: unknown, why: string): void {
    markResolvedRecently(e.request.id)
    clearTimers(e)
    pendingPermissions.delete(uid)
    savePendingPermMap(pendingPermissions, PERSIST_FILE)
    deps.onDecision?.(uid) // 槽清空即唤醒该用户队列（与裁决/TTL 同口径）
    const label =
      reply === "allow" || reply === "once"
        ? "允许（本次）"
        : reply === "always"
          ? "总是允许"
          : reply === "reject"
            ? "拒绝"
            : undefined
    const receipt = label
      ? `🔄 审批 ${e.request.id.slice(-8)} 已由${e.origin === "bot" ? "机器人回合侧" : "桌面端"}处理（${label}），QQ 审批自动关闭`
      : `🔄 审批 ${e.request.id.slice(-8)} 已在别处处理，QQ 审批自动关闭`
    console.log(`[perm] 联动清槽（${why}）：uid=${uid.slice(0, 8)}… request=${e.request.id} reply=${String(reply)}`)
    // 2026-11-28：「自动关闭」回执只在提示实际投递后发出——无卡可关时发回执属误报（owner 实证）。
    // 提示未投递则挂起：卡若随后迟到投递成功（死卡）由 markPromptDelivered 补发；始终未投递则静默。
    // resumedFromDisk 保持保守旧行为（重启前可能确有旧卡）。
    if (e.promptDelivered || e.resumedFromDisk) {
      void finishResolvedPrompt(e.ctx, e.promptMessageId, receipt)
    } else {
      const r = resolvedRecently.get(e.request.id)
      if (r) r.notice = { text: receipt, ctx: e.ctx, ...(e.promptMessageId ? { messageId: e.promptMessageId } : {}) }
      console.log(`[perm] 提示未投递（无卡可关），自动关闭回执挂起 request=${e.request.id}`)
    }
  }

  function clearIfResolved(sessionID: string | undefined, requestID: string, reply: unknown): boolean {
    let hit = false
    // ① 在等的机器人回合 waiter（不论它的展示槽还在不在）→ 按源头裁决代答放开。
    //    以前只清槽不放开：waiter 的 resolve 与 TTL 计时器随槽一起丢，promptAndWait 永远卡住
    //   （2026-12-20 16:13 回合实证：桌面端允许后回合早已结束，回复 41 分钟发不出去）。
    const w = liveWaiters.get(requestID)
    if (w && !(sessionID && w.request.sessionID && sessionID !== w.request.sessionID)) {
      hit = releaseWaiter(requestID, decisionOfReply(reply)) || hit
    }
    // ② 展示槽（waiter 槽 / 外部槽）→ 清槽 + 回执
    for (const [uid, entry] of [...pendingPermissions]) {
      if (entry.request.id !== requestID) continue
      if (sessionID && entry.request.sessionID && sessionID !== entry.request.sessionID) continue
      releaseSlot(uid, entry, reply, "源头已解决")
      hit = true
    }
    return hit
  }

  /** 轮询对账：引擎侧已无此请求（连续两次取到都没有、且已过最小年龄）→ 放开 waiter、清槽。
   *  代答取「拒绝」：对账只见「请求不在了」、见不到源头的裁决；万一误判（请求其实还在），reply 会真被受理，
   *  按拒绝收尾与 30 分钟 TTL 自动拒绝同一口径（宁拒勿放）。 */
  function reconcile(sessionId: string, pendingIds: ReadonlySet<string>, now: number = Date.now()): number {
    let released = 0
    // 该会话本地仍在等的请求 = 展示槽 ∪ 在等的 waiter（槽被顶掉时只剩 waiter）
    const local = new Map<string, { userId: string; createdAt: number }>()
    for (const [uid, entry] of pendingPermissions) {
      if (entry.request.sessionID === sessionId) local.set(entry.request.id, { userId: uid, createdAt: entry.createdAt })
    }
    for (const [id, w] of liveWaiters) {
      if (w.request.sessionID === sessionId && !local.has(id)) local.set(id, { userId: w.userId, createdAt: w.createdAt })
    }
    for (const [id, info] of local) {
      if (pendingIds.has(id)) {
        reconcileMisses.delete(id)
        continue
      }
      const misses = (reconcileMisses.get(id) ?? 0) + 1
      reconcileMisses.set(id, misses)
      if (misses < RECONCILE_MISSES || now - info.createdAt < RECONCILE_MIN_AGE_MS) continue
      reconcileMisses.delete(id)
      if (releaseWaiter(id, "reject")) released++
      const cur = pendingPermissions.get(info.userId)
      if (cur?.request.id === id) releaseSlot(info.userId, cur, undefined, "轮询对账，引擎侧已无此请求")
    }
    return released
  }

  /** 用户级清槽（/stop 任务级终止闭环）：被停回合的引擎侧权限已随 abort 终结，
   *  本地槽不清会吞该用户后续消息（审核弹窗残留）。清槽 + 记 resolvedRecently
   *  （防同请求卡片复推）+ 唤醒队列。返回 true=确有槽被清。 */
  function clearUserSlot(userId: string): boolean {
    // 该用户在等的 waiter 随 /stop 一并作废（不放开）：被停回合的处理链保持 /stop 后即悬挂的现状，
    // 不因 TTL/对账晚到的放行而续跑收尾。
    for (const [id, w] of [...liveWaiters]) {
      if (w.userId !== userId) continue
      liveWaiters.delete(id)
      w.clearTimers()
    }
    const entry = pendingPermissions.get(userId)
    if (!entry) return false
    clearTimers(entry)
    pendingPermissions.delete(userId)
    savePendingPermMap(pendingPermissions, PERSIST_FILE)
    markResolvedRecently(entry.request.id)
    deps.onDecision?.(userId)
    return true
  }

  return {
    hasPending,
    getPending,
    waitForDecision,
    resolve,
    restore,
    pushExternal: pushExternalImpl,
    clearIfResolved,
    reconcile,
    wasReleasedByGate,
    clearUserSlot,
    reprompt,
    wasResolvedRecently,
  }
}

// 解析用户的审批回复：/allow /always /deny 命令式，或「独立短裁决」（去句末标点后的完整词精确命中）。
// 安全方向性：长句、问句、解释里出现「允许/同意/别/ok/no」一律返回 null，交还正常消息流程——
// 2026-12-20 审查实证：旧的子串正则会把「能不能先解释一下再允许？」误判 once 放行，
// 把「特别/别名/识别/no problem」误判 reject 拒绝，且原消息被吞。
const TEXT_DECISIONS: Readonly<Record<string, PermissionDecision>> = {
  allow: "once",
  approve: "once",
  yes: "once",
  ok: "once",
  okay: "once",
  y: "once",
  允许: "once",
  同意: "once",
  批准: "once",
  许可: "once",
  允许一次: "once",
  允许本次: "once",
  同意本次: "once",
  always: "always",
  总是: "always",
  总是允许: "always",
  永久: "always",
  永久允许: "always",
  deny: "reject",
  reject: "reject",
  no: "reject",
  nope: "reject",
  nah: "reject",
  拒绝: "reject",
  否决: "reject",
  驳回: "reject",
  不准: "reject",
  不给: "reject",
  否: "reject",
  不: "reject",
  别: "reject",
  不要: "reject",
  不行: "reject",
  不可以: "reject",
  不允许: "reject",
  不同意: "reject",
  不批准: "reject",
  不许可: "reject",
  不ok: "reject",
  不okay: "reject",
  不太行: "reject",
  不太ok: "reject",
  不太可以: "reject",
  不怎么行: "reject",
  不怎么ok: "reject",
  不怎么可以: "reject",
  总是不允许: "reject",
  总是不: "reject",
}

export function parsePermissionDecision(content: string): PermissionDecision | null {
  const raw = content.trim().toLowerCase()
  if (!raw) return null
  const cmd = /^\/(allow|always|deny|reject|ok|yes|no)$/.exec(raw)
  if (cmd) return TEXT_DECISIONS[cmd[1]] ?? null
  const t = raw.replace(/[。．.!！?？,，、;；:：~～]+$/u, "")
  return TEXT_DECISIONS[t] ?? null
}

export function formatPermissionPrompt(
  request: PermissionRequest,
  mainSessionId?: string,
  origin?: PermOrigin,
): string {
  const lines = ["🔐 需要权限审批", `动作：${request.action || "(未知)"}`]
  if (origin === "external") {
    // 2026-11-09 联动修复：桌面端发起的回合经事件流镜像到 QQ——标注来源，
    // 用户一眼知道这卡是桌面 AI 的活；QQ 与桌面审批等效（先到先解）。
    lines.push("来源：桌面端回合（bot 镜像推送；QQ 与桌面放行等效）")
  }
  // 债务D1：子会话（subagent）发起的审批要标注来源，用户知道批的是谁
  if (mainSessionId && request.sessionID && request.sessionID !== mainSessionId) {
    lines.push(`来源：子会话 ${request.sessionID}（subagent 发起）`)
  }
  const resources = (request.resources ?? []).slice(0, 5)
  if (resources.length > 0) {
    lines.push("资源：")
    for (const r of resources) lines.push(`  ${truncate(r, 300)}`)
  }
  // W 项（2026-11-22 宿主侧学习）：官方文档 permissions 页——always 保存工具提案的
  // pattern（shell=命令前缀等）。卡片上明示「总是允许」将保存什么，owner 点之前知道
  // 豁免范围（request.save 即引擎提案的保存规则，仅 always 决策时生效）。
  // ── 截断语义说明（owner 2026-12-01 裁定）──
  // truncate(s, max) 的契约 = 保留前 max 个正文字符；被截断时追加省略号「…」
  // 作为「已截断」标记。省略号是后加标记，不属于正文，不计入「截断 max 字符」
  // 的定义（core/util.ts truncate 全库同此语义：max=保留位数，省略号在预算外）。
  // 因此 truncate(s,120) 符合「截断 120 字符」定义，非缺陷。
  // 若日后要求「可见总长（含标记）≤120」，才需改 truncate(s,119)。
  if (request.save && request.save.length > 0) {
    const saves = request.save.slice(0, 3).map((s) => truncate(s, 120))
    lines.push(`总是允许将保存：${saves.join("；")}`)
  }
  if (request.message) lines.push(`说明：${truncate(request.message, 300)}`)
  lines.push("")
  lines.push("回复「允许」= 仅本次｜「总是」= 保存为项目级白名单（后续同类命令永久放行）｜「拒绝」= 驳回（含本会话其他待审）")
  lines.push("（30 分钟无响应自动拒绝，也可用 /allow /always /deny）")
  return lines.join("\n")
}
