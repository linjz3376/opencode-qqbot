// @input:  ./throttled-store、./storage（storageRoot）、../qq/types（MessageContext）
// @output: getSentIndex, createSentIndex, sentTargetOf, recordSentReceipt, RECALL_WINDOW_MS, SENT_RETENTION_MS
// @pos:    core - 已发消息索引：机器人自己发出的消息（id 与引用索引）→ 发送目标
//
// 用途：①撤回的所有权判定与「最近几条」；②识别用户长按引用的是机器人自己的消息，并把消息 id 交给模型。
// 平台时限（QQ 官方文档）：发送超过 2 分钟的消息不可撤回——索引只保留最近 10 分钟、每目标 100 条。
// 进程级共享一份（与 heartbeat、openqq.log 同口径，不按角色分桶）：多角色同进程时各角色共用。
import { join } from "path"
import type { MessageContext } from "../qq/types.js"
import { storageRoot } from "./storage.js"
import { createThrottledStore } from "./throttled-store.js"

export const RECALL_WINDOW_MS = 2 * 60_000
export const SENT_RETENTION_MS = 10 * 60_000
export const SENT_MAX_PER_TARGET = 100

export interface SentRecord {
  /** 发送响应 id：撤回接口的入参 */
  id: string
  /** 发送响应 ext_info.ref_idx：用户长按引用这条消息时，入站带的是它 */
  refIdx?: string
  at: number
}

type SentDocument = { version: 1; targets: Record<string, SentRecord[]> }

export type SentTarget = string

/** 发送目标键：单聊 c2c:<openid>，群聊 group:<group_openid> */
export function sentTargetOf(target: Pick<MessageContext, "type" | "userId" | "groupId">): SentTarget {
  return target.type === "group" ? `group:${target.groupId ?? ""}` : `c2c:${target.userId}`
}

export interface SentIndex {
  record(target: SentTarget, rec: SentRecord): void
  /** 按消息 id 或引用索引查 */
  find(target: SentTarget, idOrRef: string): SentRecord | undefined
  /** 该目标最近发出的消息，按时间升序 */
  recent(target: SentTarget): SentRecord[]
  size(): number
}

export function createSentIndex(opts: {
  filePath: string
  retentionMs?: number
  maxPerTarget?: number
  now?: () => number
  onError?: (operation: "load" | "save", error: unknown) => void
}): SentIndex {
  const now = opts.now ?? Date.now
  const retentionMs = opts.retentionMs ?? SENT_RETENTION_MS
  const maxPerTarget = opts.maxPerTarget ?? SENT_MAX_PER_TARGET
  const store = createThrottledStore<SentDocument>({
    filePath: opts.filePath,
    defaultValue: () => ({ version: 1, targets: {} }),
    parse: (raw) => {
      const parsed = JSON.parse(raw) as Partial<SentDocument>
      if (parsed.version !== 1 || typeof parsed.targets !== "object" || parsed.targets === null) return undefined
      return { version: 1, targets: parsed.targets as SentDocument["targets"] }
    },
    onError: opts.onError ?? ((operation, error) => console.error(`[sent-index] 索引${operation === "load" ? "加载" : "落盘"}失败，按内存索引继续:`, error instanceof Error ? error.message : error)),
  })

  function fresh(list: unknown): SentRecord[] {
    const t = now()
    if (!Array.isArray(list)) return []
    return (list as SentRecord[])
      .filter((r) => !!r && typeof r.id === "string" && typeof r.at === "number" && r.at <= t && t - r.at < retentionMs)
      .slice(-maxPerTarget)
  }

  return {
    record(target, rec) {
      const list = fresh(store.value.targets[target]).filter((r) => r.id !== rec.id)
      list.push({ id: rec.id, ...(rec.refIdx ? { refIdx: rec.refIdx } : {}), at: rec.at })
      store.value.targets[target] = list.slice(-maxPerTarget)
      for (const [key, value] of Object.entries(store.value.targets)) {
        if (!Array.isArray(value) || fresh(value).length === 0) delete store.value.targets[key]
      }
      store.flushSoon()
    },
    find(target, idOrRef) {
      if (!idOrRef) return undefined
      const hit = fresh(store.value.targets[target]).find((r) => r.id === idOrRef || r.refIdx === idOrRef)
      return hit ? { ...hit } : undefined
    },
    recent(target) {
      return fresh(store.value.targets[target]).map((r) => ({ ...r }))
    },
    size: () => Object.values(store.value.targets).reduce((n, list) => n + fresh(list).length, 0),
  }
}

let singleton: SentIndex | null = null

/** 进程级共享索引（数据根下 sent-index.json）。 */
export function getSentIndex(): SentIndex {
  if (!singleton) singleton = createSentIndex({ filePath: join(storageRoot(), "sent-index.json") })
  return singleton
}

/**
 * 传输层的发送回执 → 已发消息索引：文字、选项卡、图片与文件同一出口。
 * bridge 装配时把它登记为传输层的发送成功监听；回执没有消息 id 的不登记。
 */
export function recordSentReceipt(info: {
  type: "c2c" | "group"
  targetId: string
  response: { id?: unknown; ext_info?: { ref_idx?: string } }
}): void {
  if (typeof info.response?.id !== "string" || !info.response.id) return
  const target =
    info.type === "group"
      ? sentTargetOf({ type: "group", userId: "", groupId: info.targetId })
      : sentTargetOf({ type: "c2c", userId: info.targetId })
  getSentIndex().record(target, {
    id: info.response.id,
    ...(info.response.ext_info?.ref_idx ? { refIdx: info.response.ext_info.ref_idx } : {}),
    at: Date.now(),
  })
}
