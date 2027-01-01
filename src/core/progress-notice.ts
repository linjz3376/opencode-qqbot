// @input:  ./bg-notify（ProgressLane、turnScopeMessages），./message-order（chronologicalMessages、lastTriggerBoundaryIndex）
// @output: ProgressNoticeClock, createProgressNoticeClock, reanchorProgressClock, beginProgressTurn, sampleProgressWindow,
//          setProgressWaiting, tryBeginProgressNotice, finishProgressNotice, isProgressSampleDue, progressScopeFor, scopeHasIdle
// @pos:    core - 三车道过程通知的「每回合一钟」：同一会话同一时刻只有一个钟对象、原地更新，纯状态迁移零 IO
//
// 核心不变量（两轮独立盲审复盘后固化为代码约束）：
// 1. 每会话只有一个钟对象、原地更新；lastNoticeAt 只在用户真实收到消息（finish(sent=true)）后推进，单调不减。
//    因此「任意两条用户真实收到的过程消息间隔 ≥ 一个心跳周期」由 turnKey 迁移函数结构性保证（reanchor 不动任何节拍字段）。
// 2. 回合身份 turnKey 与车道锚 anchor 分开：同回合跨车道（前台↔后台同 promptId）走 reanchor 沿用零进展段与计数；
//    新回合（新 turnKey）走 beginProgressTurn 重置起点与回合内计数，但 lastNoticeAt 保留——新旧回合都不连发。
// 3. 发送互斥（inFlight）与尝试节流（lastAttemptAt）分离：发送失败不推进 lastNoticeAt（不白等 15 分钟），
//    但 tryBegin 要求距上次尝试满 retryMs（默认 60 秒一个采样间隔），避免网关故障时每 12 秒重试刷屏。

import { turnScopeMessages, type ProgressLane } from "./bg-notify.js"
import { chronologicalMessages, lastTriggerBoundaryIndex, type MessageLike } from "./message-order.js"

export interface ProgressNoticeClock {
  /** 回合身份：QQ 回合取 promptId（前台与后台同值故交接保钟），外部回合取 ext@since，并入取 steer@promptId。变化 = 新回合 */
  turnKey: string
  /** 当前属主车道锚标识（仅诊断用） */
  anchor: string
  /** 当前车道：决定卡片标题与完成去向文案 */
  lane: ProgressLane
  /** 回合代次：beginProgressTurn 自增；在飞投递的 finish 只有代次未变才写回计数（防跨回合污染） */
  gen: number
  /** 是否正处于 question 工具挂起（纳入 waiting，避免每轮 waiting 翻转） */
  questionWaiting: boolean
  /** 连续投递失败次数：退避 1m → 5m → 15m（瞬时抖动快恢复，持久故障/配额耗尽不空耗） */
  failStreak: number
  /** 回合真实起点（仅用于运行时间展示） */
  turnStartAt: number
  /** 用户上一条真实收到的过程消息完成投递时刻（只在 finish(sent=true) 更新，单调不减） */
  lastNoticeAt: number
  /** 上次发送尝试时刻（防失败重试风暴；成功时也会被 finish 推进语义约束） */
  lastAttemptAt: number
  /** 最近一次确认的窗口进展时刻（停滞提示「已约 N 分钟无新进展」起算） */
  lastProgressAt: number
  /** 当前零进展段起点：真进展、发过一次成功停滞提示、等待用户结束时刷新 */
  stallBaseAt: number
  /** 当前零进展段已成功送达的停滞提示次数（有进展即清零） */
  stallCount: number
  /** 上次成功送达简报时的累计工具调用数：下一条据此算「本段新增」 */
  prevToolCalls: number
  /** 上次采样到的窗口指纹（null = 从未采样；首样只建立基线，不计「有进展」） */
  lastFingerprint: string | null
  /** 上次窗口采样时刻（单调不减） */
  lastSampleAt: number
  /** 是否正在等待用户（审批/表单/提问） */
  waiting: boolean
  /** 是否有过程消息正在投递中（跨 tick 互斥） */
  inFlight: boolean
}

/**
 * 新建会话钟。turnStartAt = 回合真实起点（展示用）；clockStartAt = 建钟挂起时刻（节拍初值 lastNoticeAt / lastAttemptAt / stallBaseAt），
 * 调用方一律传当前时刻（或后台挂起时刻 startedAt），绝不传过去的 turnStartAt，保证新钟绝不因「起点在过去」立即补发。
 */
export function createProgressNoticeClock(
  turnKey: string,
  anchor: string,
  turnStartAt: number,
  clockStartAt: number,
  lane: ProgressLane,
): ProgressNoticeClock {
  return {
    turnKey,
    anchor,
    lane,
    gen: 0,
    questionWaiting: false,
    failStreak: 0,
    turnStartAt,
    lastNoticeAt: clockStartAt,
    lastAttemptAt: clockStartAt,
    lastProgressAt: clockStartAt,
    stallBaseAt: clockStartAt,
    stallCount: 0,
    prevToolCalls: 0,
    lastFingerprint: null,
    lastSampleAt: 0,
    waiting: false,
    inFlight: false,
  }
}

/** 同一回合的车道交接（同 turnKey，如前台转后台）：只原地改标识，节拍与回合内计数全部不动。 */
export function reanchorProgressClock(clock: ProgressNoticeClock, anchor: string, turnStartAt: number, lane: ProgressLane): void {
  clock.anchor = anchor
  clock.lane = lane
  clock.turnStartAt = Math.min(clock.turnStartAt, turnStartAt)
}

