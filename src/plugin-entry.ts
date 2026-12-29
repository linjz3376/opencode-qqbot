// @input:  ./core/instance-lock（存活观测）, ./core/bot-launcher（拉起）
// @output: default（Plugin.define server 入口）
// @pos:    根层 - D 路径插件入口：安装即常驻的引导器
//
// D 路径（2026-10-30 用户拍板）：插件只做引导器+看门狗，bot 本体永远是
// detached 独立进程。插件 unload 绝不碰 bot。
// 巡检覆盖面（2026-12-19 135 实证）：插件随 OpenCode location services 存活——location
// 空闲约 1 小时被驱逐即卸载、巡检定时器清除，location 重新启动（插件重新加载）才恢复。
// bot 失能时没有引擎访问去唤起 location，巡检随之缺席；常驻机器需另注册看门狗任务
//（openqq service install，与本巡检经 supervisor-election 租约选主共存）兜底。
// 多 location 并发加载（spike 实证 3 连实例）：靠 bot 侧 try 模式文件锁仲裁——
// 只有第一个被拉起的 bot 持锁存活，其余自动退出。
import { Plugin } from "@opencode/plugin"
import { join } from "path"
import { homedir } from "os"
import { appendFileSync, existsSync, renameSync, statSync } from "fs"
import { fileURLToPath } from "url"
import { botWatchdogPaths, superviseOnce, appendWatchdogLog } from "./core/watchdog.js"
import { startBot, pluginEntryGone, countInflight } from "./core/bot-control.js"
import { createPatrolAuditor } from "./core/patrol-audit.js"
import { readPackageVersion } from "./core/version-upgrade.js"
import { runNotifyCli } from "./cli/notify.js"
import { healWatchdogTaskFromPlugin } from "./cli/service-main.js"
import { readDotEnvField } from "./core/bot-launcher.js"
import { electSupervisor } from "./core/supervisor-election.js"
import { executeQQSendFile } from "./core/send-requests.js"
import { executeQQRecall } from "./core/recall-requests.js"
import { syncQQInstructions } from "./core/qq-instructions.js"

const ENV_FILE = join(homedir(), ".openqq", ".env")
const SELF_PATH = fileURLToPath(import.meta.url) // G1 卸任自检锚点（插件 entry 文件自身）
const CHECK_INTERVAL_MS = (() => {
  const n = Number(process.env.QQ_WATCHDOG_INTERVAL_MS ?? "300000")
  return Number.isFinite(n) && n > 0 ? n : 300_000
})() // 看门狗巡检间隔（env QQ_WATCHDOG_INTERVAL_MS 可调；插件重载会重置，兜底是每小时 reload）

// —— 事件探针（2026-10-30 自 qqbot-event-probe.ts 并入，默认关）——
// 原独立探针已完成 spike 取证使命（form/permission 事件流实证）；保留为可选诊断：
// ~/.openqq/.env 里 QQ_EVENT_PROBE=true 开启，全量事件 {ts,type,sessionID} 落
// ~/.openqq/opencode-events.jsonl（5MB 轮转，不记正文=零泄密面）。
const PROBE_FILE = join(homedir(), ".openqq", "opencode-events.jsonl")
const PROBE_ROTATE_BYTES = 5 * 1024 * 1024

function probeAppend(line: string): void {
  try {
    if (existsSync(PROBE_FILE) && statSync(PROBE_FILE).size > PROBE_ROTATE_BYTES) {
      renameSync(PROBE_FILE, PROBE_FILE + ".1")
    }
    appendFileSync(PROBE_FILE, line + "\n")
  } catch {
    // 探针永不阻断宿主
  }
}

