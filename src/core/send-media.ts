// @input:  ../qq/transport (uploadQQMedia/sendQQMediaMessage) + ../qq/api (MediaFileType), ../qq/types, node:fs/path
// @output: isAllowedSendPath, fileTypeForPath, extractSendFileMarkers, sendLocalFile, sendLocalFileAiOnce, clearAiSendDedupeCache, QQ_SEND_FILE_GUIDANCE_TEXT, MAX_SEND_BYTES
// @pos:    core - 本地文件/图片发送到 QQ（生态观察缺口 4：bot→QQ 发图，用户拍板双通道）
//
// 双通道：①AI 回复里的 `QQ_SEND_FILE: <路径>` 标记（bridge 拦截）② /send <路径> 指令。
// 安全：路径白名单（默认只允许 QQ 图片缓存目录与 bot 工作目录，QQ_SEND_EXTRA_ROOTS 可扩）；
// 大小上限 20MB（官方单次上传上限，base64 前检查）。
import { readFileSync, statSync } from "node:fs"
import { resolve, extname, basename, sep, join } from "node:path"
import { homedir } from "node:os"
import { imageDir } from "../qq/media.js"
import { MediaFileType } from "../qq/api.js"
import { getTransport } from "../qq/transport.js"
import { storageRoot } from "./storage.js"
import type { MessageContext } from "../qq/types.js"

export const MAX_SEND_BYTES = 20 * 1024 * 1024

/** 允许发送的根目录白名单（默认：QQ 图片缓存 + bot 工作目录 + 数据目录 ~/.openqq；
 *  env QQ_SEND_EXTRA_ROOTS 逗号追加）。
 *  P3-5（2026-11-29 对方报告）：数据目录入默认白名单——插件形态下 bot cwd 随
 *  plugin update（含 24h 自动更新）换代即失效，且缓存代码目录本不该外发；
 *  数据目录是用户产物天然归处，跨形态稳定（密钥类文件由 SEND_DENIED_NAMES 兜底拒发）。 */
export function allowedSendRoots(extraEnv = process.env.QQ_SEND_EXTRA_ROOTS): string[] {
  const roots = [imageDir(), process.cwd(), storageRoot()]
  if (extraEnv) {
    for (const r of extraEnv.split(",").map((s) => s.trim()).filter(Boolean)) roots.push(r)
  }
  return roots.map((r) => resolve(r))
}

// DEF-qqbot-20261112-03（owner 2026-11-14「全修剩下缺陷」批）：
// 白名单是目录级粒度——`..\..\..` 穿越解析后落进白名单根（实测投递 .env 825B 文件卡）。
// 文件级拒绝名单兜底：**无论落在哪个白名单根内，密钥/凭据类文件绝不外发**（拒绝优先于白名单）。
/** 精确拒绝的文件名（小写比较） */
export const SEND_DENIED_NAMES = new Set([
  ".env",
  "credentials",
  "secrets",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".npmrc",
  ".pypirc",
  "netrc",
])
/** 拒绝的扩展名（小写比较，密钥/证书/凭据存储类） */
const SEND_DENIED_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".kdbx", ".htpasswd"])

/** 文件级拒绝校验（DEF-qqbot-20261112-03）：basename 命中即拒，优先于目录白名单。 */
export function isDeniedSendFile(filePath: string): boolean {
  const name = basename(filePath).toLowerCase()
  if (SEND_DENIED_NAMES.has(name)) return true
  if (name.startsWith(".env.") || name.startsWith(".env-")) return true
  const ext = extname(name)
  return SEND_DENIED_EXTS.has(ext)
}

/** 路径白名单校验：规范化后必须落在某个允许根目录内（分隔符按平台自适应） */
export function isAllowedSendPath(filePath: string, roots = allowedSendRoots()): boolean {
  const full = resolve(filePath.trim().replace(/^"|"$/g, ""))
  return roots.some((root) => full === root || full.startsWith(root + sep))
}

/** 扩展名 → QQ MediaFileType（图片=1/视频=2/语音=3/其余=文件） */
export function fileTypeForPath(filePath: string): number {
  const ext = extname(filePath).toLowerCase()
  if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"].includes(ext)) return MediaFileType.IMAGE
  if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext)) return MediaFileType.VIDEO
  if ([".mp3", ".amr", ".silk", ".wav", ".ogg"].includes(ext)) return MediaFileType.VOICE
  return MediaFileType.FILE
}

