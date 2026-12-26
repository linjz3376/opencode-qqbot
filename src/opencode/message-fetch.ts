// @input:  最小会话消息接口 SessionMessagesLike（只依赖 client.session.messages 形状，不反向 import client 类型）
// @output: fetchSessionPage, fetchSessionWindow, fetchSessionHistory, MESSAGE_PAGE_LIMIT, SESSION_HISTORY_MAX_PAGES
// @pos:    opencode层 - 会话消息分页/窗口抓取唯一 IO 出口（除 client.ts 底层方法定义外，业务层只经本模块读消息）
//
// 引擎约束：GET /session/:id/message 缺省降序、默认页 50、limit 硬上限 200（超限 400）；cursor.next 向更旧翻页。
// 本模块统一封装三种明确用途：①单页（limit 夹紧 ≤200）②回合窗口（带锚点缺失自动向更旧补抓）③多页历史（去重拼接）。

import { needOlderMessagesPage } from "../core/message-order.js"

export const MESSAGE_PAGE_LIMIT = 200
export const SESSION_HISTORY_MAX_PAGES = 10
export const TURN_WINDOW_MAX_EXTRA_PAGES = 5

export interface PageQuery {
  limit: number
  cursor?: string
}

export interface PageResult<T> {
  data?: T[]
  cursor?: { next?: string }
}

export interface SessionMessagesLike<T = unknown> {
  messages(opts: { path: { id: string }; query?: PageQuery }): Promise<PageResult<T>>
}

function clampLimit(n: number | undefined): number {
  const v = typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : MESSAGE_PAGE_LIMIT
  return Math.min(MESSAGE_PAGE_LIMIT, Math.max(1, v))
}

function appendDedup<T extends { id?: string }>(target: T[], items: readonly T[], seen: Set<string>): void {
  for (const m of items) {
    if (m.id) {
      if (seen.has(m.id)) continue
      seen.add(m.id)
    }
    target.push(m)
  }
}

/** 单页读取（limit 夹紧到 1 至 200，缺省 200）。 */
export async function fetchSessionPage<T extends { id?: string }>(
  session: SessionMessagesLike<T>,
  sessionId: string,
  limit?: number,
): Promise<T[]> {
  const res = await session.messages({ path: { id: sessionId }, query: { limit: clampLimit(limit) } })
  return res?.data ?? []
}

/**
 * 回合窗口读取：先拉一页 200 条；若传入 anchor（promptId/baseline）且窗口内锚点 user 被挤出当前页，
 * 经 cursor.next 向更旧补抓最多 maxExtraPages 页（默认 5），全程按消息 id 去重。
 */
export async function fetchSessionWindow<T extends { id?: string }>(
  session: SessionMessagesLike<T>,
  sessionId: string,
  anchor?: { promptId?: string; baseline?: number },
  opts?: { maxExtraPages?: number },
): Promise<T[]> {
  const first = await session.messages({ path: { id: sessionId }, query: { limit: MESSAGE_PAGE_LIMIT } })
  const all: T[] = []
  const seen = new Set<string>()
  const firstItems = first?.data ?? []
  appendDedup(all, firstItems, seen)
  let nextCursor = first?.cursor?.next
  if (!anchor) return all

  const promptId = anchor.promptId ?? ""
  const baseline = anchor.baseline ?? 0
  const maxExtra = opts?.maxExtraPages ?? TURN_WINDOW_MAX_EXTRA_PAGES
  let extra = 0
  while (needOlderMessagesPage(all, promptId, baseline, nextCursor) && extra < maxExtra) {
    const more = await session.messages({
      path: { id: sessionId },
      query: { limit: MESSAGE_PAGE_LIMIT, cursor: nextCursor },
    })
    const items = more?.data ?? []
    if (items.length === 0) break
    appendDedup(all, items, seen)
    extra++
    const nextAfter = more?.cursor?.next
    if (nextAfter === nextCursor) break
    nextCursor = nextAfter
  }
  return all
}

/** 多页历史读取：向更旧最多拉 maxPages 页（默认 10 页 = 上限 2000 条），按 id 去重并保持服务端返回顺序。 */
export async function fetchSessionHistory<T extends { id?: string }>(
  session: SessionMessagesLike<T>,
  sessionId: string,
  opts?: { maxPages?: number },
): Promise<T[]> {
  const maxPages = opts?.maxPages ?? SESSION_HISTORY_MAX_PAGES
  const all: T[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const res = await session.messages({ path: { id: sessionId }, query: { limit: MESSAGE_PAGE_LIMIT, cursor } })
    const items = res?.data ?? []
    appendDedup(all, items, seen)
    const next = res?.cursor?.next
    if (!next || next === cursor || items.length === 0) break
    cursor = next
  }
  return all
}
