// @input:  ../qq/transport (getAccessToken, sendC2CMessage, sendGroupMessage) + ../qq/api (InlineKeyboard 类型),
//          ../qq/types (MessageContext, InteractionEvent),
//          ./permission (PendingPermission, PermOrigin 类型)、./button-group (approvalGroupEnabled)、./util (truncate)
// @output: encodeButtonData, decodeButtonData, buildApprovalKeyboard, formatApprovalCardText, sendApprovalCard,
//          handleApprovalInteraction
// @pos:    core - 卡片按钮审批（A 项 2026-10-29）
//
// 设计参考 dsh-qqbot 的 button-data 判别及 approval-channel 的挂起、旧卡防伪机制，
// @tencent-connect/qqbot-nodejs protocol/types.ts 的 KeyboardButton/InlineKeyboard 形状，
// 以及 openclaw-qqbot 9fcfdb9 的 QQ 官方样式审批卡（单行三键：✅ 允许一次 / ⭐ 总是允许 / ❌ 拒绝）。
// 本项目改用 request.id 防伪，加文字降级和项目权限状态机；上游来源与许可见 THIRD_PARTY_NOTICES.md。
// 与文字菜单并行不互拆：卡片优先，发送失败自动降级文字；文字通道原样保留。
// 点击后的表现（owner 2026-12-19 定）：点中的按钮打勾回显，其余按钮由 QQ 置灰且不可再点——
// 同组 group_id 加每个按钮限点一次（click_limit）。「忽略」不再做成按钮：不点即忽略，权限挂起到 TTL；
// 旧卡「忽略」按钮的点击仍按不决策消费。
// button_data 内嵌 request.id，槽位已被新请求替换时旧按钮点击直接拒识。
//
// ★ 卡片层契约（2026-11-17 固化）：本层只负责「渲染+收发」，决策语义全在
// permission.ts（挂起/裁决/持久化）——两层不得互渗：卡片发送失败降级文字菜单时
// 决策通道不变（文字回复走 parsePermissionDecision 同一入口）；
// 互动分发先同步落业务前缀再 ACK（平台同 id 只受理一次；鉴权失败由传输层清缓存重取并重试一次，非鉴权失败不重试）。
// 多角色：卡片发送用本角色 token/底座（getAccessToken 按 appId 分槽自动路由），
// 不得跨角色代发。实测锚点：2026-11-17 20:17 测试角色审批卡全生命周期 ✅。
import type { InlineKeyboard, KeyboardButton } from "../qq/api.js"
import { getTransport } from "../qq/transport.js"
import type { InteractionEvent, MessageContext } from "../qq/types.js"
import type { PermissionDecision, PermissionRequest } from "../opencode/client.js"
import type { PendingPermission, PermOrigin } from "./permission.js"
import { approvalGroupEnabled } from "./button-group.js"
import { truncate } from "./util.js"

/** QQ 按钮 label 长度限制（dsh P0 实证） */
export const BUTTON_LABEL_MAX = 10

/** button_data 统一编码：明文 JSON + t 判别字段（dsh button-utils P0 格式），
 *  r=request.id 防伪（槽位替换后旧按钮失效）。ignore 只用于识别旧卡的「忽略」按钮，新卡不再生成。 */
export interface ApprovalButtonData {
  t: "approval"
  r: string
  d: "once" | "always" | "reject" | "ignore"
}

export function encodeButtonData(data: ApprovalButtonData): string {
  return JSON.stringify(data)
}

export function decodeButtonData(raw: string | undefined): ApprovalButtonData | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<ApprovalButtonData>
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      parsed.t === "approval" &&
      typeof parsed.r === "string" &&
      (parsed.d === "once" || parsed.d === "always" || parsed.d === "reject" || parsed.d === "ignore")
    ) {
      return parsed as ApprovalButtonData
    }
  } catch {
    // fall through
  }
  return undefined
}

function clipLabel(text: string): string {
  const s = text.trim()
  return s.length > BUTTON_LABEL_MAX ? s.slice(0, BUTTON_LABEL_MAX - 1) + "…" : s
}

