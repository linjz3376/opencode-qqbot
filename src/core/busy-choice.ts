// @input:  ../qq/transport (getAccessToken, sendC2CMessage, sendGroupMessage), ../qq/api (InlineKeyboard, KeyboardButton),
//          ../qq/types (MessageContext), ./button-group (buttonGroupEnabled)
// @output: BusyButtonData, encodeBusyButtonData, decodeBusyButtonData, buildBusyChoiceKeyboard, formatBusyChoiceText,
//          sendBusyChoiceCard, HeldItem, BusyChoice, BusyChoiceLedger, createBusyChoiceLedger
// @pos:    core - 忙时选择卡：机器人正忙时来了新消息，弹卡问「并入当前任务还是排队」
//
// 来源：hermes-agent 的 update_prompt:y/n（忙时新消息先问再处置）。owner 2026-12-19 裁定落地：
// 「中途改要做，非常友善」。缺省忙时行为因此从自动并入（steer）改为先问（ask）。
// 本模块只管三样：卡片（文字与按钮）、待选登记处（谁的消息在等选择）、按钮数据编解码。
// 并入与排队怎么做由 bridge 决定（它持有会话、队列与在途台账）；本模块不碰它们。
// 卡片形状与审批卡、问答卡同一套路（单行、按钮 id 只用 ASCII、每人限点一次、同组点一个其余置灰）。

import type { InlineKeyboard, KeyboardButton } from "../qq/api.js"
import { getTransport } from "../qq/transport.js"
import type { MessageContext } from "../qq/types.js"
import { buttonGroupEnabled } from "./button-group.js"

/** QQ 按钮 label 长度限制（dsh P0 实证） */
export const BUSY_BUTTON_LABEL_MAX = 10

/** button_data：明文 JSON + t 判别字段；r=这次选择的 id（点后作废，旧卡的点击拒识） */
export interface BusyButtonData {
  t: "busy"
  r: string
  d: "steer" | "queue"
}

export function encodeBusyButtonData(data: BusyButtonData): string {
  return JSON.stringify(data)
}

export function decodeBusyButtonData(raw: string | undefined): BusyButtonData | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<BusyButtonData>
    if (parsed !== null && typeof parsed === "object" && parsed.t === "busy" && typeof parsed.r === "string" && (parsed.d === "steer" || parsed.d === "queue")) {
      return parsed as BusyButtonData
    }
  } catch {
    // fall through
  }
  return undefined
}

function clipLabel(text: string): string {
  return text.length > BUSY_BUTTON_LABEL_MAX ? text.slice(0, BUSY_BUTTON_LABEL_MAX - 1) + "…" : text
}

/** 选择卡键盘：单行两键「并入当前任务」「排队等回复」 */
export function buildBusyChoiceKeyboard(choiceId: string): InlineKeyboard {
  const make = (decision: "steer" | "queue"): KeyboardButton => {
    const steer = decision === "steer"
    return {
      id: steer ? "busy-steer" : "busy-queue",
      // 点中的按钮打勾回显
      render_data: { label: clipLabel(steer ? "并入当前任务" : "排队等回复"), visited_label: clipLabel(steer ? "✓ 已并入" : "✓ 已排队"), style: steer ? 1 : 0 },
      // permission {type:2} 不带 specify_user_ids（冲突形状客户端不渲染键盘）；是不是本人点的在回调侧校验
      action: { type: 1, permission: { type: 2 }, data: encodeBusyButtonData({ t: "busy", r: choiceId, d: decision }), click_limit: 1 },
      // 同组：点一个后其余由 QQ 置灰。QQ_BUTTON_GROUP=0 或 off 时关闭（平台拒收时的应急开关）
      ...(buttonGroupEnabled() ? { group_id: "busy" } : {}),
    }
  }
  return { content: { rows: [{ buttons: [make("steer"), make("queue")] }] } }
}

