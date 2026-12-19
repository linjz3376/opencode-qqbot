// @input:  @tencent-connect/qqbot-nodejs/protocol（ApiClient、TokenManager、ApiError）、./api（请求体构造器、接口路径、
//          本地序号、底座登记、鉴权判定、手写网关）、./ack-retry（互动回应的鉴权失败重试）、./rate-limit（429 退避口径）、
//          ./sent-receipts（发送成功回执的分发）、./transport（QQTransport 类型）、../core/fence（围栏咽喉）、./types
// @output: sdkTransportEnabled, sdkGatewayEnabled, createSdkTransport
// @pos:    qq - 传输层缺省实现：REST 请求经官方 SDK 的 HTTP 客户端与 Token 管理，网关也经官方 SDK
//
// SDK 换底第二步落地、第三步真机验收通过后切为缺省。请求体与路径复用手写层的构造器，两条路发出的字节一致。
// 开关 QQ_TRANSPORT：未设或 sdk-full = REST 与网关都经官方 SDK（缺省）；sdk = 只换 REST；其余取值（handwritten、off，
// 包括写错的值）一律手写实现，留作回退开关。
// 读 SDK 1.1.0 源码确认的三处 REST 差异，在本层补齐：
//   ① SDK 对 2xx 空响应体按「响应格式异常」抛错，而撤回接口成功时无响应体 → 按成功处理；
//   ② SDK 的消息发送没有 429 退避重试 → 本层按 ./rate-limit.ts 的口径补（SDK 的错误对象不带 Retry-After，走指数退避）；
//   ③ SDK 的请求没有围栏咽喉 → 本层每个请求前查围栏，被围栏的僵死实例不得外发。
// 与手写层共用的策略（同一能力一个出口）：429 退避口径、互动回应的鉴权失败重试、发送成功回执的分发、接口路径与出站目标。
// token 只有一个来源：本层的 TokenManager，取用与后台刷新都是它。网关在 sdk-full 下交给 ./sdk-gateway.ts；sdk 下仍是手写实现。
import { ApiClient, ApiError, TokenManager } from "@tencent-connect/qqbot-nodejs/protocol"
import * as handwritten from "./api.js"
import type { MessageResponse } from "./api.js"
import { startGateway } from "./gateway.js"
import { startSdkGateway } from "./sdk-gateway.js"
import { acknowledgeWithAuthRetry } from "./ack-retry.js"
import { RATE_LIMIT_RETRY_MAX, rateLimitWaitMs } from "./rate-limit.js"
import { createSentNotifier, type SentMessageListener } from "./sent-receipts.js"
import { fenceCheckpoint } from "../core/fence.js"
import type { QQTransport } from "./transport.js"
import type { MessageContext } from "./types.js"

