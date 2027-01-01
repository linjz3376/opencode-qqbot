// @input:  node:fs/node:path, ./bg-notify (BgNotifyProfile, resolveNotifyProfile)
// @output: NotifyPrefStore, createNotifyPrefStore, parseNotifyProfileArg, NOTIFY_PROFILE_LABELS
// @pos:    core - 用户级后台通知偏好存储：角色目录落盘、原子写、重启保留

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { BgNotifyProfile } from "./bg-notify.js"

export const NOTIFY_PROFILE_LABELS: Record<BgNotifyProfile, string> = {
  quiet: "手动静音（仅你主动设置时不发过程提醒，只发结果与审批）",
  normal: "标准（默认推送：每 15 分钟进度心跳；无工具在跑且零进展满 30 分钟提示最多 3 次；默认无免打扰）",
  verbose: "详细（同标准 15 分钟进度心跳与 30 分钟零进展提示，附动作详情；默认无免打扰）",
}

/** 解析 /notify 参数；null=非法参数（不改动现有设置）。on 等价 normal，off 等价 quiet，reset 恢复全局默认。 */
export function parseNotifyProfileArg(args: string): BgNotifyProfile | "reset" | "query" | null {
  const raw = args.trim().toLowerCase()
  if (!raw) return "query"
  if (raw === "reset" || raw === "default" || raw === "默认") return "reset"
  if (raw === "on" || raw === "normal" || raw === "标准") return "normal"
  if (raw === "off" || raw === "quiet" || raw === "静默") return "quiet"
  if (raw === "verbose" || raw === "详细") return "verbose"
  return null
}

export interface NotifyPrefStore {
  /** 该用户生效模式：有用户级覆盖用覆盖，否则用全局默认。 */
  profileOf: (userId: string) => BgNotifyProfile
  /** 是否有用户级覆盖（区别于全局默认）。 */
  hasOverride: (userId: string) => boolean
  /** 设置用户级偏好并立即原子落盘；传 null 清除覆盖回到全局默认。返回落盘是否成功。 */
  setProfile: (userId: string, profile: BgNotifyProfile | null) => boolean
  size: () => number
}

export function createNotifyPrefStore(
  filePath?: string,
  defaultProfile: BgNotifyProfile = "normal",
  opts?: { maxEntries?: number },
): NotifyPrefStore {
  const maxEntries = opts?.maxEntries ?? 500
  const users = new Map<string, BgNotifyProfile>()

  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as { users?: unknown } | unknown
      const src =
        parsed && typeof parsed === "object" && !Array.isArray(parsed) && "users" in parsed
          ? (parsed as { users?: unknown }).users
          : parsed
      if (src && typeof src === "object" && !Array.isArray(src)) {
        for (const [uid, val] of Object.entries(src as Record<string, unknown>)) {
          if (typeof val !== "string") continue
          const v = val.trim().toLowerCase()
          if (v === "quiet" || v === "normal" || v === "verbose") users.set(uid, v)
        }
      }
    } catch (error) {
      console.warn("[notify-prefs] 读取 notify-prefs.json 失败，按空覆盖启动:", error instanceof Error ? error.message : error)
    }
  }

  function persist(): boolean {
    if (!filePath) return true
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, users: Object.fromEntries(users) }, null, 2), "utf-8")
      renameSync(tmp, filePath)
      return true
    } catch (error) {
      console.warn("[notify-prefs] 落盘失败:", error instanceof Error ? error.message : error)
      return false
    }
  }

  return {
    profileOf(userId) {
      return users.get(userId) ?? defaultProfile
    },
    hasOverride(userId) {
      return users.has(userId)
    },
    setProfile(userId, profile) {
      if (profile === null) {
        if (!users.has(userId)) return true
        users.delete(userId)
        return persist()
      }
      users.delete(userId)
      users.set(userId, profile)
      while (users.size > maxEntries) {
        const oldest = users.keys().next().value as string | undefined
        if (!oldest) break
        users.delete(oldest)
      }
      return persist()
    },
    size() {
      return users.size
    },
  }
}
