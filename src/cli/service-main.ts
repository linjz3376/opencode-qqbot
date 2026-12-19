// @input:  平台（process.platform）、运行时命令、看门狗产物路径
// @output: build* 纯函数 + serviceInstall/serviceUninstall/serviceStatus
// @pos:    cli - 自启注册器（全平台唯一的 OS 差异点，代码仍是 TS）
//
// 2026-11-09 架构红线：平台差异只允许出现在「注册自启项」这一处。
// 本文件生成三平台的注册配置；不引入 .ps1/.vbs/.bat 作为运行时代码。
import { execFile, spawn, spawnSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs"
import { readFile as readFileAsync } from "fs/promises"
import { homedir, tmpdir } from "os"
import { join } from "path"
import { fileURLToPath } from "url"
import { resolveRuntime, resolveRuntimeCommand } from "../core/bot-launcher.js"

export const WIN_TASK_NAME = "OpenQQBotWatchdog"
export const SYSTEMD_UNIT = "openqq-watchdog"
export const LAUNCHD_LABEL = "com.linjp.opencode-qqbot.watchdog"

export interface ServiceSpec {
  /** 运行时可执行文件（bun 或 node 的绝对路径） */
  runtimeCmd: string
  /** dist/openqq-watchdog.js 绝对路径 */
  scriptPath: string
  intervalMin: number
}

export interface CommandResult {
  ok: boolean
  detail: string
  /** 自启项已注册但指向的运行时/脚本已不存在（每轮静默失败）：真故障，不得按「未注册」降级为提示 */
  taskBroken?: boolean
}

/** 子进程输出解码（P3-2，2026-11-29）：zh-CN Windows 的 schtasks 等系统命令输出 GBK，
 *  按 UTF-8 解码即乱码——先 UTF-8 严格解码，失败回退 GBK（ICU 缺失再回退 UTF-8 宽松）。 */
function decodeChildOutput(b: Buffer | string | undefined): string {
  if (!b) return ""
  const buf = Buffer.isBuffer(b) ? b : Buffer.from(b)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf)
    } catch {
      return buf.toString("utf-8")
    }
  }
}

