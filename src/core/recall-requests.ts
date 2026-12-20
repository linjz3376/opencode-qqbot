// @input:  node:crypto + ./storage（storageRoot）+ ./send-requests（findQQBinding、awaitSendResult）
//          + ./request-queue（writeRequest/startRequestQueue）+ ./sent-index + ../qq/transport（recallC2CMessage）
// @output: RecallRequest, RecallResult, RECALL_LAST_MAX, recallRequestsDirFor, writeRecallRequest, planRecall,
//          startRecallRequestConsumer, executeQQRecall
// @pos:    core - AI→QQ 撤回请求的文件队列协议（qq.recall_message 工具化）
//
// 与 send-requests 同构：插件侧（引擎宿主）落请求，bot 进程消费并回执。只作用于本机器人发给该用户
// 自己的消息：message_id 必须命中已发消息索引，last N 只从索引取最近几条；超过平台 2 分钟时限的
// 直接判失败、不调接口。对齐腾讯官方 send-file 的所有权口径（只能作用于当前对话）。
import { startRequestQueue, writeRequest } from "./request-queue.js"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { storageRoot } from "./storage.js"
import { awaitSendResult, findQQBinding } from "./send-requests.js"
import { getSentIndex, RECALL_WINDOW_MS, sentTargetOf, type SentIndex, type SentTarget } from "./sent-index.js"
import { getTransport } from "../qq/transport.js"
import type { MessageContext } from "../qq/types.js"

export const RECALL_LAST_MAX = 5

export interface RecallRequest {
  id: string
  sessionId: string
  userId: string
  /** 多角色时目标角色；legacy 单角色为空 */
  appId?: string
  /** 被撤回消息的 id（或用户引用时带的 ref_idx） */
  messageId?: string
  /** 撤回最近 N 条（1 至 RECALL_LAST_MAX） */
  last?: number
  at: number
}

export interface RecallResult {
  id: string
  ok: boolean
  recalled: string[]
  failed: Array<{ id: string; error: string }>
  /** 整体拒绝的原因（参数不对、消息不属于本机器人等） */
  error?: string
  at: number
}

export function recallRequestsDirFor(appId?: string): string {
  return join(storageRoot(appId), "recall-requests")
}

export function writeRecallRequest(dir: string, req: RecallRequest): string {
  return writeRequest(dir, req)
}

/** 撤回计划（纯函数）：定出要撤回的消息 id；整体拒绝时给出原因。 */
export function planRecall(
  req: Pick<RecallRequest, "messageId" | "last">,
  target: SentTarget,
  sentIndex: SentIndex,
): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (req.messageId) {
    const hit = sentIndex.find(target, req.messageId)
    if (!hit) return { ok: false, error: "该 id 不是本机器人近期发给你的消息（或已超出可撤回时限），无法撤回" }
    return { ok: true, ids: [hit.id] }
  }
  const n = Math.min(RECALL_LAST_MAX, Math.max(1, Math.floor(Number(req.last) || 1)))
  const ids = sentIndex.recent(target).slice(-n).map((r) => r.id)
  if (ids.length === 0) return { ok: false, error: "最近没有可撤回的机器人消息（只保留发出后 10 分钟内的）" }
  return { ok: true, ids }
}

/** 真实撤回：工具按会话绑定的 QQ 用户投递，只支持单聊；群聊目标如实拒绝。 */
async function carryOutRecall(ctx: MessageContext, messageId: string, getToken: () => Promise<string>): Promise<void> {
  if (ctx.type !== "c2c") throw new Error("只支持撤回单聊里发给你的消息")
  await getTransport().recallC2CMessage(await getToken(), ctx.userId, messageId)
}

/** 尽力撤回本机器人刚发出的单聊消息（如桌面端先审后的审批卡）：
 *  非单聊、无明确消息 id、未命中已发索引、超平台 2 分钟时限或接口报错，一律返回 false（不抛错），
 *  由调用方降级补发文字回执。 */
export async function tryRecallSentMessage(
  ctx: MessageContext,
  messageId: string,
  getToken: () => Promise<string>,
  opts: {
    sentIndex?: SentIndex
    recall?: (ctx: MessageContext, messageId: string) => Promise<void>
    now?: () => number
  } = {},
): Promise<boolean> {
  if (ctx.type !== "c2c" || !messageId) return false
  const now = opts.now ?? Date.now
  const rec = (opts.sentIndex ?? getSentIndex()).find(sentTargetOf(ctx), messageId)
  if (!rec || now() - rec.at > RECALL_WINDOW_MS) return false
  try {
    await (opts.recall ?? ((c, id) => carryOutRecall(c, id, getToken)))(ctx, messageId)
    return true
  } catch {
    return false
  }
}

