// @input:  package.json 路径、~/.openqq/runtime-version.json
// @output: readPackageVersion, writeRuntimeVersion, readRuntimeVersion, compareSemver, shouldUpgradeRestart
// @pos:    core层 - 本地已安装新版自动空闲平滑替换（版本比对与运行版本落盘）
//
// 背景（2026-12-12 实证）：OpenCode 宿主会自动下载新版插件到缓存，但 bot 是 detached
// 独立进程，superviseOnce 仅凭进程存活+心跳新鲜放行，导致旧版进程常年不换班。
// 本模块记录运行中 bot 的版本号，供监督者在「磁盘版本 > 运行版本（或旧进程无版本记录）
// 且在途空闲」时触发平滑替换；同版本号/降级绝不触发，守住开发机 deploy 不自动重启纪律。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { dirname, join } from "path"
import { homedir } from "os"
import { fileURLToPath } from "url"

export interface RuntimeVersionRecord {
  version: string
  pid: number
  startedAt: number
}

export function defaultRuntimeVersionPath(): string {
  return join(homedir(), ".openqq", "runtime-version.json")
}

/** 从模块 file: URL（或文件路径）向上最多 3 层查找 package.json 并读取 version。 */
export function readPackageVersion(fromUrlOrPath: string): string | null {
  try {
    let dir = dirname(fromUrlOrPath.startsWith("file:") ? fileURLToPath(fromUrlOrPath) : fromUrlOrPath)
    for (let i = 0; i < 4; i++) {
      const pkgPath = join(dir, "package.json")
      if (existsSync(pkgPath)) {
        const raw = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown }
        if (typeof raw?.version === "string" && raw.version.trim()) return raw.version.trim()
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    /* 读取失败视为未知 */
  }
  return null
}

/** bot 启动抢锁后落盘当前运行版本与 pid；失败不阻断启动。 */
export function writeRuntimeVersion(
  version: string,
  pid: number = process.pid,
  path: string = defaultRuntimeVersionPath(),
): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const rec: RuntimeVersionRecord = { version, pid, startedAt: Date.now() }
    writeFileSync(path, JSON.stringify(rec))
  } catch {
    /* 落盘失败不阻断主进程 */
  }
}

export function readRuntimeVersion(path: string = defaultRuntimeVersionPath()): RuntimeVersionRecord | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<RuntimeVersionRecord>
    if (typeof raw?.version === "string" && raw.version.trim() && typeof raw?.pid === "number" && raw.pid > 0) {
      return {
        version: raw.version.trim(),
        pid: raw.pid,
        startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
      }
    }
  } catch {
    /* 缺失或损坏视为未知（兼容未写版本记录的旧版进程） */
  }
  return null
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  pre: string
}

function parseSemver(v: string): ParsedSemver | null {
  const m = v.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ?? "",
  }
}

/** semver 比较：a > b 返回 1，a < b 返回 -1，相等或任一非法返回 0。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1 // 正式版 > 预发布版
  if (!pb.pre) return -1
  return pa.pre > pb.pre ? 1 : -1
}

export interface UpgradeCheck {
  needed: boolean
  reason: string
}

/**
 * 判定运行中的健康 bot 是否需要版本升级平滑替换：
 * - 磁盘版本严格大于运行版本 → 需要替换
 * - 运行进程无版本记录（或记录的 pid 与当前锁 pid 不符，如 0.3.26/0.3.28 旧进程）→ 需要替换
 * - 同版本或磁盘版本更低 → 不替换（保护开发机 deploy:plugin）
 */
export function shouldUpgradeRestart(
  installedVersion: string | null,
  running: RuntimeVersionRecord | null,
  lockPid: number | null,
): UpgradeCheck {
  if (!installedVersion || lockPid === null) return { needed: false, reason: "" }
  if (!running || running.pid !== lockPid) {
    return { needed: true, reason: `版本升级自动平滑替换（旧版未知 → ${installedVersion}）` }
  }
  if (compareSemver(installedVersion, running.version) > 0) {
    return { needed: true, reason: `版本升级自动平滑替换（${running.version} → ${installedVersion}）` }
  }
  return { needed: false, reason: "" }
}
