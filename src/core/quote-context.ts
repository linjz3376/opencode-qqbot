// @input:  ../qq/media（PreparedAttachments 类型）、../qq/types（MessageAttachment）
// @output: QUOTED_ATTACHMENTS_MAX, quotedAttachmentsOf, buildQuotedContext
// @pos:    core - 引用上下文：被引消息的附件也交给模型（学习 openclaw 7a0b2a1，owner 2026-12-20 裁定）
//
// 引用双通道：QQ 事件内嵌（message_type=103 的 msg_elements）优先，本地缓存兜底。
// 文本一直有；2026-12-20 起附件也有——被引消息带图片或文件时，引用它提问，模型能直接看到。
// 附件与本条消息自己的附件走同一通道（图片给模型看、文件提取文本）；QQ 的附件地址是短时效的签名 URL，
// 引用太早的消息会下载失败，此时只留一句失败备注，不中断回合。

import type { PreparedAttachments } from "../qq/media.js"
import type { MessageAttachment } from "../qq/types.js"

/** 被引消息最多带入的附件数：再多就只留备注，防 prompt 膨胀 */
export const QUOTED_ATTACHMENTS_MAX = 3

/** 被引消息的附件：缓存命中用缓存的；否则看事件内嵌；都没有返回 undefined */
export function quotedAttachmentsOf(
  cached: { attachments?: MessageAttachment[] } | null | undefined,
  embedded: MessageAttachment[] | null | undefined,
): MessageAttachment[] | undefined {
  const source = cached?.attachments?.length ? cached.attachments : embedded?.length ? embedded : undefined
  return source ? source.slice(0, QUOTED_ATTACHMENTS_MAX) : undefined
}

/**
 * 引用上文在 prompt 里的样子：引用块 + 附件（文件交给 prompt 的 files 参数，备注进正文）。
 * 纯函数：附件怎么下载在 bridge（prepareQQAttachments），这里只管拼。
 */
export function buildQuotedContext(
  quoteText: string | undefined,
  attachmentCount: number,
  prepared: PreparedAttachments,
): { text: string; files: PreparedAttachments["files"] } {
  const lines: string[] = []
  if (quoteText) lines.push(`> 引用上文：${quoteText}`)
  const notes = [...prepared.notes]
  const images = prepared.files.filter((f) => f.uri.startsWith("data:image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name ?? "")).length
  if (prepared.files.length && !notes.length) {
    lines.push(`> 引用消息的附件（${attachmentCount} 个）：${images > 0 ? `${images} 张图片已附上，直接看图回答` : "文件已附上"}`)
  } else if (notes.length) {
    lines.push(`> 引用消息的附件（${attachmentCount} 个）：${notes.join("；")}`)
  } else if (attachmentCount > 0) {
    lines.push(`> 引用消息带了 ${attachmentCount} 个附件，但都没能取到，无法查看`)
  }
  return { text: lines.join("\n\n"), files: prepared.files }
}
