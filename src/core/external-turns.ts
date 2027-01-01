// @input:  node:fs/path、./storage（storageFile）
// @output: EXTERNAL_TURNS_FILE, EXTERNAL_TURN_TTL_MS, ExternalTurnRecord, ExternalTurnLog, createExternalTurnLog,
//          readExternalTurns, externalTurnLogFile
// @pos:    core - 外部回合（非 QQ 派发：后台通知、桌面端发起）在途登记处：摘要镜像域写，空闲判据读；文件格式只在本模块
//
// 「空闲」的判据 = QQ 在途台账（core/inflight-journal）为空，且这里没有未过期的外部回合；两类回合都从
// core/bot-control 的 countInflight 这一个出口计入，重启、停止、看门狗与插件巡检共用。
// 两类回合生命周期不同（QQ 回合可对账恢复，外部回合只能等它结束），所以分表登记、同一个判空闲出口。
// 标记只在没等到回合结束事件时残留，超过有效期不再计入。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { storageFile } from "./storage.js"

/** 文件名沿用首次部署时的名字 */
export const EXTERNAL_TURNS_FILE = "mirror-inflight.json"
export const EXTERNAL_TURN_TTL_MS = 30 * 60_000

export interface ExternalTurnRecord {
  sessionId: string
  since: number
}

export interface ExternalTurnLog {
  /** 记一笔；该会话已在册时返回 false */
  mark(sessionId: string): boolean
  /** 清除；原本在册时返回 true */
  clear(sessionId: string): boolean
  /** 清空：上一进程留下的标记不作数 */
  reset(): void
  /** 当前未过期的记录 */
  list(): ExternalTurnRecord[]
}

/** 某个角色（缺省 legacy 根）的外部回合登记文件路径。 */
export function externalTurnLogFile(appId?: string): string {
  return storageFile(EXTERNAL_TURNS_FILE, appId)
}

function isRecord(value: unknown): value is ExternalTurnRecord {
  const rec = value as { sessionId?: unknown; since?: unknown } | null
  return !!rec && typeof rec.sessionId === "string" && rec.sessionId !== "" && typeof rec.since === "number" && Number.isFinite(rec.since)
}

/** 读一个登记文件，返回未过期且字段完整的记录（空闲判据在 CLI 进程里按路径直接读）。文件缺失或损坏按没有处理。 */
export function readExternalTurns(file: string, now = Date.now(), ttlMs = EXTERNAL_TURN_TTL_MS): ExternalTurnRecord[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter(isRecord).filter((record) => now - record.since < ttlMs)
}

export function createExternalTurnLog(file: string, opts: { ttlMs?: number; now?: () => number } = {}): ExternalTurnLog {
  const ttlMs = opts.ttlMs ?? EXTERNAL_TURN_TTL_MS
  const now = opts.now ?? Date.now
  const records = new Map<string, ExternalTurnRecord>()
  for (const record of readExternalTurns(file, now(), ttlMs)) records.set(record.sessionId, record)
  function persist(): void {
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify([...records.values()]), "utf-8")
      renameSync(tmp, file)
    } catch (error) {
      console.error("[external-turns] 外部回合在途标记落盘失败:", error instanceof Error ? error.message : error)
    }
  }
  return {
    mark(sessionId) {
      if (!sessionId) return false
      // 已在册但外部回合仍在活跃推进（step/tool 事件）→ 滚动刷新活跃时刻并落盘（返回 false 保持不重复打新日志），
      // 防长外部回合/单工具长等待超 30min TTL 后在外部进程（看门狗 countInflight 读盘）被误判空闲放行。
      if (records.has(sessionId)) {
        records.set(sessionId, { sessionId, since: now() })
        persist()
        return false
      }
      records.set(sessionId, { sessionId, since: now() })
      persist()
      return true
    },
    clear(sessionId) {
      if (!records.delete(sessionId)) return false
      persist()
      return true
    },
    reset() {
      if (records.size === 0) return
      records.clear()
      persist()
    },
    list() {
      return [...records.values()].filter((record) => now() - record.since < ttlMs)
    },
  }
}