function run(cmd: string, args: string[]): CommandResult {
  try {
    // windowsHide：CLI 巡检/注册时不弹控制台窗口（2026-11-09 用户反馈“时不时闪一下”）
    const r = spawnSync(cmd, args, { windowsHide: true })
    const stdout = decodeChildOutput(r.stdout)
    const stderr = decodeChildOutput(r.stderr)
    const detail = `${cmd} ${args.join(" ")}\n${stdout.trim()}${stderr.trim() ? `\n${stderr.trim()}` : ""}`
    return { ok: r.status === 0, detail }
  } catch (error) {
    return { ok: false, detail: `执行失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 插件形态检测（P3-2）：全局插件目录有本包目录，或全局 opencode 配置含本包名——
 *  插件形态下「未注册 service」是正常态（patrol 保活），status 不应报 FAIL。 */
export function detectPluginFormInstalled(deps?: { pluginsDir?: string; configPaths?: string[] }): boolean {
  const pluginsDir = deps?.pluginsDir ?? join(homedir(), ".config", "opencode", "plugins", "opencode-qqbot")
  if (existsSync(pluginsDir)) return true
  const configPaths = deps?.configPaths ?? [
    join(homedir(), ".config", "opencode", "opencode.jsonc"),
    join(homedir(), ".config", "opencode", "opencode.json"),
  ]
  for (const p of configPaths) {
    try {
      if (readFileSync(p, "utf-8").includes("@linjz/opencode-qqbot")) return true
    } catch {
      /* 无配置文件 */
    }
  }
  return false
}

// ---------- 纯函数（导出供测试） ----------

const escXml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/**
 * Windows 任务 XML（S4U 注册，2026-11-09 静默拉起缺陷③）：
 * schtasks 直调 console 程序在 Interactive 登录型下每次 tick 闪现控制台窗口
 * （Win11 默认终端宿主=Windows Terminal）。S4U=非交互会话，进程零窗口、免存密码。
 * 纯函数生成，注册动作不经任何 shell 中转。
 */
export function buildSchtasksTaskXml(spec: ServiceSpec, now = new Date()):
 string {
  const user = escXml(process.env.USERNAME ?? "SYSTEM")
  const trigger =
    `<TimeTrigger><StartBoundary>${now.toISOString()}</StartBoundary>` +
    `<Repetition><Interval>PT${spec.intervalMin}M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>` +
    `<Enabled>true</Enabled></TimeTrigger>`
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `<RegistrationInfo><Author>${user}</Author><Description>OpenCode QQBot watchdog (plugin-managed, silent)</Description></RegistrationInfo>`,
    `<Triggers>${trigger}</Triggers>`,
    '<Principals><Principal id="Author">' +
      `<UserId>${user}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    "<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>" +
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>" +
      "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>" +
      "<ExecutionTimeLimit>PT5M</ExecutionTimeLimit><StartWhenAvailable>true</StartWhenAvailable>" +
      "<Enabled>true</Enabled></Settings>",
    '<Actions Context="Author"><Exec>' +
      `<Command>${escXml(spec.runtimeCmd)}</Command>` +
      `<Arguments>${escXml(`"${spec.scriptPath}" --once`)}</Arguments>` +
      '</Exec></Actions>',
    "</Task>",
    "",
  ].join("\n")
}

export function buildSchtasksXmlArgs(xmlPath: string): string[] {
  return ["/Create", "/TN", WIN_TASK_NAME, "/XML", xmlPath, "/F"]
}

/** conhost.exe 全路径（Windows 自带；不存在作 fallback 判定） */
export function conhostPath(platform = process.platform): string | null {
  if (platform !== "win32") return null
  const p = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe")
  try {
    return statSync(p).isFile() ? p : null
  } catch {
    return null
  }
}

/**
 * 第二梯队：conhost --headless 包装（实测零闪窗、非 shell、无需提权）。
 * 适用未提权进程注册 S4U 被 Access denied 的场景；需用户已登录（Interactive 会话）。
 * 仅在「自启注册」这一处使用（平台差异收口红线）。
 */
export function buildSchtasksConhostArgs(spec: ServiceSpec): string[] {
  const conhost = conhostPath() ?? "C:\\Windows\\System32\\conhost.exe"
  const tr = `"${conhost}" --headless "${spec.runtimeCmd}" "${spec.scriptPath}" --once`
  return ["/Create", "/TN", WIN_TASK_NAME, "/SC", "MINUTE", "/MO", String(spec.intervalMin), "/TR", tr, "/F"]
}

export function buildSchtasksCreateArgs(spec: ServiceSpec): string[] {
  const tr = `"${spec.runtimeCmd}" "${spec.scriptPath}" --once`
  return ["/Create", "/TN", WIN_TASK_NAME, "/SC", "MINUTE", "/MO", String(spec.intervalMin), "/TR", tr, "/F"]
}

export function buildSchtasksDeleteArgs(): string[] {
  return ["/Delete", "/TN", WIN_TASK_NAME, "/F"]
}

export function buildSystemdService(spec: ServiceSpec): string {
  return [
    "[Unit]",
    "Description=OpenCode QQBot watchdog (plugin-managed)",
    "After=default.target",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart="${spec.runtimeCmd}" "${spec.scriptPath}" --once`,
    "",
  ].join("\n")
}

export function buildSystemdTimer(intervalMin: number): string {
  return [
    "[Unit]",
    "Description=OpenCode QQBot watchdog timer",
    "",
    "[Timer]",
    "OnBootSec=2min",
    `OnUnitActiveSec=${intervalMin}min`,
    `Unit=${SYSTEMD_UNIT}.service`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n")
}

export function buildLaunchdPlist(spec: ServiceSpec): string {
  const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${esc(spec.runtimeCmd)}</string>`,
    `    <string>${esc(spec.scriptPath)}</string>`,
    "    <string>--once</string>",
    "  </array>",
    "  <key>StartInterval</key>",
    `  <integer>${spec.intervalMin * 60}</integer>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}

export function systemdDir(): string {
  return join(homedir(), ".config", "systemd", "user")
}

export function launchdPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)
}

// ---------- 看门狗任务自愈（插件加载时只修不装） ----------

const unescapeXml = (s: string): string =>
  s.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&")

const stripQuotes = (s: string): string => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s)

/** 注册项动作（计划任务 XML / systemd unit+timer / launchd plist 解析后的统一形态）。 */
export interface TaskAction {
  /** 命令段：直调形态=运行时；conhost --headless 包装形态=conhost.exe（systemd/launchd 恒等于运行时） */
  command: string
  /** 实际执行看门狗脚本的运行时（包装形态取 Arguments 首个引号段） */
  runtimeCmd: string
  scriptPath: string
  /** 巡检周期（分钟）；解析不出为 null */
  intervalMin: number | null
}

/** 计划任务 XML 动作解析。两种注册形态的实测差异：直调形态 Command=运行时、引号段=脚本；
 *  conhost 包装形态 Command 带引号、Arguments=--headless "运行时" "脚本"——按脚本名定位，
 *  Command 一律去引号（带引号的路径过不了 existsSync）。 */
export function parseTaskActionXml(xml: string): TaskAction | null {
  const cmd = /<Command>([^<]*)<\/Command>/.exec(xml)?.[1]
  const argsRaw = /<Arguments>([^<]*)<\/Arguments>/.exec(xml)?.[1]
  const quoted = argsRaw ? [...unescapeXml(argsRaw).matchAll(/"([^"]+)"/g)].map((m) => m[1]!) : []
  const script = quoted.find((q) => q.endsWith("openqq-watchdog.js"))
  if (!cmd || !script) return null
  const command = stripQuotes(unescapeXml(cmd))
  const interval = /<Interval>PT(\d+)M<\/Interval>/.exec(xml)?.[1]
  return {
    command,
    runtimeCmd: /conhost\.exe$/i.test(command) ? (quoted[0] ?? command) : command,
    scriptPath: script,
    intervalMin: interval ? Number(interval) : null,
  }
}

/** systemd user unit + timer 文本解析：ExecStart="运行时" "脚本" --once；周期取 timer 的 OnUnitActiveSec=Nmin。 */
export function parseSystemdAction(text: string): TaskAction | null {
  const exec = /^ExecStart=(.+)$/m.exec(text)?.[1] ?? ""
  const quoted = [...exec.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)
  const script = quoted.find((q) => q.endsWith("openqq-watchdog.js"))
  if (!script) return null
  const minutes = /OnUnitActiveSec=(\d+)min/.exec(text)?.[1]
  return { command: quoted[0] ?? script, runtimeCmd: quoted[0] ?? script, scriptPath: script, intervalMin: minutes ? Number(minutes) : null }
}

/** launchd plist 解析：ProgramArguments 数组里脚本之前的那一项=运行时；周期取 StartInterval 秒。 */
export function parseLaunchdAction(text: string): TaskAction | null {
  const strings = [...text.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!)
  const scriptIndex = strings.findIndex((s) => s.endsWith("openqq-watchdog.js"))
  if (scriptIndex < 1) return null
  const seconds = /<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(text)?.[1]
  const runtimeCmd = strings[scriptIndex - 1]!
  return {
    command: runtimeCmd,
    runtimeCmd,
    scriptPath: strings[scriptIndex]!,
    intervalMin: seconds ? Number(seconds) / 60 : null,
  }
}

/** 按平台解析已注册自启项的配置文本。 */
export function parseAutostartAction(text: string, platform: NodeJS.Platform): TaskAction | null {
  if (platform === "win32") return parseTaskActionXml(text)
  if (platform === "linux") return parseSystemdAction(text)
  if (platform === "darwin") return parseLaunchdAction(text)
  return null
}

/** npm 插件缓存代次锚点：…/opencode-qqbot@<tag>/<时间戳>/…（@latest 自动更新即换时间戳目录） */
const CACHE_GENERATION = /^(.*[\\/]opencode-qqbot@[^\\/]+)[\\/](\d+)[\\/]/

export type WatchdogTaskHealReason = "missing" | "stale"

/** 已注册看门狗任务是否需按当前入口重注册：
 *  - missing：任务指向的脚本已不存在（缓存代次被清理，任务每轮静默失败）
 *  - stale：任务指向同一插件缓存 tag 下更旧的代次（仍跑旧代码，且旧目录随时会被清理）
 *  不重注册：路径一致 / 任务代次不旧于当前 / 当前入口脚本不存在（不能指向空路径）/
 *  任务不属于插件缓存（独立部署的全局安装等由用户自管）。 */
export function watchdogTaskHealReason(
  taskScript: string,
  currentScript: string,
  deps: { exists?: (p: string) => boolean; platform?: NodeJS.Platform } = {},
): WatchdogTaskHealReason | null {
  const exists = deps.exists ?? existsSync
  const norm = (p: string): string => ((deps.platform ?? process.platform) === "win32" ? p.toLowerCase() : p)
  if (norm(taskScript) === norm(currentScript) || !exists(currentScript)) return null
  if (!exists(taskScript)) return "missing"
  const task = CACHE_GENERATION.exec(taskScript)
  const current = CACHE_GENERATION.exec(currentScript)
  // tag 目录比较对斜杠方向不敏感（Windows 反斜杠 / POSIX 正斜杠；解析出的注册项与当前入口可能异源）
  const sameTag = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && norm(a).replace(/\\/g, "/") === norm(b).replace(/\\/g, "/")
  if (task && current && sameTag(task[1], current[1]) && Number(task[2]) < Number(current[2])) return "stale"
  return null
}

export interface WatchdogTaskHealDeps {
  /** 已注册自启项的配置文本（win32=计划任务 XML；linux=service unit+timer；darwin=plist）；null=未注册或不可读 */
  query: () => Promise<string | null>
  /** 重注册（生产=本代次 CLI 的 service install --interval-min <原周期>）；返回输出供日志 */
  reinstall: (intervalMin: number | null) => Promise<string>
  log: (line: string) => void
  exists?: (p: string) => boolean
  platform?: NodeJS.Platform
}

/** 只修不装：自启项已注册且目标失效/旧代次时，按当前入口重注册（保留原巡检周期）。返回修复原因；
 *  null=无需修复或不可修复。未注册绝不安装（安装须用户显式执行）。
 *  三平台同源：计划任务 XML、systemd unit、launchd plist 都钉缓存代次的绝对路径，插件更新换代次后
 *  旧目录被清理即每轮静默失败。 */
export async function healWatchdogTask(entryUrl: string, deps: WatchdogTaskHealDeps): Promise<WatchdogTaskHealReason | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== "win32" && platform !== "linux" && platform !== "darwin") return null
  let currentScript: string
  try {
    currentScript = fileURLToPath(new URL("./openqq-watchdog.js", entryUrl))
  } catch {
    return null
  }
  const text = await deps.query().catch(() => null)
  if (!text) return null
  const task = parseAutostartAction(text, platform)
  if (!task) return null
  const reason = watchdogTaskHealReason(task.scriptPath, currentScript, { exists: deps.exists, platform })
  if (!reason) return null
  const output = await deps
    .reinstall(task.intervalMin)
    .catch((error) => `重注册失败：${error instanceof Error ? error.message : String(error)}`)
  const s4uNote =
    platform === "win32" && classifyTaskXml(text) === "s4u"
      ? "\n原形态为 S4U：其注册需管理员令牌，未提权重注册会回落 conhost --headless；如需 S4U 请在提权终端重跑 openqq service install"
      : ""
  deps.log(
    `看门狗任务自愈（${reason === "missing" ? "目标脚本已不存在" : "任务指向旧缓存代次"}）：${task.scriptPath} → ${currentScript}${s4uNote}\n${output.trim()}`,
  )
  return reason
}

/** 异步查询任务 XML：插件 setup 跑在 OpenCode 服务进程里，不得用 spawnSync 阻塞宿主事件循环。 */
function queryTaskXml(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("schtasks", ["/Query", "/TN", WIN_TASK_NAME, "/XML"], { windowsHide: true }, (error, stdout) => {
      resolve(error ? null : decodeChildOutput(stdout))
    })
  })
}

async function readTextIfPresent(path: string): Promise<string | null> {
  try {
    return await readFileAsync(path, "utf-8")
  } catch {
    return null
  }
}

/** 异步读取已注册自启项的配置文本（三平台）；未注册/不可读 → null。 */
function queryRegisteredAutostart(): Promise<string | null> {
  if (process.platform === "win32") return queryTaskXml()
  if (process.platform === "linux") {
    return (async () => {
      const service = await readTextIfPresent(join(systemdDir(), `${SYSTEMD_UNIT}.service`))
      if (service === null) return null
      const timer = await readTextIfPresent(join(systemdDir(), `${SYSTEMD_UNIT}.timer`))
      return `${service}\n${timer ?? ""}`
    })()
  }
  if (process.platform === "darwin") return readTextIfPresent(launchdPath())
  return Promise.resolve(null)
}

/** 用本代次 CLI 重注册（与手工 openqq service install 同源；透传原周期）；子进程输出在 close 后一次解码。 */
function reinstallViaCli(entryUrl: string, intervalMin: number | null): Promise<string> {
  return new Promise((resolve) => {
    const runtime = resolveRuntime()
    if (!runtime) {
      resolve("重注册失败：未找到 bun/node 运行时")
      return
    }
    const child = spawn(
      resolveRuntimeCommand(runtime),
      [
        fileURLToPath(new URL("./openqq-cli.js", entryUrl)),
        "service",
        "install",
        ...(intervalMin ? ["--interval-min", String(intervalMin)] : []),
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    )
    const chunks: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    child.stderr.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    child.on("error", (error) => resolve(`重注册失败：${error.message}`))
    child.on("close", (code) => resolve(`exit=${code}\n${decodeChildOutput(Buffer.concat(chunks)).trim()}`))
  })
}

/** 插件加载入口：已注册的看门狗任务目标失效/旧代次时，用本代次 CLI 重注册。 */
export function healWatchdogTaskFromPlugin(entryUrl: string, log: (line: string) => void): Promise<WatchdogTaskHealReason | null> {
  return healWatchdogTask(entryUrl, {
    query: queryRegisteredAutostart,
    reinstall: (intervalMin) => reinstallViaCli(entryUrl, intervalMin),
    log,
  })
}

// ---------- 平台执行 ----------

/** 查询已注册任务的形态（注册层唯一平台差异点）：S4U > conhost --headless > Interactive */
export function registeredForm(platform = process.platform): "s4u" | "conhost" | "interactive" | "unknown" {
  if (platform !== "win32") return "unknown"
  const q = run("schtasks", ["/Query", "/TN", WIN_TASK_NAME, "/XML"])
  if (!q.ok) return "unknown"
  return classifyTaskXml(q.detail)
}

/** 任务 XML 判读注册形态（registeredForm 的纯函数内核；自愈时用于提示 S4U 形态降级）。 */
export function classifyTaskXml(xml: string): "s4u" | "conhost" | "interactive" {
  if (/<LogonType>S4U<\/LogonType>/.test(xml)) return "s4u"
  if (xml.includes("--headless") && /<Command>[^<]*conhost\.exe/i.test(xml)) return "conhost"
  return "interactive"
}

export function isS4uRegistered(platform = process.platform): boolean {
  return registeredForm(platform) === "s4u"
}

const FORM_LABEL: Record<string, string> = {
  s4u: "S4U（非交互会话，tick 零窗口）",
  conhost: "conhost --headless（隐藏控制台，需已登录会话）",
  interactive: "Interactive（可能闪窗）",
  unknown: "未知形态",
}

export function serviceInstall(spec: ServiceSpec, platform = process.platform): CommandResult {
  if (platform === "win32") {
    // 三级梯队（2026-11-09 静默拉起缺陷③）：
    // ① XML+S4U（最优，需提权/管理员令牌——未提权实证 Access denied）
    // ② conhost --headless 包装（不需提权、零闪窗、非 shell；需已登录）
    // ③ 旧 Interactive 直调（有看门狗保底，可能闪窗）
    // 每级失败都落到下一级，保证「有看门狗」优先于「看门狗静默」——最终形态在 serviceStatus 可辨。
    const xmlPath = join(tmpdir(), `openqq-watchdog-task-${process.pid}.xml`)
    try {
      // schtasks 的 XML 解析器只接受 UTF-16+UTF-16LE BOM（实证：UTF-8 声名/无 BOM 均「无法切换编码」）
      writeFileSync(xmlPath, Buffer.concat([
        new Uint8Array([0xff, 0xfe]),
        Buffer.from(buildSchtasksTaskXml(spec), "utf-16le"),
      ]))
      const res = run("schtasks", buildSchtasksXmlArgs(xmlPath))
      if (res.ok) {
        return { ok: true, detail: `${res.detail}\n注册形态: ${FORM_LABEL.s4u}` }
      }
      const xmlErr = res.detail
      rmSync(xmlPath, { force: true })
      const conhostRes = run("schtasks", buildSchtasksConhostArgs(spec))
      if (conhostRes.ok) {
        return { ok: true, detail: `${conhostRes.detail}\n注册形态: ${FORM_LABEL.conhost}\n（S4U 注册失败，已回退 conhost --headless 梯队，schtasks 原始输出：${xmlErr}）` }
      }
      const legacy = run("schtasks", buildSchtasksCreateArgs(spec))
      return {
        ...legacy,
        detail: `${legacy.detail}\n（S4U 与 conhost --headless 梯队均失败，已回退 Interactive 形态；S4U 输出：${xmlErr} ｜ conhost 输出：${conhostRes.detail}）`,
      }
    } finally {
      try {
        rmSync(xmlPath, { force: true })
      } catch {
        /* 临时文件清理失败不阻断 */
      }
    }
  }
  if (platform === "linux") {
    const dir = systemdDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${SYSTEMD_UNIT}.service`), buildSystemdService(spec))
    writeFileSync(join(dir, `${SYSTEMD_UNIT}.timer`), buildSystemdTimer(spec.intervalMin))
    const reload = run("systemctl", ["--user", "daemon-reload"])
    if (!reload.ok) return reload
    const enable = run("systemctl", ["--user", "enable", "--now", `${SYSTEMD_UNIT}.timer`])
    return {
      ok: enable.ok,
      detail: `${enable.detail}\n提示：无图形会话时需 loginctl enable-linger $USER 才能常驻`,
    }
  }
  if (platform === "darwin") {
    const path = launchdPath()
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true })
    // 重注册：已加载的旧定义须先卸载，否则 launchctl 报已加载、新参数不生效
    const reregistering = existsSync(path)
    writeFileSync(path, buildLaunchdPlist(spec))
    if (reregistering) run("launchctl", ["unload", "-w", path])
    return run("launchctl", ["load", "-w", path])
  }
  return { ok: false, detail: `不支持的平台：${platform}` }
}

