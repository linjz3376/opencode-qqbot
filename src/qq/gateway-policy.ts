// @input:  ./types（MessageContext、InteractionEvent）
// @output: ACTIVE_MSG_CAP, tryClaimActive, releaseActive, InboundOutcome, deliverInboundMessage, dispatchInteraction
// @pos:    qq - 网关入站策略：两种网关实现（手写、官方 SDK）共用的纯逻辑——同 msgId 活跃期防重、
//          空消息与纯表情的受理口径、互动事件「先分发后回应」的顺序。策略只写在这里一份。
import type { InteractionEvent, MessageContext } from "./types.js"

/** 活跃期保护的防御性上限：正常路径靠 finally 释放不会积累；到达上限说明出现泄漏式积压，
 *  此时放弃新增保护（宁可接受极小概率重投，也不无限吞掉新消息）。 */
export const ACTIVE_MSG_CAP = 1000

/**
 * 占位：同 msgId 并发/重入返回 false（RESUME 重回补防御），处理完成后释放，可显式重投。
 * 持久兜底（跨重启、排队中）由 bridge 的在途台账负责。
 */
export function tryClaimActive(active: Set<string>, msgId: string): boolean {
  if (active.has(msgId)) return false
  if (active.size >= ACTIVE_MSG_CAP) return true
  active.add(msgId)
  return true
}

export function releaseActive(active: Set<string>, msgId: string): void {
  active.delete(msgId)
}

export type InboundOutcome = "duplicate" | "empty" | "emoji-only" | "delivered"

export interface InboundDelivery {
  kind: "c2c" | "group"
  message: MessageContext
  /** 平台原始 content：装配后正文为空而原文非空，就是纯表情消息（face 实体被剥离） */
  rawContent: string | undefined
}

/**
 * 受理一条入站消息，单聊与群聊同一口径：
 * 活跃期防重 → 无正文无附件的丢弃；原文非空的纯表情放行给 bridge 的有据提示路径；其余交给 onMessage。处理后释放占位。
 */
export async function deliverInboundMessage(
  delivery: InboundDelivery,
  active: Set<string>,
  onMessage: (message: MessageContext) => Promise<void>,
  log: { info(line: string): void },
): Promise<InboundOutcome> {
  const { message } = delivery
  if (!tryClaimActive(active, message.msgId)) return "duplicate"
  try {
    if (!message.content && !message.attachments?.length) {
      if (delivery.rawContent?.trim()) {
        await onMessage(message)
        return "emoji-only"
      }
      log.info(`${delivery.kind === "group" ? "空群消息丢弃" : "空消息丢弃"}（无内容无附件）: ${message.msgId}`)
      return "empty"
    }
    await onMessage(message)
    return "delivered"
  } finally {
    releaseActive(active, message.msgId)
  }
}

/**
 * 互动事件：先分发业务，再回应。
 * 平台要求 3 秒内回应且同 id 只能回应一次；业务的同步前缀（表单点击落盘等）必须在回应之前完成，
 * 否则「回应后进程崩溃」会丢掉这次点击。所以业务分发是同步调用，抛出的异常接住只记日志，回应照常发出；
 * 业务返回的 Promise 不等待，其失败也只记日志。
 */
export function dispatchInteraction(
  event: InteractionEvent,
  handlers: {
    onInteraction?: (event: InteractionEvent) => void | Promise<void>
    acknowledge: (interactionId: string) => Promise<void>
    onError: (line: string) => void
  },
): void {
  const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  try {
    const pending = handlers.onInteraction?.(event)
    if (pending && typeof pending.then === "function") {
      void pending.then(undefined, (error: unknown) => handlers.onError(`互动业务分发失败: ${errorText(error)}`))
    }
  } catch (error) {
    handlers.onError(`互动业务分发失败: ${errorText(error)}`)
  }
  if (event?.id) {
    void handlers.acknowledge(event.id).catch((error) => handlers.onError(`互动响应失败: ${errorText(error)}`))
  }
}
