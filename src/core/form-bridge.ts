// @input:  ../opencode/client (FormInfo/FormField/FormOption), ../qq/types (MessageContext), ./form-journal
// @output: renderFormPrompt, renderFieldPrompt, parseFormAnswer, buildFieldKeyboard, buildFormKeyboard, createFormBridge,
//          FORM_PROMPT_TTL_MS, isQuestionForm, isPlaceholderForm
// @pos:    core - 表单桥接：QQ 同步、作答回传、跨重启恢复与服务端对账。
//
// 单字段表单：选择/多选/布尔/自由文本完整支持（按钮卡+文字双通道）。
// 多字段表单：逐题作答状态机——答完一题推进一题，全部答完一次 form.reply 写回。
// 单选题每题发按钮卡（对齐腾讯官方参考实现 dsh-qqbot 的 question-channel）：点选或
// 文字均可作答，按钮发不出降级文字；多选与无选项题走文字（官方同口径）；旧题按钮按
// 题键拒识。超时按 question-form 既定语义（必填题缺失才 cancel，否则 accept 已答
// 部分）；进度落盘可跨重启续答。
// 所有服务端成功状态才允许清槽；点击 ACK、submitting 与取消失败均同步落盘，重启后可续交。
import type { FormInfo, OpencodeClient } from "../opencode/client.js"
import type { MessageContext } from "../qq/types.js"
import type { InlineKeyboard, KeyboardButton } from "../qq/api.js"
import { buttonGroupEnabled } from "./button-group.js"
import { redactSecrets } from "../opencode/history.js"
import {
  createFormJournal,
  minimalFormContext,
  type FormJournal,
  type FormJournalEntry,
  type FormLifecycleState,
} from "./form-journal.js"

export const FORM_PROMPT_TTL_MS = 30 * 60 * 1000
/** 网络/5xx 瞬态提交失败的最大自动重试次数（与 60s→120s→180s 退避配合；超过则回退 pending 由用户重输，绝不每 12s 无限重发） */
const MAX_SUBMIT_AUTO_RETRIES = 3
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
const BUTTON_LABEL_MAX = 10
const BUTTONS_PER_ROW = 2
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000

// 宽松字段视图：V2 字段类型可能扩展（external 等），运行时用宽类型读取可选属性，
// 未知类型走自由文本兜底而不是报错。
interface FieldLike {
  key: string
  type: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  custom?: boolean
  url?: string
  placeholder?: string
  minLength?: number
  maxLength?: number
  pattern?: string
  format?: string
  default?: unknown
  options?: Array<{ value: string; label: string; description?: string }>
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  when?: Array<{ key: string; op: "eq" | "neq"; value: string | number | boolean }>
}

// 找第一个可交互字段（单字段表单完整支持）
export function primaryField(form: FormInfo): FieldLike | undefined {
  return form.fields.find((f) => !(f as FieldLike).hidden)
}

/** 全部可交互字段（多题表单逐题作答的题序） */
export function visibleFields(form: FormInfo): FieldLike[] {
  return form.fields.filter((f) => !(f as FieldLike).hidden) as FieldLike[]
}

/** 是否为模型 question 工具包装的 Form（OpenCode 2.7.0 metadata.kind="question"，field.title=header 短标签、field.description=question 正文）。 */
export function isQuestionForm(form: FormInfo): boolean {
  return form.metadata?.kind === "question"
}

function cleanStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

/** 自定义非选项答案许可（与官方 TUI g9 同口径：string 带 options 需 custom===true，multiselect 需 custom===true；question 恒 custom=true 做兜底）。 */
function allowCustomAnswer(field: FieldLike, isQ: boolean): boolean {
  if (field.type !== "string" && field.type !== "multiselect") return false
  return field.custom === true || (isQ && field.custom !== false)
}

function isSentinelText(s: string): boolean {
  return /^__[a-z0-9_]+__$/i.test(s.trim())
}

function mainQuestionOf(field: FieldLike, isQ: boolean): string {
  if (isQ) return cleanStr(field.description) || cleanStr(field.title) || cleanStr(field.placeholder) || "请回答这个问题"
  return cleanStr(field.title) || cleanStr(field.description) || "请回答"
}

function fieldLooksPlaceholder(field: FieldLike, isQ: boolean): boolean {
  if (field.type === "external" || field.hidden) return false
  const q = mainQuestionOf(field, isQ)
  if (isSentinelText(q) || /^(placeholder|todo|tbd|占位|待定占位)$/i.test(q)) return true
  // 极短无意义字母占位题（如 header=x 对应 question=x）且选项也全是 ≤2 字符占位词
  const qNorm = q.replace(/\s+/g, "")
  if (qNorm.length > 0 && qNorm.length <= 2 && /^[A-Za-z?？.\-]+$/.test(qNorm)) {
    const opts = field.options ?? []
    if (opts.length > 0 && opts.every((o) => {
      const l = cleanStr(o.label).replace(/\s+/g, "")
      return l.length > 0 && l.length <= 2 && /^[A-Za-z?？.\-]+$/.test(l)
    })) return true
  }
  return false
}

/**
 * 疑似占位/退化提问（保守：任一可见字段问题正文命中 __xxx__ 内部哨兵，或占位题占比过半）。
 * 仅用于增加告警提示与「忽略并继续」按钮——不剥夺用户正常点选项或文字作答的权利（fail-safe）。
 */
export function isPlaceholderForm(form: FormInfo): boolean {
  const isQ = isQuestionForm(form)
  const visible = visibleFields(form)
  if (visible.length === 0) return false
  if (visible.some((f) => isSentinelText(mainQuestionOf(f, isQ)))) return true
  const hits = visible.filter((f) => fieldLooksPlaceholder(f, isQ)).length
  return hits * 2 >= visible.length
}

function formatOptionLine(opt: { value: string; label: string; description?: string }, i: number): string {
  const desc = cleanStr(opt.description)
  const label = redactSecrets(opt.label)
  return `${LETTERS[i]}) ${label}${desc && desc !== opt.label ? `（${redactSecrets(desc)}）` : ""}`
}

/** 核心字段正文行（单字段与多题共用同一渲染函数，杜绝两条路径排版分叉）。 */
function fieldBodyLines(form: FormInfo, field: FieldLike, opts?: { withButtons?: boolean; isMultiFlow?: boolean }): string[] {
  const isQ = isQuestionForm(form)
  const lines: string[] = []
  if (field.type === "external") {
    if (field.title) lines.push(redactSecrets(field.title))
    if (field.description) lines.push(redactSecrets(field.description))
    lines.push(`🔗 授权/外部处理链接：${cleanStr(field.url) || "（未提供链接）"}`)
    lines.push("请在浏览器打开链接完成处理（完成后通常自动继续；若未自动继续可回「已完成」确认；跳过请回「忽略提问」）")
    return lines
  }

  if (isQ) {
    // question 工具契约：description 是完整问题正文（主问题），title 是 tab 短标签（仅多题标题使用，正文不重复堆）
    lines.push(redactSecrets(mainQuestionOf(field, true)))
  } else {
    if (field.title) lines.push(redactSecrets(field.title))
    if (field.description && field.description !== field.title) lines.push(redactSecrets(field.description))
  }

  if ((field.type === "multiselect" || field.type === "string") && field.options?.length) {
    field.options.slice(0, LETTERS.length).forEach((opt, i) => {
      lines.push(formatOptionLine(opt, i))
    })
    if (field.type === "multiselect") {
      lines.push(field.custom === true || isQ ? '回复字母（多选用逗号，如 "A,C"），也可直接输入自定义内容' : '回复字母（多选用逗号，如 "A,C"）')
    } else if (opts?.withButtons) {
      lines.push(isQ || field.custom === true
        ? "👇 点下方按钮，或回复字母/选项文字；也可以直接输入自定义答案"
        : "👇 点下方按钮，或回复字母/选项文字")
    } else if (allowCustomAnswer(field, isQ)) {
      lines.push(isQ ? "回复字母/序号、选项文字，或直接输入你的答案" : "回复字母/序号/选项文字，或直接输入答案")
    } else {
      lines.push("回复字母/序号或选项文字")
    }
  } else if (field.type === "boolean") {
    lines.push("回复 是 / 否")
  } else if (field.type === "number" || field.type === "integer") {
    lines.push("请回复数字")
  } else {
    lines.push("请直接回复内容")
  }
  return lines
}