export interface RecallRequestConsumerOptions {
  /** 消费目录（按角色隔离）；缺省 recallRequestsDirFor(appId) */
  dir?: string
  appId?: string
  ctxForUser: (userId: string) => MessageContext
  getToken: () => Promise<string>
  /** 测试注入 */
  sentIndex?: SentIndex
  recall?: (ctx: MessageContext, messageId: string) => Promise<void>
  intervalMs?: number
  now?: () => number
  log?: (line: string) => void
}

/**
 * bot 侧消费器：认领、解析、回执、崩溃恢复由 core/request-queue 承担，这里只剩撤回业务
 * （所有权判定 → 逐条撤回 → 超过平台时限的不调接口）。
 */
export function startRecallRequestConsumer(opts: RecallRequestConsumerOptions): () => void {
  const dir = opts.dir ?? recallRequestsDirFor(opts.appId)
  const log = opts.log ?? (() => {})
  const now = opts.now ?? Date.now
  const sentIndex = opts.sentIndex ?? getSentIndex()
  const recall = opts.recall ?? ((ctx: MessageContext, messageId: string) => carryOutRecall(ctx, messageId, opts.getToken))
  return startRequestQueue<RecallRequest>({
    dir,
    label: "recall-requests",
    intervalMs: opts.intervalMs,
    log,
    parse: (raw) => {
      const req = JSON.parse(raw) as RecallRequest
      if (typeof req.id !== "string" || typeof req.userId !== "string") throw new Error("字段缺失")
      return req
    },
    handle: async (req) => {
      const base = { id: req.id, at: now() }
      let result: RecallResult
      try {
        const ctx = opts.ctxForUser(req.userId)
        const target = sentTargetOf(ctx)
        const plan = planRecall(req, target, sentIndex)
        if (!plan.ok) {
          result = { ...base, ok: false, recalled: [], failed: [], error: plan.error }
        } else {
          const recalled: string[] = []
          const failed: RecallResult["failed"] = []
          for (const id of plan.ids) {
            const sentAt = sentIndex.find(target, id)?.at ?? 0
            if (sentAt && now() - sentAt > RECALL_WINDOW_MS) {
              failed.push({ id, error: "发出已超过 2 分钟，平台不允许撤回" })
              continue
            }
            try {
              await recall(ctx, id)
              recalled.push(id)
            } catch (error) {
              failed.push({ id, error: error instanceof Error ? error.message : String(error) })
            }
          }
          result = { ...base, ok: recalled.length > 0, recalled, failed }
        }
      } catch (error) {
        result = { ...base, ok: false, recalled: [], failed: [], error: error instanceof Error ? error.message : String(error) }
      }
      log(`[recall-requests] ${result.ok ? `已撤回 ${result.recalled.length} 条` : "撤回未成功"}${result.error ? `：${result.error}` : ""} req=${req.id.slice(0, 8)} user=${req.userId.slice(0, 8)}…`)
      return result
    },
  })
}

/** 插件侧工具执行体（plugin-entry 调用）：绑定查找 → 落请求 → 等回执 → 结构化文案。 */
export async function executeQQRecall(
  input: { message_id?: string; last?: number },
  context: { sessionID: string; signal?: AbortSignal },
): Promise<string> {
  const messageId = typeof input.message_id === "string" ? input.message_id.trim() : ""
  const last = Number(input.last)
  if (!messageId && !(Number.isInteger(last) && last >= 1)) {
    return "参数不对：message_id（引用机器人消息时提示里的 [message_id: …]）与 last（撤回最近 N 条，1 至 5）必须给一个。"
  }
  const binding = findQQBinding(context.sessionID)
  if (!binding) {
    return "撤回失败：此 OpenCode 会话未绑定 QQ 用户——只有从 QQ 发起的会话才能撤回发给 QQ 的消息。"
  }
  const dir = recallRequestsDirFor(binding.appId)
  const req: RecallRequest = {
    id: randomUUID(),
    sessionId: context.sessionID,
    userId: binding.userId,
    appId: binding.appId,
    ...(messageId ? { messageId } : { last: Math.min(RECALL_LAST_MAX, last) }),
    at: Date.now(),
  }
  writeRecallRequest(dir, req)
  const result = (await awaitSendResult(dir, req.id, { signal: context.signal })) as unknown as RecallResult | null
  if (!result) {
    return "请求已受理但 45s 内未获回执——撤回结果未知（bot 可能忙或离线）。平台只允许撤回 2 分钟内的消息，超时后重试无意义。"
  }
  if (result.error) return `撤回失败：${result.error}`
  const parts: string[] = []
  if (result.recalled.length > 0) parts.push(`已撤回 ${result.recalled.length} 条消息`)
  for (const f of result.failed) parts.push(`1 条未撤回（${f.error}）`)
  return parts.length > 0 ? `${parts.join("；")}。` : "没有可撤回的消息。"
}