/** 三个决策按钮的固定外观。id 只用 ASCII：带分组的键盘里，id 含中文、空格、括号会被平台整条拒收。 */
const BUTTON_SPECS: Record<Exclude<ApprovalButtonData["d"], "ignore">, { id: string; label: string; visited: string; style: 0 | 1 }> = {
  once: { id: "approval-allow", label: "✅ 允许一次", visited: "✓ 已允许", style: 1 },
  always: { id: "approval-always", label: "⭐ 总是允许", visited: "✓ 已总是允许", style: 1 },
  reject: { id: "approval-deny", label: "❌ 拒绝", visited: "✓ 已拒绝", style: 0 },
}

const CARD_DECISIONS: Array<Exclude<ApprovalButtonData["d"], "ignore">> = ["once", "always", "reject"]

function makeButton(decision: Exclude<ApprovalButtonData["d"], "ignore">, request: PermissionRequest): KeyboardButton {
  const spec = BUTTON_SPECS[decision]
  return {
    id: spec.id,
    // visited_label = 点击后的原生回显：点中的按钮打勾
    render_data: { label: clipLabel(spec.label), visited_label: clipLabel(spec.visited), style: spec.style },
    // permission 形状对齐腾讯 P0 当前实现（approval-renderer.ts）：{type:2} 不带 specify_user_ids。
    // 官方语义 type=2=所有人可操作；叠加 specify_user_ids 是冲突形状——平台校验收敛后
    // 客户端直接不渲染键盘（dsh-notifier#26 实证：API 2xx、正文到、按钮没）。
    // click_limit=1：每人限点一次；点击者是否发起人在互动回调侧校验。
    action: { type: 1, permission: { type: 2 }, data: encodeButtonData({ t: "approval", r: request.id, d: decision }), click_limit: 1 },
    // 同组按钮：点一个后其余由 QQ 客户端置灰（单选互斥）。QQ_BUTTON_GROUP=0 或 off 时关闭，平台拒收时的应急开关。
    ...(approvalGroupEnabled() ? { group_id: "approval" } : {}),
  }
}

/** 审批卡片键盘：单行三键 ✅ 允许一次 / ⭐ 总是允许 / ❌ 拒绝（QQ 官方审批卡样式）。 */
export function buildApprovalKeyboard(request: PermissionRequest, _ownerOpenid: string): InlineKeyboard {
  return { content: { rows: [{ buttons: CARD_DECISIONS.map((decision) => makeButton(decision, request)) }] } }
}

