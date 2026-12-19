// @input:  ./api (getAccessToken), ./types (MessageAttachment), node:fs/os/path
// @output: extForImageMime, isAllowedDownloadHost, MAX_IMAGE_BYTES, MAX_FILE_BYTES,
//          imageDir, fileDir, classifyFileAttachment, downloadQQAttachment,
//          prepareQQAttachments, groupOutcomes, augmentPromptWithAttachments,
//          purgeOldQQImages, purgeOldQQFiles
// @pos:    qq层 - QQ 图片/文件下载落盘 + prompt 文本/附件合成（原生附件接入 2026-10-14）
//
// QQ 图片消息到网关只有 URL（MessageAttachment.url）；本模块下载落盘成文件，
// 再转成 prompt body 的 files（{uri, name}，v2 PromptInput schema 内字段）。
// 纯文本桥时代图片被静默丢弃——现在任何失败（下载不通/类型不支持）都转成
// 可见的文字备注，绝不静默。

import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { MessageAttachment } from "./types.js"
import { sttChain, sttConfigured, sttTranscribeChain } from "../core/stt.js"
import { extractOfficeTextFromFile, isLegacyOfficePath, officeKindForPath } from "../core/office-text.js"

export interface PromptFile {
  uri: string
  name?: string
}

export interface PreparedAttachments {
  files: PromptFile[]
  notes: string[]
}

/** 下载结果（纯数据，便于单测分组逻辑） */
export type AttachmentOutcome =
  | { path: string; name: string; kind?: "image" | "text" | "pdf" | "office-text"; sourceName?: string }
  | { failed: string }
  | { unsupported: string }
  /** 语音消息：QQ 内置 ASR 免费给 asr_refer_text，零下载零 STT 调用直接转文字（生态观察缺口 2） */
  | { voice: string }

export function extForImageMime(mime: string): string | null {
  const m = (mime || "").toLowerCase().split(";")[0].trim()
  if (m === "image/jpeg") return "jpg"
  for (const x of ["png", "gif", "webp", "bmp"]) if (m === `image/${x}`) return x
  return null
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_FILE_BYTES = 20 * 1024 * 1024
const ALLOWED_HOST_SUFFIXES = [".qpic.cn", ".qq.com", ".qq.com.cn"]

/** 下载域白名单（R2-P1-2）：只信 QQ 自家 CDN 且必须 https——在 fetch 之前
 *  拦截，同时断"access_token 出站"与"SSRF 打内网"两条链；精确匹配或以
 *  . 结尾匹配，防 qq.com.evil.com 后缀伪造。 */
export function isAllowedDownloadHost(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== "https:") return false
    const host = u.hostname.toLowerCase()
    return ALLOWED_HOST_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s))
  } catch {
    return false
  }
}

export function imageDir(): string {
  return join(tmpdir(), "opencode", "qq-images")
}

export function fileDir(): string {
  return join(tmpdir(), "opencode", "qq-files")
}

async function fetchWithTimeout(url: string, ms: number, auth?: string): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    return await fetch(url, {
      signal: ctrl.signal,
      headers: auth ? { Authorization: `QQBot ${auth}` } : {},
    })
  } finally {
    clearTimeout(timer)
  }
}

export type IncomingFileKind = "text" | "pdf" | "office"

const TEXT_FILE_EXTENSIONS = new Set([
  "txt", "md", "markdown", "json", "jsonc", "log", "csv", "tsv", "xml", "yaml", "yml",
  "toml", "ini", "cfg", "conf", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "java",
  "go", "rs", "c", "h", "cpp", "hpp", "cs", "sql", "sh", "ps1", "bat", "cmd", "html",
  "htm", "css", "scss", "less", "vue", "svelte",
])

/** QQ file 附件分类：按官方 content_type=file 为入口，文件名扩展名决定可处理形态。 */
export function classifyFileAttachment(att: MessageAttachment): IncomingFileKind | null {
  const filename = (att.filename || "").toLowerCase()
  const contentType = (att.content_type || "").toLowerCase().split(";")[0].trim()
  if (isLegacyOfficePath(filename)) return null // 由调用方给出专门的 legacy 指引
  if (officeKindForPath(filename)) return "office"
  if (filename.endsWith(".pdf") || contentType === "application/pdf") return "pdf"
  const ext = filename.match(/\.([a-z0-9]+)$/)?.[1] ?? ""
  if (contentType.startsWith("text/") || TEXT_FILE_EXTENSIONS.has(ext)) return "text"
  return null
}

