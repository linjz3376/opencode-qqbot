// @input:  ../opencode/{client, eventstream, mirror, sessions}, ../qq/types, ../commands, fs/os, ./external-turns
// @output: createMirror
// @pos:    根层/core - 摘要镜像域（O7d 2026-10-15 自 bridge.ts 拆出：会话订阅、
//          QQ 回合标记与延迟解锁、回合完成摘要投递、开关持久化、外部回合在途登记）
import { storageFile, storageRoot } from "./storage.js"
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "fs"
import { createExternalTurnLog, type ExternalTurnLog } from "./external-turns.js"
import type { MessageContext } from "../qq/types.js"
import type { OpencodeClient } from "../opencode/client.js"
import { createEventStream } from "../opencode/eventstream.js"
import {
  buildDigest,
  clipDigestTitle,
  digestAnchorUserId,
  digestSessionLabel,
  digestTurnKey,
} from "../opencode/mirror.js"
import { laneKeyOf } from "./message-queue.js"
import { chronologicalMessages } from "./message-order.js"
import { fetchSessionWindow } from "../opencode/message-fetch.js"
import { redactSecrets } from "../opencode/history.js"
import type { SessionMessage } from "../opencode/client.js"
import type { DeliveryContentOptions, OnSentMessage } from "./delivery.js"
import type { MirrorAnchorStore } from "./mirror-anchors.js"
import type { SessionManager } from "../opencode/sessions.js"
import type { MirrorApi } from "../commands.js"

type EventStream = ReturnType<typeof createEventStream>

// 摘要镜像开关（~/.openqq/settings.json 持久；BOM 防御与 greeted 一致）
const MIRROR_SETTINGS_FILE = storageFile("settings.json")

function loadMirrorEnabled(file: string = MIRROR_SETTINGS_FILE): boolean {
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf-8").replace(/^\uFEFF/, "")
      const parsed = JSON.parse(raw)
      if (typeof parsed?.mirror === "boolean") return parsed.mirror
    }
  } catch {
    // fall through to default
  }
  return true // 默认开（用户点单 A 摘要镜像）
}

function saveMirrorEnabled(enabled: boolean, file: string = MIRROR_SETTINGS_FILE): void {
  try {
    mkdirSync(storageRoot(), { recursive: true })
    let existing: Record<string, unknown> = {}
    if (existsSync(file)) {
      try {
        const raw = readFileSync(file, "utf-8").replace(/^\uFEFF/, "")
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === "object") existing = parsed
      } catch {
        // 损坏则重建
      }
    }
    existing.mirror = enabled
    writeFileSync(file, JSON.stringify(existing, null, 2), "utf-8")
  } catch (error) {
    console.error("[mirror] 保存设置失败:", error)
  }
}