const API_BASE = "https://api.sgroup.qq.com"
const API_BASE_SANDBOX = "https://sandbox.api.sgroup.qq.com"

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
  const sent = createSentNotifier("[qqbot-sdk]")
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
        if (error.httpStatus !== 429 || attempt >= RATE_LIMIT_RETRY_MAX) throw error
        const waitMs = rateLimitWaitMs(attempt, null, retryBaseDelayMs)
        console.warn(`[qqbot-sdk] 429 限流，${waitMs}ms 后重试（第 ${attempt + 1}/${RATE_LIMIT_RETRY_MAX} 次）: ${path}`)
        await new Promise((resolve) => setTimeout(resolve, waitMs))
      }
    }
  }

  /** 每次现取 token 并登记角色，供网关侧取地址与回应互动用。 */
  async function freshToken(appId: string, clientSecret: string, role: Role): Promise<string> {
    const token = await tokens.getAccessToken(appId, clientSecret)
    tokenRole.set(token, role)
    return token
  }

  /** 网关走 SDK 实现（QQ_TRANSPORT=sdk-full）：取 token、取网关地址、回应互动都经 SDK 客户端与本层请求通道。 */
  const sdkStartGateway: typeof startGateway = async (gatewayOptions) => {
    const role = roleFor(gatewayOptions.appId)
    const { appId, clientSecret } = gatewayOptions
    return startSdkGateway(gatewayOptions, {
      getAccessToken: () => freshToken(appId, clientSecret, role),
      clearTokenCache: () => tokens.clearCache(appId),
      getGatewayUrl: async (token) => (await role.client.request<{ url: string }>(token, "GET", "/gateway")).url,
      // 鉴权失败清缓存重试一次的策略与手写层共用 ./ack-retry.ts
      acknowledge: (interactionId) =>
        acknowledgeWithAuthRetry({
          interactionId,
          send: async () => {
            const token = await freshToken(appId, clientSecret, role)
            await request<void>(token, "PUT", `/interactions/${interactionId}`, { code: 0 })
          },
          clearCache: () => tokens.clearCache(appId),
          isAuthFailure: isAckAuthFailure,
          warn: (line) => console.warn(`[qqbot-sdk] ${line}`),
        }),
      fenced,
    })
  }

  return {
    registerAppEnv(appId, sandbox) {
      sandboxByApp.set(appId, sandbox)
      // sdk 模式下手写网关仍经手写层取 token，底座登记两边保持一致
      handwritten.registerAppEnv(appId, sandbox)
    },
    startBackgroundTokenRefresh(appId, clientSecret) {
      tokens.startBackgroundRefresh(appId, clientSecret)
    },
    stopBackgroundTokenRefresh() {
      tokens.stopBackgroundRefresh()
    },
    async getAccessToken(appId, clientSecret) {
      return freshToken(appId, clientSecret, roleFor(appId))
    },
    getNextMsgSeq: handwritten.getNextMsgSeq,
    async sendC2CMessage(accessToken, openid, content, msgId, msgSeq, markdown = false, keyboard) {
      const resolvedMsgSeq = msgSeq ?? (msgId ? handwritten.getNextMsgSeq(msgId) : 1)
      const response = await request<MessageResponse>(
        accessToken,
        "POST",
        handwritten.peerPath({ type: "c2c", userId: openid }, "messages"),
        handwritten.buildMessageBody(content, msgId, resolvedMsgSeq, markdown, keyboard),
      )
      sent.notify({ type: "c2c", targetId: openid, response })
      return response
    },
    async sendGroupMessage(accessToken, groupOpenid, content, msgId, msgSeq, markdown = false, keyboard) {
      const resolvedMsgSeq = msgSeq ?? (msgId ? handwritten.getNextMsgSeq(msgId) : 1)
      const response = await request<MessageResponse>(
        accessToken,
        "POST",
        handwritten.peerPath({ type: "group", userId: "", groupId: groupOpenid }, "messages"),
        handwritten.buildMessageBody(content, msgId, resolvedMsgSeq, markdown, keyboard),
      )
      sent.notify({ type: "group", targetId: groupOpenid, response })
      return response
    },
    async sendC2CInputNotify(accessToken, openid, msgId, inputSecond = 60) {
      const msgSeq = msgId ? handwritten.getNextMsgSeq(msgId) : 1
      await request(
        accessToken,
        "POST",
        handwritten.peerPath({ type: "c2c", userId: openid }, "messages"),
        handwritten.buildInputNotifyBody(msgId, msgSeq, inputSecond),
      )
    },
    async recallC2CMessage(accessToken, openid, messageId) {
      await request(accessToken, "DELETE", `${handwritten.peerPath({ type: "c2c", userId: openid }, "messages")}/${messageId}`, undefined, true)
    },
    async uploadQQMedia(accessToken, ctx: MessageContext, mediaOpts) {
      return await request(accessToken, "POST", handwritten.peerPath(ctx, "files"), handwritten.buildMediaUploadBody(mediaOpts))
    },
    async sendQQMediaMessage(accessToken, ctx: MessageContext, fileInfo, content) {
      const response = (await request(
        accessToken,
        "POST",
        handwritten.peerPath(ctx, "messages"),
        handwritten.buildMediaMessageBody(ctx, fileInfo, content),
      )) as MessageResponse
      const target = handwritten.outboundTargetOf(ctx)
      sent.notify({ type: target.type, targetId: target.targetId, response })
      return response
    },
    addSentMessageListener(listener: SentMessageListener) {
      return sent.add(listener)
    },
    startGateway: opts.gateway === "handwritten" ? startGateway : sdkStartGateway,
  }
}
