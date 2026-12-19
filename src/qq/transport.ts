// @input:  ./api（手写协议层）、./gateway、./types
// @output: QQTransport, createHandwrittenTransport, getTransport, setTransport
// @pos:    qq - 传输层接缝：业务只依赖本接口，不直接引用协议层实现
//
// 换官方 SDK（@tencent-connect/qqbot-nodejs）分三步：①抽接口（本文件，不改行为）；②SDK 实现，先放在开关后；
// ③ 真机全链路验收通过后切为缺省（QQ_TRANSPORT=handwritten 回退到本文件装配的手写实现）。接口按业务现有调用面定义，
// 成员类型直接取自手写实现的函数类型，避免签名漂移；第二步的实现必须满足同一组签名。
import * as api from "./api.js"
import { startGateway } from "./gateway.js"

/** 传输层接口：鉴权与底座、文本与富媒体发送、撤回、发送回执、网关。 */
export interface QQTransport {
  registerAppEnv: typeof api.registerAppEnv
  startBackgroundTokenRefresh: typeof api.startBackgroundTokenRefresh
  stopBackgroundTokenRefresh: typeof api.stopBackgroundTokenRefresh
  getAccessToken: typeof api.getAccessToken
  getNextMsgSeq: typeof api.getNextMsgSeq
  sendC2CMessage: typeof api.sendC2CMessage
  sendGroupMessage: typeof api.sendGroupMessage
  sendC2CInputNotify: typeof api.sendC2CInputNotify
  recallC2CMessage: typeof api.recallC2CMessage
  uploadQQMedia: typeof api.uploadQQMedia
  sendQQMediaMessage: typeof api.sendQQMediaMessage
  addSentMessageListener: typeof api.addSentMessageListener
  startGateway: typeof startGateway
}

/** 手写协议层实现（QQ_TRANSPORT=handwritten 时的回退实现；getTransport() 未显式设置时也是它）。 */
export function createHandwrittenTransport(): QQTransport {
  return {
    registerAppEnv: api.registerAppEnv,
    startBackgroundTokenRefresh: api.startBackgroundTokenRefresh,
    stopBackgroundTokenRefresh: api.stopBackgroundTokenRefresh,
    getAccessToken: api.getAccessToken,
    getNextMsgSeq: api.getNextMsgSeq,
    sendC2CMessage: api.sendC2CMessage,
    sendGroupMessage: api.sendGroupMessage,
    sendC2CInputNotify: api.sendC2CInputNotify,
    recallC2CMessage: api.recallC2CMessage,
    uploadQQMedia: api.uploadQQMedia,
    sendQQMediaMessage: api.sendQQMediaMessage,
    addSentMessageListener: api.addSentMessageListener,
    startGateway,
  }
}

let current: QQTransport | null = null

/** 当前传输层；未显式设置时用手写协议层。 */
export function getTransport(): QQTransport {
  if (!current) current = createHandwrittenTransport()
  return current
}

/** 替换传输层（第二步的开关与测试用）；传 null 恢复手写实现。 */
export function setTransport(next: QQTransport | null): void {
  current = next
}