export interface MirrorDeps {
  sessions: SessionManager
  eventStream: EventStream
  client: OpencodeClient
  lastCtx: ReadonlyMap<string, MessageContext> // bridge 拥有写权，本域只读
  safeDeliver: (
    ctx: MessageContext,
    text: string,
    onSent?: OnSentMessage,
    content?: DeliveryContentOptions,
  ) => Promise<boolean>
  bgWaits: ReadonlyMap<string, { cancel: () => void }> // 后台等待在途则不解锁
  busyUsers: ReadonlySet<string> // 会话主人在忙则不解锁（5 秒宽限内再判定）
  /** 多角色（2026-11-17）：镜像开关文件可按角色注入；缺省 legacy 全局 settings.json */
  settingsFile?: string
  /** 角色级摘要回复锚点；缺省仅用于轻量组件测试，不持久化。 */
  anchorStore?: MirrorAnchorStore
  /** A 方案（2026-11-23）：摘要投递前过 cron 标记钩——注册提醒并返回剥净正文。
   *  桌面端发起的回合也会输出 QQBOT_PAYLOAD，不经此钩会原样泄漏到 QQ。 */
  onDigest?: (userId: string, digest: string) => string
  /** kickoff 归属 bot 侧标记（2026-11-23）：goal 设定时的目标原文——buildDigest
   *  对「边界 user 文本==目标原文」的回合标 🎯（引擎不给 kickoff 打标的近似识别）。 */
  goalObjectiveOf?: (sessionID: string) => string | undefined
  /** ISSUE-1：摘要为空时的重试节奏（默认 [0,500,1500,3000]ms）——execution.succeeded
   *  到达时最终 assistant 文本可能尚未落库（工具密集回合竞态），一次性读取会误判
   *  「空轮/纯工具轮」永久跳过。测试可传 [0] 关闭等待。 */
  retryDelaysMs?: number[]
  /** 外部回合在途登记文件（缺省不登记，仅供测试）；登记处的读写都在 core/external-turns.ts，空闲判据经它读。 */
  externalTurnsFile?: string
  /** 外部回合在途登记处（bridge 创建并共享：忙时判定读同一份登记；给了它就不再按文件新建） */
  externalTurnLog?: ExternalTurnLog
  /** 外部回合结束时回调：bridge 放行该会话上的待选消息并排水（忙时选择卡「没点到时回合结束按排队放行」） */
  onExternalTurnEnd?: (sessionId: string) => void
  /** 外部摘要成功镜像投递给用户后回调：bridge 立即复核并结清 Root（防终报已送达后又收到「仍在执行」简报） */
  onDigestMirrored?: (sessionId: string) => void
  /** steer 并入回合在途判定（bridge 传 steerSessionActive）：在途时镜像不解锁、不登记外部回合、不投摘要（结果由 steer 跟踪回传） */
  steerActiveOf?: (sessionId: string) => boolean
}

export interface Mirror {
  api: MirrorApi
  ensureSubs: () => void
  beginTurn: (sessionId: string) => void // 新 QQ 回合：补挂订阅 + 在途标记
  /** DEF-20261118-P6 来源身份守卫：QQ 派发回合的 promptId（=用户消息 id）入册，
   *  镜像前核对锚定用户消息 id 命中即跳过——SSE 重放再迟也穿透不了身份核对。 */
  markQqPrompt: (sessionId: string, promptId: string) => void
  scheduleUnlock: (sessionId: string) => void
}

/** ISSUE-1：空轮诊断字段——区分「真空轮」与「竞态未落库」（最后 user id / assistant 数 / 末条 part 类型）。 */
function diagnoseEmptyTurn(messages: SessionMessage[]): string {
  const ordered = chronologicalMessages(messages) // 按时间升序归一（无时间戳按 REST 降序翻转）
  let lastUser = "∅"
  let assistantCount = 0
  let lastParts = "∅"
  for (const m of ordered) {
    const t = (m as { type?: string }).type
    if (t === "user" || t === "synthetic") lastUser = m.id ?? "?"
    if (t === "assistant") {
      assistantCount++
      lastParts = (m.content ?? []).map((p) => p.type).join(",") || "∅"
    }
  }
  return `lastUser=${lastUser} assistant=${assistantCount} lastParts=${lastParts}`
}