/** AI 出站发文件指引单一文案源（供 qq-instructions 系统指令与 delivery prompt 兜底共用，杜绝两份硬编码漂移）。
 *  与 plugin-entry 注册的 options:{namespace:"qq", codemode:false} 精确对齐：直调工具名恒为 qq_send_file。 */
export const QQ_SEND_FILE_GUIDANCE_TEXT =
  "发送本机文件/图片给 QQ 用户：直接调用工具 `qq_send_file`（入参 path=本机绝对路径，须在白名单内，默认 QQ 图片缓存目录、bot 工作目录与数据目录 `~/.openqq`，失败会返回精确原因可据以修正；文件检查与发送由 bot 在本机执行，不要在 execute/CodeMode 脚本里自行 import fs/statSync 预检）。该工具正常都在你的工具清单里；只有工具清单里确实没有 `qq_send_file` 时，才在回复最末尾独占一行顶格写 `QQ_SEND_FILE: <绝对路径>` 兜底（不要在正文、计划、总结里书写或讨论该标记格式）。"

/**
 * 从 AI 回复中提取 QQ_SEND_FILE 标记行（支持整行顶格或列表项前缀、路径可带引号），返回剩余文本与路径列表。
 * 边界防误吃：代码围栏内与含反引号的行一律视为说明/示例，不识别为发送指令。
 */
export function extractSendFileMarkers(text: string): { text: string; paths: string[] } {
  const paths: string[] = []
  const lines = text.split("\n")
  const keep: string[] = []
  let inFence = false
  for (const line of lines) {
    const t = line.trim()
    if (t.startsWith("```") || t.startsWith("~~~")) {
      inFence = !inFence
      keep.push(line)
      continue
    }
    if (!inFence) {
      const m = /^\s*(?:[-*]\s+)?QQ_SEND_FILE:\s*(.+?)\s*$/.exec(line)
      if (m && m[1] !== undefined && !m[1].includes("`")) {
        const p = m[1].replace(/^"|"$/g, "").trim()
        if (p) paths.push(p)
        continue
      }
    }
    keep.push(line)
  }
  return { text: keep.join("\n").replace(/\n{3,}/g, "\n\n").trim(), paths }
}

export interface SendLocalFileDeps {
  getToken: () => Promise<string>
}

/**
 * normalizeLocalPath 派生修订自 openclaw local-file-router 的 normalizePath：
 * 保留 file:// 前缀剥离（含 Windows file:///C:/ 三斜杠形态）→ URL decode（非法编码按原样）
 * → ~ 展开为家目录的相同处理顺序。白名单/拒绝名单判定必须先于或基于规范化结果，
 * 否则同一文件因写法不同得到两种判定。该函数来源见 THIRD_PARTY_NOTICES.md。
 */
export function normalizeLocalPath(p: string): string {
  let r = p.trim()
  if (r.startsWith("file://")) {
    r = r.slice("file://".length)
    if (/^\/[a-zA-Z]:[\\/]/.test(r)) r = r.slice(1)
  }
  try {
    r = decodeURIComponent(r)
  } catch {
    /* 非法 % 编码按原样，后续 stat 会给出「不存在」的准确交代 */
  }
  if (r === "~" || r.startsWith("~/") || r.startsWith("~\\")) {
    r = join(homedir(), r.slice(1))
  }
  return r
}