export function serviceUninstall(platform = process.platform): CommandResult {
  if (platform === "win32") return run("schtasks", buildSchtasksDeleteArgs())
  if (platform === "linux") {
    run("systemctl", ["--user", "disable", "--now", `${SYSTEMD_UNIT}.timer`])
    rmSync(join(systemdDir(), `${SYSTEMD_UNIT}.timer`), { force: true })
    rmSync(join(systemdDir(), `${SYSTEMD_UNIT}.service`), { force: true })
    return run("systemctl", ["--user", "daemon-reload"])
  }
  if (platform === "darwin") {
    const path = launchdPath()
    const res = run("launchctl", ["unload", "-w", path])
    rmSync(path, { force: true })
    return res
  }
  return { ok: false, detail: `不支持的平台：${platform}` }
}

/** 已注册自启项指向的目标是否已不存在（三平台共用）：返回面向用户的失效说明；完好返回 null。 */
export function brokenAutostartDetail(action: TaskAction | null, exists: (p: string) => boolean = existsSync): string | null {
  if (!action) return null
  if (!exists(action.scriptPath)) return `看门狗脚本已不存在：${action.scriptPath}`
  if (action.command !== action.runtimeCmd && !exists(action.command)) return `包装命令已不存在：${action.command}`
  if (!exists(action.runtimeCmd)) return `运行时已不存在：${action.runtimeCmd}`
  return null
}

