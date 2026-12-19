// @input:  @tencent-connect/qqbot-nodejs/protocol（ApiClient、TokenManager、ApiError）、./api（请求体构造器、
//          本地序号、底座登记、手写网关）、./transport（QQTransport）、../core/fence（围栏咽喉）
// @output: sdkTransportEnabled, sdkGatewayEnabled, createSdkTransport
// @pos:    qq - 传输层缺省实现：REST 请求经官方 SDK 的 HTTP 客户端与 Token 管理，网关也经官方 SDK
//
// SDK 换底第二步落地、第三步真机验收通过后切为缺省。请求体与路径复用手写层的构造器，两条路发出的字节一致。
// 开关 QQ_TRANSPORT：未设或 sdk-full = REST 与网关都经官方 SDK（缺省）；sdk = 只换 REST；其余取值（handwritten、off，
// 包括写错的值）一律手写实现，留作回退开关。
// 读 SDK 1.1.0 源码确认的三处 REST 差异，在本层补齐：
//   ① SDK 对 2xx 空响应体按「响应格式异常」抛错，而撤回接口成功时无响应体 → 按成功处理；
//   ② SDK 的消息发送没有 429 退避重试 → 本层补，最多再试 2 次、指数退避封顶 30 秒（SDK 的错误对象不带 Retry-After）；
//   ③ SDK 的请求没有围栏咽喉 → 本层每个请求前查围栏，被围栏的僵死实例不得外发。
// 网关在 sdk-full 下交给 ./sdk-gateway.ts；sdk 下仍是手写实现。手写层的 token 后台刷新始终运行，供 sdk 下的网关侧互动响应用。
import { ApiClient, ApiError, TokenManager } from "@tencent-connect/qqbot-nodejs/protocol"
import * as handwritten from "./api.js"
import type { MessageResponse, SentMessageListener } from "./api.js"
import { startGateway } from "./gateway.js"
import { startSdkGateway } from "./sdk-gateway.js"
import { fenceCheckpoint } from "../core/fence.js"
import type { QQTransport } from "./transport.js"
import type { MessageContext } from "./types.js"

const API_BASE = "https://api.sgroup.qq.com"
const API_BASE_SANDBOX = "https://sandbox.api.sgroup.qq.com"
/** 429 时最多再试的次数与单次等待上限（与手写层同口径） */
const RETRY_MAX = 2
const RETRY_CAP_MS = 30_000

/** 传输层取值：未设或 sdk-full = REST 与网关都经官方 SDK（缺省）；sdk = 只换 REST；其余取值一律手写实现。 */
function transportChoice(env: NodeJS.ProcessEnv = process.env): "sdk" | "sdk-full" | "handwritten" {
  const raw = (env.QQ_TRANSPORT ?? "").trim().toLowerCase()
  return raw === "" || raw === "sdk-full" ? "sdk-full" : raw === "sdk" ? "sdk" : "handwritten"
}

/** 开关：QQ_TRANSPORT 未设或为 sdk、sdk-full 时启用本实现（未设即启用）。 */
export function sdkTransportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return transportChoice(env) !== "handwritten"
}

/** 开关：网关也走 SDK 实现（未设即走；见 ./sdk-gateway.ts）。 */
export function sdkGatewayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return transportChoice(env) === "sdk-full"
}

/** 互动 ACK 的鉴权失败：与手写层 isAuthFailure 同口径，另认 SDK 错误对象的 HTTP 状态与业务码（401、11244）。 */
function isAckAuthFailure(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false
  return error.httpStatus === 401 || error.bizCode === 11244 || handwritten.isAuthFailure(error)
}

interface Role {
  appId: string
  sandbox: boolean
  client: ApiClient
}

export interface SdkTransportOptions {
  /** 测试注入：API 底座 */
  baseUrl?: string
  /** 测试注入：token 端点底座 */
  tokenBaseUrl?: string
  /** 测试注入：重试基准间隔（默认 1000ms） */
  retryBaseDelayMs?: number
  /** 测试注入：围栏检查（默认真实围栏） */
  fenced?: () => Promise<boolean>
  /** 网关实现：sdk（缺省，与产品的缺省取值一致）或 handwritten（QQ_TRANSPORT=sdk 时） */
  gateway?: "handwritten" | "sdk"
}

