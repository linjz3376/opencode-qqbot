// @input:  node:fs/homedir/join、../config（ENV_FILE/loadEnvFile）、../qq/api（getAccessToken 校准用不入队）、./outbox.ts、../core/notify-sink.ts（resolveNotifyRecipients/defaultOutboxPath）
// @output: runNotifyCli(argv)（供 bin/openqq.js 与测试调用），只入队不发送。
// @pos:    cli - openqq notify 外部入队通道（feature：headless 定时任务结果推送）。
//          BOT（notify-sink）进程消费投递；CLI 不取 token、不连 OpenCode、不抢实例锁。
// @note:   设计文档：Desktop `opencode-qqbot-feature-request.md` Part 1；
//          收件人 fail-closed：缺省取 ALLOWED_USERS 唯一项；显式 --user 必须命中名单。
import { existsSync, readFileSync } from "node:fs"
import { createOutbox } from "../core/outbox.js"
import { ENV_FILE, loadEnvFile, loadRoles } from "../config.js"
import { applyConfigOverlay } from "../core/bot-config.js"
import { defaultOutboxPath, resolveNotifyRecipients } from "../core/notify-sink.js"

/** 角色轻量视图（多角色 outbox 路由用；与 config.RoleConfig 子集同形）。 */
export interface NotifyRoleLite {
  name: string
  appId: string
  allowedUsers: string[]
}

export interface NotifyCliOptions {
  filePath?: string
  now?: number
  env?: {
    allowedUsers: readonly string[]
    /** 测试注入：角色表（缺省=非多角色）；生产路径由 loadRoles() 提供 */
    roles?: readonly NotifyRoleLite[]
    /** 测试注入：是否多角色（缺省看 QQ_BOTS env） */
    multiRole?: boolean
  }
}

/** CLI 结果（--json 输出同 shape；dry-run 时 queued=false 并附 wouldEnqueue）。 */
export interface NotifyCliResult {
  ok: boolean
  queued: boolean
  id: string
  user: string
  chars: number
  truncated: boolean
  dryRun: boolean
  json: boolean
  reason?: string
  /** 实际入队/将入队的 outbox 文件路径（多角色路由可验证性，2026-11-29） */
  outboxPath?: string
}

/** 保守截断：默认 1500 字（主动消息日配额 100/天——长输出拆几十条会吃光）；0=不截断。 */
export const NOTIFY_DEFAULT_MAX_CHARS = 1500

interface ParsedArgs {
  text?: string
  filePath?: string
  stdin?: boolean
  user?: string
  id?: string
  bot?: string
  maxChars: number
  ttlHours?: number
  dryRun: boolean
  json: boolean
  help: boolean
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { maxChars: NOTIFY_DEFAULT_MAX_CHARS, dryRun: false, json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = argv[i + 1]
    switch (a) {
      case "--text": parsed.text = next; i++; break
      case "--file": parsed.filePath = next; i++; break
      case "--stdin": parsed.stdin = true; break
      case "--user": parsed.user = next; i++; break
      case "--id": parsed.id = next; i++; break
      case "--bot": parsed.bot = next; i++; break
      case "--max-chars": parsed.maxChars = Number(next); i++; break
      case "--ttl-hours": parsed.ttlHours = Number(next); i++; break
      case "--dry-run": parsed.dryRun = true; break
      case "--json": parsed.json = true; break
      case "--help": case "-h": parsed.help = true; i++; break
      default:
        throw new Error(`未知参数：${a}（用法：openqq notify --text "…" | --file <p> | --stdin）`)
    }
  }
  if (!parsed.help && !parsed.text && !parsed.filePath && !parsed.stdin) {
    throw new Error("必须提供正文来源：--text / --file / --stdin 三选一")
  }
  if (!Number.isFinite(parsed.maxChars) || parsed.maxChars < 0) {
    throw new Error("--max-chars 必须是 >= 0 的有限数（0=不截断）")
  }
  return parsed
}

/** 收件人 fail-closed：显式 --user 必须命中名单；缺省仅取 ALLOWED_USERS 唯一项。 */
export function resolveUser(envAllowed: readonly string[], explicit?: string): string {
  return resolveNotifyRecipients(envAllowed, explicit)
}

