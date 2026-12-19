// @input:  ~/.openqq/.env、实例锁、在途台账、core/bot-launcher（运行时解析与 detached 拉起）、
//          core/watchdog（superviseOnce 杀/拉唯一权威）
// @output:  resolveInstalledBotEntry, readAppId, inflightPaths, externalInflightPaths, EXTERNAL_INFLIGHT_FILE,
//          EXTERNAL_INFLIGHT_TTL_MS, countInflight, waitUntilIdle, startBot, restartBot, stopBot
// @pos:    core - bot 生命周期控制（跨平台；替代 safe-restart.ps1 / start-openqq.ps1）
//
// 2026-11-09 架构红线：重启是运维代码，必须随插件包分发且跨平台。
// 单实例真相=锁文件 pid（不再按命令行正则枚举进程，避免 OS 命令与误杀）。
// 2026-11-10 design §3.9.1 归一：杀/拉唯一权威 = superviseOnce。restartBot 只是它的
// 调用方（等空闲 → 同一 grace-kill+spawn 原语 + supervisor.json 强度账 + 审计分家 +
// 认领互斥），本文件不再实现任何独立杀逻辑（原 stopLockedBot 已删除）。
import { existsSync, readFileSync, readdirSync } from "fs"
import { basename, dirname, join } from "path"
import { homedir } from "os"
import { fileURLToPath } from "url"
import {
  buildLaunchPlan,
  botLogPath,
  resolveRuntime,
  spawnBotDetached,
} from "./bot-launcher.js"
import { botWatchdogPaths, superviseOnce } from "./watchdog.js"

/** G1 看门狗卸任自检（2026-11-29 生命周期闭环，对方 P1 草稿 owner 令「全部修复」）：
 *  插件 entry 文件已消失（缓存目录被移除/漂移）→ true=应卸任（调用方停巡检、不再拉起 bot）。
 *  只信强信号：config 移除但文件仍在时不卸任（幽灵有界，serve 重启即消；bot 侧由 G2 租约兜底）。 */
export function pluginEntryGone(selfPath: string, exists: (p: string) => boolean = existsSync): boolean {
  return !exists(selfPath)
}

/** P3-3 单角色时代遗留文件检测（2026-11-29 对方报告）：多角色分桶后 root 副本惰性不消费，
 *  但与 roles/<appId>/ 同名文件并存，排障易误读为「当前状态」——启动时列出即一行 info。 */
export function detectLegacyRootLeftovers(
  rootDir: string,
  names: readonly string[] = [
    "outbox.json",
    "gateway-state.json",
    "forms.json",
    "pending-permissions.json",
    "sessions.json",
    "quota.json",
    "greeted.json",
    "watch.json",
    "inflight.json",
    "settings.json",
  ],
  exists: (p: string) => boolean = existsSync,
): string[] {
  return names.filter((n) => exists(join(rootDir, n)))
}

/** G3 插件缓存漂移检测（2026-11-29）：自身路径位于 npm 插件缓存（…/opencode-qqbot@<tag>/<时间戳>/…）
 *  且同 tag 下时间戳目录 >1 → 返回告警文案；否则 null（含非缓存路径/目录读取失败，fail-quiet）。
 *  update 换新目录会让旧目录上的本地补丁静默失效；@latest 未钉版本每 24h 自动更新亦会冲掉。 */
export function detectPluginCacheDrift(
  selfPath: string,
  listDirs: (p: string) => string[] = (p) => {
    try {
      return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      return []
    }
  },
): string | null {
  const m = /^(.*[\\/]opencode-qqbot@[^\\/]+)[\\/](\d+)[\\/]/.exec(selfPath)
  if (!m) return null
  let siblings: string[]
  try {
    siblings = listDirs(m[1]).filter((d) => /^\d+$/.test(d))
  } catch {
    return null // fail-quiet：目录列举异常不告警
  }
  if (siblings.length <= 1) return null
  return `[cache-drift] 插件缓存存在 ${siblings.length} 份时间戳目录（当前运行 ${m[2]}）；opencode plugin update 会换新目录——打在旧目录的本地补丁会静默失效，@latest 未钉版本每 24h 自动更新亦会冲掉补丁（建议钉精确版本或接受重打）`
}

/** 从任意入口文件定位同包内的 bot 产物：dist 同目录 → 包根 dist → dev 源码。
 *  fromUrl 幂等归一（2026-11-29 双重 fileURLToPath 事故，135 实战 P0）：传 file: URL
 *  或已转换的文件系统路径均可——Windows 盘符路径（C:\…）被 WHATWG URL 当 scheme c:
 *  必抛「The URL must be of scheme file」，plugin-entry 曾因此 patrol 拉起 100% 失败。 */
