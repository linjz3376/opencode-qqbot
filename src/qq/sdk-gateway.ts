// @input:  @tencent-connect/qqbot-nodejs/protocol（GatewayConnection、SessionPersistencePort、InboundMessage、Logger）、
//          ./gateway（入站消息装配、连接状态快照、GatewayOptions）、./types（平台事件与互动事件类型）、
//          ../core/gateway-state（会话持久化）、../core/gateway-unhandled（未处理事件日志）、../core/fence（围栏咽喉）
// @output: startSdkGateway, SdkGatewayDeps
// @pos:    qq - 网关第二实现：连接、心跳、重连、会话恢复交给官方 SDK；入站装配、互动响应、围栏、状态快照沿用本项目
//
// 读 SDK 1.1.0 源码（gateway-connection、reconnect、event-dispatcher、constants）后定下的分工：
// - 入站消息：SDK 的 InboundMessage 保留平台原始事件（raw），交给本项目的装配函数，内容规范化、引用 id、附件、
//   纯表情标记与手写层逐字段一致；同 msgId 活跃期防重沿用；
// - 互动事件：先分发业务、再回应，顺序同手写层；回应经传输层的请求通道（带围栏与 429 退避）；
// - 围栏：SDK 没有「连接前查围栏」，放在 getAccessToken 回调里拦；被围栏时 SDK 按连接失败退避重试，
//   始终连不上、收不到事件，不会在替身之外形成第二个事件流；
// - 会话恢复：SDK 的 SessionPersistencePort 接现有网关状态文件，与手写层共用同一份 session/seq，切实现不丢恢复窗口；
// - 连接状态：SDK 的就绪、恢复、断连、心跳回调回灌本项目的状态快照，/status 不区分实现。
// 与手写层的已知差异（均为 SDK 自身行为）：重连退避取官方阶梯 1/2/5/10/30/60 秒；4009 保留会话续 RESUME
// （手写层清会话）；4900 至 4913 清会话并换 token；快断连 3 次等 60 秒（手写层 60 秒内 5 次冷却 5 分钟）；
// 首拍心跳带随机抖动；不打印 seq 回补行与附件载荷摘要。
import {
  GatewayConnection as SdkGatewayConnection,
  type InboundMessage,
  type Logger,
  type SessionPersistencePort,
} from "@tencent-connect/qqbot-nodejs/protocol"
import { GATEWAY_STATE_FILE, clearGatewayState, loadGatewayState, saveGatewayState } from "../core/gateway-state.js"
import { UnhandledEventLog } from "../core/gateway-unhandled.js"
import { fenceCheckpoint } from "../core/fence.js"
import {
  noteGatewayOnline,
  noteGatewayStatus,
  registerGatewayStatus,
  toC2CMessageContext,
  toGroupMessageContext,
  type GatewayOptions,
} from "./gateway.js"
import type { C2CMessageEvent, GroupMessageEvent, InteractionEvent } from "./types.js"

/** 单聊与群聊事件 + 互动事件，与手写层同一组 intent */
const INTENTS = (1 << 25) | (1 << 26)

