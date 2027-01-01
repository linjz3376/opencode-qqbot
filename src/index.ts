// @input:  ./config, ./opencode/*, ./qq/*, ./bridge, @opencode-ai/sdk (createOpencodeServer)
// @output: (side-effect) 启动 Bot 进程
// @pos:    根层 - 入口: 启动编排 + 优雅关闭
import { loadConfig, ensureConfig, loadRoles, type Config } from "./config.js"
import { storageFile, storageRoot } from "./core/storage.js"
import { mkdirSync, writeFileSync } from "fs"
import { join } from "path"
import { homedir } from "os"
import { fileURLToPath } from "url"
import { detectPluginCacheDrift, detectLegacyRootLeftovers } from "./core/bot-control.js"
import { createOrphanWatch } from "./core/orphan-watch.js"
import { createClient, healthCheck, type OpencodeClient } from "./opencode/client.js"
import { discoverOpencode, persistDiscovery, readLastDiscovered, resolveInitialBaseUrl } from "./core/discovery.js"
import { formatStartupError, startupDiagnosticBundle } from "./core/start-error.js"
import { startLinkWatch } from "./core/linkwatch.js"
import { rebaseAllStreams } from "./opencode/eventstream.js"
import { getTransport } from "./qq/transport.js"
import { SessionManager } from "./opencode/sessions.js"
import { createReplayGuard, type ReplayGuard } from "./core/replay-guard.js"
import { setTransport } from "./qq/transport.js"
import { createSdkTransport, sdkGatewayEnabled, sdkTransportEnabled } from "./qq/sdk-transport.js"
import { dropLiveGatewaySockets, liveGatewaySocketCount } from "./qq/gateway-drop.js"
import { startGatewayDropRequestConsumer } from "./core/gateway-drop-requests.js"
import { createBridge, type Bridge } from "./bridge.js"
import { waitInstanceLock, acquireInstanceLock, INSTANCE_LOCK_DISABLED_ENV, type InstanceLock } from "./core/instance-lock.js"
import { readPackageVersion, writeRuntimeVersion } from "./core/version-upgrade.js"
import { formatLogTimestamp } from "./core/log-time.js"
import { createFenceGuard, installFenceGuard, readFenceAsync, FENCE_CHECK_INTERVAL_MS } from "./core/fence.js"