export function resolveInstalledBotEntry(fromUrl: string, exists: (p: string) => boolean = existsSync): string | null {
  const here = dirname(fromUrl.startsWith("file:") ? fileURLToPath(fromUrl) : fromUrl)
  const candidates = [
    join(here, "openqq-bot.js"), // 打包后：dist/ 同级
    join(here, "..", "dist", "openqq-bot.js"), // src/cli/ → 包根 dist/
    join(here, "..", "src", "index.ts"), // dist/ → 包根 src/（dev）
    join(here, "..", "..", "src", "index.ts"), // src/cli/ → src/index.ts（dev）
  ]
  for (const c of candidates) if (exists(c)) return c
  return null
}

export function readAppId(envPath = join(homedir(), ".openqq", ".env")): string | null {
  // 2026-11-20 应修尽修批：legacy 字段优先，缺省回退 QQ_BOTS 首角色（纯多角色部署的
  // restart/探活锚点——此前只认 legacy 字段，纯 QQ_BOTS 部署下 restart/看门狗全瞎）。
  let botsRaw: string | null = null
  try {
    for (const line of readFileSync(envPath, "utf-8").split("\n")) {
      const t = line.trim()
      if (!t || t.startsWith("#")) continue
      const eq = t.indexOf("=")
      if (eq < 0) continue
      const key = t.slice(0, eq).trim()
      if (key === "QQ_APP_ID") {
        const v = t.slice(eq + 1).trim()
        if (v) return v
      }
      if (key === "QQ_BOTS") botsRaw = t.slice(eq + 1).trim()
    }
  } catch {
    /* 无 .env */
  }
  if (botsRaw) {
    try {
      const arr = JSON.parse(botsRaw) as Array<{ appId?: unknown }>
      const first = Array.isArray(arr) ? arr[0]?.appId : undefined
      if (typeof first === "string" && first) return first
    } catch {
      /* 坏 JSON 视为无 */
    }
  }
  return null
}

export function inflightPath(): string {
  return join(homedir(), ".openqq", "inflight.json")
}

/** 外部回合（非 QQ 派发：后台通知、桌面端发起）在途标记文件：摘要镜像域（core/mirror.ts）写，本模块读。 */
export const EXTERNAL_INFLIGHT_FILE = "mirror-inflight.json"
/** 外部回合标记的有效期：标记只在没收到回合结束事件时残留，超过此时长不再计入在途。 */
export const EXTERNAL_INFLIGHT_TTL_MS = 30 * 60_000

/** 数据根下的某个文件名在全部角色分桶上的路径：legacy 根 + roles/<appId>/（多角色停止/重启的空闲判据必须看全量）。 */
function filesUnderDataRoot(name: string): string[] {
  const root = join(homedir(), ".openqq")
  const paths = [join(root, name)]
  try {
    for (const entry of readdirSync(join(root, "roles"))) {
      const path = join(root, "roles", entry, name)
      if (existsSync(path)) paths.push(path)
    }
  } catch {
    /* 无 roles 目录=legacy 单角色 */
  }
  return paths
}

/** 全部角色的在途台账路径。 */
export function inflightPaths(): string[] {
  return filesUnderDataRoot("inflight.json")
}

/** 全部角色的外部回合在途标记路径。 */
export function externalInflightPaths(): string[] {
  return filesUnderDataRoot(EXTERNAL_INFLIGHT_FILE)
}

function isLiveExternalTurn(entry: unknown, now: number): boolean {
  const rec = entry as { sessionId?: unknown; since?: unknown } | null
  return !!rec && typeof rec.sessionId === "string" && typeof rec.since === "number" && now - rec.since < EXTERNAL_INFLIGHT_TTL_MS
}

/**
 * 在途回合数（safe-restart/stop 的空闲判据；默认全角色合计）：
 * QQ 在途台账里 state=inflight 的条数，加未过期的外部回合标记（绑定会话上由后台通知或桌面端发起的回合）。
 */
export function countInflight(paths: string | string[] = [...inflightPaths(), ...externalInflightPaths()], now = Date.now()): number {
  const list = Array.isArray(paths) ? paths : [paths]
  let total = 0
  for (const path of list) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown
      if (!Array.isArray(raw)) continue
      total +=
        basename(path) === EXTERNAL_INFLIGHT_FILE
          ? raw.filter((e) => isLiveExternalTurn(e, now)).length
          : raw.filter((e) => (e as { state?: string }).state === "inflight").length
    } catch {
      /* 单文件损坏不阻断其他角色判活 */
    }
  }
  return total
}

