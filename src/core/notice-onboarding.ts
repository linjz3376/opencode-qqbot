// @input:  node:fs/node:path
// @output: NoticeOnboardingStore, createNoticeOnboardingStore
// @pos:    core - 进度简报首次引导已展示标记存储：角色目录落盘、原子写、重启/换班不重发啰嗦引导

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export interface NoticeOnboardingStore {
  /** 该用户是否已展示过进度引导说明（首次引导已成功发出并落盘后才为 true） */
  hasShownGuide: (userId: string) => boolean
  /** 记录该用户已展示引导并立即原子落盘；返回是否落盘成功 */
  markGuideShown: (userId: string) => boolean
}

/** 创建首次引导标记存储（只记已展示事实，不预占标记，防投递失败误吞首次引导） */
export function createNoticeOnboardingStore(
  filePath?: string,
  opts?: { maxEntries?: number; now?: () => number },
): NoticeOnboardingStore {
  const maxEntries = opts?.maxEntries ?? 500
  const nowFn = opts?.now ?? (() => Date.now())
  const entries = new Map<string, number>()

  if (filePath && existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf-8")) as unknown
      const src = raw && typeof raw === "object" && !Array.isArray(raw) && "users" in raw ? (raw as { users?: unknown }).users : raw
      if (src && typeof src === "object" && !Array.isArray(src)) {
        for (const [uid, ts] of Object.entries(src as Record<string, unknown>)) {
          if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) entries.set(uid, ts)
        }
      }
    } catch {
      /* 文件损坏按空记录起步，不阻断监督 */
    }
  }

  const persist = (): boolean => {
    if (!filePath) return true
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ users: Object.fromEntries(entries) }), "utf-8")
      renameSync(tmp, filePath)
      return true
    } catch {
      return false
    }
  }

  return {
    hasShownGuide(userId: string): boolean {
      return Boolean(userId) && entries.has(userId)
    },
    markGuideShown(userId: string): boolean {
      if (!userId) return false
      if (entries.has(userId)) entries.delete(userId)
      entries.set(userId, nowFn())
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      return persist()
    },
  }
}