function safeAttachmentName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "attachment"
  if (cleaned.length <= 80) return cleaned
  const ext = cleaned.match(/\.[a-z0-9]+$/i)?.[0] ?? ""
  return `${cleaned.slice(0, Math.max(1, 80 - ext.length))}${ext}`
}

async function downloadToBuffer(
  att: MessageAttachment,
  getAuth: (() => Promise<string>) | undefined,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<{ data: Buffer } | { failed: string }> {
  if (!isAllowedDownloadHost(att.url)) return { failed: "下载域不在白名单" }
  try {
    let res = await fetchWithTimeout(att.url, 15000)
    if ((res.status === 401 || res.status === 403) && getAuth) {
      try {
        res = await fetchWithTimeout(att.url, 15000, await getAuth())
      } catch {
        /* 鉴权兜底失败：保持原状态，走下方 !res.ok 归 failed */
      }
    }
    if (!res.ok) {
      console.log("[media] 下载失败:", res.status, att.url) // 原始 URL 只进本机日志（B7 校准）
      return { failed: `HTTP ${res.status}` }
    }
    const len = Number(res.headers.get("content-length") || 0)
    if (len > maxBytes) return { failed: tooLargeMessage }
    const reader = res.body?.getReader()
    if (!reader) return { failed: "无响应体" }
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return { failed: tooLargeMessage }
      }
      chunks.push(value)
    }
    if (total === 0) return { failed: "空响应" }
    return { data: Buffer.concat(chunks) }
  } catch (e) {
    console.log("[media] 下载失败:", att.url, e instanceof Error ? e.message : e)
    return { failed: "网络错误或超时" }
  }
}

/**
 * 下载 QQ 图片/文件附件到本地。非支持类型返回 unsupported；下载失败返回 failed
 * （脱敏短语，原始 URL/错误只进本机日志）。fetch 前过域白名单（R2-P1-2）；
 * 401/403 时带 access_token 重试一次（此时目标必为 QQ 自家域，token 不出站）；
 * 10MB 流式上限，超限 cancel 熔断。
 */
