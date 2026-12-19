// @input:  纯文本 + setTimeout（调度器）+ node:fs/path（落盘，可选）
// @output: parseCronReminder / resolveAt / ReminderScheduler / REMINDER_LATE_GRACE_MS
// @pos:    core - 定时提醒（2026-11-23 学习参考 Y-1，源=openclaw outbound/cron-scheduler.ts P0）
//
// 触发形态（AI 在正文内嵌标记，与 openclaw 同款）：
//   QQBOT_PAYLOAD: {"type":"cron_reminder","at":"in 30m","text":"去开评审会"}
// at 支持：ISO 8601 / Unix ms（>1e12）/ "in Nm/Nh/Nd"；过去时刻拒收。
// 标记从用户可见正文剥离（不留脚手架痕迹）；剥完为空则以确认句回执。
// 单次提醒（setTimeout）；2026-12-20 起在册提醒落盘，重启后重新上弦（过点 30 分钟内的补投，更早的丢弃）；
// 每用户同时在册上限防标记轰炸。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** 解析 cron 标记（纯函数供测试）。命中并合法 → 绝对时刻/提醒文本/剥净正文；否则 null。 */
export function parseCronReminder(
  text: string,
  now: number,
): { atMs: number; reminderText: string; cleanedText: string } | null {
  const m = /QQBOT_PAYLOAD:\s*(\{[\s\S]*?\})/.exec(text)
  if (!m) return null
  let payload: { type?: unknown; at?: unknown; text?: unknown }
  try {
    payload = JSON.parse(m[1]) as typeof payload
  } catch {
    return null
  }
  if (payload?.type !== "cron_reminder") return null
  const reminderText = typeof payload.text === "string" ? payload.text.trim().slice(0, 200) : ""
  if (!reminderText) return null
  const atMs = resolveAt(payload.at, now)
  if (atMs === null || atMs <= now + 5_000) return null
  // 剥净：含标记的整行移除，残余空行收敛
  const cleanedText = text
    .split("\n")
    .filter((line) => !line.includes("QQBOT_PAYLOAD:"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return { atMs, reminderText, cleanedText }
}

/** at 字段解析（纯函数）：ISO / Unix ms / "in Nm|Nh|Nd"。 */
export function resolveAt(at: unknown, now: number): number | null {
  if (typeof at === "number" && Number.isFinite(at)) {
    return at > 1e12 ? at : null // 小于 1e12 按秒记的可能性不存在于本域，拒收防误用
  }
  if (typeof at !== "string") return null
  const rel = /^in\s+(\d+)\s*([mhd])$/i.exec(at.trim())
  if (rel) {
    const n = Number(rel[1])
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2].toLowerCase()] ?? 0
    return now + n * unit
  }
  const t = Date.parse(at)
  return Number.isNaN(t) ? null : t
}

/** 过点补投的宽限：重启前已到点但没超宽限的提醒启动时立即补投，再早的丢弃。 */
export const REMINDER_LATE_GRACE_MS = 30 * 60_000

/** 落盘的一条在册提醒（重启后按它重新上弦） */
interface StoredReminder {
  userId: string
  atMs: number
  text: string
}

export interface ReminderSchedulerOptions {
  /** 在册提醒的落盘文件；不传则纯内存态（测试用） */
  storeFile?: string
  /** 重新上弦与补投用的投递函数；落盘时必传，否则过点的提醒只能丢弃 */
  deliver?: (userId: string, text: string) => void
}

function readReminderStore(file: string): StoredReminder[] {
  try {
    if (!existsSync(file)) return []
    // 手工编辑常带 BOM，先剥（与 sessions.json 同款处理）
    const raw: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (r): r is StoredReminder =>
        !!r && typeof r.userId === "string" && typeof r.atMs === "number" && Number.isFinite(r.atMs) && typeof r.text === "string" && !!r.text.trim(),
    )
  } catch (error) {
    console.error("[cron] 提醒落盘读取失败（按空处理）:", error)
    return []
  }
}

function writeReminderStore(file: string, records: StoredReminder[]): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(records), "utf8")
    renameSync(tmp, file)
  } catch (error) {
    console.error("[cron] 提醒落盘失败:", error)
  }
}

/** 单次提醒调度：每用户同时在册上限（防标记轰炸），到点投递并出册；配了落盘文件则重启后重新上弦。 */
export class ReminderScheduler {
  private readonly pending = new Map<string, Set<ReturnType<typeof setTimeout>>>()
  /** 在册提醒（落盘的来源），键=定时器 */
  private readonly records = new Map<ReturnType<typeof setTimeout>, StoredReminder>()
  constructor(
    private readonly maxPerUser = 10,
    private readonly opts: ReminderSchedulerOptions = {},
  ) {
    if (opts.storeFile) this.rearm()
  }

  /** 注册。返回 false=被拒（超上限/参数非法），调用方如实回执。 */
  schedule(userId: string, atMs: number, text: string, deliver: (userId: string, text: string) => void): boolean {
    if (!userId || !text.trim() || atMs <= Date.now()) return false
    const set = this.pending.get(userId) ?? new Set()
    if (set.size >= this.maxPerUser) return false
    const timer = setTimeout(() => {
      set.delete(timer)
      this.records.delete(timer)
      this.persist()
      console.log(`[cron] 提醒到点 user=${userId.slice(0, 8)}… text=${text.slice(0, 30)}`)
      try {
        deliver(userId, `⏰ 提醒：${text}`)
      } catch (error) {
        console.error("[cron] 提醒投递失败:", error)
      }
    }, atMs - Date.now())
    set.add(timer)
    this.records.set(timer, { userId, atMs, text })
    this.pending.set(userId, set)
    this.persist()
    return true
  }

  /** 启动时按落盘记录重新上弦（2026-12-20，此前纯内存态重启即失）。 */
  private rearm(): void {
    const file = this.opts.storeFile
    if (!file) return
    const stored = readReminderStore(file)
    let rearmed = 0
    let late = 0
    let dropped = 0
    for (const r of stored) {
      const overdue = Date.now() - r.atMs
      if (overdue < 0) {
        if (this.schedule(r.userId, r.atMs, r.text, this.opts.deliver ?? (() => {}))) rearmed++
        else dropped++
      } else if (overdue <= REMINDER_LATE_GRACE_MS && this.opts.deliver) {
        this.opts.deliver(r.userId, `⏰ 提醒：${r.text}`)
        late++
      } else {
        dropped++
      }
    }
    if (stored.length > 0) {
      this.persist()
      console.log(`[cron] 提醒重新上弦：恢复 ${rearmed}、补投 ${late}、丢弃 ${dropped}（落盘 ${stored.length} 条）`)
    }
  }

  /** 在册提醒落盘（先写 .tmp 再改名）；没配落盘文件时不落盘。 */
  private persist(): void {
    if (!this.opts.storeFile) return
    writeReminderStore(this.opts.storeFile, [...this.records.values()])
  }

  /** 在册数（测试断言用）。 */
  size(userId: string): number {
    return this.pending.get(userId)?.size ?? 0
  }
}
