// @input:  ./api（MessageResponse 类型）
// @output: SentReceipt, SentMessageListener, SentNotifier, createSentNotifier
// @pos:    qq - 发送成功回执的分发：两种传输实现共用
//
// 撤回与「用户引用的是机器人自己的消息」识别，都需要知道自己发出过的消息。文字、选项卡、图片与文件
// 的回执都从这里分发给监听方（bridge 装配时登记「回执 → 已发消息索引」）；监听抛错只记日志，绝不影响已完成的发送。

import type { MessageResponse } from "./api.js"

export interface SentReceipt {
  type: "c2c" | "group"
  targetId: string
  response: MessageResponse
}

export type SentMessageListener = (info: SentReceipt) => void

export interface SentNotifier {
  /** 登记监听；返回取消函数 */
  add(listener: SentMessageListener): () => void
  /** 分发一条回执；响应没有消息 id 的不分发 */
  notify(info: SentReceipt): void
}

export function createSentNotifier(logPrefix: string): SentNotifier {
  const listeners = new Set<SentMessageListener>()
  return {
    add(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify(info) {
      if (!info.response || typeof info.response.id !== "string") return
      for (const listener of listeners) {
        try {
          listener(info)
        } catch (error) {
          console.error(`${logPrefix} 发送回执监听失败（消息已发送）:`, error instanceof Error ? error.message : error)
        }
      }
    },
  }
}