/**
 * 纯进度/结果询问识别（修②用：仅匹配短进度/完成/结果问句，供忙时只读秒回不排队）：
 * 严格白名单式短句匹配 + 动作/指令词强排除——宁可漏判退回原选择卡，也绝不把干活指令误判成查询而不执行。
 */
export function isProgressQueryText(raw: string): boolean {
  const compact = String(raw ?? "").replace(/[\s?？!！。.,，、~～]/g, "")
  if (!compact || compact.length > 24) return false
  // 含动作/执行指令倾向一律排除（注意「执行完了」的「执行」不在排除词里，只排具体写入/修改/重跑等动作）
  if (/帮我|请帮|请你|拜托|修改|改成|改为|修复|改|部署|提交|合并|新建|创建|删除|重跑|重新|再跑|跑一下|安装|下载|发送|发给我|发我|导出|贴出|把|打开|关闭|重启|停止|继续|接着|整理|梳理|规划|写|总结|然后|顺便|执行一/i.test(compact)) return false
  // 句尾疑问/状态尾锚（防「回合结束后再做事」「结束前别停」这类含「结束」的时间状语指令被误判为询问；「结果…出来」须带「了」且不允许中间夹「导/发/贴」等动作字）
  return /(完了(吗|没|呢)?|跑完了?(吗|没)?|做完了?(吗|没)?|结束了(吗|没)?|结果(已经|已|最终|全部|测试)?(出来了|出了|出来(?=吗|没))(吗|没)?|结果.{0,10}好了|报告.{0,10}(出来了|出来|出了)(吗|没)?|进度.{0,6}(怎么样|怎样|如何|多少|到哪)了?|进展.{0,6}(怎么样|怎样|如何|多少|到哪)了?|结果(怎么样|怎样|如何)了?|好了吗|好了没)$/.test(compact)
}