/** 名单并集（多角色 fail-closed 口径）：全局 ALLOWED_USERS ∪ 各角色 allowedUsers，去重保序。 */
export function unionNotifyUsers(globalUsers: readonly string[], roles: readonly NotifyRoleLite[]): string[] {
  const set = new Set<string>(globalUsers)
  for (const r of roles) for (const u of r.allowedUsers) set.add(u)
  return [...set]
}

/** 多角色 outbox 路由（2026-11-29 缺陷修复）：决定通知入哪个角色的队列。
 *  返回 { appId }（空串=legacy 根）或 { error }（需 --bot 消歧/未命中）。 */
export function resolveNotifyRole(args: {
  roles: readonly NotifyRoleLite[]
  multiRole: boolean
  recipient: string
  bot?: string
}): { appId: string } | { error: string } {
  const { roles, multiRole, recipient, bot } = args
  if (!multiRole || roles.length === 0) return { appId: "" }
  if (bot) {
    const hit = roles.find((r) => r.appId === bot || r.name === bot)
    if (!hit) return { error: `--bot 未命中任何角色：${bot}（现有角色：${roles.map((r) => r.name).join("/")}）` }
    return { appId: hit.appId }
  }
  if (roles.length === 1) return { appId: roles[0].appId }
  const hits = roles.filter((r) => r.allowedUsers.includes(recipient))
  if (hits.length === 1) return { appId: hits[0].appId }
  if (hits.length === 0) {
    return { error: `收件人 ${recipient} 不属于任何角色——多角色部署请用 --bot <名称|appId> 指定发信角色` }
  }
  return { error: `收件人 ${recipient} 命中多个角色（${hits.map((r) => r.name).join("/")}）——请用 --bot <名称|appId> 显式指定` }
}

/** 正文来源：--text / --file / --stdin；--file - 读 stdin（同步可读）。 */
function readBody(parsed: ParsedArgs): string {
  if (parsed.text !== undefined) return parsed.text
  if (parsed.filePath !== undefined) {
    if (parsed.filePath === "-") return readFileSync(0 as unknown as number, "utf8")
    if (!existsSync(parsed.filePath)) throw new Error(`--file 不存在：${parsed.filePath}`)
    return readFileSync(parsed.filePath, "utf8")
  }
  if (parsed.stdin) return readFileSync(0 as unknown as number, "utf8")
  return ""
}