export async function downloadQQAttachment(
  att: MessageAttachment,
  getAuth?: () => Promise<string>,
): Promise<AttachmentOutcome> {
  // 语音消息：优先用 QQ 内置 ASR 的 asr_refer_text（免费、零下载）；无转写才按附件流程走
  const ctype = (att.content_type || "").toLowerCase()
  // 2026-11-04 修复（UAT 实测 DEF-qqbot-20261104-1）：QQ 语音附件 content_type
  // 实测为 "voice"（非 audio/*），原 audio/ 前缀判断漏接 → 语音被误判为
  //「暂不支持的附件类型」。asr 转写存在即优先消费，与具体 content_type 解耦。
  const isVoice = ctype.startsWith("audio/") || ctype === "voice" || ctype === "amr" || ctype.endsWith("/amr")
  if (isVoice && att.asr_refer_text?.trim()) {
    return { voice: att.asr_refer_text.trim() }
  }
  // AD（2026-11-23 学习参考）：QQ 内置 ASR 无转写 → 外部 STT 回退（hermes 双级链同款）。
  // 需 QQ_STT_BASE_URL+QQ_STT_API_KEY 齐配（QQ_STT_MODEL 默认 whisper-1），可再配 QQ_STT_FALLBACK_*
  // 作第二级；事件带 voice_wav_url 时优先下 wav 版（外部 STT 多数解不了 silk/amr）。未配置保持
  // 既有「不支持」路径零变化。音频仍走 QQ 域白名单+token 重试，10MB 上限同图片口径。
  if (isVoice && sttConfigured()) {
    try {
      // 外部 STT 多数解不了 QQ 的 silk/amr 原始音频：事件带 voice_wav_url（QQ 给的 wav 版）时优先用它
      const wavUrl = att.voice_wav_url && isAllowedDownloadHost(att.voice_wav_url) ? att.voice_wav_url : ""
      const audioUrl = wavUrl || att.url
      if (!isAllowedDownloadHost(audioUrl)) return { failed: "下载域不在白名单" }
      const name = wavUrl ? `voice-${Date.now()}.wav` : att.filename || `voice-${Date.now()}.amr`
      let res = await fetchWithTimeout(audioUrl, 15000)
      if ((res.status === 401 || res.status === 403) && getAuth) {
        res = await fetchWithTimeout(audioUrl, 15000, await getAuth())
      }
      if (!res.ok) return { failed: "语音下载失败" }
      const buf = new Uint8Array(await res.arrayBuffer())
      if (buf.byteLength > MAX_IMAGE_BYTES) return { failed: "语音超过 10MB 上限" }
      const text = await sttTranscribeChain(buf, name, sttChain())
      return { voice: text }
    } catch {
      return { failed: "语音转写失败（外部 STT 未响应或识别为空）" }
    }
  }
  const fileKind = classifyFileAttachment(att)
  if (fileKind) {
    const downloaded = await downloadToBuffer(att, getAuth, MAX_FILE_BYTES, "超过20MB")
    if ("failed" in downloaded) return downloaded
    const dir = fileDir()
    mkdirSync(dir, { recursive: true })
    const safeName = safeAttachmentName(att.filename || `attachment-${Date.now()}`)
    const storedName = `qq-file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`
    const storedPath = join(dir, storedName)
    try {
      writeFileSync(storedPath, downloaded.data)
      if (fileKind === "text") return { path: storedPath, name: safeName, kind: "text" }
      if (fileKind === "pdf") return { path: storedPath, name: safeName, kind: "pdf" }
      const extracted = extractOfficeTextFromFile(storedPath)
      const textPath = `${storedPath}.extracted.txt`
      writeFileSync(textPath, extracted, "utf8")
      return { path: textPath, name: `${safeName}.txt`, kind: "office-text", sourceName: safeName }
    } catch (error) {
      console.log("[media] 文件处理失败:", safeName, error instanceof Error ? error.message : error)
      return { failed: fileKind === "office" ? "Office 文档解析失败" : "文件处理失败" }
    }
  }

  const ext = extForImageMime(att.content_type || "")
  if (!ext) {
    if (isLegacyOfficePath(att.filename || "")) {
      return { unsupported: "旧版 Office 二进制（请另存为 docx/xlsx/pptx 或导出文本/PDF）" }
    }
    return { unsupported: att.content_type || att.filename || "未知类型" }
  }
  const downloaded = await downloadToBuffer(att, getAuth, MAX_IMAGE_BYTES, "超过10MB")
  if ("failed" in downloaded) return downloaded
  try {
    const dir = imageDir()
    mkdirSync(dir, { recursive: true })
    const name = `qq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
    const full = join(dir, name)
    writeFileSync(full, downloaded.data)
    return { path: full, name, kind: "image" }
  } catch (e) {
    console.log("[media] 图片落盘失败:", e instanceof Error ? e.message : e)
    return { failed: "文件落盘失败" }
  }
}

/** 下载一组附件并汇总（bridge 的唯一入口） */
export async function prepareQQAttachments(
  attachments: MessageAttachment[] | undefined,
  getAuth?: () => Promise<string>,
): Promise<PreparedAttachments> {
  if (!attachments?.length) return { files: [], notes: [] }
  const outcomes: AttachmentOutcome[] = []
  for (const att of attachments) outcomes.push(await downloadQQAttachment(att, getAuth))
  return groupOutcomes(outcomes)
}

/** 下载结果分组（纯函数，供单测） */
export function groupOutcomes(outcomes: AttachmentOutcome[]): PreparedAttachments {
  const files: PromptFile[] = []
  const notes: string[] = []
  for (const o of outcomes) {
    if ("path" in o) {
      const kind = o.kind ?? "image"
      if (kind === "image") {
        // 桌面 TUI 预览实证通道：≤2MB 的图片用 data: URL（opencode 对 data: 内嵌预览友好）；
        // 大图保留 file:// 路径（避免 base64 膨胀）。
        const dataUrl = tryDataUrl(o.path, "image/png", 2 * 1024 * 1024)
        files.push(dataUrl ? { uri: dataUrl, name: o.name } : { uri: `file:///${o.path.replace(/\\/g, "/")}`, name: o.name })
      } else {
        // 文件附件同走 data: 通道（2026-12-01 owner 需求：QQ 文件在桌面端同步回显）——
        // ≤2MB 的文本/PDF/Office 提取文本用 data: URL（与图片同一实证渲染通道）；
        // 大文件保留 file://（避免 base64 膨胀）。mime 仅作提示，opencode 按字节实测重检。
        const mime = kind === "pdf" ? "application/pdf" : "text/plain"
        const dataUrl = tryDataUrl(o.path, mime, 2 * 1024 * 1024)
        files.push(dataUrl ? { uri: dataUrl, name: o.name } : { uri: `file:///${o.path.replace(/\\/g, "/")}`, name: o.name })
        if (kind === "pdf") notes.push(`（PDF 附件已注入：${o.name}；需要模型支持 PDF 输入）`)
        if (kind === "office-text") notes.push(`（Office 文档已提取为文本：${o.sourceName ?? o.name}）`)
      }
    } else if ("voice" in o) {
      notes.push(`（语音转写：${o.voice}）`)
    } else if ("failed" in o) {
      notes.push(`（附件下载失败：${o.failed}）`)
    } else {
      notes.push(`（暂不支持的附件类型：${o.unsupported}）`)
    }
  }
  return { files, notes }
}