/** 正文里的消息预览：压成单行、去掉反引号（会破坏代码块），超长截断 */
export function previewOf(text: string, max = 200): string {
  const flat = text.replace(/`/g, "'").replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat
}

/** 选择卡上下文选项：纯外部回合导致弹卡时标明任务来源与时长，避免用户误认是自己上一条 QQ 任务未完。 */
export interface BusyChoiceTextOpts {
  externalOnly?: boolean
  externalSinceMs?: number
  nowMs?: number
}

/** 卡片正文：在途提示（外部回合时标明外部来源）→ 新消息预览 → 两个选项各自的含义 */
export function formatBusyChoiceText(preview: string, extraCount = 0, opts?: BusyChoiceTextOpts): string {
  if (opts?.externalOnly) {
    const nowMs = opts.nowMs && opts.nowMs > 0 ? opts.nowMs : Date.now()
    const mins = opts.externalSinceMs && opts.externalSinceMs > 0 ? Math.max(0, Math.round((nowMs - opts.externalSinceMs) / 60_000)) : 0
    const lines = ["⏳ 当前会话有外部任务在执行（非你的上一条 QQ 消息）", "", "你刚发来一条新消息：", "```", preview || "(空)", "```", ""]
    if (extraCount > 0) lines.push(`之后还有 ${extraCount} 条，会按你的选择一并处理。`, "")
    lines.push(
      `📌 当前在跑：非 QQ 派发的任务（后台任务回调/桌面发起），已持续约 ${mins} 分钟`,
      "",
      "要把它并入该回合处理，还是排队等它结束？",
      "",
      "💬 并入=插进该回合立即处理；排队=等该回合结束后按顺序处理",
    )
    return lines.join("\n")
  }
  const lines = ["⏳ 机器人正在执行任务", "", "你刚发来一条新消息：", "```", preview || "(空)", "```", ""]
  if (extraCount > 0) lines.push(`之后还有 ${extraCount} 条，会按你的选择一并处理。`, "")
  lines.push("要把它并入当前任务吗？", "", "💬 并入=插进当前任务立即处理；排队=等当前任务结束后按顺序处理")
  return lines.join("\n")
}

export interface BusyChoiceCardDeps {
  appId: string
  clientSecret: string
}

/** 发送选择卡；成功=true。失败由调用方改走排队（本函数不外抛）。 */
export async function sendBusyChoiceCard(
  deps: BusyChoiceCardDeps,
  ctx: MessageContext,
  choiceId: string,
  preview: string,
  extraCount = 0,
  opts?: BusyChoiceTextOpts,
): Promise<boolean> {
  try {
    const token = await getTransport().getAccessToken(deps.appId, deps.clientSecret)
    const keyboard = buildBusyChoiceKeyboard(choiceId)
    const text = formatBusyChoiceText(preview, extraCount, opts)
    if (ctx.type === "group" && ctx.groupId) {
      await getTransport().sendGroupMessage(token, ctx.groupId, text, ctx.msgId, undefined, true, keyboard)
    } else {
      await getTransport().sendC2CMessage(token, ctx.userId, text, ctx.msgId, undefined, true, keyboard)
    }
    console.log(`[busy-choice] 选择卡已发送 user=${ctx.userId.slice(0, 8)}… choice=${choiceId}`)
    return true
  } catch (error) {
    console.error("[busy-choice] 选择卡发送失败，将改走排队:", error instanceof Error ? error.message : error)
    return false
  }
}

/** 一条在等选择的消息 */
export interface HeldItem {
  ctx: MessageContext
  /** 受理时的锚定会话（null=尚未绑定） */
  anchorSid: string | null
}

/** 一次选择：同一 (用户, 会话) lane 上的待选消息共用一张卡 */
export interface BusyChoice {
  id: string
  lane: string
  userId: string
  /** 并入的目标会话（锚定会话或当前绑定） */
  sessionId: string
  items: HeldItem[]
  createdAt: number
}

export interface BusyChoiceLedger {
  /** 记下一条待选消息；该 lane 已有待选时并入同一张卡（不重复发卡） */
  hold(lane: string, item: HeldItem, sessionId: string): BusyChoice
  /** 看一眼一次选择（不取走）：核对点击的人是不是它的主人 */
  peek(choiceId: string): BusyChoice | undefined
  /** 取走一次选择（确认是主人点的之后）；不存在或已放行返回 undefined */
  take(choiceId: string): BusyChoice | undefined
  /** 回合结束时放行该 lane 的待选（还没点按钮的那些） */
  release(lane: string): BusyChoice | undefined
  /** 放行某个用户全部的待选（/stop、/queue clear 清队时一并清掉） */
  releaseUser(userId: string): BusyChoice[]
  has(lane: string): boolean
  size(): number
}

export function createBusyChoiceLedger(
  now: () => number = Date.now,
  newId: () => string = () => `busy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
): BusyChoiceLedger {
  const byLane = new Map<string, BusyChoice>()
  const byId = new Map<string, BusyChoice>()
  function drop(choice: BusyChoice): void {
    byLane.delete(choice.lane)
    byId.delete(choice.id)
  }
  return {
    hold(lane, item, sessionId) {
      const existing = byLane.get(lane)
      if (existing) {
        existing.items.push(item)
        return existing
      }
      const choice: BusyChoice = { id: newId(), lane, userId: item.ctx.userId, sessionId, items: [item], createdAt: now() }
      byLane.set(lane, choice)
      byId.set(choice.id, choice)
      return choice
    },
    peek: (choiceId) => byId.get(choiceId),
    take(choiceId) {
      const choice = byId.get(choiceId)
      if (choice) drop(choice)
      return choice
    },
    release(lane) {
      const choice = byLane.get(lane)
      if (choice) drop(choice)
      return choice
    },
    releaseUser(userId) {
      const mine = [...byLane.values()].filter((choice) => choice.userId === userId)
      for (const choice of mine) drop(choice)
      return mine
    },
    has: (lane) => byLane.has(lane),
    size: () => byLane.size,
  }
}