// O1（2026-10-15）：开机竞态退避等待——桌面服务未就绪时 20s 重试、15 分钟
// 上限。今晨实证（09:04–09:31）：fail-fast 秒退 → 看门狗 10 分钟粒度空转 4 次；
// 退避后服务就绪即起，不再依赖下个看门狗 tick。
// HC1（2026-10-26）：2.1.3 服务端口动态化（实证 49374→28894）。连不上时在
// 第 1/4/7… 次重试前触发回环端口签名扫描，命中即重建 client 并落盘
// ~/.openqq/last-discovered.json。.env 配置仍是第一优先，配置可达时零扫描。
async function waitForOpencode(
  clientFactory: (url: string) => OpencodeClient,
  initialUrl: string,
): Promise<OpencodeClient> {
  const deadline = Date.now() + 15 * 60 * 1000
  let attempt = 0
  let url = initialUrl
  let client = clientFactory(url)
  // 2026-11-09 掉线事故：凭据失配（401）是确定性错误，重试 15 分钟毫无意义
  //（事故实测：401 连刷 34 次，锁在、无心跳，整机判僵尸 15 分钟）。连续 N 次
  // 认证失败即快速退出，把锁交还，交给插件引导器/看门狗用干净环境重拉。
  const AUTH_FAIL_LIMIT = 3
  let authFails = 0
  for (;;) {
    try {
      await healthCheck(client)
      return client
    } catch (error) {
      attempt++
      const msg = error instanceof Error ? error.message : String(error)
      if (/\b401\b|Unauthorized/i.test(msg)) {
        authFails++
        if (authFails >= AUTH_FAIL_LIMIT) {
          throw new Error(
            `${msg}（连续 ${authFails} 次认证被拒）—— 请核对 ~/.openqq/.env 的 OPENCODE_PASSWORD 是否与当前 OpenCode 服务一致；本实例退出，等待外部拉起`,
          )
        }
      } else {
        authFails = 0
      }
      if (Date.now() >= deadline) throw error
      console.log(
        `[index] OpenCode 未就绪（第 ${attempt} 次）：${msg} —20s 后重试`,
      )
      // DEF-20261119-P9：429 的 Retry-After 优先于固定节奏（UAT SY-004 注入实证：
      // 服务端暗示 5s，原实现死等 20s×N）。非 429/无头时维持 20s 不变。
      const ra = msg.match(/\[retry-after:(\d+(?:\.\d+)?)\]/)
      const waitMs = ra ? Math.max(20_000, Number(ra[1]) * 1000) : 20_000
      if (ra) console.log(`[index] 按服务端 Retry-After 退避 ${Math.round(waitMs / 1000)}s`)
      if (attempt === 1 || attempt % 3 === 0) {
        const found = await discoverOpencode({ password: process.env.OPENCODE_PASSWORD })
        if (found && found.baseUrl !== url) {
          console.log(`[index] 端口漂移自动发现：${url} → ${found.baseUrl}（v${found.version}），改用之`)
          persistDiscovery(found)
          url = found.baseUrl
          client = clientFactory(url)
        }
      }
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
}

async function main(): Promise<void> {
  // P2（2026-10-30 清债）：插件拉起等无控制台场景的文件日志双写（bun fd 重定向
  // 实测不落盘，改为进程内 tee）。计划任务通道有 PowerShell 重定向，不受影响。
  // 2026-11-05：默认开启（~/.openqq/openqq.log），堵住 bot.out.log 断流无人发现的缺口；
  // QQ_LOG_FILE 可覆盖路径，设 0/off/false 关闭。
  {
    const raw = (process.env.QQ_LOG_FILE ?? "").trim()
    if (!/^(0|off|false|no)$/i.test(raw)) {
      const { installFileLog } = await import("./core/file-log.js")
      installFileLog(raw || join(homedir(), ".openqq", "openqq.log"))
    }
  }
  await ensureConfig()
  const baseConfig = loadConfig()

  // 多角色（2026-11-17 owner 裁定，参考 openclaw-qqbot 具名账号表）：
  // env QQ_BOTS=[{appId,secret,sandbox,name,allowedUsers}] 存在时单进程挂全部角色，
  // 角色数据落 ~/.openqq/roles/<appId>/ 物理隔离；未配置 = legacy 单角色，零变化。
  const roles = loadRoles()
  const multiRole = !!(process.env.QQ_BOTS ?? "").trim()
  // G3 缓存漂移自检（2026-11-29 生命周期闭环）：插件缓存多时间戳目录并存 → 一行告警
  // （update 换目录后旧目录上的本地补丁静默失效；非缓存路径/单目录静默）。
  const driftWarn = detectPluginCacheDrift(fileURLToPath(import.meta.url))
  if (driftWarn) console.warn(driftWarn)
  // P3-3（2026-11-29 对方报告）：多角色分桶后 root 遗留单角色文件与 roles/ 并存，
  // 排障易误读为「当前状态」——启动时一行 info 列明（惰性不消费，可手动归档）。
  if (multiRole) {
    const leftovers = detectLegacyRootLeftovers(storageRoot())
    if (leftovers.length > 0) {
      console.log(`[legacy] 单角色时代遗留文件（多角色已分桶 roles/<appId>/，root 副本惰性不消费，可手动归档）：${leftovers.join("、")}`)
    }
  }
  const roleConfigOf = (r: (typeof roles)[number]): Config => ({
    qq: { appId: r.appId, clientSecret: r.clientSecret, sandbox: r.sandbox },
    opencode: baseConfig.opencode,
    allowedUsers: r.allowedUsers,
  })

  // M 项（2026-10-30，参考竞品 proper-lockfile 方案零依赖手写）：单实例锁防多开——
  // 双实例同 bot 会被 QQ 网关互踢。后到实例待命轮询，宿主退出/暴毙（30s 僵尸判定）
  // 后自动接管。QQ_INSTANCE_LOCK=false 关闭；=try 则抢不到即退出（插件引导器拉起
  // 场景：多 location 并发拉起时防待命实例堆积）。
  // 多角色：锁文件按 appId 隔离（openqq-<appId>.lock），每角色各持各锁、互不阻塞。
  const instanceLocks: InstanceLock[] = []
  const lockMode = process.env[INSTANCE_LOCK_DISABLED_ENV] ?? ""
  if (lockMode === "try") {
    for (const r of roles) {
      const lock = acquireInstanceLock(r.appId)
      if (!lock) {
        console.log(`[index] 角色 ${r.appId} 已有实例在运行（try 模式），本实例退出`)
        for (const l of instanceLocks) l.release()
        process.exit(0)
      }
      instanceLocks.push(lock)
    }
  } else if (lockMode !== "false") {
    for (const r of roles) instanceLocks.push(await waitInstanceLock(r.appId))
  }

  // DEF-20261120-01c：OPENCODE_BASE_URL 可选化（owner 2026-11-20「能自动发现的
  // 都不要配置」举一反三指令）——显式配置仍是第一优先（externalUrl 语义不变）；
  // 缺省时沿用上次自动发现档案，引擎换端口由既有重试-发现环第 1 次纠正。
  const resolvedInitial = resolveInitialBaseUrl(
    baseConfig.opencode.baseUrl,
    baseConfig.opencode.baseUrl ? null : readLastDiscovered(),
  )
  if (resolvedInitial.source !== "explicit") {
    console.log(
      `[index] 未配置 OPENCODE_BASE_URL，初始地址=${resolvedInitial.source === "last-discovered" ? "上次自动发现" : "占位"} ${resolvedInitial.url}（失联时自动端口发现纠正）`,
    )
  }

  // E4 心跳：每 60 秒写一次时间戳 = 事件循环存活证明。
  // 2026-11-09 加固：提前到「抢锁后、连 OpenCode 前」——启动阶段（等 OpenCode /
  // 发现端口）同样可能持续数分钟，原先这段空白会让看门狗把健康启动判成
  // 「心跳陈旧」而杀掉。锁活性另由 instance-lock 的 mtime 心跳承担，两者互不替代。
  const heartbeatFile = join(homedir(), ".openqq", "heartbeat")
  const touchHeartbeat = (): void => {
    try {
      mkdirSync(join(homedir(), ".openqq"), { recursive: true })
      writeFileSync(heartbeatFile, String(Date.now()))
    } catch (error) {
      console.error("[index] 心跳写入失败:", error)
    }
  }
  touchHeartbeat()
  const pkgVersion = readPackageVersion(import.meta.url)
  if (pkgVersion) writeRuntimeVersion(pkgVersion)
  const heartbeatTimer = setInterval(touchHeartbeat, 60_000)
  heartbeatTimer.unref?.()
  // 僵尸围栏守卫（core/fence）：本进程若是被监督者围栏的僵死实例（杀不动、替身已拉起），
  // 解卡后由 5s 定时器与出站咽喉点（QQ REST、网关建连）读到围栏并立即退出，把「可对外动作
  // 的实例恰好一个」还给替身；instance-lock 的持锁自检是 60s 兜底。
  const fenceGuard = createFenceGuard({
    read: (path) => readFenceAsync(path),
    onFenced: (record) => {
      console.error(
        `[index] 围栏命中：本进程 pid=${process.pid} 已被监督者围栏（${record.reason}，围栏于 ${formatLogTimestamp(new Date(record.at))}），自行退出`,
      )
      process.exit(70)
    },
  })
  installFenceGuard(fenceGuard)
  const fenceTimer = setInterval(() => void fenceGuard.check(), FENCE_CHECK_INTERVAL_MS)
  fenceTimer.unref?.()
  void fenceGuard.check()
  // 事件循环漂移遥测（2026-11-09 心跳停滞事故）：预期每 30s 触发一次，
  // 实际延迟 = 定时器被事件循环推迟了多少。漂移 >5s 说明 loop 被卡住，
  // 心跳/审批 TTL 等所有定时器都会被同步推迟——直接输出证据。
  let lastTick = Date.now()
  const lagTimer = setInterval(() => {
    const now = Date.now()
    const drift = now - lastTick - 30_000
    lastTick = now
    if (drift > 5_000) {
      console.warn(`[loop-lag] 事件循环漂移 ${Math.round(drift / 1000)}s（定时器被推迟，心跳可能失新鲜）`)
    }
  }, 30_000)
  lagTimer.unref?.()

  let client: OpencodeClient
  try {
    client = await waitForOpencode((u) => createClient(u), resolvedInitial.url)
  } catch (error) {
    // 启动失败立即交还锁，缩短下一次接管的等待（否则锁要等 30s 过期才回收）
    clearInterval(heartbeatTimer)
    clearInterval(lagTimer)
    for (const l of instanceLocks) l.release()
    throw error
  }

  // HC2（2026-10-26）：运行中链路自愈巡检 + QQ 告警。
  // 告警走主动消息（allowlist 首个用户），markdown 失败回退纯文本；
  // 去重由 linkwatch 状态机保证（每事故 open + fixed 各 ≤1 条）。
  // 多角色：告警用首个角色的凭据与首用户（告警是进程级事故，一份足够）。
  const alarmRole = roles[0]
  const alarm = async (text: string): Promise<void> => {
    const uid = alarmRole.allowedUsers[0]
    if (!uid) return
    const token = await getTransport().getAccessToken(alarmRole.appId, alarmRole.clientSecret)
    const seq = getTransport().getNextMsgSeq("")
    try {
      await getTransport().sendC2CMessage(token, uid, text, undefined, seq, true)
    } catch (error) {
      console.warn("[index] 告警 markdown 发送失败，回退纯文本:", error instanceof Error ? error.message : error)
      await getTransport().sendC2CMessage(token, uid, text, undefined, seq, false)
    }
  }

  // ── 角色装配：每角色一套 token 刷新 / 会话映射 / bridge / 网关 ──
  // 传输层选择（SDK 换底第三步后官方 SDK 为缺省）：QQ_TRANSPORT 未设或 sdk-full 时 REST 与网关都经官方 SDK；
  // sdk 时只换 REST；其余取值（handwritten、off）两者都用手写实现
  const transportSetting = (process.env.QQ_TRANSPORT ?? "").trim()
  if (sdkTransportEnabled()) {
    setTransport(createSdkTransport({ gateway: sdkGatewayEnabled() ? "sdk" : "handwritten" }))
    console.log(`[index] 传输层：REST 经官方 SDK（QQ_TRANSPORT=${transportSetting || "未设，缺省"}），网关${sdkGatewayEnabled() ? "也经官方 SDK" : "仍为手写实现"}`)
  } else {
    console.log(`[index] 传输层：手写实现（QQ_TRANSPORT=${transportSetting}）`)
  }
  const roleBridges: Bridge[] = []
  const roleGateways: Array<{ stop: () => void }> = []
  const roleReplayGuards: ReplayGuard[] = []
  for (const role of roles) {
    // §2.3 失效模式：单角色启动失败不拖垮其余角色（降级=该角色不在线，日志明示）
    try {
    getTransport().registerAppEnv(role.appId, role.sandbox)
    getTransport().startBackgroundTokenRefresh(role.appId, role.clientSecret)
    const roleConfig = roleConfigOf(role)
    // 多角色：会话映射按角色分文件；legacy 模式缺省路径零变化
    const sessions = new SessionManager(
      client,
      multiRole ? storageFile("sessions.json", role.appId) : undefined,
    )
    const bridge = createBridge(roleConfig, client, sessions, multiRole ? role.appId : undefined)
    roleBridges.push(bridge)
    // 入站重放闸（DEF-20261110-2）：平台重放的同 id 消息在窗口内只处理一次，处理失败才允许再来
    const replayGuard = createReplayGuard({ filePath: multiRole ? storageFile("replay-guard.json", role.appId) : undefined })
    roleReplayGuards.push(replayGuard)
    const gateway = await getTransport().startGateway({
      appId: role.appId,
      clientSecret: role.clientSecret,
      stateFile: multiRole ? storageFile("gateway-state.json", role.appId) : undefined,
      onMessage: async (message) => {
        await replayGuard.run(message.msgId, () => bridge.handleMessage(message))
      },
      onInteraction: (event) => bridge.handleInteraction(event),
      onReady: () => {
        console.log(`[index] QQ Gateway 已就绪（角色 ${role.name}/${role.appId}）`)
      },
    })
    roleGateways.push(gateway)
    console.log(`[index] 角色已装配：${role.name}（appId=${role.appId}，sandbox=${role.sandbox}）`)
    } catch (error) {
      console.error(`[index] 角色 ${role.name}（${role.appId}）装配失败，其余角色不受影响:`, error)
    }
  }
  // 网关断线演练（cli gateway-drop）：本机运维命令，断开本进程全部网关连接一次，网关随即按各自的重连逻辑恢复
  const stopGatewayDropConsumer = startGatewayDropRequestConsumer({
    drop: dropLiveGatewaySockets,
    liveCount: liveGatewaySocketCount,
    log: (line) => console.log(line),
  })
  const linkWatch = startLinkWatch({
    client,
    // 端口漂移：每个角色 bridge 各持一条事件流，必须全部换基（只换首角色会让其余角色永久连旧端口）
    onRebase: (url) => {
      rebaseAllStreams(roleBridges.map((b) => b.eventStream), url)
    },
    alarm,
  })

  console.log(`[index] OpenCode QQ Bot 已启动（${roles.length} 个角色）`)

  // R 项（2026-10-30）：启动对账——恢复重启窗口内"已派发未回答"的在途回合
  //（补投答案/重挂后台等待/重派丢失消息）。异步执行不阻塞心跳建立。每角色各自对账。
  for (const b of roleBridges) void b.recoverInflightRounds()

  // G2 孤儿闭环（2026-11-29 生命周期闭环）：受监督拉起（try 锁）的 bot 周期消费监督租约——
  // 监护人（插件巡检/计划任务）全灭且超 QQ_ORPHAN_GRACE_MS（默认 30min，0 关闭）未续约
  // 即退役，杜绝「无自启、无看门狗、无人知晓」的野进程（135 实战孤儿化 19 天）。
  const orphanWatch = createOrphanWatch({
    onOrphan: () => shutdown("ORPHAN"),
    log: (line) => console.warn(line),
  })
  const orphanTimer = setInterval(() => orphanWatch.tick(), 60_000)
  orphanTimer.unref?.()

  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[index] 收到 ${signal}，开始退出...`)
    clearInterval(heartbeatTimer)
    clearInterval(lagTimer)
    clearInterval(orphanTimer)
    orphanWatch.stop()
    for (const l of instanceLocks) l.release()
    linkWatch.stop()
    for (const g of roleGateways) g.stop()
    stopGatewayDropConsumer()
  for (const r of roleReplayGuards) r.close()
    getTransport().stopBackgroundTokenRefresh()
    setTimeout(() => process.exit(0), 0)
  }

  process.once("SIGINT", () => shutdown("SIGINT"))
  process.once("SIGTERM", () => shutdown("SIGTERM"))
}

main().catch((error) => {
  // DEF-20261120-01a：非 Error 抛出必须可读（{} 事故），诊断包定位拉起通道环境 delta
  console.error("[index] 启动失败:", formatStartupError(error))
  console.error("[index] 启动失败诊断包:", startupDiagnosticBundle())
  getTransport().stopBackgroundTokenRefresh()
  process.exit(1) // 锁文件随之成僵尸，30s 后待命实例自动接管
})