export default Plugin.define({
  id: "opencode-qqbot",
  setup(_ctx) {
    // P3（2026-10-30 清债）：阻塞原因告警只在"状态变化"时打——插件每小时重载
    // + 5min 巡检，缺凭据/无运行时不处理会重复喷日志。恢复畅通时复位。
    let lastBlocker: string | null = null
    const warnOnce = (key: string, message: string): void => {
      if (lastBlocker === key) return
      lastBlocker = key
      console.warn(message)
    }
    let timer: ReturnType<typeof setInterval> | null = null
    // 巡检生命周期审计（统一日志）：当值实例记就绪/卸任（同进程多 location 实例各记一行），
    // 让事后的统一日志能解释「巡检为何沉默」。
    const audit = createPatrolAuditor(CHECK_INTERVAL_MS, appendWatchdogLog)
    const ensure = (): void => {
      try {
        // G1 卸任自检（2026-11-29 生命周期闭环）：插件 entry 文件已消失（缓存目录被移除/
        // 漂移）→ 看门狗卸任：停巡检、不再拉起 bot。config 移除但文件仍在时不卸任
        // （幽灵有界，serve 重启即消；bot 侧由 G2 孤儿租约兜底）。
        if (pluginEntryGone(SELF_PATH)) {
          console.warn(
            "[opencode-qqbot] 插件 entry 已失效（缓存目录被移除/漂移）——看门狗卸任，不再拉起 bot；如需恢复请重新安装插件",
          )
          audit.retire("entry-gone")
          if (timer) clearInterval(timer)
          return
        }
        // 2026-11-20 应修尽修批：legacy 字段缺省时回退 QQ_BOTS 首角色（纯多角色部署）
        const botsRaw = readDotEnvField(ENV_FILE, "QQ_BOTS")
        let botsFirst: string | null = null
        if (botsRaw) {
          try {
            const arr = JSON.parse(botsRaw) as Array<{ appId?: unknown }>
            const first = Array.isArray(arr) ? arr[0]?.appId : undefined
            if (typeof first === "string" && first) botsFirst = first
          } catch {
            /* 坏 JSON 视为无 */
          }
        }
        const appId = readDotEnvField(ENV_FILE, "QQ_APP_ID") ?? botsFirst
        if (!appId) {
          warnOnce(
            "cred",
            "[opencode-qqbot] 未发现 ~/.openqq/.env 凭据——先运行 npx @linjz/opencode-qqbot setup 扫码绑定（或参考 README 手写 .env），完成后插件将在下次巡检自动拉起 bot",
          )
          return
        }
        // QQ 系统级指令同步（2026-11-24 owner 批准）：entry 优先/hook 降级，状态文件驱动
        // bridge 停用 prompt 正文注入——与 supervisor 租约无关，任何存活实例都可幂等同步。
        void syncQQInstructions(_ctx as never).catch((error) => {
          console.warn("[opencode-qqbot] QQ 系统指令同步失败（下周期重试）:", error instanceof Error ? error.message : error)
        })
        // 双触发器归一（2026-11-20 owner 批）：service（计划任务看门狗）与 plugin
        // （本引导器巡检）租约选主——service 持租约时整轮让贤，连 superviseOnce
        // 都不进（零干扰）；service 停排/死亡后租约过期自动接管，双向自愈。
        if (!electSupervisor("plugin")) return
        audit.elected()
        // 2026-11-09 重构：巡检升级为 superviseOnce（与计划任务同一监督矩阵 + 认领互斥）：
        // 优雅杀/冷却/重启强度超限 give-up 并告警，杜绝裸「杀旧拉新」循环。
        void superviseOnce({
          paths: botWatchdogPaths(appId),
          // 2026-11-29 P0（135 实战）：startBot 的 resolveInstalledBotEntry 预期 file: URL
          // 并自行 fileURLToPath——此处再转一次成路径必抛「The URL must be of scheme file」
          // （Windows 盘符被 URL 当 scheme c:），patrol 拉起 100% 失败。与 watchdog-main 对齐直传 URL。
          spawn: () => startBot(import.meta.url, (line) => console.log(line)),
          log: (line) => console.log(line),
          installedVersion: readPackageVersion(import.meta.url),
          isIdle: () => countInflight() === 0,
          alert: (message) => {
            console.warn(message)
            void runNotifyCli(["--text", message, "--id", `supervisor-giveup-${Date.now()}`]).catch(() => {})
          },
        })
          .then((result) => {
            if (result.action === "restart") {
              console.log(`[opencode-qqbot] bot 已拉起（${result.detail}）`)
            }
            if (result.action === "ok" || result.action === "restart") lastBlocker = null
          })
          .catch((error) => {
            // 2026-11-20 修：静默消除——巡检失败只进引擎 console 曾造成 6 分钟无人拉活空窗无人知
            appendWatchdogLog(`[plugin] 巡检失败: ${error instanceof Error ? error.message : String(error)}`)
            console.error("[opencode-qqbot] 巡检失败:", error instanceof Error ? error.message : error)
          })
      } catch (error) {
        // 引导器永不阻断宿主
        console.error("[opencode-qqbot] 拉起失败:", error instanceof Error ? error.message : error)
      }
    }
    ensure()
    timer = setInterval(ensure, CHECK_INTERVAL_MS)
    // 看门狗任务自愈（只修不装）：OS 看门狗任务钉的是缓存代次绝对路径，插件更新换代次后
    // 旧目录被清理即每轮静默失败——按当前入口重注册。未注册则不动（安装须用户显式执行）。
    void healWatchdogTaskFromPlugin(import.meta.url, (line) => appendWatchdogLog(`[plugin] ${line}`)).catch(() => {})

    // qq_send_file 工具注册（2026-11-23 owner 批准）：AI 出站发文件从「QQ_SEND_FILE 魔法标记」
    // 升级为一等工具——模型在工具清单读到 schema 与精确错误，不再猜标记/猜路径。
    // 传输=文件队列（core/send-requests），bot 进程消费并回执；权威白名单校验在 bot 侧。
    // 特性探测：旧引擎无 ctx.tool.transform 时静默降级（标记通道仍可用），不阻断宿主。
    const toolApi = (_ctx as unknown as {
      tool?: {
        transform?: (cb: (editor: {
          namespace?: (ns: { name: string; description: string }) => void
          add: (def: {
            name: string
            description: string
            input: Record<string, unknown>
            options?: Record<string, unknown>
            execute: (
              input: { path?: string; caption?: string; message_id?: string; last?: number },
              context: { sessionID: string; signal?: AbortSignal },
            ) => Promise<{ content: string }>
          }) => void
        }) => void) => Promise<unknown>
      }
    }).tool
    if (toolApi?.transform) {
      void toolApi.transform((editor) => {
        editor.namespace?.({ name: "qq", description: "QQ 消息通道工具（发送到当前会话绑定的 QQ 用户）" })
        editor.add({
          name: "send_file",
          description:
            "把本机图片/文件发送到当前会话绑定的 QQ 用户（模型直接函数调用本工具，入参 JSON 对象）。path 必须为本机已存在的绝对路径（Windows 形如 C:\\Users\\...），默认白名单根：QQ 图片缓存、bot 工作目录、数据目录 ~/.openqq（QQ_SEND_EXTRA_ROOTS 可扩），单文件 ≤20MB。文件检查与发送由 bot 在本机执行并返回精确原因（含白名单根/拒识类型），修正后可重试；相同文件近期重复调用自动去重。请勿在 execute/CodeMode 脚本里自行 import fs/statSync 预检文件（CodeMode 不提供 Node fs 会误判不可读），调用本工具后也不要再用 QQ_SEND_FILE 文本标记重复发送同一文件。",
          input: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "本机绝对路径（Windows 盘符路径，形如 C:\\Users\\linjz\\.openqq\\report.png；不要传相对路径、外层引号或 /c/ Unix 挂载路径）。jpg/jpeg/png/gif/webp/bmp 按图片发送，mp4/mov 等按视频，其余按文件发送",
              },
              caption: {
                type: "string",
                description: "可选备注（仅记录入队元数据，不随媒体气泡发送；图片说明文字请写在正常文字回复里）",
              },
            },
            required: ["path"],
            additionalProperties: false,
          },
          // 必须显式 codemode:false：宿主 deH=(codemode!==false)，否则进 CodeMode 目录、不进模型直调工具清单
          // （options.namespace="qq" + name="send_file" 时宿主有效直调 id = "qq_send_file"，与提示词一致）。
          options: { namespace: "qq", codemode: false },
          execute: async (input, context) => ({ content: await executeQQSendFile(input as { path: string; caption?: string }, context) }),
        })
        editor.add({
          name: "recall_message",
          description:
            "撤回机器人自己发到当前会话 QQ 用户的消息（模型直接函数调用本工具；平台时限：发出超过 2 分钟的不可撤回）。二选一：message_id=被撤回消息的 id（用户长按引用机器人消息时，提示里有一行 [message_id: …]）；last=撤回最近 N 条（1 至 5）。只能撤回本机器人发给该用户的消息。",
          input: {
            type: "object",
            properties: { message_id: { type: "string" }, last: { type: "integer", minimum: 1, maximum: 5 } },
            additionalProperties: false,
          },
          options: { namespace: "qq", codemode: false },
          execute: async (input, context) => ({ content: await executeQQRecall({ message_id: input.message_id, last: input.last }, context) }),
        })
      }).catch((error) => {
        console.warn("[opencode-qqbot] qq_send_file 注册失败（降级为 QQ_SEND_FILE 标记通道）:", error)
      })
    }

    // 事件探针（可选，默认关）：QQ_EVENT_PROBE=true 时订阅全量事件流落盘
    let probeAbort: AbortController | null = null
    if (readDotEnvField(ENV_FILE, "QQ_EVENT_PROBE") === "true") {
      probeAbort = new AbortController()
      const signal = probeAbort.signal
      void (async () => {
        probeAppend(JSON.stringify({ ts: new Date().toISOString(), type: "probe.started", sessionID: null }))
        try {
          for await (const event of _ctx.event.subscribe({ signal })) {
            const ev = event as { type: string; data?: { sessionID?: string } }
            probeAppend(
              JSON.stringify({ ts: new Date().toISOString(), type: ev.type, sessionID: ev.data?.sessionID ?? null }),
            )
          }
        } catch {
          // abort 即退出（插件卸载路径）
        }
      })()
      console.log("[opencode-qqbot] 事件探针已开启（QQ_EVENT_PROBE=true）")
    }

    // 卸载只停巡检与探针——bot 是独立进程，继续存活（D 路径核心语义）
    return () => {
      if (timer) clearInterval(timer)
      probeAbort?.abort()
      audit.retire("plugin-unload")
    }
  },
})
