// @input:  ./throttled-store、./storage（storageRoot）、process.env（QQ_INBOUND_DEDUPE_HOURS）
// @output: createReplayGuard, replayGuardPath, replayWindowMs, REPLAY_CLAIMED_TTL_MS
// @pos:    core - 入站重放闸：同一条消息（按 msgId）在窗口内只处理一次
//
// 口径对齐腾讯官方参考实现（openclaw-qqbot ingress-dedupe）：认领 → 处理 → 提交；处理失败释放认领，
// 重放允许再来；账本不可用时照常处理。补的是「已处理完毕后的同 id 重放」——平台重放（RESUME 回补、
// 重试）落在在途台账空档时会二次派发（DEF-20261110-2）；在途窗口内的并发去重仍由 K1/K2 负责。
// 窗口：已提交条目默认保留 24 小时（QQ_INBOUND_DEDUPE_HOURS，<=0 关闭本闸）；认领未提交的条目
// 10 分钟后视为处理方已死，允许重新认领。
import { join } from "path"
import { storageRoot } from "./storage.js"
import { createThrottledStore } from "./throttled-store.js"

export const REPLAY_DONE_TTL_MS = 24 * 60 * 60_000
export const REPLAY_CLAIMED_TTL_MS = 10 * 60_000
export const REPLAY_MAX_ENTRIES = 10_000

type ReplayState = "claimed" | "done"
interface ReplayDocument {
  version: 1
  entries: Record<string, { state: ReplayState; at: number }>
}

export type ReplayClaim =
  | { kind: "claimed"; commit: () => void; release: () => void }
  | { kind: "duplicate" }
  | { kind: "in-progress" }

export interface ReplayGuard {
  claim(msgId: string): ReplayClaim
  /** 按消息处理一次：重复到达或处理中则跳过并返回 false；处理抛错则释放认领并把错误抛回。 */
  run(msgId: string | undefined, process: () => Promise<void>): Promise<boolean>
  size(): number
  close(): void
}

/** 重放窗口（毫秒）：QQ_INBOUND_DEDUPE_HOURS，默认 24；<=0 关闭本闸。 */
export function replayWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.QQ_INBOUND_DEDUPE_HOURS ?? "").trim()
  if (!raw) return REPLAY_DONE_TTL_MS
  const hours = Number(raw)
  if (!Number.isFinite(hours)) return REPLAY_DONE_TTL_MS
  return hours <= 0 ? 0 : hours * 60 * 60_000
}

export function replayGuardPath(appId?: string): string {
  return join(storageRoot(appId), "replay-guard.json")
}

export function createReplayGuard(opts: {
  filePath?: string
  doneTtlMs?: number
  claimedTtlMs?: number
  maxEntries?: number
  now?: () => number
  onError?: (operation: "load" | "save", error: unknown) => void
}): ReplayGuard {
  const now = opts.now ?? Date.now
  const doneTtlMs = opts.doneTtlMs ?? replayWindowMs()
  const claimedTtlMs = opts.claimedTtlMs ?? REPLAY_CLAIMED_TTL_MS
  const maxEntries = opts.maxEntries ?? REPLAY_MAX_ENTRIES
  const store = createThrottledStore<ReplayDocument>({
    filePath: opts.filePath ?? replayGuardPath(),
    defaultValue: () => ({ version: 1, entries: {} }),
    parse: (raw) => {
      const parsed = JSON.parse(raw) as Partial<ReplayDocument>
      if (parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) return undefined
      return { version: 1, entries: parsed.entries as ReplayDocument["entries"] }
    },
    onError: opts.onError ?? ((operation, error) => console.error(`[replay-guard] 账本${operation === "load" ? "加载" : "落盘"}失败，本闸按内存账继续:`, error instanceof Error ? error.message : error)),
  })

  /** 就地清过期与超量（Record 保持插入序，超量时删最早的键）。 */
  function prune(entries: ReplayDocument["entries"]): void {
    const t = now()
    for (const [key, item] of Object.entries(entries)) {
      const ttl = item?.state === "done" ? doneTtlMs : claimedTtlMs
      if (!item || typeof item.at !== "number" || item.at > t || t - item.at >= ttl) delete entries[key]
    }
    const keys = Object.keys(entries)
    for (let i = 0; i < keys.length - maxEntries; i++) delete entries[keys[i]]
  }

  function claim(msgId: string): ReplayClaim {
    if (doneTtlMs <= 0) return { kind: "claimed", commit: () => {}, release: () => {} }
    const entries = store.value.entries
    prune(entries)
    const existing = entries[msgId]
    if (existing) return existing.state === "done" ? { kind: "duplicate" } : { kind: "in-progress" }
    entries[msgId] = { state: "claimed", at: now() }
    prune(entries)
    store.flushSoon()
    let settled = false
    return {
      kind: "claimed",
      commit: () => {
        if (settled) return
        settled = true
        const item = entries[msgId]
        if (item && item.state === "claimed") {
          item.state = "done"
          item.at = now()
        }
        store.flushSoon()
      },
      release: () => {
        if (settled) return
        settled = true
        const item = entries[msgId]
        if (item && item.state === "claimed") delete entries[msgId]
        store.flushSoon()
      },
    }
  }

  return {
    claim,
    async run(msgId, process) {
      if (!msgId) {
        await process()
        return true
      }
      const handle = claim(msgId)
      if (handle.kind !== "claimed") {
        console.log(`[replay-guard] 重放消息已跳过 kind=${handle.kind} msgId=${msgId.slice(0, 12)}…`)
        return false
      }
      try {
        await process()
      } catch (error) {
        handle.release()
        throw error
      }
      handle.commit()
      return true
    },
    size: () => Object.keys(store.value.entries).length,
    close: () => store.close(),
  }
}
