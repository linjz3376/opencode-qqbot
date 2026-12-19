// @input:  OpenCode 主体配置文件（<配置目录>/opencode/opencode.jsonc|json 顶层 timezone）、process.env
// @output: openCodeGlobalConfigPaths, parseConfiguredTimeZone, logTimeZone, formatLogTimestamp, resetLogTimeZoneCacheForTest
// @pos:    core - 日志时间戳口径：跟随 OpenCode 主体配置的 timezone，未配置回退本机时区
//
// 口径与 OpenCode 的 timezone 配置项同语义：配置了就按该时区的墙上时间，没配置按本机时区。
// 主体配置改了要跟上：按文件 mtime+size 记戳，戳变才重读（2 秒节流）。读不到、解析失败、
// 时区名非法一律回退本机时区——时间戳只是日志前缀，绝不因配置问题让日志中断。
import { readFileSync, statSync } from "fs"
import { homedir } from "os"
import { join } from "path"

/** 主体配置目录取法与 OpenCode 一致：OPENCODE_CONFIG_DIR，否则 XDG_CONFIG_HOME 或 ~/.config 下挂 opencode。 */
export function openCodeGlobalConfigPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const dir =
    (env.OPENCODE_CONFIG_DIR ?? "").trim() ||
    join((env.XDG_CONFIG_HOME ?? "").trim() || join(homedir(), ".config"), "opencode")
  return [join(dir, "opencode.jsonc"), join(dir, "opencode.json")]
}

function dropLastComma(text: string): string {
  let k = text.length - 1
  while (k >= 0 && /\s/.test(text[k])) k--
  return k >= 0 && text[k] === "," ? text.slice(0, k) : text
}

/** 去 JSONC 语法：行注释、块注释、尾逗号；字符串内容原样保留（含其中的 // 与逗号）。 */
function stripJsonc(text: string): string {
  let out = ""
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1]
    if (inString) {
      out += c
      if (c === "\\") {
        out += next ?? ""
        i++
      } else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      continue
    }
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2)
      if (end < 0) return dropLastComma(out)
      i = end + 1
      continue
    }
    if (c === "}" || c === "]") out = dropLastComma(out)
    out += c
  }
  return out
}

/** 从主体配置文本取顶层 timezone；缺失、非字符串或 JSON 非法一律 null。 */
export function parseConfiguredTimeZone(text: string): string | null {
  try {
    const timezone = (JSON.parse(stripJsonc(text)) as { timezone?: unknown }).timezone
    return typeof timezone === "string" && timezone.trim() ? timezone.trim() : null
  } catch {
    return null
  }
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone })
    return true
  } catch {
    return false
  }
}

const RESTAT_INTERVAL_MS = 2_000
let cache: { key: string; stamp: string; zone: string | null; checkedAt: number } | null = null

/** 当前日志时区（IANA 名）；null = 主体配置未设或不可用，调用方按本机时区处理。 */
export function logTimeZone(paths: string[] = openCodeGlobalConfigPaths(), now = Date.now()): string | null {
  const key = paths.join("\n")
  if (cache && cache.key === key && now - cache.checkedAt < RESTAT_INTERVAL_MS) return cache.zone
  let stamp = ""
  const texts: string[] = []
  for (const path of paths) {
    try {
      const s = statSync(path)
      stamp += `${path}|${s.mtimeMs}|${s.size}\n`
      texts.push(readFileSync(path, "utf-8"))
    } catch {
      stamp += `${path}|-\n`
    }
  }
  if (cache && cache.key === key && cache.stamp === stamp) {
    cache.checkedAt = now
    return cache.zone
  }
  // 前面的文件先命中：opencode.jsonc 优先于 opencode.json
  let zone: string | null = null
  for (const text of texts) {
    zone = parseConfiguredTimeZone(text)
    if (zone) break
  }
  if (zone && !isValidTimeZone(zone)) zone = null
  cache = { key, stamp, zone, checkedAt: now }
  return zone
}

/** 仅供测试：清缓存，下一次调用强制重读主体配置。 */
export function resetLogTimeZoneCacheForTest(): void {
  cache = null
}

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()
const FIELD_TYPES = new Set(["year", "month", "day", "hour", "minute", "second"])

/** d 在目标时区的墙上时间（各字段）。 */
function wallClock(d: Date, timeZone: string): WallClock {
  let fmt = formatters.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
    formatters.set(timeZone, fmt)
  }
  const w: WallClock = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 }
  for (const part of fmt.formatToParts(d)) {
    if (FIELD_TYPES.has(part.type)) w[part.type as keyof WallClock] = Number(part.value)
  }
  w.hour %= 24 // 个别引擎把 0 点写成 "24"
  return w
}

/**
 * 日志时间戳，形如 2026-12-19T15:20:42.175+08:00。
 * timeZone 传 IANA 名按该时区；传 null 按本机时区（与引入本模块前的算法逐字节一致）。
 */
export function formatLogTimestamp(d: Date = new Date(), timeZone: string | null = logTimeZone()): string {
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0")
  let w: WallClock
  let offsetMin: number
  if (timeZone === null) {
    w = {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
    }
    offsetMin = -d.getTimezoneOffset()
  } else {
    w = wallClock(d, timeZone)
    // 该时区墙上时间当作 UTC 排成时刻，与本时刻（截到秒）之差即偏移分钟数
    const wallAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second)
    offsetMin = Math.round((wallAsUtc - Math.floor(d.getTime() / 1000) * 1000) / 60_000)
  }
  const sign = offsetMin >= 0 ? "+" : "-"
  const abs = Math.abs(offsetMin)
  return (
    `${w.year}-${pad(w.month)}-${pad(w.day)}` +
    `T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}