export function createSdkTransport(opts: SdkTransportOptions = {}): QQTransport {
  const log = {
    info: (msg: string) => console.log(`[qqbot-sdk] ${msg}`),
    error: (msg: string) => console.error(`[qqbot-sdk] ${msg}`),
    warn: (msg: string) => console.warn(`[qqbot-sdk] ${msg}`),
    debug: (msg: string) => console.log(`[qqbot-sdk] ${msg}`),
  }
  const tokens = new TokenManager({ logger: log, baseUrl: opts.tokenBaseUrl })
  const roles = new Map<string, Role>()
  /** token → 角色：接口按传入的 token 选 API 底座 */
  const tokenRole = new Map<string, Role>()
  const sandboxByApp = new Map<string, boolean>()
  const listeners = new Set<SentMessageListener>()
  const retryBaseDelayMs = opts.retryBaseDelayMs ?? 1_000
  const fenced = opts.fenced ?? fenceCheckpoint

  function roleFor(appId: string): Role {
    let role = roles.get(appId)
    if (!role) {
      // 底座与手写层同口径：先看角色登记，未登记回退全局 QQ_SANDBOX
      const sandbox = sandboxByApp.get(appId) ?? process.env.QQ_SANDBOX === "true"
      role = { appId, sandbox, client: new ApiClient({ logger: log, baseUrl: opts.baseUrl ?? (sandbox ? API_BASE_SANDBOX : API_BASE) }) }
      roles.set(appId, role)
    }
    return role
  }

  function roleOfToken(accessToken: string): Role {
    const role = tokenRole.get(accessToken)
    if (role) return role
    if (roles.size === 1) return [...roles.values()][0]
    // 未经本层取的 token：按生产底座的临时角色处理，只用于这一次请求
    return roleFor(`token:${accessToken.slice(0, 8)}`)
  }

  async function request<T>(accessToken: string, method: string, path: string, body?: unknown, allowEmptyBody = false): Promise<T> {
    if (await fenced()) throw new Error(`fenced: 本实例已被监督者围栏，拒绝请求 [${path}]`)
    const role = roleOfToken(accessToken)
    for (let attempt = 0; ; attempt++) {
      try {
        return await role.client.request<T>(accessToken, method, path, body)
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        if (allowEmptyBody && error.httpStatus >= 200 && error.httpStatus < 300) return undefined as T
        if (error.httpStatus !== 429 || attempt >= RETRY_MAX) throw error
        const waitMs = Math.min(retryBaseDelayMs * 2 ** attempt, RETRY_CAP_MS)
        console.warn(`[qqbot-sdk] 429 限流，${waitMs}ms 后重试（第 ${attempt + 1}/${RETRY_MAX} 次）: ${path}`)
        await new Promise((resolve) => setTimeout(resolve, waitMs))
      }
    }
  }

  function notifySent(type: "c2c" | "group", targetId: string, response: unknown): void {
    const sent = response as { id?: unknown } | undefined
    if (!sent || typeof sent.id !== "string") return
    for (const listener of listeners) {
      try {
        listener({ type, targetId, response: response as MessageResponse })
      } catch (error) {
        console.error("[qqbot-sdk] 发送回执监听失败（消息已发送）:", error instanceof Error ? error.message : error)
      }
    }
  }

  /** 网关走 SDK 实现（QQ_TRANSPORT=sdk-full）：取 token、取网关地址、回应互动都经 SDK 客户端与本层请求通道。 */
  const sdkStartGateway: typeof startGateway = async (gatewayOptions) => {
    const role = roleFor(gatewayOptions.appId)
    return startSdkGateway(gatewayOptions, {
      getAccessToken: async () => {
        const token = await tokens.getAccessToken(gatewayOptions.appId, gatewayOptions.clientSecret)
        tokenRole.set(token, role)
        return token
      },
      clearTokenCache: () => tokens.clearCache(gatewayOptions.appId),
      getGatewayUrl: async (token) => (await role.client.request<{ url: string }>(token, "GET", "/gateway")).url,
      acknowledge: async (interactionId) => {
        // 与手写层同口径：每次现取 token；鉴权失败（HTTP 401、业务码 11244 或平台回「token 无效或过期」）时
        // 清缓存重取后重试一次——失败的 ACK 未被平台受理，重试不违反「同 id 只响应一次」。
        const send = async () => {
          const token = await tokens.getAccessToken(gatewayOptions.appId, gatewayOptions.clientSecret)
          tokenRole.set(token, role)
          await request<void>(token, "PUT", `/interactions/${interactionId}`, { code: 0 })
        }
        try {
          await send()
        } catch (error) {
          if (!isAckAuthFailure(error)) throw error
          console.warn(`[qqbot-sdk] 互动 ACK 鉴权失败，清缓存重取后重试一次: /interactions/${interactionId}`)
          tokens.clearCache(gatewayOptions.appId)
          await send()
        }
      },
      fenced,
    })
  }

  return {
    registerAppEnv(appId, sandbox) {
      sandboxByApp.set(appId, sandbox)
      // 网关与互动响应仍走手写层，底座登记两边保持一致
      handwritten.registerAppEnv(appId, sandbox)
    },
    startBackgroundTokenRefresh: handwritten.startBackgroundTokenRefresh,
    stopBackgroundTokenRefresh: handwritten.stopBackgroundTokenRefresh,
    async getAccessToken(appId, clientSecret) {
      const role = roleFor(appId)
      const token = await tokens.getAccessToken(appId, clientSecret)
      tokenRole.set(token, role)
      return token
    },
    getNextMsgSeq: handwritten.getNextMsgSeq,
    async sendC2CMessage(accessToken, openid, content, msgId, msgSeq, markdown = false, keyboard) {
      const resolvedMsgSeq = msgSeq ?? (msgId ? handwritten.getNextMsgSeq(msgId) : 1)
      const response = await request<MessageResponse>(
        accessToken,
        "POST",
        `/v2/users/${openid}/messages`,
        handwritten.buildMessageBody(content, msgId, resolvedMsgSeq, markdown, keyboard),
      )
      notifySent("c2c", openid, response)
      return response
    },
    async sendGroupMessage(accessToken, groupOpenid, content, msgId, msgSeq, markdown = false, keyboard) {
      const resolvedMsgSeq = msgSeq ?? (msgId ? handwritten.getNextMsgSeq(msgId) : 1)
      const response = await request<MessageResponse>(
        accessToken,
        "POST",
        `/v2/groups/${groupOpenid}/messages`,
        handwritten.buildMessageBody(content, msgId, resolvedMsgSeq, markdown, keyboard),
      )
      notifySent("group", groupOpenid, response)
      return response
    },
    async sendC2CInputNotify(accessToken, openid, msgId, inputSecond = 60) {
      const msgSeq = msgId ? handwritten.getNextMsgSeq(msgId) : 1
      await request(accessToken, "POST", `/v2/users/${openid}/messages`, handwritten.buildInputNotifyBody(msgId, msgSeq, inputSecond))
    },
    async recallC2CMessage(accessToken, openid, messageId) {
      await request(accessToken, "DELETE", `/v2/users/${openid}/messages/${messageId}`, undefined, true)
    },
    async uploadQQMedia(accessToken, ctx: MessageContext, mediaOpts) {
      return await request(accessToken, "POST", handwritten.peerPath(ctx, "files"), handwritten.buildMediaUploadBody(mediaOpts))
    },
    async sendQQMediaMessage(accessToken, ctx: MessageContext, fileInfo, content) {
      return (await request(
        accessToken,
        "POST",
        handwritten.peerPath(ctx, "messages"),
        handwritten.buildMediaMessageBody(ctx, fileInfo, content),
      )) as MessageResponse
    },
    addSentMessageListener(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    startGateway: opts.gateway === "handwritten" ? startGateway : sdkStartGateway,
  }
}