// 小文件转 data: URL（失败回退 null 走 file://），用于桌面端同步回显（图片/文件共用通道）
function tryDataUrl(path: string, mime: string, maxBytes: number): string | null {
  try {
    const st = statSync(path)
    if (st.size > maxBytes) return null
    const b = readFileSync(path)
    return `data:${mime};base64,${b.toString("base64")}`
  } catch {
    return null
  }
}

/**
 * 把附件合成进 prompt（纯函数，供单测）：
 * - 有文字：文字保留，失败/不支持备注附在其后
 * - 纯图（无文字）：占位文字，模型经 files 直接看到图
 * - 纯失败（图没下下来）：备注即正文，QQ 端可见而不是静默
 */
function isImagePromptFile(file: PromptFile): boolean {
  if (file.uri.startsWith("data:image/")) return true
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name ?? "")
}

export function augmentPromptWithAttachments(
  rawContent: string,
  prepared: PreparedAttachments,
): { text: string; files: PromptFile[] } {
  const base = rawContent.trim()
  const { files, notes } = prepared
  let text = base
  if (!text && files.length > 0) {
    text = files.some(isImagePromptFile)
      ? "（用户通过 QQ 发来了图片，未附文字）"
      : "（用户通过 QQ 发来了文件，未附文字）"
  }
  if (!text && notes.length > 0) text = "（用户通过 QQ 发来了内容，但无法处理）"
  if (notes.length > 0) text = text ? `${text}\n\n${notes.join("\n")}` : notes.join("\n")
  return { text, files }
}

function purgeOldFilesIn(dir: string, maxAgeMs: number): void {
  try {
    const now = Date.now()
    for (const f of readdirSync(dir)) {
      const full = join(dir, f)
      try {
        if (now - statSync(full).mtimeMs > maxAgeMs) unlinkSync(full)
      } catch {
        /* 单文件失败忽略 */
      }
    }
  } catch {
    /* 目录不存在等忽略 */
  }
}

/** 启动清理：删掉 7 天前的落盘图片（只在自己的子目录内操作） */
export function purgeOldQQImages(maxAgeMs = 7 * 24 * 60 * 60 * 1000): void {
  purgeOldFilesIn(imageDir(), maxAgeMs)
}

/** 启动清理：删掉 7 天前的落盘文件附件与 Office 提取文本。 */
export function purgeOldQQFiles(maxAgeMs = 7 * 24 * 60 * 60 * 1000): void {
  purgeOldFilesIn(fileDir(), maxAgeMs)
}