/**
 * 新回合开始（turnKey 变化，或续作新 promptId）：原地重置回合起点、零进展段、停滞计数、工具计数与指纹基线；
 * lastNoticeAt / lastAttemptAt 保留不动（跨回合也守「距上一条真实送达满一个心跳周期」，新旧回合交替不连发）。
 */
export function beginProgressTurn(
  clock: ProgressNoticeClock,
  turnKey: string,
  anchor: string,
  turnStartAt: number,
  stallStartAt: number,
  lane: ProgressLane,
): void {
  clock.turnKey = turnKey
  clock.anchor = anchor
  clock.lane = lane
  clock.gen += 1
  clock.questionWaiting = false
  clock.turnStartAt = turnStartAt
  clock.lastProgressAt = stallStartAt
  clock.stallBaseAt = stallStartAt
  clock.stallCount = 0
  clock.prevToolCalls = 0
  clock.lastFingerprint = null
  clock.lastSampleAt = 0
  clock.waiting = false
}

/** 采样门（零 IO）：统一调度车道每 sampleMs 最多拉取一次会话窗口。 */
export function isProgressSampleDue(clock: ProgressNoticeClock, nowMs: number, sampleMs: number): boolean {
  return nowMs - clock.lastSampleAt >= sampleMs
}

/** 一次窗口采样的指纹落钟：首样只建立基线（不把历史快照当「有进展」，也不清 stallCount）；此后变化才算进展。 */
export function sampleProgressWindow(clock: ProgressNoticeClock, fingerprint: string, nowMs: number): void {
  clock.lastSampleAt = nowMs
  if (clock.lastFingerprint === null) {
    clock.lastFingerprint = fingerprint
    return
  }
  if (fingerprint !== clock.lastFingerprint) {
    clock.lastFingerprint = fingerprint
    clock.lastProgressAt = nowMs
    clock.stallBaseAt = nowMs
    clock.stallCount = 0
  }
}

/** 等待用户状态迁移：离开等待的那一轮，把零进展段与「无新进展」起算点都重算到恢复时刻。 */
export function setProgressWaiting(clock: ProgressNoticeClock, waiting: boolean, nowMs: number): void {
  if (clock.waiting && !waiting) {
    clock.stallBaseAt = nowMs
    clock.lastProgressAt = nowMs
  }
  clock.waiting = waiting
}

/**
 * 同步原子占位（调用后下一行必须立即进 try/finally）：
 * 在飞、等待用户、距上一条真实送达不足 heartbeatMs、或距上次尝试不足 retryMs 时返回 false；
 * 通过即置 inFlight 并记 lastAttemptAt=nowMs（lastNoticeAt 不动，等真实送达再写）。
 */
export function tryBeginProgressNotice(clock: ProgressNoticeClock, nowMs: number, heartbeatMs: number, retryMs = 60_000): boolean {
  if (clock.inFlight || clock.waiting) return false
  if (nowMs - clock.lastNoticeAt < heartbeatMs) return false
  const backoffMs = clock.failStreak >= 3 ? heartbeatMs : clock.failStreak === 2 ? 5 * 60_000 : retryMs
  if (nowMs - clock.lastAttemptAt < backoffMs) return false
  clock.inFlight = true
  clock.lastAttemptAt = Math.max(clock.lastAttemptAt, nowMs)
  return true
}

/**
 * 发送结束落账：释放 inFlight；sent=true（用户真实收到，即便随后 aborted 翻真）一律把 lastNoticeAt 记为实际送达时刻守住 15m 间隔；
 * 未 aborted 且同代次才扣停滞额度/更新工具计数；未送达失败由 lastAttemptAt 退避（60s → 5m → 15m）。
 */
export function finishProgressNotice(
  clock: ProgressNoticeClock,
  kind: "heartbeat" | "stall",
  toolCalls: number,
  sent: boolean,
  nowMs: number,
  forGen?: number,
  aborted = false,
): void {
  clock.inFlight = false
  // 已真实送达（sent=true）的消息即便随后 shouldStop/aborted 翻真（回合结束、车道切换、代次变化），用户确实已经收到：
  // 必须推进 lastNoticeAt 守住「距上一条已收消息 ≥15m」。aborted 只豁免未送达消息的重试退避与回合内计数写回。
  if (sent) clock.lastNoticeAt = Math.max(clock.lastNoticeAt, nowMs)
  if (aborted) return
  const sameTurn = forGen === undefined || clock.gen === forGen
  if (!sent) {
    if (sameTurn) clock.failStreak += 1
    return
  }
  // 但回合内计数/停滞额度/零进展段只属原代次：跨代次的迟到 finish 绝不写回新回合
  if (!sameTurn) return
  clock.failStreak = 0
  clock.prevToolCalls = toolCalls
  if (kind === "stall") {
    clock.stallCount += 1
    clock.stallBaseAt = nowMs
  }
}

/**
 * 统一调度车道的回合窗口：有 promptId 走 turnScopeMessages（锚定 user 之后、下一 user 之前）；
 * 无 promptId（外部）取最后一个触发边界（user 或 synthetic）之后到末尾。
 */
export function progressScopeFor(msgs: readonly MessageLike[], promptId: string, baseline: number): MessageLike[] {
  if (promptId) return turnScopeMessages(msgs, promptId, baseline)
  const ordered = chronologicalMessages(msgs, { reverseWhenUntimed: false })
  const bi = lastTriggerBoundaryIndex(ordered)
  return bi >= 0 ? ordered.slice(bi + 1) : []
}

/** 窗口内是否已落 idle。 */
export function scopeHasIdle(scope: readonly MessageLike[]): boolean {
  return scope.some((m) => m.type === "idle")
}
