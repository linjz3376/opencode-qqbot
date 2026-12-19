// @input:  ../qq/transport (getAccessToken, sendC2CMessage, sendGroupMessage) + ../qq/api (InlineKeyboard 类型),
//          ../qq/types (MessageContext, InteractionEvent),
//          ./permission (formatPermissionPrompt, PendingPermission)
// @output: encodeButtonData, decodeButtonData, buildApprovalKeyboard, sendApprovalCard,
//          handleApprovalInteraction
// @pos:    core - 卡片按钮审批（A 项 2026-10-29）
//
// 设计参考 dsh-qqbot 的 button-data 判别及 approval-channel 的挂起、旧卡防伪机制，
// 以及 @tencent-connect/qqbot-nodejs protocol/types.ts 的 KeyboardButton/InlineKeyboard 形状。
// 本项目改用 request.id 防伪，并扩展四键决策、文字降级和项目权限状态机；
// 上游来源与许可见 THIRD_PARTY_NOTICES.md。
// 与文字菜单并行不互拆：卡片优先，发送失败自动降级文字；文字通道原样保留。
// 安全基线（fail-closed）：忽略按钮=不决策（权限保持挂起至 TTL）；
// button_data 内嵌 request.id，槽位已被新请求替换时旧按钮点击直接拒识。
//
// ★ 卡片层契约（2026-11-17 固化）：本层只负责「渲染+收发」，决策语义全在
// permission.ts（挂起/裁决/持久化）——两层不得互渗：卡片发送失败降级文字菜单时
// 决策通道不变（文字回复走 parsePermissionDecision 同一入口）；
// 互动 ACK 必须 3 秒内先 ack 再业务（平台同 id 只受理一次，失败 ACK 可安全重试一次）。
// 多角色：卡片发送用本角色 token/底座（getAccessToken 按 appId 分槽自动路由），
// 不得跨角色代发。实测锚点：2026-11-17 20:17 测试角色审批卡全生命周期 ✅。
import type { InlineKeyboard, KeyboardButton } from "../qq/api.js"
import { getTransport } from "../qq/transport.js"
import type { InteractionEvent, MessageContext } from "../qq/types.js"
import type { PermissionDecision, PermissionRequest } from "../opencode/client.js"
import { formatPermissionPrompt, type PendingPermission, type PermOrigin } from "./permission.js"
import { buttonGroupMode } from "./button-group.js"

/** QQ 按钮 label 长度限制（dsh P0 实证） */
export const BUTTON_LABEL_MAX = 10

/** button_data 统一编码：明文 JSON + t 判别字段（dsh button-utils P0 格式），
 *  r=request.id 防伪（槽位替换后旧按钮失效） */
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

function makeButton(label: string, style: number, data: ApprovalButtonData, _ownerOpenid: string): KeyboardButton {
  // visited_label = 点击后的原生回显（QQ 客户端把已点按钮渲染为已访问态）。
  // group_id 单选互斥：取固定的短纯字母值 approval（同腾讯官方参考实现 approval-renderer）。
  // 2×2 布局带分组会被平台以「rows.buttons.id 无效」拒收，故默认不分组，QQ_BUTTON_GROUP=all 才开。
  // _ownerOpenid 保留在签名里维持既有接口（身份索引在交互回调侧完成）。
  const visited = data.d === "once" || data.d === "always" ? `✓ ${label}` : data.d === "reject" ? `✗ ${label}` : label
  return {
    id: `approval-${data.d}-${data.r}`.slice(0, 64),
    render_data: { label: clipLabel(label), visited_label: clipLabel(visited), style },
    // permission 形状对齐腾讯 P0 当前实现（approval-renderer.ts）：{type:2} 不带 specify_user_ids。
    // 官方语义 type=2=所有人可操作；叠加 specify_user_ids 是冲突形状——平台校验收敛后
    // 客户端直接不渲染键盘（dsh-notifier#26 实证：API 2xx、正文到、按钮没）。
    action: { type: 1, permission: { type: 2 }, data: encodeButtonData(data) },
    ...(buttonGroupMode() === "all" ? { group_id: "approval" } : {}),
  }
}

/** 审批卡片键盘：允许一次 / 总是允许 / 拒绝 / 忽略（2×2 布局） */
export function buildApprovalKeyboard(request: PermissionRequest, ownerOpenid: string): InlineKeyboard {
  const mk = (d: ApprovalButtonData["d"], label: string, style: number): KeyboardButton =>
    makeButton(label, style, { t: "approval", r: request.id, d }, ownerOpenid)
  return {
    content: {
      rows: [
        { buttons: [mk("once", "允许一次", 1), mk("always", "总是允许", 1)] },
        { buttons: [mk("reject", "拒绝", 0), mk("ignore", "忽略", 0)] },
      ],
    },
  }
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
): Promise<boolean> {
  try {
    const token = await getTransport().getAccessToken(deps.appId, deps.clientSecret)
    // 死卡竞态防线：token 获取可能耗时，期间桌面端/引擎已处理——QQ API 前必须再查。
    if (isCancelled?.()) {
      console.log(`[card-approval] 发卡取消：请求已解决 user=${ctx.userId.slice(0, 8)}… request=${request.id}`)
      return false
    }
    const keyboard = buildApprovalKeyboard(request, ctx.userId)
    // 正文复用现有格式化（用户看到的字段与文字菜单完全一致）；origin 标注发起来源
    const text = formatPermissionPrompt(request, mainSessionId, origin)
    if (isCancelled?.()) {
      console.log(`[card-approval] 发卡取消：请求已解决 user=${ctx.userId.slice(0, 8)}… request=${request.id}`)
      return false
    }
    if (ctx.type === "group" && ctx.groupId) {
      await getTransport().sendGroupMessage(token, ctx.groupId, text, ctx.msgId, undefined, true, keyboard)
    } else {
      await getTransport().sendC2CMessage(token, ctx.userId, text, ctx.msgId, undefined, true, keyboard)
    }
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
export function handleApprovalInteraction(event: InteractionEvent, gate: ApprovalGateLike): boolean {
  const userId = event.user_openid ?? event.group_member_openid
  if (!userId) return false
  const button = decodeButtonData(event.data?.resolved?.button_data)
  if (!button) return false

  const pending = gate.getPending(userId)
  if (!pending || pending.request.id !== button.r) {
    // 槽位已空或已被新请求替换：旧按钮点击，拒识（fail-closed，不误裁决新请求）
    console.log(`[card-approval] 拒识过期按钮点击 user=${userId.slice(0, 8)}… request=${button.r}`)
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