export interface SdkGatewayDeps {
  getAccessToken: () => Promise<string>
  clearTokenCache: () => void
  getGatewayUrl: (accessToken: string) => Promise<string>
  /** 回应互动事件（PUT /interactions/{id}）；抛错只记日志 */
  acknowledge: (interactionId: string) => Promise<void>
  /** 测试注入：围栏检查（默认真实围栏） */
  fenced?: () => Promise<boolean>
  /** 测试注入：日志（缺省写到控制台，前缀 [gateway-sdk]） */
  log?: Logger
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 启动 SDK 网关（单角色一次调用）。返回停止函数；启动不抛错，终止性失败只记日志并置离线。 */
export async function startSdkGateway(options: GatewayOptions, deps: SdkGatewayDeps): Promise<{ stop: () => void }> {
  const appId = options.appId
  const snapshot = registerGatewayStatus(appId)
  const controller = new AbortController()
  const stateFile = options.stateFile ?? GATEWAY_STATE_FILE
  const activeMsgIds = new Set<string>()
  const unhandledLog = new UnhandledEventLog()
  const fenced = deps.fenced ?? fenceCheckpoint
  const log: Logger =
    deps.log ??
    ({
      info: (msg: string) => console.log(`[gateway-sdk] ${msg}`),
      error: (msg: string) => console.error(`[gateway-sdk] ${msg}`),
      warn: (msg: string) => console.warn(`[gateway-sdk] ${msg}`),
    } as Logger)

  const session: SessionPersistencePort = {
    load: () => {
      const saved = loadGatewayState(stateFile)
      return saved ? { sessionId: saved.session_id, lastSeq: saved.seq } : null
    },
    save: (next) => {
      if (next.lastSeq !== null) saveGatewayState(next.sessionId, next.lastSeq, stateFile)
    },
    clear: () => clearGatewayState(stateFile),
  }

  async function handleMessage(msg: InboundMessage): Promise<void> {
    snapshot.lastEventAt = Date.now()
    // 频道与私域消息不受理（与手写层一致）
    if (msg.kind !== "c2c" && msg.kind !== "group") return
    const raw = msg.raw as unknown as C2CMessageEvent | GroupMessageEvent
    const message = msg.kind === "group" ? toGroupMessageContext(raw as GroupMessageEvent) : toC2CMessageContext(raw as C2CMessageEvent)
    log.info(`[${appId}] 入站消息 ${msg.kind} id=${message.msgId}`)
    // 活跃期防重：同 id 并发/重入丢弃，处理完成后释放
    if (activeMsgIds.has(message.msgId)) return
    activeMsgIds.add(message.msgId)
    try {
      if (!message.content && !message.attachments?.length) {
        if (raw.content?.trim()) {
          // 纯表情消息：放行给 bridge 的有据提示路径
          await options.onMessage(message)
        } else {
          log.info(`${msg.kind === "group" ? "空群消息丢弃" : "空消息丢弃"}（无内容无附件）: ${message.msgId}`)
        }
        return
      }
      await options.onMessage(message)
    } finally {
      activeMsgIds.delete(message.msgId)
    }
  }

  function handleInteraction(event: InteractionEvent, _eventId: string): void {
    snapshot.lastEventAt = Date.now()
    // 先分发（业务的同步前缀须在回应之前完成），不等待其异步结果；同步抛出的异常只记日志
    void Promise.resolve()
      .then(() => options.onInteraction?.(event))
      .catch((error) => log.error(`互动业务分发失败: ${errorText(error)}`))
    if (event?.id) {
      void deps.acknowledge(event.id).catch((error) => log.error(`互动响应失败: ${errorText(error)}`))
    }
  }

  const connection = new SdkGatewayConnection({
    account: { accountId: appId, appId, clientSecret: options.clientSecret },
    abortSignal: controller.signal,
    log,
    intents: INTENTS,
    session,
    getAccessToken: async () => {
      // 围栏咽喉：被监督者围栏的僵死实例不得重建网关连接
      if (await fenced()) throw new Error("fenced: 本实例已被监督者围栏，拒绝建立网关连接")
      return deps.getAccessToken()
    },
    clearTokenCache: deps.clearTokenCache,
    getGatewayUrl: deps.getGatewayUrl,
    onReady: () => {
      noteGatewayOnline(appId)
      log.info(`[${appId}] 网关已就绪（READY）`)
      options.onReady?.()
    },
    onResumed: () => {
      noteGatewayOnline(appId)
      log.info(`[${appId}] 会话已恢复（RESUMED，断线期间事件已回补）`)
    },
    onResuming: () => noteGatewayStatus(appId, "reconnecting", snapshot.reconnectAttempt),
    onIdentifying: () => noteGatewayStatus(appId, snapshot.readyCount > 0 ? "reconnecting" : "connecting", snapshot.reconnectAttempt),
    onHeartbeat: (latencyMs) => {
      snapshot.heartbeatLatencyMs = latencyMs
      snapshot.lastHeartbeatAt = Date.now()
    },
    onError: (error) => log.error(`连接错误: ${error.message}`),
    onDisconnected: (event) => {
      snapshot.lastClose = { at: Date.now(), code: event.code, reason: event.reason.slice(0, 80) }
      if (event.willReconnect) {
        snapshot.reconnectAttempt += 1
        noteGatewayStatus(appId, "reconnecting", snapshot.reconnectAttempt)
      } else {
        noteGatewayStatus(appId, "offline")
      }
    },
    onMessage: (msg) => handleMessage(msg),
    onInteraction: (event, eventId) => handleInteraction(event as unknown as InteractionEvent, eventId),
    onRawEvent: (type, data) => {
      snapshot.lastEventAt = Date.now()
      const line = unhandledLog.lineFor(type, undefined, data)
      if (line) log.info(line)
    },
  })
  noteGatewayStatus(appId, "connecting", 0)
  // SDK 的 start() 在中止时完成、在致命关闭时拒绝；这里不等待它，终止性失败置离线并留日志
  connection.start().catch((error) => {
    noteGatewayStatus(appId, "offline")
    log.error(`网关终止: ${errorText(error)}`)
  })

  return {
    stop: () => {
      controller.abort()
      noteGatewayStatus(appId, "offline")
    },
  }
}