/** 单行文本化：资源与说明里的换行、反引号会破坏代码块与行结构，压成一行并把反引号换成撇号。 */
function oneLine(text: string): string {
  return text.replace(/`/g, "'").replace(/\s+/g, " ").trim()
}

/**
 * 审批卡片正文（QQ 审批卡样式）：标题 → 代码块里的命令或资源 → 带图标的字段行。
 * 与文字菜单（permission.ts 的 formatPermissionPrompt）给的是同一组事实：动作、资源、来源、
 * 「总是允许」将保存的规则、说明与超时；按钮自带选择回显，所以不再写回复说明。
 */
export function formatApprovalCardText(request: PermissionRequest, mainSessionId?: string, origin?: PermOrigin): string {
  const lines = ["🔐 权限审批", ""]
  const resources = (request.resources ?? []).slice(0, 5).map(oneLine).filter(Boolean)
  const shown = resources.length > 0 ? resources : [oneLine(request.action) || "(未知)"]
  lines.push("```", ...shown.map((r) => truncate(r, 300)), "```", "")
  lines.push(`⚡ 动作：${truncate(oneLine(request.action) || "(未知)", 120)}`)
  if (origin === "external") {
    // 桌面端发起的回合经事件流镜像到 QQ：标明来源，QQ 与桌面审批等效（先到先解）
    lines.push("🖥 来源：桌面端回合（QQ 与桌面放行等效）")
  }
  if (mainSessionId && request.sessionID && request.sessionID !== mainSessionId) {
    lines.push(`🖥 来源：子会话 ${request.sessionID}（subagent 发起）`)
  }
  if (request.save && request.save.length > 0) {
    lines.push(`💾 总是允许将保存：${request.save.slice(0, 3).map((s) => truncate(oneLine(s), 120)).join("；")}`)
  }
  if (request.message) lines.push(`💬 说明：${truncate(oneLine(request.message), 300)}`)
  lines.push("⏳ 30 分钟无响应自动拒绝；也可以直接回复文字（允许 / 总是 / 拒绝）")
  return lines.join("\n")
}

export interface CardApprovalDeps {
  appId: string
  clientSecret: string
}

/** 发送审批卡片；成功=true。失败由调用方降级文字菜单（本函数不外抛）。 */
export async function sendApprovalCard(
  deps: CardApprovalDeps,
  ctx: MessageContext,
  request: PermissionRequest,
  mainSessionId: string,
  origin?: PermOrigin,
  isCancelled?: () => boolean,
  /** 卡片投递成功后回传 QQ 消息 id（供桌面端先审时精确撤回，不猜最近一条） */
  onSentId?: (messageId: string) => void,
): Promise<boolean> {
  try {
    const token = await getTransport().getAccessToken(deps.appId, deps.clientSecret)
    // 死卡竞态防线：token 获取可能耗时，期间桌面端/引擎已处理——QQ API 前必须再查。
    if (isCancelled?.()) {
      console.log(`[card-approval] 发卡取消：请求已解决 user=${ctx.userId.slice(0, 8)}… request=${request.id}`)
      return false
    }
    const keyboard = buildApprovalKeyboard(request, ctx.userId)
    // 正文是 QQ 审批卡样式，给的事实与文字菜单一致；origin 标注发起来源
    const text = formatApprovalCardText(request, mainSessionId, origin)
    if (isCancelled?.()) {
      console.log(`[card-approval] 发卡取消：请求已解决 user=${ctx.userId.slice(0, 8)}… request=${request.id}`)
      return false
    }
    const res =
      ctx.type === "group" && ctx.groupId
        ? await getTransport().sendGroupMessage(token, ctx.groupId, text, ctx.msgId, undefined, true, keyboard)
        : await getTransport().sendC2CMessage(token, ctx.userId, text, ctx.msgId, undefined, true, keyboard)
    if (typeof res?.id === "string" && res.id) onSentId?.(res.id)
    console.log(`[card-approval] 审批卡片已发送 user=${ctx.userId.slice(0, 8)}… request=${request.id}`)
    return true
  } catch (error) {
    console.error("[card-approval] 审批卡片发送失败，将降级文字菜单:", error instanceof Error ? error.message : error)
    return false
  }
}

export interface ApprovalGateLike {
  getPending: (userId: string) => PendingPermission | undefined
  resolve: (userId: string, decision: PermissionDecision) => void
}

/** 互动回调 → 审批裁决。返回 true=已消费（含 ignore 吞掉）；false=非本域事件。
 *  竞态：文字回复与按钮先到先赢（resolve 后槽位即清空，后到者自然落空）。
 *  身份：C2C 用 user_openid；群场景点击者走 group_member_openid（与挂起槽
 *  对群用户的 member_openid 索引一致，自我评审 2026-10-29 修复）。 */
export function handleApprovalInteraction(
  event: InteractionEvent,
  gate: ApprovalGateLike,
  onStale?: (userId: string, requestId: string, event: InteractionEvent) => void,
): boolean {
  const userId = event.user_openid ?? event.group_member_openid
  if (!userId) return false
  const button = decodeButtonData(event.data?.resolved?.button_data)
  if (!button) return false

  const pending = gate.getPending(userId)
  if (!pending || pending.request.id !== button.r) {
    // 槽位已空或已被新请求替换：旧按钮点击，拒识（fail-closed，不误裁决新请求）
    console.log(`[card-approval] 拒识过期按钮点击 user=${userId.slice(0, 8)}… request=${button.r}`)
    onStale?.(userId, button.r, event)
    return true
  }

  if (button.d === "ignore") {
    // 忽略=不决策：权限保持挂起，用户仍可文字回复或等 TTL 自动拒绝
    console.log(`[card-approval] 用户忽略审批请求 user=${userId.slice(0, 8)}… request=${button.r}`)
    return true
  }

  console.log(`[card-approval] 按钮裁决 user=${userId.slice(0, 8)}… request=${button.r} decision=${button.d}`)
  gate.resolve(userId, button.d)
  return true
}