export async function waitUntilIdle(opts?: {
  timeoutMs?: number
  pollMs?: number
  onWait?: (inflight: number, elapsedMs: number) => void
}): Promise<boolean> {
  const timeoutMs = opts?.timeoutMs ?? 60 * 60_000
  const pollMs = opts?.pollMs ?? 10_000
  const started = Date.now()
  for (;;) {
    const n = countInflight()
    if (n === 0) return true
    const elapsed = Date.now() - started
    if (elapsed >= timeoutMs) return false
    opts?.onWait?.(n, elapsed)
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

/** 按安装形态拉起 bot（detached，日志走 QQ_LOG_FILE） */
export function startBot(fromUrl: string, log: (line: string) => void = () => {}): number {
  const entry = resolveInstalledBotEntry(fromUrl)
  if (!entry) throw new Error("未找到 bot 入口（dist/openqq-bot.js 或 src/index.ts）——安装不完整")
  const runtime = resolveRuntime()
  if (!runtime) throw new Error("未找到 bun/node 运行时")
  const plan = buildLaunchPlan(runtime, entry, botLogPath())
  const pid = spawnBotDetached(plan)
  log(`[bot-control] 已拉起 pid=${pid}（runtime=${runtime}，entry=${entry}）`)
  return pid
}

export interface RestartOptions {
  force?: boolean
  timeoutMs?: number
  spawnFromUrl: string
  log?: (line: string) => void
}

export interface RestartResult {
  action: "restarted" | "skipped"
  killedPid: number | null
  spawnedPid: number | null
  reason: string
}

/**
 * 安全重启：默认等空闲；-Force 跳过等待。跨平台，等价于旧 safe-restart.ps1。
 * design §3.9.1 归一：杀/拉唯一权威 = superviseOnce（request=manual-restart）。
 * 复用同一 grace-kill（TERM→宽限→KILL→确认死亡才拉）+ spawn 原语，
 * 受 supervisor.json 强度账（15min/3 次 give-up、2min 冷却）与认领互斥约束，
 * 审计分家（主动杀/验尸拉新）落统一日志 openqq.log——restart 不再有独立杀逻辑。
 */
export async function restartBot(opts: RestartOptions): Promise<RestartResult> {
  const log = opts.log ?? (() => {})
  const appId = readAppId()
  if (!appId) throw new Error("缺少 ~/.openqq/.env 的角色凭据（QQ_APP_ID 或 QQ_BOTS 首角色），无法定位实例锁")
  if (!opts.force) {
    const idle = await waitUntilIdle({
      timeoutMs: opts.timeoutMs,
      onWait: (n, elapsed) => log(`[bot-control] 仍在途 ${n} 条（已等 ${Math.round(elapsed / 1000)}s），继续等待空闲`),
    })
    if (!idle) {
      log("[bot-control] 等待空闲超时：本次不重启（需要时用 --force）")
      return { action: "skipped", killedPid: null, spawnedPid: null, reason: "等待空闲超时" }
    }
  }
  const r = await superviseOnce({
    paths: botWatchdogPaths(appId),
    request: "manual-restart",
    spawn: () => startBot(opts.spawnFromUrl, log),
    log,
  })
  switch (r.action) {
    case "restart":
      return { action: "restarted", killedPid: r.killedPid, spawnedPid: r.spawnedPid, reason: opts.force ? "force（经监督矩阵）" : "idle（经监督矩阵）" }
    case "cooldown":
      return { action: "skipped", killedPid: null, spawnedPid: null, reason: `监督矩阵冷却跳过：${r.detail}` }
    case "give-up":
      return { action: "skipped", killedPid: null, spawnedPid: null, reason: `监督矩阵 give-up：${r.detail}` }
    case "yield":
      return { action: "skipped", killedPid: null, spawnedPid: null, reason: `认领互斥：${r.detail}` }
    default:
      return { action: "skipped", killedPid: null, spawnedPid: null, reason: `无需动作：${r.detail}` }
  }
}

export interface StopOptions {
  timeoutMs?: number
  log?: (line: string) => void
}

export interface StopResult {
  action: "stopped" | "skipped"
  killedPid: number | null
  reason: string
}

/**
 * 受控停止：默认等空闲；复用 superviseOnce 的 manual-stop（认领互斥 + 优雅杀 + 清锁 + 审计），
 * 不拉起、不计重启强度账。bot 独立存活是故障隔离，不是脱离用户控制——stop 是显式生命周期终点。
 */
export async function stopBot(opts: StopOptions = {}): Promise<StopResult> {
  const log = opts.log ?? (() => {})
  const appId = readAppId()
  if (!appId) throw new Error("缺少 ~/.openqq/.env 的角色凭据（QQ_APP_ID 或 QQ_BOTS 首角色），无法定位实例锁")
  const idle = await waitUntilIdle({
    timeoutMs: opts.timeoutMs,
    onWait: (n, elapsed) => log(`[bot-control] 仍在途 ${n} 条（已等 ${Math.round(elapsed / 1000)}s），继续等待空闲后停止`),
  })
  if (!idle) {
    log("[bot-control] 等待空闲超时：本次不停止（请稍后重试，或先处理在途回合）")
    return { action: "skipped", killedPid: null, reason: "等待空闲超时" }
  }
  const r = await superviseOnce({
    paths: botWatchdogPaths(appId),
    request: "manual-stop",
    spawn: () => {
      throw new Error("manual-stop 不应拉起 bot")
    },
    log,
  })
  if (r.action === "stopped") {
    return {
      action: "stopped",
      killedPid: r.killedPid,
      reason: r.killedPid ? "已优雅停止并持有（巡检不拉起，restart 解除）" : "bot 未运行，已清锁并持有（巡检不拉起）",
    }
  }
  return { action: "skipped", killedPid: null, reason: r.detail }
}