function formTitleLine(form: FormInfo, index?: number, total?: number): string {
  const isQ = isQuestionForm(form)
  const title = cleanStr(form.title)
  if (index !== undefined && total !== undefined) {
    if (!isQ) return `📝 需要你的选择（第 ${index + 1}/${total} 题）：${redactSecrets(form.title)}`
    const tag = cleanStr(visibleFields(form)[index]?.title)
    const tagPart = tag ? `：${redactSecrets(tag.slice(0, 16))}` : ""
    return `📝 需要你的选择（第 ${index + 1}/${total} 题${tagPart}）`
  }
  if (isQ) return title && title !== "Questions" ? `📝 需要你的选择：${redactSecrets(title)}` : "📝 需要你的选择"
  return `📝 需要你的选择：${redactSecrets(form.title)}`
}

/** 渲染表单为 QQ 文本（普通表单保持原模板兼容；question 表单按 question 正文为主问题）。 */
export function renderFormPrompt(form: FormInfo): string {
  const field = primaryField(form)
  const lines = [formTitleLine(form)]
  if (!field) {
    lines.push("（空表单，请回桌面处理）")
    return lines.join("\n")
  }
  const visible = form.fields.filter((f) => !(f as FieldLike).hidden)
  if (visible.length > 1) {
    lines.push("（该表单含多个输入项，请在桌面端完成）")
    return lines.join("\n")
  }
  if (isPlaceholderForm(form)) {
    lines.push("⚠️ 模型发来了一个疑似占位的异常提问（问题或选项为占位参数），请勿盲答；可点下方「忽略并继续」或回复「忽略提问」让 AI 继续回答你的问题")
  }
  lines.push(...fieldBodyLines(form, field))
  if (isPlaceholderForm(form)) lines.push("💡 回复「忽略提问」可一键跳过此卡")
  lines.push("（30 分钟未答自动取消）")
  return lines.join("\n")
}

/** 渲染多题表单的一道题；withButtons=true 表示该题随按钮卡发出，引导改为点选优先。 */
export function renderFieldPrompt(form: FormInfo, field: FieldLike, index: number, total: number, withButtons = false): string {
  const lines = [formTitleLine(form, index, total)]
  if (isPlaceholderForm(form)) lines.push("⚠️ 模型发来了一个疑似占位的异常提问（含占位参数），请勿盲答；可回「忽略提问」跳过整个提问让 AI 继续")
  lines.push(...fieldBodyLines(form, field, { withButtons, isMultiFlow: true }))
  lines.push("（30 分钟未答：必填题中止，可选题按已答提交）")
  return lines.join("\n")
}

function tokenToOption(token: string, field: FieldLike): string | undefined {
  const t = token.trim()
  if (!t) return undefined
  const opts = field.options ?? []
  const letterIdx = LETTERS.indexOf(t.toUpperCase())
  if (letterIdx >= 0 && letterIdx < opts.length) return opts[letterIdx].value
  const num = Number(t)
  if (Number.isInteger(num) && num >= 1 && num <= opts.length) return opts[num - 1].value
  const hit = opts.find((o) => o.value === t || o.label === t)
  return hit?.value
}