export async function runNotifyCli(
  argv: readonly string[],
  options: NotifyCliOptions = {},
): Promise<NotifyCliResult> {
  const now = options.now ?? Date.now()
  const parsed = parseArgs(argv)
  if (parsed.help) {
    const help = [
      "用法：openqq notify --text \"…\" | --file <路径> | --stdin",
      "  --user <openid>      收件人；缺省取 ALLOWED_USERS 唯一项（多用户必须显式指定）",
      "  --bot <名称|appId>   多角色部署指定发信角色（单角色或收件人唯一命中时免指定）",
      "  --id <key>           幂等键（同 key 不重复投递）",
      "  --max-chars <n>      截断上限，默认 1500，0 不截断",
      "  --ttl-hours <n>      队列等待上限，默认 24（env QQ_NOTIFY_TTL_HOURS 兜底）",
      "  --dry-run / --json   不入队 / 机器可读输出",
    ].join("\n")
    console.log(help)
    return { ok: true, queued: false, id: "", user: "", chars: 0, truncated: false, dryRun: true, json: parsed.json, reason: "help" }
  }
  // .env 注入：bot 进程入口已做；CLI 独立进程需自行加载（ALLOWED_USERS/凭据同源单点）。
  // 层级序与 bot 入口一致（继承环境 > .env > config.json）：先读 .env，再以「已设不覆盖」叠加
  // config.json——两层同为不覆盖语义，后叠加者才是最低层。
  if (!options.env && existsSync(ENV_FILE)) loadEnvFile(ENV_FILE)
  applyConfigOverlay()
  // 多角色（2026-11-29 缺陷修复）：名单与 outbox 路径都必须角色感知——此前 CLI 恒写
  // legacy 根 outbox.json，而多角色 sink 只消费 roles/<appId>/outbox.json（bot 侧
  // 2026-11-18 已分桶，CLI 侧漏改），入队永远无人投递；QQ_OUTBOX_FILE 覆盖此前也被忽略。
  const multiRole = options.env?.multiRole ?? !!(process.env.QQ_BOTS ?? "").trim()
  const roles: readonly NotifyRoleLite[] =
    options.env?.roles ??
    (multiRole ? loadRoles().map((r) => ({ name: r.name, appId: r.appId, allowedUsers: r.allowedUsers })) : [])
  const globalUsers = options.env
    ? [...options.env.allowedUsers]
    : String(process.env.ALLOWED_USERS ?? "").split(/[,\s]+/).filter(Boolean)
  const allowedUsers = unionNotifyUsers(globalUsers, roles)
  const user = resolveUser(allowedUsers, parsed.user)
  if (!user) {
    throw new Error(
      allowedUsers.length === 0
        ? "ALLOWED_USERS 为空——fail-closed 不允许无名单入队（先在 ~/.openqq/.env 配置）"
        : parsed.user
          ? `收件人不在名单：${parsed.user}（ALLOWED_USERS 共 ${allowedUsers.length} 项，--user 必须精确命中；请核对 openid）`
          : "多用户名单必须用 --user <openid> 显式指定收件人",
    )
  }
  const role = resolveNotifyRole({ roles, multiRole, recipient: user, bot: parsed.bot })
  if ("error" in role) throw new Error(role.error)
  const raw = readBody(parsed)
  const max = parsed.maxChars
  // P3-4（2026-11-29 对方报告）：截断符计入上限——产出 ≤N（此前 N+1）
  const content = max === 0 ? raw : raw.length > max ? `${raw.slice(0, Math.max(0, max - 1))}…` : raw
  const id = parsed.id || `notify-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const filePath = options.filePath ?? process.env.QQ_OUTBOX_FILE ?? defaultOutboxPath(role.appId || undefined)
  if (parsed.dryRun) {
    return { ok: true, queued: false, id, user, chars: content.length, truncated: content.length !== raw.length, dryRun: true, json: parsed.json, outboxPath: filePath }
  }
  const ttlHours =
    parsed.ttlHours ?? Number(process.env.QQ_NOTIFY_TTL_HOURS ?? 24)
  const nextAttemptAt = parsed.ttlHours !== undefined && Number.isFinite(ttlHours) && ttlHours > 0
    ? now + ttlHours * 60 * 60 * 1000
    : now
  const outbox = createOutbox({ filePath, pollIntervalMs: 0 })
  const entry = await outbox.enqueue({
    ...(parsed.id ? { id: parsed.id } : {}),
    kind: "notify",
    payload: { text: content },
    ctx: { type: "c2c", userId: user, msgId: "", content: "(openqq notify)", timestamp: String(now) },
    sessionId: "",
    nextAttemptAt,
  })
  return { ok: true, queued: true, id: entry.id, user, chars: content.length, truncated: content.length !== raw.length, dryRun: false, json: parsed.json, outboxPath: filePath }
}

/** bin/openqq.js 入口：返回进程退出码（0=已入队；1=参数/配置错误）。 */
export async function main(argv: readonly string[]): Promise<number> {
  try {
    const result = await runNotifyCli(argv)
    if (result.reason === "help") return 0
    if (result.json) {
      console.log(JSON.stringify(result))
    } else if (result.queued && !result.dryRun) {
      console.log(`[notify] 已入队 id=${result.id} user=${result.user} chars=${result.chars}${result.truncated ? "（已截断）" : ""} → ${result.outboxPath}`)
    } else if (result.dryRun) {
      console.log(`[notify] dry-run：将入队 user=${result.user} chars=${result.chars}${result.truncated ? "（已截断）" : ""} → ${result.outboxPath}`)
    }
    return result.ok ? 0 : 1
  } catch (error) {
    console.error(`[notify] 入队失败：${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