export function createMirror(deps: MirrorDeps): Mirror {  const { sessions, eventStream, client, lastCtx, safeDeliver, bgWaits, busyUsers } = deps
  const mirrorUnsubs = new Map<string, () => void>() // 摘要镜像订阅（独立于 /watch）
  const qqTurnActive = new Set<string>() // QQ 发起的轮次在途（镜像跳过防重复）
  // DEF-20261118-P6（2026-11-18 晚 owner 拍板「判断信息来源非常重要」）：
  // 时序锁（qqTurnActive + 5s 宽限）只能防毫秒级竞态；网关 RESUME 会把断线期间的
  // execution.succeeded 迟到重放（21:23 实证穿透误发摘要——QQ 直答过的回合又收一张
  // 冗余摘要卡）。来源身份守卫不看快慢：派发时把 promptId（=引擎侧用户消息 id）记入
  // 本册，镜像前核对摘要锚定的用户消息 id 是否命中——重放再迟也改变不了消息来源。
  const qqPromptIds = new Map<string, Set<string>>() // sessionId -> QQ 派发过的 promptId 环
  const QQ_PROMPT_ID_CAP = 200
  const MIRROR_SESSION_STATE_CAP = 500
  function markQqPrompt(sessionId: string, promptId: string): void {
    if (!promptId) return
    const set = qqPromptIds.get(sessionId) ?? new Set<string>()
    qqPromptIds.delete(sessionId) // LRU：最近使用移到末尾
    if (set.size >= QQ_PROMPT_ID_CAP) {
      const first = set.values().next().value
      if (first !== undefined) set.delete(first)
    }
    set.add(promptId)
    qqPromptIds.set(sessionId, set)
    while (qqPromptIds.size > MIRROR_SESSION_STATE_CAP) {
      const oldest = qqPromptIds.keys().next().value
      if (oldest === undefined) break
      qqPromptIds.delete(oldest)
    }
  }
  const mirroredTurns = new Map<string, string>() // 逻辑回合幂等：多 location/重复完成事件只投一次
  function rememberMirroredTurn(sessionId: string, turnKey: string): void {
    mirroredTurns.delete(sessionId)
    mirroredTurns.set(sessionId, turnKey)
    while (mirroredTurns.size > MIRROR_SESSION_STATE_CAP) {
      const oldest = mirroredTurns.keys().next().value
      if (oldest === undefined) break
      mirroredTurns.delete(oldest)
    }
  }
  const mirrorState = { enabled: loadMirrorEnabled(deps.settingsFile) }

  // ===== 外部回合在途登记 =====
  // 非 QQ 派发的回合（后台通知、桌面端发起）跑在绑定会话上时，restart/stop 的空闲判据原来只看
  // QQ 在途台账，不知道它在跑，会直接把它打断（2026-12-19 实证：后台通知触发的回合跑到一半被重启）。
  // 绑定会话上看到回合开始或步进、工具调用，且不是 QQ 回合在途时记一笔；回合结束（succeeded、failed、
  // interrupted）清除。登记处的文件格式与读写都在 core/external-turns.ts，空闲判据从那里读。
  // 已知边界：QQ 回合结束后有 5 秒解锁宽限，宽限内起跑的外部回合不记（与 QQ 回合分不开）。
  const externalTurns = deps.externalTurnLog ?? (deps.externalTurnsFile ? createExternalTurnLog(deps.externalTurnsFile) : undefined)
    // 结束信号全集：含 session.idle（引擎回合空闲即终态信号，bgWait/steer 跟踪同口径）与 execution.succeeded——
    // 必须立即清除外部在途（绝不让 idle/succeeded 落入下方「非开始事件刷新 lastActiveAt」分支白续 30 分钟 TTL）。
    const EXTERNAL_ENDED = new Set([
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.idle",
    ])
  const EXTERNAL_ACTIVE = new Set(["session.execution.started", "session.step.started", "session.tool.called"])
  function markExternal(sessionId: string): void {
    if (externalTurns?.mark(sessionId)) {
      console.log(`[mirror] 外部回合在途（非 QQ 派发，重启与停止会等它结束）session=${sessionId}`)
    }
  }
  function clearExternal(sessionId: string): void {
    if (!externalTurns?.clear(sessionId)) return
    console.log(`[mirror] 外部回合结束 session=${sessionId}`)
    deps.onExternalTurnEnd?.(sessionId)
  }
  function trackExternalTurn(sessionId: string, type: string): void {
    // 结束事件一律清除（并入进 QQ 回合的外部回合随 QQ 回合一起结束，不能留下陈旧标记让 lane 一直算忙）；
    // 开始类事件在 QQ 回合在途时属于 QQ 回合本身，不记。
    if (EXTERNAL_ENDED.has(type)) {
      clearExternal(sessionId)
      return
    }
    if (qqTurnActive.has(sessionId) || deps.steerActiveOf?.(sessionId)) return
    if (EXTERNAL_ACTIVE.has(type)) {
      markExternal(sessionId)
      return
    }
    // 修④补强：已在册外部回合的任何后续非结束事件（流式 token 更新、消息更新、工具完成等）均滚动刷新活跃时刻
    //（mark 内部按 10s 节流落盘，避免流式写盘风暴；list() 已滤过期项不会复活陈旧残留）。
    if (externalTurns && externalTurns.list().some((r) => r.sessionId === sessionId)) {
      externalTurns.mark(sessionId)
    }
  }
  // 启动即清空：上一进程留下的标记不作数（重启后仍在跑的回合，下一次步进或工具调用会重新记上）
  externalTurns?.reset()

  // ===== 摘要镜像（E 阶段 A 方案）：桌面会话轮次完成 → QQ 摘要卡 =====
  // 与 /watch 观察推送互补：观察给过程里程碑，镜像给问答正文摘要。
  // QQ 自己发起的轮次由 promptAndWait 正常回复，不重复镜像（qqTurnActive 守卫）。
  // 订阅不是历史累加：始终是「当前绑定 sessionId 去重集」的幂等投影。
  function ensureMirrorSubs(): void {
    // 订阅与镜像开关无关（外部回合在途登记要靠它；摘要投递在回调里按开关放行）
    const desired = new Set(sessions.all().map((binding) => binding.sessionId))
    let added = 0
    let removed = 0
    for (const [sessionId, unsub] of [...mirrorUnsubs]) {
      if (desired.has(sessionId)) continue
      unsub()
      mirrorUnsubs.delete(sessionId)
      clearExternal(sessionId) // 会话解绑：不再等它
      removed++
    }
    for (const sessionId of desired) {
      if (mirrorUnsubs.has(sessionId)) continue
      mirrorUnsubs.set(
        sessionId,
        eventStream.subscribe(sessionId, (ev) => {
          // 外部回合在途登记与镜像开关无关：忙时判定与空闲判据都读它
          trackExternalTurn(sessionId, ev.type)
          if (ev.type === "session.execution.succeeded" && !mirrorState.enabled) {
            // trackExternalTurn 已在上方同步清外部在途记录，此处只结束分发
            return
          }
          if (!mirrorState.enabled) return
          if (ev.type !== "session.execution.succeeded") return
          if (qqTurnActive.has(sessionId) || deps.steerActiveOf?.(sessionId)) {
            // 并入进 QQ 回合的外部回合随它一起结束：镜像跳过，外部标记同步清除；
            // steer 合并回合亦由 steer 跟踪统一回传，镜像绝不抢发摘要
            clearExternal(sessionId)
            console.log(`[mirror] 跳过：QQ/steer 回合在途（由直答或 steer 跟踪回传）session=${sessionId}`)
            return
          }
          // 外部标记已在上方 trackExternalTurn 同步清除（不等镜像摘要重试与投递完成），
          // 此处也不再 finally clear：防止镜像慢投递期间用户开始了新外部回合，被迟到的 finally 误清新回合标记。
          void mirrorTurn(sessionId)
        }),
      )
      added++
    }
    if (added > 0 || removed > 0) {
      console.log(
        `[mirror-reconcile] desired=${desired.size} added=${added} removed=${removed} actual=${mirrorUnsubs.size}`,
      )
    }
  }

  // 所有绑定变更即时对账；60s 周期只作遗漏兜底。定时器不阻止进程退出。
  if (typeof sessions.onBindingChange === "function") {
    sessions.onBindingChange(() => ensureMirrorSubs())
  }
  const reconcileTimer = setInterval(ensureMirrorSubs, 60_000)
  reconcileTimer.unref?.()

  // QQ 轮次结束后延迟解锁镜像：SSE 完成事件可能晚于 promptAndWait 返回，
  // 5 秒宽限内若又有新 QQ 回合/后台等待在途则不解锁（防竞态开窗）。
  function scheduleMirrorUnlock(sessionId: string): void {
    setTimeout(() => {
      if (bgWaits.has(sessionId)) return
      // steer 并入回合仍在途则不解锁镜像（防止前回合退出后把合并后半程当外部桌面回合投摘要）
      if (deps.steerActiveOf?.(sessionId)) return
      // 会话隔离（owner 2026-11-14）：busyUsers 存 lane 键——只看本会话 lane 是否忙，
      // 该用户的其他会话在跑不阻止本会话镜像解锁。
      const ownerBusy = sessions
        .all()
        .some((x) => x.sessionId === sessionId && busyUsers.has(laneKeyOf(x.userId, sessionId)))
      if (ownerBusy) return
      qqTurnActive.delete(sessionId)
    }, 5000)
  }

  async function mirrorTurn(sessionID: string): Promise<void> {
    try {
      const bindings = sessions.all().filter((x) => x.sessionId === sessionID)
      const owners = bindings.map((x) => x.userId)
      if (owners.length === 0) {
        console.log(`[mirror] 跳过：会话无映射主人 session=${sessionID}`)
        return
      }
      let title: string | undefined
      if (typeof client.session.get === "function") {
        try {
          title = (await client.session.get({ path: { id: sessionID } }))?.data?.title
        } catch {
          // 标题只是展示元数据：服务端读取失败走映射缓存，不阻断摘要正文。
        }
      }
      title ??= bindings.find((binding) => binding.title?.trim())?.title

      // ISSUE-1（2026-12-04 实证）：execution.succeeded 到达时最终 assistant 文本可能
      // 尚未出现在 messages 快照（工具密集回合落库/事件竞态）——一次性读取会把高价值
      // 收口回合永久误判「空轮/纯工具轮」。按 race 处理：短延迟重试，仍空才跳过并留诊断。
      const retryDelays = deps.retryDelaysMs ?? [0, 500, 1500, 3000]
      let lastDiag = ""
      for (let attempt = 0; attempt < retryDelays.length; attempt++) {
        if (retryDelays[attempt] > 0) {
          console.log(`[mirror] 摘要为空，${retryDelays[attempt]}ms 后重试（${attempt}/${retryDelays.length - 1}）session=${sessionID}`)
          await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]))
        }
        const messages = await fetchSessionWindow(client.session, sessionID)
        const turnKey = digestTurnKey(messages)
        if (turnKey && mirroredTurns.get(sessionID) === turnKey) {
          console.log(`[mirror] 跳过：逻辑回合已镜像 session=${sessionID} turn=${turnKey}`)
          return
        }
        // 来源身份守卫（DEF-20261118-P6）：锚定用户消息 id 命中 QQ 派发册 = 本回合由
        // QQ 直答，无论完成事件是实时还是 RESUME 重放，一律不重复镜像。登记幂等键防
        // 同回合被后续重放反复评估。
        const anchorId = digestAnchorUserId(messages)
        if (anchorId && qqPromptIds.get(sessionID)?.has(anchorId)) {
          console.log(`[mirror] 跳过：QQ 直答回合（来源身份核对命中）session=${sessionID} prompt=${anchorId}`)
          if (turnKey) rememberMirroredTurn(sessionID, turnKey)
          return
        }
        const digest = buildDigest(messages, deps.goalObjectiveOf?.(sessionID), {
          sessionId: sessionID,
          title,
        })
        if (!digest) {
          lastDiag = diagnoseEmptyTurn(messages)
          continue
        }
        // 在投递前占位：两个完成事件并发到达时，后到的回调也会命中同一回合并被去重。
        if (turnKey) rememberMirroredTurn(sessionID, turnKey)
        for (const userId of owners) {
          // 无最近 ctx（重启后尚未收到新消息）→ 构造主动通道 ctx，
          // deliver 的被动尝试失败会自然降级为主动消息（D4 配额内）。
          // anchorSessionId=本摘要所属会话：出站推送门据此拦截（绑定切走不推，历史可回读）。
          const recent = lastCtx.get(userId)
          const ctx: MessageContext = recent
            ? { ...recent, anchorSessionId: sessionID }
            : { type: "c2c", userId, msgId: "", content: "", anchorSessionId: sessionID }
          const cronHook = deps.onDigest
          const outText = cronHook ? cronHook(userId, digest) : digest
          if (!outText.trim()) continue // 纯提醒标记的摘要：注册即全部语义，无可镜像内容
          const onSent: OnSentMessage = (receipt) => {
            if (!deps.anchorStore) return
            if (!receipt.refIdx) {
              console.warn(
                `[mirror-anchor] QQ 未返回 ref_idx，摘要不可安全路由 session=${sessionID} user=${userId.slice(0, 8)}…`,
              )
              return
            }
            try {
              deps.anchorStore.record({
                refIdx: receipt.refIdx,
                messageId: receipt.id,
                userId,
                sessionId: sessionID,
                title: clipDigestTitle(redactSecrets(title ?? "")),
                sentAt: Date.now(),
              })
              console.log(
                `[mirror-anchor] 已登记 session=${digestSessionLabel(sessionID)} user=${userId.slice(0, 8)}…`,
              )
            } catch (error) {
              console.error("[mirror-anchor] 锚点落盘失败，后续引用将 fail-closed:", error)
            }
          }
          await safeDeliver(ctx, outText, onSent, {
            continuationPrefix: `📋 摘要续 · ${digestSessionLabel(sessionID)}\n`,
          })
        }
        console.log(`[mirror] 会话 ${sessionID} 摘要已镜像给 ${owners.length} 个用户`)
        try { deps.onDigestMirrored?.(sessionID) } catch { /* 回调异常不影响镜像主流程 */ }
        return
      }
      console.log(
        `[mirror] 跳过：无可摘要内容（race-or-empty，已重试 ${retryDelays.length - 1} 次）session=${sessionID} ${lastDiag}`,
      )
    } catch (error) {
      console.error("[mirror] 摘要镜像失败:", error)
    }
  }

  const api: MirrorApi = {
    set(enabled) {
      const prev = mirrorState.enabled
      mirrorState.enabled = enabled
      saveMirrorEnabled(enabled, deps.settingsFile)
      if (enabled) {
        if (!prev) ensureMirrorSubs()
      } else {
        ensureMirrorSubs()
      }
      return enabled
        ? "✅ 摘要镜像已开启：桌面会话轮次完成后推送问答摘要"
        : "🔇 摘要镜像已关闭（/status mirror on 重新开启）"
    },
    isEnabled() {
      return mirrorState.enabled
    },
    status() {
      if (!mirrorState.enabled) return "📋 摘要镜像：关（/status mirror on 开启）"
      const desired = new Set(sessions.all().map((binding) => binding.sessionId))
      const actual = mirrorUnsubs.size
      const aligned = desired.size === actual && [...desired].every((sessionId) => mirrorUnsubs.has(sessionId))
      return aligned
        ? "📋 摘要镜像：开"
        : `⚠️ 摘要镜像：开 · 订阅对账异常（期望 ${desired.size} / 实际 ${actual}）`
    },
  }

  return {
    api,
    ensureSubs: ensureMirrorSubs,
    beginTurn(sessionId: string): void {
      ensureMirrorSubs()
      qqTurnActive.add(sessionId)
    },
    markQqPrompt,
    scheduleUnlock: scheduleMirrorUnlock,
  }
}