const BROKEN_AUTOSTART_HINT = "（插件缓存代次被清理或运行时被移动/卸载；自启项每轮静默失败，等于没有看门狗）请重新 openqq service install"

function readTextSync(path: string): string | null {
  try {
    return readFileSync(path, "utf-8")
  } catch {
    return null
  }
}

export function serviceStatus(
  platform = process.platform,
  dirs: { systemdDir?: string; launchdPath?: string; exists?: (p: string) => boolean } = {},
): CommandResult {
  const exists = dirs.exists ?? existsSync
  if (platform === "win32") {
    const q = run("schtasks", ["/Query", "/TN", WIN_TASK_NAME])
    const form = q.ok ? `注册形态: ${FORM_LABEL[registeredForm(platform)]}` : "任务未注册"
    if (!q.ok) return { ...q, detail: `${q.detail}\n${form}` }
    // 已注册但目标失效：任务每轮静默失败、等于没有看门狗——必须显式报出，不得混同「未注册」。
    const broken = brokenAutostartDetail(parseTaskActionXml(run("schtasks", ["/Query", "/TN", WIN_TASK_NAME, "/XML"]).detail), exists)
    if (broken) return { ok: false, taskBroken: true, detail: `${q.detail}\n${form}\n⚠️ ${broken}\n${BROKEN_AUTOSTART_HINT}` }
    return { ...q, detail: `${q.detail}\n${form}` }
  }
  if (platform === "linux") {
    const dir = dirs.systemdDir ?? systemdDir()
    const servicePath = join(dir, `${SYSTEMD_UNIT}.service`)
    const timerPath = join(dir, `${SYSTEMD_UNIT}.timer`)
    const active = run("systemctl", ["--user", "is-active", `${SYSTEMD_UNIT}.timer`])
    if (!exists(timerPath)) return { ok: false, detail: `unit 文件存在=false\n${active.detail}` }
    const broken = brokenAutostartDetail(parseSystemdAction(`${readTextSync(servicePath) ?? ""}\n${readTextSync(timerPath) ?? ""}`), exists)
    if (broken) return { ok: false, taskBroken: true, detail: `unit 文件存在=true\n⚠️ ${broken}\n${BROKEN_AUTOSTART_HINT}` }
    return { ok: active.ok, detail: `unit 文件存在=true\n${active.detail}` }
  }
  if (platform === "darwin") {
    const path = dirs.launchdPath ?? launchdPath()
    const list = run("launchctl", ["list", LAUNCHD_LABEL]).detail
    if (!exists(path)) return { ok: false, detail: `${path} 存在=false\n${list}` }
    const broken = brokenAutostartDetail(parseLaunchdAction(readTextSync(path) ?? ""), exists)
    if (broken) return { ok: false, taskBroken: true, detail: `${path} 存在=true\n⚠️ ${broken}\n${BROKEN_AUTOSTART_HINT}` }
    return { ok: true, detail: `${path} 存在=true\n${list}` }
  }
  return { ok: false, detail: `不支持的平台：${platform}` }
}

/** 读取已安装的 unit/plist 内容（诊断用） */
export function readInstalledConfig(platform = process.platform): string | null {
  try {
    if (platform === "linux") return readFileSync(join(systemdDir(), `${SYSTEMD_UNIT}.timer`), "utf-8")
    if (platform === "darwin") return readFileSync(launchdPath(), "utf-8")
    return null
  } catch {
    return null
  }
}
