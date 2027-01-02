// @input:  ../qq/api (InlineKeyboard, KeyboardButton 类型), ./button-group (buttonGroupEnabled)
// @output: NotifyButtonData, NotifyAction, encodeNotifyButtonData, decodeNotifyButtonData,
//          buildNotifyKeyboard, resolveNotifyButtonsEnabled, NotifyCardEntry, NotifyCardLedger, createNotifyCardLedger
// @pos:    core - 后台通知行动按钮卡：按钮编解码、键盘构造、单用账本（纯逻辑零 IO）
//
// 按钮形状对齐 core/busy-choice.ts 与 core/card-approval.ts 已验证契约：
// - 按钮 id 只用 ASCII 且卡内唯一；click_limit=1；permission {type:2} 不带 specify_user_ids；
// - 同组 group_id 用固定短纯字母常量 "notify"（点一个其余由 QQ 置灰），QQ_BUTTON_GROUP=0/off 关闭；
// - 卡片与文字降级给同一组事实（正文自带 /progress 与 /notify 口令），平台拒收键盘时统一投递层自动回退纯文本；
// - 按钮只做非破坏性行为：查进度（只读回查）与静音提醒（偏好落盘）。中止与续作留在 /stop 与普通文字指令，防半截竞态。
// - 互动 ACK 由 gateway-policy.dispatchInteraction 统一在同步业务前缀后发送，本模块不发 ACK。

import type { InlineKeyboard, KeyboardButton } from "../qq/api.js"
import { buttonGroupEnabled } from "./button-group.js"
import type { MessageContext } from "../qq/types.js"

export type NotifyAction = "progress" | "mute"

export interface NotifyButtonData {
  t: "notify"
  /** 卡片随机 id（点完一次即作废，旧卡点击拒识） */
  r: string
  d: NotifyAction
}

export function encodeNotifyButtonData(data: NotifyButtonData): string {
  return JSON.stringify(data)
}

export function decodeNotifyButtonData(raw: string | undefined): NotifyButtonData | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<NotifyButtonData>
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      parsed.t === "notify" &&
      typeof parsed.r === "string" &&
      parsed.r.length > 0 &&
      parsed.r.length <= 80 &&
      (parsed.d === "progress" || parsed.d === "mute")
    ) {
      return parsed as NotifyButtonData
    }
  } catch {
    // 非本域数据一律忽略
  }
  return undefined
}

/** QQ 按钮 label 长度限制（与 card-approval / busy-choice 同源 10 字符）。 */
export const NOTIFY_BUTTON_LABEL_MAX = 10

function clipLabel(text: string): string {
  return text.length > NOTIFY_BUTTON_LABEL_MAX ? text.slice(0, NOTIFY_BUTTON_LABEL_MAX - 1) + "…" : text
}

/** 通知卡键盘：单行【查看进度】+【静音提醒】（四字对齐；muteButton=false 时只放【查看进度】）。 */
export function buildNotifyKeyboard(cardId: string, opts?: { muteButton?: boolean }): InlineKeyboard {
  const make = (d: NotifyAction): KeyboardButton => {
    const isProgress = d === "progress"
    return {
      id: isProgress ? "notify-progress" : "notify-mute",
      render_data: {
        label: clipLabel(isProgress ? "查看进度" : "静音提醒"),
        visited_label: clipLabel(isProgress ? "✓ 已发送进度" : "✓ 已静音"),
        style: isProgress ? 1 : 0,
      },
      action: { type: 1, permission: { type: 2 }, data: encodeNotifyButtonData({ t: "notify", r: cardId, d }), click_limit: 1 },
      ...(buttonGroupEnabled() ? { group_id: "notify" } : {}),
    }
  }
  const buttons = opts?.muteButton === false ? [make("progress")] : [make("progress"), make("mute")]
  return { content: { rows: [{ buttons }] } }
}

/** QQ_NOTIFY_CARD_BUTTONS：默认开；"0"/"off"/"false" 关闭按钮（平台拒收时的应急开关）。 */
export function resolveNotifyButtonsEnabled(envValue?: string | null): boolean {
  const raw = (envValue ?? "").trim().toLowerCase()
  return !(raw === "0" || raw === "off" || raw === "false")
}

export interface NotifyCardEntry {
  id: string
  userId: string
  sessionId: string
  ctx: MessageContext
  createdAt: number
}

export interface NotifyCardLedger {
  /** 登记一张带按钮通知卡，返回随机卡 id。 */
  register: (input: { userId: string; sessionId: string; ctx: MessageContext }) => string
  /** 只读看一眼（用于先验本人再消费，防别人点击误消费主人的卡）。 */
  peek: (cardId: string) => NotifyCardEntry | undefined
  /** 核对主人后取走（单用：一次有效）。 */
  take: (cardId: string) => NotifyCardEntry | undefined
  size: () => number
}

export function createNotifyCardLedger(
  opts?: {
    now?: () => number
    ttlMs?: number
    maxEntries?: number
    newId?: () => string
  },
): NotifyCardLedger {
  const now = opts?.now ?? Date.now
  const ttlMs = opts?.ttlMs ?? 6 * 3_600_000
  const maxEntries = opts?.maxEntries ?? 200
  const newId =
    opts?.newId ?? (() => `ntf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`)
  const map = new Map<string, NotifyCardEntry>()

  function prune(): void {
    const t = now()
    for (const [id, entry] of map) {
      if (t - entry.createdAt > ttlMs) map.delete(id)
    }
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value as string | undefined
      if (!oldest) break
      map.delete(oldest)
    }
  }

  return {
    register(input) {
      prune()
      const id = newId()
      map.set(id, { id, userId: input.userId, sessionId: input.sessionId, ctx: input.ctx, createdAt: now() })
      prune()
      return id
    },
    peek(cardId) {
      prune()
      return map.get(cardId)
    },
    take(cardId) {
      prune()
      const entry = map.get(cardId)
      if (entry) map.delete(cardId)
      return entry
    },
    size() {
      prune()
      return map.size
    },
  }
}