/** 与引擎 Form 服务 string 校验同口径（minLength/maxLength/pattern 非法即拒/format email·uri·date·date-time），本地先拦防引擎 400。 */
function stringExtraValid(field: FieldLike, val: string): boolean {
  if (typeof field.minLength === "number" && val.length < field.minLength) return false
  if (typeof field.maxLength === "number" && val.length > field.maxLength) return false
  if (field.pattern) {
    try {
      if (!new RegExp(field.pattern).test(val)) return false
    } catch {
      return false // 非法 pattern 在引擎侧同样报 400，本地拒绝而不是放行
    }
  }
  if (field.format === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)
  if (field.format === "uri") {
    try { new URL(val); return true } catch { return false }
  }
  if (field.format === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false
    const d = new Date(`${val}T00:00:00.000Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val
  }
  if (field.format === "date-time") return !Number.isNaN(Date.parse(val))
  return true
}

function parseFieldAnswer(field: FieldLike, text: string, isQ = false): Record<string, unknown> | null {
  const t = text.trim()
  if (!t || field.type === "external") return null

  if (field.type === "boolean") {
    if (/^(是|yes|y|true|1|对)$/i.test(t)) return { [field.key]: true }
    if (/^(否|no|n|false|0|不对)$/i.test(t)) return { [field.key]: false }
    return null
  }
  if (field.type === "number" || field.type === "integer") {
    const n = Number(t)
    if (!Number.isFinite(n)) return null
    if (field.type === "integer" && !Number.isInteger(n)) return null
    if (typeof field.minimum === "number" && n < field.minimum) return null
    if (typeof field.maximum === "number" && n > field.maximum) return null
    return { [field.key]: field.type === "integer" ? Math.floor(n) : n }
  }
  if (field.type === "multiselect") {
    const tokens = t.split(/[,，、\s]+/).filter(Boolean)
    if (tokens.length === 0) return null
    const values: string[] = []
    const allowCustom = allowCustomAnswer(field, isQ)
    for (const token of tokens) {
      const v = tokenToOption(token, field)
      if (v !== undefined) {
        if (!values.includes(v)) values.push(v)
      } else if (allowCustom) {
        // 与官方 TUI multiselect custom 同语义：自定义输入项直接作为字符串值追加（引擎 answers 解包收 string[]）
        if (!values.includes(token)) values.push(token)
      } else {
        return null
      }
    }
    if (typeof field.minItems === "number" && values.length < field.minItems) return null
    if (typeof field.maxItems === "number" && values.length > field.maxItems) return null
    return { [field.key]: values }
  }
  if (field.type === "string" && field.options?.length) {
    const v = tokenToOption(t, field)
    if (v !== undefined) return stringExtraValid(field, v) ? { [field.key]: v } : null
    // 修复：custom=true 的单字段选择题此前未命中选项会循环提示「没看懂」吞掉合法自定义答案
    if (allowCustomAnswer(field, isQ) && stringExtraValid(field, t)) return { [field.key]: t }
    return null
  }
  if (!stringExtraValid(field, t)) return null
  return { [field.key]: t }
}

/** 解析用户回复为 Form.Answer；无法解析返回 null（调用方发提示）。 */
export function parseFormAnswer(form: FormInfo, text: string): Record<string, unknown> | null {
  const field = primaryField(form)
  if (!field) return null
  return parseFieldAnswer(field, text, isQuestionForm(form))
}

/** 多题流程的单题解析：custom 允许时未命中选项按自定义答案收；非 custom 严格匹配选项（引擎对非 custom 非选项值报 400 Invalid option）。 */
function parseMultiFieldAnswer(field: FieldLike, text: string, isQ = false): Record<string, unknown> | null {
  const base = parseFieldAnswer(field, text, isQ)
  if (base) return base
  if (field.type === "string" && field.options?.length && allowCustomAnswer(field, isQ)) {
    const t = text.trim()
    if (t && stringExtraValid(field, t)) return { [field.key]: t }
  }
  return null
}

/** when 条件匹配（与官方 TUI A(e,t) 同口径：依赖项未答时条件为 false，neq 取反）。 */
function whenMatches(when: FieldLike["when"], answers: Record<string, unknown>): boolean {
  if (!when || when.length === 0) return true
  return when.every((rule) => {
    const cur = answers[rule.key]
    if (cur === undefined) return false
    const eq = Array.isArray(cur) ? cur.map(String).includes(String(rule.value)) : cur === rule.value
    return rule.op === "neq" ? !eq : eq
  })
}

/** 前向单趟计算已生效键值（引擎 W$ 保证 when 只引用前序字段，单趟即拓扑序精确解）：
 * - when 不成立的字段直接跳过：既不写 key，也不让它的值/default 污染下游 when 判断（N1 修复）；
 * - hidden 字段：when 成立时取 default（无 default 取显式值）；external：只收显式值（不预填 default）；
 * - 可见字段：用户显式值优先；未答且未被显式/条件跳过时用 default（TUI initialValue 预填语义）；显式跳过的不回塞 default。 */
function computeActiveMap(form: FormInfo, explicit: Record<string, unknown>, skipped: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const rawF of form.fields) {
    const f = rawF as FieldLike
    if (!whenMatches(f.when, out)) continue
    if (f.type === "external") {
      if (explicit[f.key] !== undefined) out[f.key] = explicit[f.key]
      continue
    }
    if (f.hidden) {
      if (f.default !== undefined) out[f.key] = f.default
      else if (explicit[f.key] !== undefined) out[f.key] = explicit[f.key]
      continue
    }
    if (explicit[f.key] !== undefined) out[f.key] = explicit[f.key]
    else if (!skipped.has(f.key) && f.default !== undefined) out[f.key] = f.default
  }
  return out
}

/** 多题逐题推进时跳过当前 when 条件不成立的字段（记入 skipped 防 default 回塞污染下游），返回是否还有下一题可答。 */
function advanceMultiPastSkipped(entry: InternalPendingForm): boolean {
  if (!entry.multi) return false
  const visible = visibleFields(entry.form)
  while (entry.multi.index < visible.length) {
    const f = visible[entry.multi.index]!
    const activeMap = computeActiveMap(entry.form, entry.multi.answers, new Set(entry.multi.skipped ?? []))
    if (!whenMatches(f.when, activeMap)) {
      const sk = entry.multi.skipped ?? (entry.multi.skipped = [])
      if (!sk.includes(f.key)) sk.push(f.key)
      delete entry.multi.answers[f.key]
      entry.multi.index++
      continue
    }
    break
  }
  return entry.multi.index < visible.length
}

/** 提交前统一准备答案（单点收口，前向拓扑求值）：合并生效 hidden/default 并严格剔除未生效或跳过字段。 */
function prepareSubmitAnswer(form: FormInfo, answer: Record<string, unknown>, skippedKeys: readonly string[] = []): Record<string, unknown> {
  return computeActiveMap(form, answer, new Set(skippedKeys))
}

/** 多题流程的解析失败提示（按当前题类型给口径）。 */
function multiFieldHint(field: FieldLike): string {
  if (field.type === "external") return "外部链接表单请在浏览器打开处理，或回「忽略提问」跳过"
  if (field.type === "multiselect") return '没看懂，请按选项字母回复（多选用逗号，如 "A,C"）'
  if (field.type === "boolean") return "请回复 是 或 否"
  if (field.type === "number" || field.type === "integer") return "请回复数字"
  return "没看懂，请按提示回复"
}

export interface PendingForm extends FormJournalEntry {
  timer: ReturnType<typeof setTimeout> | null
  restored?: boolean
}

interface InternalPendingForm extends PendingForm {
  replying: boolean
  cancelling: boolean
  /** 服务端取消失败的重试计数（cancelRetryMax 内自动重试；超限释放条目防入站锁死） */
  retryCount?: number
  /** 已提示过一次「长新指令未填入表单答案」防刷屏（仅内存，重启后重置可再提示一次） */
  longHinted?: boolean
  /** 「忽略并继续」重试窗口标志：true 期间即使 cancelling 暂释也禁止把文字提交为本表单答案（非口令文字放行交回正常管线） */
  skipPending?: boolean
  /** 提交自动重试退避（仅内存）：防止坏答案或网络抖动被 12s reconcile 无界重发与刷屏 */
  submitRetryCount?: number
  nextSubmitRetryAt?: number
}

// ── 表单按钮：兼容旧 t/form/f/k/v 协议，可选 i 为交互回调 id ──

export interface FormButtonData {
  t: "form"
  f: string
  k: string
  v: string
  i?: string
  /** n：超长选项 value 的紧凑下标编码（避免把几十上百字 label 直接塞进 action.data 触发 QQ 拒收键盘） */
  n?: number
  /** a："skip" 表示「忽略并继续」解卡按钮（区别于普通选项值） */
  a?: "skip"
}

export function encodeFormButton(data: FormButtonData): string {
  return JSON.stringify(data)
}

export function decodeFormButton(raw: string | undefined): FormButtonData | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<FormButtonData> & { interactionId?: unknown }
    if (
      parsed && typeof parsed === "object" && parsed.t === "form" &&
      typeof parsed.f === "string" && typeof parsed.k === "string" &&
      (typeof parsed.v === "string" || typeof parsed.n === "number")
    ) {
      const interactionId = typeof parsed.i === "string"
        ? parsed.i
        : typeof parsed.interactionId === "string" ? parsed.interactionId : undefined
      return {
        t: "form",
        f: parsed.f,
        k: parsed.k,
        v: typeof parsed.v === "string" ? parsed.v : "",
        ...(interactionId ? { i: interactionId } : {}),
        ...(typeof parsed.n === "number" && Number.isInteger(parsed.n) ? { n: parsed.n } : {}),
        ...(parsed.a === "skip" ? { a: "skip" as const } : {}),
      }
    }
  } catch {
    // fall through
  }
  return undefined
}

function clipButtonLabel(text: string): string {
  const s = text.trim()
  return s.length > BUTTON_LABEL_MAX ? s.slice(0, BUTTON_LABEL_MAX - 1) + "…" : s
}

/** 单选直接提交字符串；多选按钮与文字路径一致，提交单值数组。 */
export function buildFormKeyboard(form: FormInfo, ownerOpenid: string): InlineKeyboard | null {
  const visible = form.fields.filter((f) => !(f as FieldLike).hidden)
  if (visible.length !== 1) return null
  return buildFieldKeyboard(form, visible[0] as FieldLike, ownerOpenid)
}

/** 为一道题建键盘：有选项且为单选/多选才建选项按钮；疑似占位表单额外附「忽略并继续」解卡按钮。 */
export function buildFieldKeyboard(form: FormInfo, field: FieldLike, _ownerOpenid: string): InlineKeyboard | null {
  const opts = field.options
  const buttons: KeyboardButton[] = []
  if (opts?.length && (field.type === "string" || field.type === "multiselect")) {
    opts.slice(0, 20).forEach((opt, index) => {
      // 按钮 id 只用 ASCII：含中文、空格或括号的 id 会被平台以「rows.buttons.id 无效」整条拒收
      buttons.push({
        id: `form-${form.id.replace(/[^A-Za-z0-9_-]/g, "")}-${index}`.slice(0, 64),
        render_data: { label: clipButtonLabel(opt.label), visited_label: clipButtonLabel(`✓ ${opt.label}`), style: 1 },
        action: {
          type: 1,
          permission: { type: 2 },
          click_limit: 1,
          // 短 value 原样携带 v（兼容旧卡协议）；超 40 字 value 改用下标 n 避免 action.data 超长被平台拒收
          data: opt.value.length <= 40
            ? encodeFormButton({ t: "form", f: form.id, k: field.key, v: opt.value })
            : encodeFormButton({ t: "form", f: form.id, k: field.key, v: "", n: index }),
        },
        ...(buttonGroupEnabled() ? { group_id: "form" } : {}),
      })
    })
  }
  if (isPlaceholderForm(form)) {
    // 与选项同组互斥：点选项作答或点忽略解卡只生效一次，不会连点两张
    buttons.push({
      id: `form-${form.id.replace(/[^A-Za-z0-9_-]/g, "")}-skip`.slice(0, 64),
      render_data: { label: "忽略并继续", visited_label: "✓ 已忽略", style: 1 },
      action: {
        type: 1,
        permission: { type: 2 },
        click_limit: 1,
        data: encodeFormButton({ t: "form", f: form.id, k: "__skip__", v: "__skip__", a: "skip" }),
      },
      ...(buttonGroupEnabled() ? { group_id: "form" } : {}),
    })
  }
  if (buttons.length === 0) return null
  const rows: Array<{ buttons: KeyboardButton[] }> = []
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
    rows.push({ buttons: buttons.slice(i, i + BUTTONS_PER_ROW) })
  }
  return { content: { rows } }
}

export interface FormInteractionEvent {
  id?: string
  user_openid?: string
  group_openid?: string
  group_member_openid?: string
  data?: { resolved?: { button_id?: string; button_data?: string } }
}

export interface FormBridgeDeps {
  client: OpencodeClient
  sendReply: (ctx: MessageContext, text: string) => Promise<void>
  safeDeliver: (ctx: MessageContext, text: string) => Promise<boolean>
  /** 可选推送门（生产传 isBoundSession）：绑定已切走时拦截裸 sendReply/sendFormCard 推送，防表单卡推错会话窗口 */
  canDeliver?: (userId: string, sessionId: string) => boolean
  /** text 缺省按单字段表单渲染；多题逐题发卡时由调用方给出该题文案。 */
  sendFormCard?: (ctx: MessageContext, form: FormInfo, keyboard: InlineKeyboard, text?: string) => Promise<boolean>
  /** 测试/嵌入方可显式指定台账；生产默认 ~/.openqq/forms.json 或 QQ_FORM_JOURNAL_FILE。 */
  journalPath?: string
  journal?: FormJournal
  /** 以下时钟/TTL 参数供可控测试使用，生产无需传入。 */
  now?: () => number
  ttlMs?: number
  /** 服务端取消失败的自动重试间隔（默认 60s；测试注入小值） */
  cancelRetryDelayMs?: number
  /** 服务端取消失败的最大重试次数（默认 2；超限释放本地条目防入站锁死） */
  cancelRetryMax?: number
}

export interface FormBridge {
  pushForm: (userId: string, ctx: MessageContext, form: FormInfo) => void
  /** expectedSessionId（生产传 handleMessage 当前锚定会话）：非该会话或 canDeliver 不过的表单槽绝不消费文字（防跨会话误答与零反馈黑洞） */
  tryResolveText: (userId: string, text: string, expectedSessionId?: string) => boolean
  handleButton: (event: FormInteractionEvent) => boolean
  hasPending: (userId: string) => boolean
  getPending: (userId: string) => PendingForm | undefined
  /** 仅读本地磁盘，不访问网络；返回恢复记录涉及的 sessionID（含当前映射之外的会话）。 */
  restore: () => string[]
  /** 查询指定会话；列表失败 fail-closed 保留本地，成功才清理或续交。传入 knownForms 时复用调用方已拉取的列表，不重复请求 HTTP。 */
  reconcile: (sessionID: string, knownForms?: FormInfo[]) => Promise<boolean>
  /** 等待所有已跟踪 reply/stop/通知完成；超时返回 false。 */
  drainInteractions: (timeoutMs?: number) => Promise<boolean>
  /** 停止接受新交互并清 TTL 定时器；在途 Promise 仍可由 drainInteractions 等待。 */
  stopAccepting: () => void
  /** 用户级取消（2026-12-19 /stop 任务级终止闭环）：清挂起表单条目。
   *  引擎侧表单已随回合 abort 终结，本地条目不清会吞该用户后续消息。不发通知
   *  （/stop 回执统一说明）。返回 true=确有清除。 */
  cancelForUser: (userId: string) => boolean
}

export function createFormBridge(deps: FormBridgeDeps): FormBridge {
  const pending = new Map<string, InternalPendingForm>()
  const journal = deps.journal ?? createFormJournal(deps.journalPath)
  const now = deps.now ?? Date.now
  const ttlMs = deps.ttlMs ?? FORM_PROMPT_TTL_MS
  const cancelRetryDelayMs = deps.cancelRetryDelayMs ?? 60_000
  const cancelRetryMax = deps.cancelRetryMax ?? 2
  const operations = new Set<Promise<unknown>>()
  let accepting = true

  function track<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.finally(() => operations.delete(tracked))
    operations.add(tracked)
    return tracked
  }

  function deliver(ctx: MessageContext, text: string): Promise<boolean> {
    return track(deps.safeDeliver(ctx, text).catch((error) => {
      console.error("[form-bridge] 回执投递失败:", error instanceof Error ? error.message : error)
      return false
    }))
  }

  /** 裸 sendReply（sendReply 本身无 pushGate）统一经 canDeliver 推送门后再发送。 */
  function sendText(ctx: MessageContext, sessionId: string, text: string): Promise<void> {
    if (deps.canDeliver && !deps.canDeliver(ctx.userId, sessionId)) {
      console.log(`[push-gate] 表单文本拦截（绑定已切走）user=${ctx.userId.slice(0, 8)}… sid=${sessionId.slice(-6)}`)
      return Promise.resolve()
    }
    return deps.sendReply(ctx, text).catch((error) => {
      console.error("[form-bridge] 文本发送失败:", error instanceof Error ? error.message : error)
    })
  }

  function journalSnapshot(entry: InternalPendingForm): FormJournalEntry {
    return {
      form: entry.form,
      ctx: minimalFormContext(entry.ctx),
      userId: entry.userId,
      createdAt: entry.createdAt,
      state: entry.state,
      ...(entry.answer ? { answer: entry.answer } : {}),
      ...(entry.display !== undefined ? { display: entry.display } : {}),
      ...(entry.interactionId ? { interactionId: entry.interactionId } : {}),
      ...(entry.multi ? { multi: entry.multi } : {}),
      updatedAt: entry.updatedAt,
    }
  }

  function transition(entry: InternalPendingForm, state: FormLifecycleState): void {
    const previous = entry.state
    const previousUpdatedAt = entry.updatedAt
    entry.state = state
    entry.updatedAt = now()
    try {
      journal.put(journalSnapshot(entry))
    } catch (error) {
      entry.state = previous
      entry.updatedAt = previousUpdatedAt
      throw error
    }
  }

  function clearEntry(userId: string, entry: InternalPendingForm): boolean {
    if (pending.get(userId) !== entry) return false
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = null
    pending.delete(userId)
    try {
      journal.remove(userId, entry.form.id)
    } catch (error) {
      // 服务端已成功时才进入这里；残留账会由下次成功 reconcile 清理。
      console.error("[form-bridge] 清理表单台账失败:", error instanceof Error ? error.message : error)
    }
    return true
  }

  function isCurrent(userId: string, entry: InternalPendingForm): boolean {
    return pending.get(userId) === entry
  }

  function submit(userId: string, entry: InternalPendingForm, answer: Record<string, unknown>, display: string, interactionId?: string, isAutoRetry = false): void {
    if (!isCurrent(userId, entry) || entry.replying || entry.cancelling || entry.skipPending) return
    if (!isAutoRetry) {
      // 用户主动新作答：重置瞬态重试退避计数
      entry.submitRetryCount = 0
      entry.nextSubmitRetryAt = 0
    }
    // 单点合并 hidden/default 并裁剪 when 未生效字段：落盘的 answer 与实际发送 body 完全一致
    const finalAnswer = prepareSubmitAnswer(entry.form, answer, entry.multi?.skipped ?? [])
    entry.answer = finalAnswer
    entry.display = display
    if (interactionId) entry.interactionId = interactionId
    entry.replying = true
    try {
      // 先同步落 submitting，再发起网络请求；崩溃后 reconcile 可按退避续交同一答案。
      transition(entry, "submitting")
    } catch (error) {
      entry.replying = false
      const msg = error instanceof Error ? error.message : String(error)
      void deliver(entry.ctx, `⚠️ 无法保存提交状态，尚未向服务端作答：${msg}；请回桌面处理`)
      return
    }

    const operation = (async () => {
      try {
        await deps.client.form.reply({
          path: { sessionID: entry.form.sessionID, formID: entry.form.id },
          body: { answer: finalAnswer },
        })
      } catch (error) {
        if (!isCurrent(userId, entry)) return // /stop 等已清槽：不再补发任何矛盾提示
        entry.replying = false
        const msg = error instanceof Error ? error.message : String(error)
        const shortMsg = msg.length > 100 ? `${msg.slice(0, 100)}…` : msg
        if (/AlreadySettled|already|FormAlreadySettled|OpenCode API 409/i.test(msg) || /OpenCode API 404/.test(msg)) {
          if (clearEntry(userId, entry)) {
            await deliver(entry.ctx, "ℹ️ 该选择已在桌面端处理或取消，QQ 卡片已失效；若 AI 再次询问你会立即收到新卡片，也可回桌面处理")
          }
          return
        }
        if (/OpenCode API 400|FormInvalidAnswerError|Invalid option|Missing required/i.test(msg)) {
          // 答案不合法（HTTP 400）：绝不进入 reconcile 自动重发环！回退 pending、多题回退到最后一个显式作答的生效题并重新发该题提示
          entry.answer = undefined
          entry.display = undefined
          entry.submitRetryCount = 0
          entry.nextSubmitRetryAt = 0
          if (entry.multi) {
            const visible = visibleFields(entry.form)
            const skipped = entry.multi.skipped ?? []
            let back = -1
            for (let i = visible.length - 1; i >= 0; i--) {
              const k = visible[i]!.key
              if (entry.multi.answers[k] !== undefined && !skipped.includes(k)) { back = i; break }
            }
            if (back < 0) {
              back = 0
              while (back < visible.length - 1 && skipped.includes(visible[back]!.key)) back++
            }
            const keepKeys = new Set(visible.slice(0, back).map((f) => f.key))
            for (const k of Object.keys(entry.multi.answers)) if (!keepKeys.has(k)) delete entry.multi.answers[k]
            if (entry.multi.displays.length > back) entry.multi.displays.length = back
            entry.multi.index = back
            advanceMultiPastSkipped(entry)
          }
          try { transition(entry, "pending") } catch { /* 内存已回退 pending */ }
          if (isCurrent(userId, entry)) {
            await deliver(entry.ctx, `⚠️ 答案未通过服务端校验，已停止自动重发：${shortMsg}。请重新回答当前题（或回「忽略提问」跳过此卡）：`)
            if (entry.multi) await sendMultiFieldPrompt(entry)
          }
          return
        }
        // 网络/5xx 瞬态失败：保留 submitting 但带 60s→120s→180s 退避与 3 次硬上限；超限回退 pending 停止自动重试
        entry.submitRetryCount = (entry.submitRetryCount ?? 0) + 1
        if (entry.submitRetryCount > MAX_SUBMIT_AUTO_RETRIES) {
          entry.answer = undefined
          entry.display = undefined
          try { transition(entry, "pending") } catch { /* 内存已回退 */ }
          if (isCurrent(userId, entry)) {
            await deliver(entry.ctx, `⚠️ 提交连续失败已达上限，已暂停自动重试：${shortMsg}。请重新回复答案（或回「忽略提问」跳过此卡）`)
          }
          return
        }
        const backoffSec = 60 * entry.submitRetryCount
        entry.nextSubmitRetryAt = now() + backoffSec * 1000
        try { journal.put(journalSnapshot(entry)) } catch { /* 内存已记退避 */ }
        // 失败提示限频：最多发前 2 次中途提示，第 3 次超限统一发最终回退提示，绝不每 12s 刷屏
        if (isCurrent(userId, entry) && entry.submitRetryCount <= 2) {
          await deliver(entry.ctx, `⚠️ 提交失败（第 ${entry.submitRetryCount}/${MAX_SUBMIT_AUTO_RETRIES} 次瞬态重试）：${shortMsg}——将在 ${backoffSec}s 后限频重试，也可回「忽略提问」跳过此卡`)
        }
        return
      }

      entry.replying = false
      if (isCurrent(userId, entry)) {
        try {
          transition(entry, "replied")
        } catch (error) {
          console.error("[form-bridge] replied 状态落盘失败:", error instanceof Error ? error.message : error)
        }
        clearEntry(userId, entry)
      }
      console.log(`[form-bridge] 表单已作答 user=${userId.slice(0, 8)}… form=${entry.form.id} answer=${display}`)
    })().catch((error) => {
      entry.replying = false
      console.error("[form-bridge] 提交流程异常:", error instanceof Error ? error.message : error)
    })
    void track(operation)
  }

  async function expireEntry(userId: string, entry: InternalPendingForm): Promise<void> {
    if (!isCurrent(userId, entry) || entry.replying || entry.cancelling || entry.skipPending) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = null
    // 已点选/提交中的答案优先续交，不因 TTL 到点把用户已选答案当超时取消（与 restore 宽限期双保险）
    if ((entry.state === "submitting" || entry.state === "clickReceived") && entry.answer && !entry.replying) {
      submit(userId, entry, entry.answer, entry.display ?? "续交答案", entry.interactionId, true)
      return
    }
    // 多题表单超时归宿（ISSUE-3）：必填题已齐 → accept 已答部分（含 default 合并）；缺必填 → 走下方 cancel
    if (entry.multi) {
      const prepared = prepareSubmitAnswer(entry.form, entry.multi.answers, entry.multi.skipped ?? [])
      const missingRequired = (entry.form.fields as FieldLike[]).some((f) => f.required && whenMatches(f.when, prepared) && !(f.key in prepared))
      if (!missingRequired) {
        const display = entry.multi.displays.filter(Boolean).join("；") || "超时按已答提交"
        console.log(`[form-bridge] 多题表单超时按已答提交 user=${userId.slice(0, 8)}… form=${entry.form.id} answered=${Object.keys(prepared).length}`)
        submit(userId, entry, prepared, display)
        return
      }
    }
    entry.cancelling = true
    try {
      transition(entry, "expired")
    } catch (error) {
      entry.cancelling = false
      await deliver(entry.ctx, `⚠️ 选择已到期，但取消状态无法落盘；请回桌面处理：${error instanceof Error ? error.message : error}`)
      return
    }
    try {
      // 传递未作答原因（官方 query.message）：question 工具会把该文本传给模型，避免模型只收到裸 dismissed 而反复重弹表单
      await deps.client.form.cancel({
        path: { sessionID: entry.form.sessionID, formID: entry.form.id },
        message: "用户在 QQ 超过 30 分钟未作答，表单已按超时自动取消（未收到选项或自定义答案）。请结合上下文合理推进已知部分并简短说明未收到选择，不要陷入反复弹同一表单的循环。",
      })
    } catch (error) {
      // 槽位已被 /stop 或并发清槽移除：绝不补发迟到通知，也不重排孤儿定时器（与 submit/skip catch 同口径）
      if (!isCurrent(userId, entry)) return
      entry.cancelling = false
      const msg = error instanceof Error ? error.message : String(error)
      // 404 FormNotFoundError / 409 AlreadySettled：服务端早已结算或不存在，视同已失效清槽（不发「取消失败」、不重试）
      if (/AlreadySettled|already|FormAlreadySettled|FormNotFoundError|OpenCode API 404|OpenCode API 409/i.test(msg)) {
        if (clearEntry(userId, entry)) {
          await deliver(entry.ctx, "ℹ️ 该选择已处理或在服务端已失效，QQ 卡片已关闭（无需重复操作）")
        }
        return
      }
      // G-gap（2026-11-30 135 实战 P0）：真实网络/5xx 取消失败有界重试（默认 60s ×2），
      // 仍失败则释放本地条目；期间新消息一律放行正常管线不吞字（文案如实，不再写过时的「提示已失效」）。
      entry.retryCount = (entry.retryCount ?? 0) + 1
      if (entry.retryCount <= cancelRetryMax) {
        await deliver(entry.ctx, `⚠️ 选择已到期，服务端取消失败（第 ${entry.retryCount}/${cancelRetryMax} 次，${msg.length > 80 ? `${msg.slice(0, 80)}…` : msg}）——${Math.round(cancelRetryDelayMs / 1000)}s 后自动重试；期间你的新消息可正常发送`)
        if (!isCurrent(userId, entry)) return
        entry.timer = setTimeout(() => {
          void track(expireEntry(userId, entry))
        }, cancelRetryDelayMs)
        entry.timer.unref?.()
        return
      }
      if (clearEntry(userId, entry)) {
        await deliver(entry.ctx, "⚠️ 选择已到期且服务端取消持续失败——本地条目已释放，后续消息恢复正常处理；该表单请回桌面处理")
      }
      return
    }
    entry.cancelling = false
    if (isCurrent(userId, entry)) {
      try {
        transition(entry, "cancelled")
      } catch (error) {
        console.error("[form-bridge] cancelled 状态落盘失败:", error instanceof Error ? error.message : error)
      }
      if (clearEntry(userId, entry)) {
        await deliver(entry.ctx, "⏰ 选择请求已满 30 分钟未作答，服务端已确认取消；若 AI 再次询问你会立即收到新卡片，也可回桌面处理")
      }
    }
  }

  function scheduleExpiry(userId: string, entry: InternalPendingForm, minDelayMs = 0): void {
    if (!accepting) return
    const remaining = Math.max(minDelayMs, entry.createdAt + ttlMs - now())
    entry.timer = setTimeout(() => {
      void track(expireEntry(userId, entry))
    }, remaining)
    entry.timer.unref?.()
  }

  function restore(): string[] {
    const sessions = new Set<string>()
    for (const saved of journal.load()) {
      if (saved.state === "replied" || saved.state === "cancelled") {
        try { journal.remove(saved.userId, saved.form.id) } catch { /* 下次启动再清理 */ }
        continue
      }
      // 非当前绑定会话（或推送门不通过）的持久化槽不恢复成活跃吞字槽：只清本地非终态台账，引擎侧表单仍可由桌面/切回后处理
      if (deps.canDeliver && !deps.canDeliver(saved.userId, saved.form.sessionID)) {
        try { journal.remove(saved.userId, saved.form.id) } catch { /* 忽略 */ }
        console.log(`[form-bridge] 跳过非当前绑定会话的恢复槽并清本地账 form=${saved.form.id}`)
        continue
      }
      sessions.add(saved.form.sessionID)
      const entry: InternalPendingForm = {
        ...saved,
        ctx: { ...minimalFormContext({ ...saved.ctx, userId: saved.userId }), anchorSessionId: saved.form.sessionID },
        timer: null,
        restored: true,
        replying: false,
        cancelling: false,
      }
      if (entry.multi) advanceMultiPastSkipped(entry)
      const previous = pending.get(saved.userId)
      if (previous && previous.updatedAt > entry.updatedAt) continue
      if (previous?.timer) clearTimeout(previous.timer)
      pending.set(saved.userId, entry)
      // 带 answer 的 submitting/clickReceived 恢复槽留足续交窗口，不与 0ms 立即过期取消抢跑；
      // 已 expired 的持久化旧槽不排 timer 立即重发 cancel（防与启动首对账并发打出两条矛盾消息），统一交 reconcile 按服务端事实单线裁决
      const hasPendingAnswer = Boolean(entry.answer) && (entry.state === "submitting" || entry.state === "clickReceived")
      if (entry.state !== "expired") scheduleExpiry(saved.userId, entry, hasPendingAnswer ? 30_000 : 0)
      console.log(`[form-bridge] 恢复本地表单 user=${saved.userId.slice(0, 8)}… form=${saved.form.id} state=${saved.state}`)
    }
    return [...sessions]
  }

  async function reconcile(sessionID: string, knownForms?: FormInfo[]): Promise<boolean> {
    let forms: FormInfo[]
    if (knownForms !== undefined) {
      forms = Array.isArray(knownForms) ? knownForms : []
    } else {
      try {
        const res = await deps.client.form.list({ sessionID })
        forms = Array.isArray(res?.data) ? res.data : []
      } catch (error) {
        // fail-closed：列表不可信时绝不清槽，也不把未确认的服务端状态告知用户。
        console.error(`[form-bridge] 会话表单对账失败 session=${sessionID}:`, error instanceof Error ? error.message : error)
        return false
      }
    }

    const candidates = [...pending.entries()].filter(([, entry]) => entry.form.sessionID === sessionID)
    for (const [userId, entry] of candidates) {
      if (!isCurrent(userId, entry)) continue
      // 正在提交/取消（含 skip 退避）的条目由在途请求自身按真实结果结算回执与清槽：reconcile 绝不抢先清槽发矛盾或冒领归因的通知
      if (entry.skipPending || entry.cancelling || entry.replying) continue
      const server = forms.find((form) => form.id === entry.form.id) as (FormInfo & { state?: { status?: string } | string }) | undefined
      const serverStatus = typeof server?.state === "string" ? server.state : server?.state?.status
      const serverPending = server !== undefined && (!serverStatus || serverStatus === "pending")
      if (!serverPending) {
        if (clearEntry(userId, entry)) {
          await deliver(entry.ctx, "ℹ️ 该选择已在桌面端处理或取消，QQ 卡片已失效")
        }
        continue
      }
      // 优先续交已受理/已提交中的答案（受 nextSubmitRetryAt 退避门约束，杜绝每 12s 无界重发）
      if ((entry.state === "clickReceived" || entry.state === "submitting") && entry.answer) {
        if (now() >= (entry.nextSubmitRetryAt ?? 0)) {
          submit(userId, entry, entry.answer, entry.display ?? "已恢复的选择", entry.interactionId, true)
        }
      } else if (entry.state === "expired" && !entry.timer) {
        // 已有重试 timer 在等待时不抢跑（防 12s reconcile 把 60s 重试压缩成每 12s 一次）
        await track(expireEntry(userId, entry))
      }
    }
    return true
  }

  /** 一键「忽略并继续」：带官方 query.message 取消表单（message 原样传给模型作为跳过原因），让卡住的回合立即解卡。
   *  不占用 expired 状态；重试等待间隙设 skipPending 防误答同时放行用户新消息，绝不吞消息。 */
  async function skipPendingForm(userId: string, entry: InternalPendingForm): Promise<void> {
    if (!isCurrent(userId, entry) || entry.replying || (entry.cancelling && !entry.skipPending)) return
    entry.cancelling = true
    entry.skipPending = true
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
    try {
      await deps.client.form.cancel({
        path: { sessionID: entry.form.sessionID, formID: entry.form.id },
        message: "用户在 QQ 选择忽略这次提问（提问内容无效/为占位参数或用户不愿作答，并非选择了任何选项）。请直接回答或处理用户上一条消息继续完成任务，不要再调用 question 工具重复同一个提问。",
      })
    } catch (error) {
      if (!isCurrent(userId, entry)) return
      entry.cancelling = false // 重试退避等待期释放互斥标志，由 skipPending 继续阻止作答但不吞新消息
      const msg = error instanceof Error ? error.message : String(error)
      if (/AlreadySettled|already|FormAlreadySettled|OpenCode API 404|OpenCode API 409/i.test(msg)) {
        if (clearEntry(userId, entry)) await deliver(entry.ctx, "ℹ️ 该提问已在桌面端处理或取消，AI 已继续")
        return
      }
      entry.retryCount = (entry.retryCount ?? 0) + 1
      if (entry.retryCount <= cancelRetryMax) {
        await deliver(entry.ctx, `⚠️ 忽略请求发送失败（第 ${entry.retryCount}/${cancelRetryMax} 次），${Math.round(cancelRetryDelayMs / 1000)}s 后自动重试；你的新消息可正常发送，不会被本卡吞掉`)
        if (!isCurrent(userId, entry)) return
        entry.timer = setTimeout(() => {
          entry.timer = null
          void track(skipPendingForm(userId, entry))
        }, cancelRetryDelayMs)
        entry.timer.unref?.()
        return
      }
      if (clearEntry(userId, entry)) {
        await deliver(entry.ctx, "⚠️ 服务端持续无法取消该提问，本地卡片已释放（后续消息恢复正常处理）；如 AI 仍卡住请发 /stop")
      }
      return
    }
    if (!isCurrent(userId, entry)) return
    try { transition(entry, "cancelled") } catch { /* 清槽优先 */ }
    if (clearEntry(userId, entry)) {
      await deliver(entry.ctx, "✅ 已忽略该提问并告知 AI 跳过，AI 将继续处理你的上一条消息")
    }
  }

  function pushForm(userId: string, ctx: MessageContext, form: FormInfo): void {
    if (!accepting) {
      void deliver(ctx, "⚠️ 表单桥正在停止，暂不接受新的 QQ 作答；请回桌面处理")
      return
    }
    // 推送门未通过（绑定已切走）：既不投递也不写活跃 pending 槽，杜绝残留槽静默吞后续会话文字
    if (deps.canDeliver && !deps.canDeliver(userId, form.sessionID)) {
      console.log(`[push-gate] 表单不入活跃槽（推送门未通过）user=${userId.slice(0, 8)}… form=${form.id}`)
      return
    }
    if (pending.get(userId)?.form.id === form.id) return

    const liveCtx: MessageContext = { ...minimalFormContext(ctx), msgId: ctx.msgId, anchorSessionId: form.sessionID }
    const timestamp = now()
    const multi = visibleFields(form).length > 1 ? { index: 0, answers: {}, displays: [], skipped: [] } : undefined
    const entry: InternalPendingForm = {
      form,
      ctx: liveCtx,
      userId,
      createdAt: timestamp,
      state: "pending",
      updatedAt: timestamp,
      ...(multi ? { multi } : {}),
      timer: null,
      replying: false,
      cancelling: false,
    }
    if (multi) advanceMultiPastSkipped(entry)
    try {
      // 推送前先持久化：发送崩溃也至少能恢复旧按钮和服务端对账。
      journal.put(journalSnapshot(entry))
    } catch (error) {
      console.error("[form-bridge] 表单落盘失败，取消 QQ 推送:", error instanceof Error ? error.message : error)
      void deliver(ctx, "⚠️ 选择请求无法保存恢复记录，本次未推送到 QQ；请回桌面处理")
      return
    }

    const previous = pending.get(userId)
    if (previous?.timer) clearTimeout(previous.timer)
    pending.set(userId, entry)
    scheduleExpiry(userId, entry)
    if (previous) {
      // 举一反三（2026-11-05）：被取代的旧表单台账必须同步清理——否则非终态记录
      // 永久残留，每次重启都被 restore 重载（updatedAt 比较能防顶替新槽，但僵尸账
      // 无限累积），与 bgWait superseded 同罪。
      try {
        journal.remove(userId, previous.form.id)
      } catch { /* 下次替换/reconcile 再清理 */ }
      void deliver(previous.ctx, "⚠️ 有新的选择请求，上一个表单已取消在 QQ 的作答（仍可回桌面处理）")
    }
    console.log(`[form-bridge] 表单已推送 user=${userId.slice(0, 8)}… form=${form.id} title=${form.title.slice(0, 40)}${entry.multi ? ` 多题=${visibleFields(form).length}` : ""}`)
    const operation = (async () => {
      if (entry.multi) {
        // 多题表单：逐题作答（单选题按钮卡、其余文字），不再降级「请回桌面」
        await sendMultiFieldPrompt(entry)
        return
      }
      const keyboard = buildFormKeyboard(form, liveCtx.userId)
      if (keyboard && deps.sendFormCard && (!deps.canDeliver || deps.canDeliver(userId, form.sessionID))) {
        const sent = await deps.sendFormCard(liveCtx, form, keyboard).catch(() => false)
        if (sent) return
      }
      await sendText(liveCtx, form.sessionID, renderFormPrompt(form))
    })()
    void track(operation)
  }

  /** 推送多题表单的当前题：单选题（或含「忽略并继续」按钮的占位卡）发按钮卡，其余走文字。 */
  async function sendMultiFieldPrompt(entry: InternalPendingForm): Promise<void> {
    const visible = visibleFields(entry.form)
    const multi = entry.multi
    const field = multi ? visible[multi.index] : undefined
    if (!multi || !field) return
    const total = visible.length
    if (deps.sendFormCard && (!deps.canDeliver || deps.canDeliver(entry.userId, entry.form.sessionID)) && (field.type === "string" && field.options?.length || isPlaceholderForm(entry.form)) && field.type !== "external") {
      const keyboard = buildFieldKeyboard(entry.form, field, entry.userId)
      if (keyboard) {
        const sent = await deps
          .sendFormCard(entry.ctx, entry.form, keyboard, renderFieldPrompt(entry.form, field, multi.index, total, true))
          .catch(() => false)
        if (sent) {
          console.log(`[form-bridge] 多题按钮卡已推送 user=${entry.userId.slice(0, 8)}… form=${entry.form.id} 题=${multi.index + 1}/${total}`)
          return
        }
      }
    }
    await sendText(entry.ctx, entry.form.sessionID, renderFieldPrompt(entry.form, field, multi.index, total))
  }

  /** 多题推进一题：answerPatch 为 null 表示跳过当前单题（不写该 key；带 default 时提交阶段回退默认）。 */
  function advanceMultiByOne(userId: string, entry: InternalPendingForm, answerPatch: Record<string, unknown> | null, display: string): void {
    if (!entry.multi) return
    const visible = visibleFields(entry.form)
    const curField = visible[entry.multi.index]
    if (answerPatch) {
      Object.assign(entry.multi.answers, answerPatch)
      if (curField && entry.multi.skipped) entry.multi.skipped = entry.multi.skipped.filter((k) => k !== curField.key)
    } else if (curField) {
      delete entry.multi.answers[curField.key]
      const sk = entry.multi.skipped ?? (entry.multi.skipped = [])
      if (!sk.includes(curField.key)) sk.push(curField.key)
    }
    entry.multi.displays.push(display)
    entry.multi.index++
    advanceMultiPastSkipped(entry)
    try {
      journal.put(journalSnapshot(entry))
    } catch (error) {
      console.error("[form-bridge] 多题进度落盘失败:", error instanceof Error ? error.message : error)
    }
    if (entry.multi.index < visible.length) void track(sendMultiFieldPrompt(entry))
    else submit(userId, entry, entry.multi.answers, entry.multi.displays.filter(Boolean).join("；") || "已作答")
  }

  function tryResolveText(userId: string, text: string, expectedSessionId?: string): boolean {
    const entry = pending.get(userId)
    if (!entry) return false
    // P0 防线①：锚定会话与表单会话不一致绝不消费（防把 B 会话聊天答进 A 会话表单）
    if (expectedSessionId && entry.form.sessionID !== expectedSessionId) return false
    // P0 防线②：推送门不通过（当前绑定已不在表单会话）绝不吞消息或误答——零反馈黑洞零容忍
    if (deps.canDeliver && !deps.canDeliver(userId, entry.form.sessionID)) return false
    if (!accepting) {
      void deliver(entry.ctx, "⚠️ 表单桥正在停止，本次答案未提交；请回桌面处理")
      return true
    }
    if (entry.replying) {
      void deliver(entry.ctx, "⏳ 选择正在提交中，请勿重复操作；稍后会给出最终回执")
      return true
    }
    // skip 重试退避等待窗口：口令重复点提示稍候，其余文字一律放行正常管线（不吞任何新消息）
    if (entry.skipPending) {
      if (/^(忽略提问|跳过提问|忽略此提问|跳过此提问)$/.test(text.trim())) {
        void deliver(entry.ctx, "⏳ 该提问正在取消处理中，请稍候")
        return true
      }
      return false
    }
    if (entry.cancelling) {
      void deliver(entry.ctx, "⏳ 选择正在取消中，请勿重复操作；稍后会给出最终回执")
      return true
    }
    // 已过期表单槽不再接收答案：直接放行文字到正常管线，绝不以「已失效」为理由吞消息
    if (entry.state === "expired") return false

    const trimmed = text.trim()
    // 明确跳过整个提问口令：带原因取消表单让模型解卡继续
    if (/^(忽略提问|跳过提问|忽略此提问|跳过此提问)$/.test(trimmed)) {
      void track(skipPendingForm(userId, entry))
      return true
    }

    const isQ = isQuestionForm(entry.form)
    const isDoneWord = /^(已完成|完成|已授权)$/.test(trimmed)
    if (entry.multi) {
      const visible = visibleFields(entry.form)
      const field = visible[entry.multi.index]
      if (!field) {
        void deliver(entry.ctx, "⚠️ 表单状态异常，请回桌面处理")
        return true
      }
      if (field.type === "external") {
        if (isDoneWord) {
          advanceMultiByOne(userId, entry, { [field.key]: true }, "已完成")
          return true
        }
        if (trimmed.length > 50) return false
        void deliver(entry.ctx, "🔗 外部链接请求请在浏览器打开链接完成（若未自动继续可回「已完成」确认）；跳过请回「忽略提问」")
        return true
      }
      // 单题跳过（对齐官方 TUI 非必填题 Skip；引擎 question 对缺 key 显示 Unanswered）
      if (/^(跳过|跳过此题)$/.test(trimmed)) {
        if (field.required) {
          void sendText(entry.ctx, entry.form.sessionID, "本题为必填项不能跳过（可回「忽略提问」跳过整个提问）")
          return true
        }
        advanceMultiByOne(userId, entry, null, "跳过")
        return true
      }
      // 防吞新指令：仅「非 custom 严格选择题」把 >50 字未命中选项的长句视为新指令放行；custom=true 长句是合法自定义答案
      if (field.options?.length && !allowCustomAnswer(field, isQ) && tokenToOption(trimmed, field) === undefined && trimmed.length > 50) {
        if (!entry.longHinted) {
          entry.longHinted = true
          void deliver(entry.ctx, "ℹ️ 检测到你发来的是较长的新指令而非选项答案，未将其填入选择卡（消息将进入忙碌选择或排队流程；当前提问卡仍在等待）。如需跳过当前提问卡让 AI 继续，可回「忽略提问」。")
        }
        return false
      }
      const answer = parseMultiFieldAnswer(field, text, isQ)
      if (!answer) {
        void sendText(entry.ctx, entry.form.sessionID, multiFieldHint(field))
        return true
      }
      advanceMultiByOne(userId, entry, answer, text.trim())
      return true
    }

    const primary = primaryField(entry.form)
    if (primary?.type === "external") {
      if (isDoneWord) {
        submit(userId, entry, { [primary.key]: true }, "已完成确认")
        return true
      }
      if (trimmed.length > 50) return false
      void deliver(entry.ctx, "🔗 外部链接请求请在浏览器打开卡片中的链接完成（若未自动继续可回「已完成」确认）；跳过请回「忽略提问」")
      return true
    }
    if (primary?.options?.length && !allowCustomAnswer(primary, isQ) && tokenToOption(trimmed, primary) === undefined && trimmed.length > 50) {
      if (!entry.longHinted) {
        entry.longHinted = true
        void deliver(entry.ctx, "ℹ️ 检测到你发来的是较长的新指令而非选项答案，未将其填入选择卡（消息将进入忙碌选择或排队流程；当前提问卡仍在等待）。如需跳过当前提问卡让 AI 继续，可回「忽略提问」。")
      }
      return false
    }
    const answer = parseFormAnswer(entry.form, text)
    if (!answer) {
      const hint = primary?.type === "multiselect"
        ? '没看懂，请按选项字母回复（多选用逗号，如 "A,C"）'
        : primary?.type === "boolean" ? "请回复 是 或 否" : "没看懂，请按提示回复"
      void sendText(entry.ctx, entry.form.sessionID, hint)
      return true
    }
    submit(userId, entry, answer, text.trim())
    return true
  }

  function eventContext(event: FormInteractionEvent, userId: string): MessageContext {
    return {
      type: event.group_member_openid ? "group" : "c2c",
      userId,
      ...(event.group_member_openid && event.group_openid ? { groupId: event.group_openid } : {}),
      msgId: "",
      content: "",
    }
  }

  function rejectButton(ctx: MessageContext): void {
    void deliver(ctx, "⚠️ 按钮已失效、已处理或不属于当前选择，请使用新卡或回桌面处理")
  }

  /** 多题按钮作答：只认当前题的按钮——题键与当前题不符即旧题按钮（误点/迟到事件），静默忽略；
   *  多选题不发按钮，来的必为陈旧或伪造，同样忽略。当前题点选即推进，答完最后一题一次写回。 */
  function advanceMultiByButton(
    userId: string,
    entry: InternalPendingForm,
    button: FormButtonData,
    event: FormInteractionEvent,
  ): void {
    const visible = visibleFields(entry.form)
    const multi = entry.multi
    const field = multi ? visible[multi.index] : undefined
    if (!multi || !field || field.key !== button.k || field.type === "external") return
    const option = field.type === "string"
      ? (button.n !== undefined ? field.options?.[button.n] : undefined) ?? field.options?.find((candidate) => candidate.value === button.v)
      : undefined
    if (!option) return
    const interactionId = button.i ?? event.data?.resolved?.button_id ?? event.id
    Object.assign(multi.answers, { [field.key]: option.value })
    if (multi.skipped) multi.skipped = multi.skipped.filter((k) => k !== field.key)
    multi.displays.push(option.label || option.value)
    multi.index++
    advanceMultiPastSkipped(entry)
    try {
      journal.put(journalSnapshot(entry))
    } catch (error) {
      console.error("[form-bridge] 多题进度落盘失败:", error instanceof Error ? error.message : error)
    }
    if (multi.index < visible.length) {
      void track(sendMultiFieldPrompt(entry))
      return
    }
    submit(userId, entry, multi.answers, multi.displays.filter(Boolean).join("；") || "已作答", interactionId)
  }

  function handleButton(event: FormInteractionEvent): boolean {
    const userId = event.user_openid ?? event.group_member_openid
    if (!userId) return false
    const button = decodeFormButton(event.data?.resolved?.button_data)
    if (!button) return false
    const entry = pending.get(userId)
    const ctx = entry?.ctx ?? eventContext(event, userId)
    // 跨会话或绑定已切走的旧卡按钮：绝不执行提交/取消，发无 anchor 可见提示让用户一定收到反馈
    if (entry && deps.canDeliver && !deps.canDeliver(userId, entry.form.sessionID)) {
      void deliver(eventContext(event, userId), "⚠️ 该选择卡属于另一会话或当前绑定已切走，未执行；请切回对应会话操作或回桌面处理")
      return true
    }
    if (!accepting || !entry || entry.form.id !== button.f || (entry.state === "expired" && !entry.skipPending) || entry.skipPending) {
      console.log(`[form-bridge] 拒识过期表单按钮 user=${userId.slice(0, 8)}… form=${button.f}`)
      rejectButton(entry ? ctx : eventContext(event, userId))
      return true
    }
    if (entry.replying || entry.cancelling) {
      void deliver(ctx, "⏳ 该按钮已受理，正在等待服务端最终结果，请勿重复点击")
      return true
    }
    // 「忽略并继续」解卡按钮：带官方 message 取消表单，把跳过原因直接传给模型
    if (button.a === "skip") {
      void track(skipPendingForm(userId, entry))
      return true
    }
    if (entry.multi) {
      advanceMultiByButton(userId, entry, button, event)
      return true
    }

    const field = entry.form.fields.find((candidate) => (candidate as FieldLike).key === button.k && !(candidate as FieldLike).hidden) as FieldLike | undefined
    const option = field
      ? (button.n !== undefined ? field.options?.[button.n] : undefined) ?? field.options?.find((candidate) => candidate.value === button.v)
      : undefined
    if (!field || field.type === "external" || (field.type !== "string" && field.type !== "multiselect") || !option) {
      rejectButton(ctx)
      return true
    }
    const interactionId = button.i ?? event.data?.resolved?.button_id ?? event.id
    const answer: Record<string, unknown> = { [field.key]: field.type === "multiselect" ? [option.value] : option.value }

    // clickReceived 是“QQ ACK 后、reply 前”崩溃窗口的可恢复锚。
    entry.answer = answer
    entry.display = option.label || option.value
    if (interactionId) entry.interactionId = interactionId
    try {
      transition(entry, "clickReceived")
    } catch (error) {
      void deliver(ctx, `⚠️ 无法保存按钮受理状态，尚未提交：${error instanceof Error ? error.message : error}`)
      return true
    }
    submit(userId, entry, answer, option.value, interactionId)
    return true
  }

  async function drainInteractions(timeoutMs: number = DEFAULT_DRAIN_TIMEOUT_MS): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (operations.size > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining)
      })
      const drained = Promise.allSettled([...operations]).then(() => "drained" as const)
      const result = await Promise.race([drained, timeout])
      if (timer) clearTimeout(timer)
      if (result === "timeout") return false
    }
    return true
  }

  function stopAccepting(): void {
    accepting = false
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  /** /stop 任务级终止闭环（2026-12-19）：清该用户挂起表单。引擎侧表单已随
   *  回合 abort 终结，本地条目不清会吞后续消息（"四种能停模式是啥？"被表单提示吞吃的实战）。
   *  复用 clearEntry（定时器+台账同一清理路径）；不发通知——/stop 回执统一携带
   *  「挂起物已随停取消」说明，避免双通知刷屏。 */
  function cancelForUser(userId: string): boolean {
    const entry = pending.get(userId)
    if (!entry) return false
    clearEntry(userId, entry)
    return true
  }

  return {
    pushForm,
    tryResolveText,
    handleButton,
    hasPending: (userId) => pending.has(userId),
    getPending: (userId) => pending.get(userId),
    cancelForUser,
    restore,
    reconcile,
    drainInteractions,
    stopAccepting,
  }
}