/** 白名单校验 → 读取 → 上传 → 发送媒体消息；错误以中文短语抛出（调用方回显用户）。 */
export async function sendLocalFile(
  ctx: MessageContext,
  filePath: string,
  deps: SendLocalFileDeps,
): Promise<string> {
  // X 项（2026-11-22）：上述 normalizeLocalPath 为派生修订，来源已登记；其余发送、
  // 拒绝名单/白名单、上传流程为项目实现。规范化在拒绝名单/白名单之前（否则
  // file:///C:/x 与 C:/x 同一文件两种判定结果）。非法编码按原样不炸。
  const trimmed = normalizeLocalPath(filePath)
  // DEF-qqbot-20261112-03：文件级拒绝优先于目录白名单（穿越解析落白名单根也拦）
  if (isDeniedSendFile(trimmed)) {
    throw new Error("该文件属于密钥/凭据类，禁止外发（已拦截）")
  }
  if (!isAllowedSendPath(trimmed)) {
    throw new Error(`路径不在白名单（仅允许：${allowedSendRoots().join("、")}；可加 QQ_SEND_EXTRA_ROOTS）`)
  }
  let stat
  try {
    stat = statSync(trimmed)
  } catch {
    throw new Error("文件不存在或不可读")
  }
  if (!stat.isFile()) throw new Error("不是文件")
  if (stat.size === 0) throw new Error("空文件")
  if (stat.size > MAX_SEND_BYTES) throw new Error(`超过 20MB 上限（实际 ${Math.round(stat.size / 1024 / 1024)}MB）`)

  const token = await deps.getToken()
  const fileType = fileTypeForPath(trimmed)
  const name = basename(trimmed)
  const uploaded = await getTransport().uploadQQMedia(token, ctx, {
    fileType,
    fileData: readFileSync(trimmed).toString("base64"),
    fileName: fileType === MediaFileType.FILE ? name : undefined,
  })
  // 回执由传输层的发送成功监听登记进已发消息索引（与文字消息同一出口）：发出后 2 分钟内可按 id 撤回。
  await getTransport().sendQQMediaMessage(token, ctx, uploaded.file_info, name)
  return `已发送：${name}`
}

export interface SendLocalFileOnceResult {
  detail: string
  /** true=本次真实上传发送了媒体消息；false=命中近期去重未重复发送 */
  sent: boolean
  deduped: boolean
}

// AI 主动发文件的跨通道去重账（bot 进程内单例）：工具队列消费器与 QQ_SEND_FILE 标记兜底都在 bot 进程执行，
// 共享同一 Map 可根治「模型既调了 qq_send_file 工具又在正文写标记导致同一张图发两遍」。
// 窗口默认 10min（键含目标+mtime+size，文件内容更新即换键）；只在真实发送成功后记账，失败不占位允许立即重试。
const AI_DEDUPE_WINDOW_MS = 10 * 60_000
const aiRecentSends = new Map<string, number>()

/** 测试/隔离用：清空 AI 跨通道去重内存账。 */
export function clearAiSendDedupeCache(): void {
  aiRecentSends.clear()
}

/** AI 发文件去重包装（仅供 AI 通道：工具队列与 QQ_SEND_FILE 标记使用；用户手动 /send 仍用 sendLocalFile 保证显式重发）。 */
export async function sendLocalFileAiOnce(
  ctx: MessageContext,
  filePath: string,
  deps: SendLocalFileDeps,
  opts?: { windowMs?: number; now?: number },
): Promise<SendLocalFileOnceResult> {
  const windowMs = opts?.windowMs ?? AI_DEDUPE_WINDOW_MS
  const now = opts?.now ?? Date.now()
  for (const [k, at] of aiRecentSends) if (now - at >= windowMs || now < at) aiRecentSends.delete(k)
  while (aiRecentSends.size > 1000) {
    const oldest = aiRecentSends.keys().next().value
    if (oldest === undefined) break
    aiRecentSends.delete(oldest)
  }
  const normalized = normalizeLocalPath(filePath)
  let key = ""
  try {
    const st = statSync(normalized)
    const target = ctx.type === "group" && ctx.groupId ? `g:${ctx.groupId}` : `c:${ctx.userId}`
    key = `${target}|${resolve(normalized)}|${st.mtimeMs}|${st.size}`
  } catch {
    key = "" // 文件暂不可读则交给 sendLocalFile 给出精确错误，不写去重账
  }
  if (key) {
    const prev = aiRecentSends.get(key)
    if (prev !== undefined && now >= prev && now - prev < windowMs) {
      return { detail: `相同文件 ${basename(normalized)} 近期已发送，本次去重未重复发送`, sent: false, deduped: true }
    }
  }
  const detail = await sendLocalFile(ctx, filePath, deps)
  if (key) aiRecentSends.set(key, now)
  return { detail, sent: true, deduped: false }
}
