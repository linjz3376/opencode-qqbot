# OpenCode QQ Bot 系统设计文档

> 本文档是系统当前生效功能模块、契约与设计规则的唯一入口。
> 维护约定：结构或机制变更时同步修订本文；只写当前有效的规则、事实与指针，不内嵌时间线、日期或版本沿革（变更史归 git log）。

## 1. 系统定位与设计目标

**QQ 消息 ⇄ OpenCode AI ⇄ QQ 回复** 的桥接服务：让用户通过 QQ（手机/PC）驱动 OpenCode 会话，
与桌面端共享同一份会话数据，是桌面端与 TUI 之外的第三客户端。

设计目标（按优先级）：

1. **可靠**：消息不丢（重放闸 + 在途台账 + 重启对账）、进程可自愈（监督矩阵）、单实例不打架。
2. **安全**：审批 fail-closed、密钥不落日志、摘要引用不越界。
3. **同构**：QQ 与桌面是同一后端服务的两个客户端，会话数据互通。
4. **可运维**：跨平台（运行时纯 TS/JS）、可观测（统一日志 + 台账 + 派生视图）、可回滚（双通道同源部署）。

## 2. 总体架构

### 2.1 进程模型

```
┌────────────────────────── OpenCode 宿主 (serve) ──────────────────────────────────┐
│  插件引导器 plugin-entry.ts（dist/opencode-qqbot-plugin.js）                       │
│    ├─ 直调工具（codemode:false）：qq_send_file、qq_recall_message               │
│    └─ 每 5min 巡检：经租约选主后调 superviseOnce（只随 location 存活）             │
└───────────────────────────────────────────────────────────────────────────────────┘
        ▲ 拉起（detached, windowsHide）                │ HTTP/SSE 127.0.0.1:<动态端口>/api
        │                                              ▼
┌──────────────────────────── bot 独立进程 (openqq-bot.js) ─────────────────────────┐
│ index.ts  启动编排：锁 → 心跳 → 连接检查/端口发现 → 角色装配（1..N，QQ_BOTS）→ gateway│
│   ├─ bridge.ts        核心桥接（调度/队列/steer/投递/审批/表单/镜像/对账），每角色一套│
│   ├─ commands.ts      / 命令面                                                    │
│   ├─ qq/              QQ 接入层（Gateway 状态机 + REST API + 传输接缝 + 渲染）      │
│   ├─ opencode/        OpenCode 对接层（REST 客户端 + SSE + 会话映射）               │
│   └─ core/            领域核心（纯函数策略 + 台账 + 看门狗 + 表单/权限 + 媒体）       │
└───────────────────────────────────────────────────────────────────────────────────┘
        ▲ 独立看门狗任务（openqq service install 注册的周期巡检）调 superviseOnce
┌───────┴──────────────── 外部监督者：监督矩阵 superviseOnce ────────────────────────┐
```

三条架构铁律（违反即返工）：

- **单实例（精确口径：任何时刻可对外动作的 bot 恰好 1 个）**：仲裁 = 按 appId 分文件的锁文件 pid（`instance-lock`）；
  新实例 try 模式发现锁被持即退出；持锁实例每 60s 自检（pid 易主/锁消失 → 退出），杜绝双 believer。
  例外：锁 mtime 陈旧但 holder pid 存活时不自杀，交由 stale 接管判定（防 PID 复用误杀正常实例）。
  极端「杀不掉」进程经僵尸围栏（§3.9.1）隔离，不再持有对外动作资格。
- **bot 独立存活**：detached 独立进程，不随 OpenCode 或插件重载同生共死；存活兜底依赖独立看门狗任务
  （插件巡检随宿主 location 存活，location 空闲约 1h 被驱逐即卸任）。失能 bot 无法靠自身引擎访问唤起 location，
  因此常驻机器必须注册独立看门狗任务（`openqq service install`）。
- **运行时代码只在插件安装目录**：`<plugins>/opencode-qqbot/`（`dist/` 产物 + `src/`）；`~/.openqq/` 只放数据与配置。
  运维与看门狗代码一律 TS/JS（不依赖 PowerShell/VBS/Bash 脚本），OS 命令仅限跨平台三分支加降级；平台差异只允许在自启注册生成处。

### 2.2 分层视图

| 层 | 模块 | 职责一句话 |
|---|---|---|
| 入口/运维 | `index.ts`、`config.ts`、`plugin-entry.ts`、`cli/*` | 启动编排、优雅关闭、配置分层叠加、重启/停止/看门狗/自启/通知 CLI、宿主内插件引导与巡检 |
| 桥接层 | `bridge.ts`、`commands.ts` | 消息调度、忙时选择卡、steer 跟踪、队列、在途台账、审批与表单、镜像、重启对账、命令面 |
| QQ 接入层 | `src/qq/*` | Gateway 状态机（含 SDK 传输接缝）、REST 鉴权、收发渲染、媒体下载、撤回 |
| OpenCode 层 | `src/opencode/*` | V2 REST 客户端、回合运行器（`promptAndWait`）、SSE 事件流、会话映射、历史读取、镜像投影 |
| 领域核心 | `src/core/*` | 队列、台账、去重/重放、steer/turn 纯函数策略、审批卡片、表单、投递去重、看门狗、围栏、文件请求队列 |

### 2.3 隔离模型（角色 × 用户 × 会话三级）

> 隔离硬约束：全部数据以及队列至少做到用户级隔离，可配置「用户 + 会话」隔离。
> 本节是整份文档的隔离权威口径；模块章节出现隔离语义时以本节为准。

**术语**：

- **角色（Role）**：一个 QQ bot 应用身份 = appId，平台侧独立凭据、独立网关连接、独立白名单。
- **用户（User）**：QQ openid。openid 按 appId 签发——同一个 QQ 号在不同角色下是不相交的用户身份。
- **会话（Session）**：引擎 sessionId；一个用户在每角色下同一时间绑定一个当前会话（`/sessions` 可切、`/new` 可建）。
- **lane**：并发调度与排队的隔离单位，粒度由 `QQ_LANE_SCOPE` 决定。

**三级隔离矩阵**：

| 层 | 隔离键 | 机制 | 数据落点 | 配置性 |
|---|---|---|---|---|
| 角色 | appId | 独立网关连接、独立 token 槽与 API 底座（沙箱/生产按角色）、独立白名单、独立启动对账；实例锁按 appId 分文件 | `~/.openqq/roles/<appId>/` 物理分目录（§5.1） | `QQ_BOTS` 成员即隔离，不可关闭 |
| 用户 | openid | 会话映射、在途台账、审批挂起、表单记录、日配额、入队票号、问候/观察集合全部按 userId 分桶 | 角色目录内文件名不变、键含 userId | 恒隔离（白名单是第一道闸） |
| 会话 | `(userId, sessionId)` | busy 锁、队列 lane、僵尸收割作用范围、入队锚定与出站推送门 | 内存 lane 键，不入队列持久化（快照在台账条目上） | `QQ_LANE_SCOPE` 可配 |

**会话隔离两档语义（`QQ_LANE_SCOPE`）**：

- `per-session-peer`（缺省）：每 `(用户, 会话)` 一条 lane 串行；同用户多会话可并行（引擎按会话实例路由、桌面端允许多会话并行）；
  长回合只堵所在 lane；入队锚定 sessionId 快照，出站推送门按锚定判定。
- `per-peer`：每对端（C2C = 用户 openid）全局串行——busy 锁、`draining`、队列 lane 键退化为按用户粒度；
  同用户第二个会话的消息排在第一会话回合之后。用于保守部署或对照实验，不是缺省。

**配置改动影响面清单**：`laneKeyOf/userIdOfLane/sessionIdOfLane`（`message-queue`）、`busyUsers`/`draining` 键、
`MessageQueue` lane 键与重启重建分组、僵尸收割 lane 匹配、`queue-view` 展示与 `/queue clear|drop` 语义。
档位只改 lane 粒度，不改变用户级隔离边界。

**不变量（任何档位、任何角色数都成立）**：

1. 用户 A 不可见、不可操作用户 B 的任何数据（台账/审批/会话/配额/文件）。
2. 角色间运行时数据物理分离，同机单进程也不共享一个业务台账文件。
3. 出站推送门恒按「锚定会话 = 当前绑定」判定，与 `QQ_LANE_SCOPE` 档位无关。
4. lane 串行只在 lane 内成立；`per-session-peer` 收到 `per-peer` 是收紧并行度，不是放松隔离。

**已知失效模式与设计处置**：

- 单进程多角色共享事件循环：一角色重度阻塞会拖慢其余角色（有 loop-lag 遥测观测）；仅在有持续证据时才考虑拆进程。
- 单进程角色同生共死风险：装配循环按角色隔离 try/catch，单角色启动失败记日志降级为不在线，不拖垮其余角色。
- `QQ_BOTS` 与单角色键（`QQ_APP_ID` 等）并存时 `QQ_BOTS` 优先；未配 `QQ_BOTS` 才用单角色键兜底，不混成双角色。
- `/sessions` 列出引擎全量会话（共享引擎账号的固有结果）：任一角色可看到桌面端或其他角色的会话标题并切换，不做额外过滤。
- 进程级看门狗/CLI 探活以 `readAppId`（含 `QQ_BOTS` 首角色回退）定位锁与凭据路径，多角色实例锁各自分文件。

## 3. 功能模块

模块地图按 `src/` 下相对路径全量登记（新增 `src/**/*.ts` 必须在此表出现，机器闸校验）。

### 3.1 QQ 接入层（`src/qq/`）

| 模块路径 | 职责 | 关键机制 |
|---|---|---|
| `qq/gateway.ts` | 手写 WebSocket 状态机与分发入口 | IDENTIFY → 心跳 → 事件分发 → 断线 RESUME；会话/seq 落盘；4008 限流退避、4914/4915 FATAL 不重连、握手超时防卡死；命令门表情规范化（faceType 实体与 emoji 剥离） |
| `qq/gateway-drop.ts` | 网关断线演练执行器 | 主动断开指定角色网关连接一次，供 `openqq gateway-drop` 演练与巡检观测 |
| `qq/api.ts` | 手写 REST 与 Token 封装 | Token singleflight + 后台刷新；401 清缓存重试一次；密钥脱敏日志；429 退避；`QQ_SANDBOX` 沙箱域；出站请求命中僵尸围栏守卫即停发 |
| `qq/sender.ts` | 发送管线 | Markdown 渲染与围栏归一、长文切分、被动窗口（msgId 引用）与主动消息配额协调；纯文本兜底经 `stripInteractionTags` 剥离交互标签 |
| `qq/media.ts` | 入站附件下载与分类注入 | 下载超时、大小上限与白名单域名；语音用 QQ 内置 ASR 转写直通；≤2MB 图片转 data URL；通用 file 按文本/PDF/Office 分流，≤2MB 的文本/PDF/Office 提取文本转 `data:` URL 内嵌（与图片同通道，桌面端同步回显），超限以 `file://` 注入，legacy OLE Office 明确拒识；即时下载防入队后签名 URL 过期 |
| `qq/transport.ts` | 传输层接缝接口与默认选择 | 业务只依赖 `QQTransport`；`QQ_TRANSPORT` 未设或 `sdk-full` 时 REST 与网关都走官方 SDK，`sdk` 只换 REST，其余取值回退手写实现 |
| `qq/sdk-transport.ts` | 官方 SDK 传输适配 | REST 走官方 SDK（TokenManager 统一管 token，保留 2xx 空响应体撤回成功语义、429 退避、围栏咽喉）；网关经 SDK 连接与心跳、入站装配沿用本项目 |
| `qq/sdk-gateway.ts` | 官方 SDK Gateway 适配 | SDK WS 连接、心跳、重连、RESUME 的事件接入与状态快照、互动回应、围栏接入 |
| `qq/gateway-policy.ts` | 入站受理与互动策略纯函数 | 同 msgId 活跃期防重、空消息/纯表情处置、互动先分发后回应（两种传输实现共用） |
| `qq/ack-retry.ts` | 互动回应重试策略 | 互动 ack 鉴权类失败的可重试判定与次数上限（纯函数） |
| `qq/rate-limit.ts` | 429 退避口径 | 解析 Retry-After 与退避时长（纯函数） |
| `qq/sent-receipts.ts` | 发送回执监听 | 把每条成功发出的消息回执（id、可选 refIdx）通知已发消息索引与镜像锚点登记处 |
| `qq/types.ts` | 协议类型 | `MessageContext`、附件、互动事件、网关事件等类型与引用字段归一 |
| `core/qq-instructions.ts` | 系统级通道指令注入 | 经 `session.instructions.entry`（key=qq）向会话注入 QQ 渲染与发文件规则（`<context key=qq>` 不污染用户历史）；状态落 `qq-system-instructions.json` |
| `core/markdown.ts` | Markdown 围栏与排版归一 | 补齐未闭合围栏、空围栏修正，保证被动/主动通道稳定渲染 |
| `core/stt.ts` | 语音转写兜底链 | 在 QQ 无内置转写文本时的外部 STT 接口调用与备用端点降级（`QQ_STT_*` 配置） |
| `core/office-text.ts` | Office 文本提取 | 零第三方依赖只读解析 OOXML zip/XML（docx/xlsx/pptx 及宏变体）；OLE 老格式识别后拒识 |
| `core/gateway-state.ts` | 网关会话快照持久化 | 读写角色目录下 `gateway-state.json`（`session_id`、`seq`、`savedAt`），重启优先 RESUME 并校验新鲜度上限 |
| `core/gateway-unhandled.ts` | 未处理分发事件观测 | 对手写网关 `default` 分支未识别的分发事件输出节流形状日志（事件类型、嵌套 ≤2 层字段名、msgId 尾 6 位，不记字段值），区分「平台未下发」与「我方丢弃」 |

### 3.2 OpenCode 对接层（`src/opencode/`）

| 模块路径 | 职责 | 关键机制 |
|---|---|---|
| `opencode/client.ts` | V2 REST 客户端与前台回合运行器 | 原生 fetch 直连（Basic Auth：`OPENCODE_PASSWORD` 存在时注入；错误响应体截 200 字入日志、不记录鉴权头）；`session.messages` 是全仓唯一的 `/message` HTTP 方法定义（limit 缺省 200、夹紧 ≤200）；`promptAndWait` 用 `delivery:"steer"` 下发（声明前台在场 → 引擎审批门闭合），≈1s 轮询经统一窗口出口取消息并按 `turnStateOf` 聚合直到本回合 `idle`，识别 `SupersededError`；`turnTimeoutMinutes` 由 `OPENCODE_TURN_TIMEOUT_MINUTES`（默认 30）控制，超时抛「响应超时」由 bridge 转后台等待；会话加载携带自身 `location.directory`；权限/表单/revert/compact/generate/interrupt 端点封装。消息纯函数只在此做兼容再导出，实现在 `core/message-order.ts` |
| `opencode/message-fetch.ts` | 会话消息分页/窗口抓取唯一 IO 出口 | 只依赖最小接口 `session.messages`：`fetchSessionPage`（单页、limit 夹紧 ≤200）、`fetchSessionWindow`（窗口读取 + 锚点 user 被挤出窗口时经 `cursor.next` 向更旧补抓最多 5 页）、`fetchSessionHistory`（多页向更旧拉取最多 10 页、按 id 去重、游标回显保护）。业务层读取会话消息一律经这三个出口 |
| `opencode/eventstream.ts` | 全局 SSE 事件流客户端 | 单连接 `/api/event`、按 `data.sessionID` 分流到多订阅者；`permission.asked` 即时送达；坏帧忽略、指数退避重连、20 万字节缓冲上限、静默超时重连 |
| `opencode/sessions.ts` | 用户↔会话映射与模型/Agent 设置 | 持久化角色目录下 `sessions.json`；创建与 `/new` 目录解析继承；`/new` 继承模型/Agent（含变体），`/sessions` 切换后回读服务端当前模型与推理强度；`getModel` 回写缓存 |
| `opencode/history.ts` | 历史读取与回复提取 | 会话消息拉取、助手正文提取与 `redactSecrets` 脱敏，供 `/history` 与对账使用 |
| `opencode/mirror.ts` | 镜像摘要拼装与投影辅助 | 桌面/后台回合摘要文本生成、结构化过滤（跳过工具段、取最终答复） |

### 3.3 桥接层（`src/bridge.ts`、`src/commands.ts`、`src/config.ts`）

一条 QQ 消息的主链路：

```
gateway 事件 → 表情规范化/命令识别 → inbound-dedupe（重放闸 + K1/K2 台账认领）
  → 命令分流（commands.ts，命令先于忙碌队列）/ 待选择序号截获 / 审批文字裁决截获
  → 摘要锚点门（仅引用摘要时，先于忙时选择/steer/入队）→ 忙时分支（held 弹卡 / steer / 入队）
  → 空闲时：落 promptId 锚定 → promptAndWait 轮询聚合（turnStateOf）→ 前台直答与销账
  → 超时/前台异常时：转后台等待（bgWait）/ 重启对账补投或重派
```

| 功能域 | 机制 | 相关模块路径 |
|---|---|---|
| 调度与选择卡 | 每 lane 串行；`pendingSelections` 存 `/sessions`、`/models` 序号选择（60s TTL，新命令到达作废，选择模型列表时 `/models` 本身不清）；首条消息问候；队列完成回执开关制 | `core/message-queue.ts`、`core/busy-choice.ts` |
| 回合边界 | prompt 受理返回 `promptId` 为主锚；`turnStateOf` 以锚点 user 行为起点、下一 user 行为终点（消息列表只追加，下一 user 出现后当前边界永久封闭，不会再有 idle 落入其中），判 `hasIdle`、`text`（首选无 tool 段纯文本；窗口已落 `idle` 且纯文本为空时回退最后一条 `idle` 之前带非空 text 的 assistant，未落 idle 不回退、不跨 `idle` 捞后续 synthetic 段前导语）、`textCompleted`、`superseded` 与 `outcome`/`errorMessage`/`errorStatus`/`errorType`（取窗口最后一条 `idle` 的 `outcome`/`error`：`succeeded` 不附错误、`interrupted` 不附错误；`idle` 缺 error 且非中止时向前找最近 assistant error，不越过无错正文 assistant 或更早 idle）；无自身 idle 且未满足接替终稿（末条 `time.completed` 纯文本且 `allowNextTurnDone=true`）即判 `superseded`；非 bot 自 steer 的封闭窗口由 bridge `isUnbrokenMergeContinuation`（本 prompt `inbox.enqueued` `durable.seq` 之后无第二次 `session.execution.started`、无 `shutdown` 中断且 `durable.seq` 无跳号 gap）核实「同一执行续跑」时，`promptAndWait` 与 `bgWait` 转 `mergedTurnStateOf` 跟随整段合并执行的首个 `idle`（正文同规则回退，结局取该 `idle` 的 `outcome`/`error`）直答合并终稿并登记 `mirror.markQqPrompt` 防摘要双发（证据不完整即回落原 `SupersededError`，不死等） | `core/message-order.ts`、`core/turn-outcome.ts`、`opencode/client.ts`、`bridge.ts` |
| 后台等待 | 过程通知三车道统一（QQ 前台 / QQ 后台 / 外部 / steer 并入同源，见 §3.4「统一过程通知」）；前台超时后转 `bgWait` 继续等结果：SSE `session.execution.succeeded` + 1min 轮询兜底，24h 上限；通知按 `classifyBgTurn` 自上而下短路（done / wait_user / dead / long_tool / active）：`perm`、`formBridge`、`question` 挂起判 `wait_user` 由既有审批卡与表单卡负责提醒，后台监督让贤且不判死（工具名由 `toolNameOfPart` 兼容 `part.tool`/`part.name` 真实解析，`runningTools` 为真实工具名，`question` 可正常命中）；超 `QQ_BG_STREAM_DEAD_MS` 或锚定首段 `none` 超阈自动判死续作；常规过程通知按 owner 裁定的原版双轨运行（间隔常量由 `test/bg-dual-track-cases.ts` 防漂移锁定，非 owner 裁定不改值）：**15 分钟进度心跳**（`BG_HEARTBEAT_MS` = 15 分钟，无次数上限）与 **30 分钟零进展停滞提示**（`STALL_FIRST_NUDGE_MS` = 30 分钟、`STALL_NUDGE_INTERVAL_MS` = 30 分钟、`STALL_NUDGE_MAX` = 3 次，零进展段内首报与后续间隔均按段起点 `stallBaseAt` 计，段内有进展即清零重算）；判定由纯函数 `decideRoutineNotice` 统一给出：**有 running 工具时永不触发停滞提示**，`quiet` 或 `routineNoticeSuppressed` 命中时不发过程提示，`done`/`wait_user`/`dead` 分支各自处理不发双轨消息；节拍状态取自 `core/progress-notice.ts` 的**每回合一钟**（`ProgressNoticeClock`，归属会话而非车道、每会话恒同一对象原地更新、不随车道切换重建）：`turnKey` 区分「同回合换车道」与「新回合」——同 `turnKey`（前台↔后台同 promptId）走 `reanchorProgressClock` 沿用零进展段与工具计数，新 `turnKey`（连续新回合、续作新 promptId）走 `beginProgressTurn` 重置精确起点与回合内计数但保留 `lastNoticeAt`；`lastNoticeAt`（上一条用户真实收到的过程消息时刻）与 `lastAttemptAt`（上次尝试时刻）分离且均单调不减：发出时只在同步段内占位（`tryBeginProgressNotice` 检查 `inFlight`/距上次送达满 15 分钟/距上次尝试满 60 秒重试间隔），投递返回 true 后才推进 `lastNoticeAt` 与扣一次停滞额度、更新工具计数——保证**用户真实收到的任意两条过程消息间隔至少满 15 分钟**；失败按 `failStreak` 递进退避重试（第 1 次失败最快 60 秒重试，第 2 次失败 5 分钟，连续 3 次及以上 15 分钟，成功一次即清零，瞬时抖动快恢复而持久故障/配额耗尽不每分钟空耗网关三连请求）；钟带代次 `gen`（`beginProgressTurn` 自增），跨代次的迟到 `finish` 只释放 `inFlight`、不污染新回合的 `prevToolCalls`/`stallCount`/`stallBaseAt`（`lastNoticeAt` 取 `Math.max` 单调）；所有过程消息经 `deliverBgNotice` 传入 `DeliveryContentOptions.cancelled` 投递取消闸（`deliver`/`deliverCore` 在各通道尝试前及取 token 后、markdown 降级前复查），当 `/stop`、回合终态、代次或 `turnKey` 已变时放弃剩余投递且不贴「未送达」条——`/stop` 后不再收到迟到过程卡；「已转后台等待」交接提示本身也是过程消息、同样受距上次真实送达满 15 分钟门限制（未满或在飞过程消息投递中时不发交接泡、静默转后台，由在飞那条送达后落账计时），交接占位 `progressHandoffSessions` 贯穿交接投递到 `bgWait` 注册完成的整个窗口；重启对账重挂无前钟时节拍起点取挂起时刻（`lastNoticeAt` 初值=挂起时刻，绝不取过去回合起点，重启后不立刻补报或误报停滞）；等待用户（审批/表单/提问）结束的那一轮把零进展段起点与「无新进展」起算点同步重算，等用户的时长既不算无进展也不进文案；`tryBegin` 通过后下一行立即进 `try/finally`（之间零行代码）释放 `inFlight` 与引导占位 `guideInFlight`；简报统一调用 `planUnifiedProgressNotice` + `formatLongTaskProgressNotice` 输出全四字标签（`运行时间`/`当前事项`/`本项用时`（仅非停滞提示且有在跑工具时显示）/`本步结果`/`整体进度`），不含「已停滞/请 /stop」等字样与旧版长段口令说教，保留【查看进度】【静音提醒】按钮（四字对齐）；`notice-onboarding.json`（`core/notice-onboarding.ts` 按用户原子落盘）记录首次引导已展示，首报成功投递后落盘，后续简报与重启换班后均不再附引导行；结果回传、自动续作与权限审批通知不受夜间免打扰或静默模式屏蔽；`missingIdleDone` 完成兜底；`finalAnswerText` 与 `turnStateOf` 锚定分支共用正文选取；`done` 终态在 2 秒落库宽限后（宽限内保留 `bgWaits` 注册供 `/stop`/替换 `cancel` 到达本实例）按 `resolveTurnEndKind` 并叠加 SSE `failed`/`interrupted` 信号下限（窗口未显式 `outcome: succeeded` 且非明确正常完成时采纳信号；两次窗口拉取均失败无快照时销 `error` 并提示先 `/history` 核实）先 `inflight.settle` 原子结清、后 `cleanup()` 再投递（`cleanup` 以 `selfHandle` 身份比对只删自己的 `bgWaits` 项，不误删新实例；`finishing` 同步占位防并发重入，`probe` 与二次拉取 `await` 后均复查 `cancelled`；`failed` → `error` 销账 + `formatTurnFailureNotice` 救援/失败话术 + 可选中断前正文；`interrupted` → `cancelled` 销账 + 中止交代；`ok` 有正文 → `answered` +「后台任务完成，结果如下」，零正文 → `answered` +「后台任务已结束（模型未返回文本正文…）」附工具计数；`settle` 返回 false 不投递）；SSE 触发订阅 `session.idle` 与 `session.execution.succeeded|failed|interrupted`，挂接末尾立即 `finish("done")` 做一次终态快查（未终结早退不影响简报节拍，重挂已终结失败回合秒级结清）；`cancel()` 不碰账不补投（账由 `/stop` 的 `abortOwnedTurns` 或 `/amend` 调用方按 `cancelled` 结清），`cancel({ rescueCompleted: true })` 由 `rescueCompletedOnReplace` **必达一次** `inflight.settle` 并以返回值仲裁（不看本地 `finished` 提前退出，杜绝孤儿在途账；仅 `turn.hasIdle` 且 `resolveTurnEndKind === "ok"` 有纯文本终稿时补投「上一回合已完成」，失败/中止按 `error`/`cancelled` 真实原因销账） | 通用长链进度简报唯一标准模板为 `formatLongTaskProgressNotice`（不绑定用例/WI/开发领域，全四字固定标签：`运行时间`、`当前事项`、`本项用时`（可选）、`本步结果`、`问题备注`（可选）、`整体进度`，全部自由文本参数传入、天然四字对齐不加填充空格；测试场景由调用方用 `formatCaseCountsText` 拼 `resultText`/`overallText` 参数，测试用例场景兼容函数 `formatWorkItemProgressNotice` 继续保留导出）；`core/progress-notice.ts`、`core/bg-notify.ts`、`core/notify-card.ts`、`core/notify-prefs.ts`、`bridge.ts` |
| 逻辑原始任务（Root Task） | 一个用户交办的原始任务跨前台/后台/外部/steer/`synthetic` 全程共用同一计时起点 `originAt`（synthetic 必然属于一个任务）。创建与归属：QQ 实质任务指令经 `handleMessage` 派发且无未结 Root 时预建（`originTrackId` 记录发起台账键，`originMsgId` 只准该条消息的 `onAccepted` 回填；引擎未受理抛错时 `discardRoot` 撤回且不入 closed 历史）；纯进度询问（`isProgressQueryText` 或严格单句整句白名单 `isRootStatusQuery`：多子句或带「继续/发报告/停/重试」后缀一律判非查询，绝不只读吞指令）不创建、不重置起点且缝隙期只读秒回。外部/桌面与 steer 并入任务在无未结 Root 时经 `findTurnOriginUser`（取最后 `idle` 后第一条实质 `user`，跳过同执行内后插 steer 与进度询问；`originAt` 取该 `user` 的 `time.created`，绝不取 synthetic/steer 时刻）收养；已关闭/取消 Root 的同 `originMsgId`、取消窗口内或 `lastClosed.closedAt` 之前的旧 `user` 一律不得用于复活或错配新起点；账本 `ownerOfJob` 只查归属不新建 Root。相位与配对（`evaluateRootTaskWindow` + `assessRootPhase`）：按服务端插入因果序（不按 `time.created` 重排，抗毫秒偏斜与同毫秒降序 tie）在 `chain`（`originMsgId` 或 `time.created >= originAt` 起切，无匹配时 `hasChain=false` 保持未结不判 done/blocked）内回放后台状态机：shell/子代理/`execute`（Code Mode）/`generate_image`/`generate_video` 启动置 running、`<background-result>`（按 kind 归一及 jobID/shellID/childID/tag id 候选清键）删除、`cancel` 工具四种非在跑返回模板删除（覆盖「取消不发通知」与同子代理 sessionID 多轮续派），无跨窗口自维持缓存僵尸；账本记着在跑但启动滑出本窗口且全窗口未见完成/取消的 job 记入 `offWindowUnconfirmed`（不冒充可见在跑、也不冒进 `done`），在非 `deferDone` 且无模型轮结算点每 60s 限频深窗状态机核验（最多 8 页），深窗仍不可考持续超 30m 才释放兜底；`turnActive` 要求链内最后触发边界在 `bi>=0` 的最后 `idle` 之后且无末段硬失败（`finish=error`/末条带 `error`），`idleAfterTrigger` 同样要求 `bi>=0` 且 `lastIdleAt>=originAt`；相位优先级 `active`（缝隙无人接管、无在跑工具（`runningToolCount===0`）且超 30m 零活动经 `unattendedGap` 转 `blocked`（有 running 工具的静默长工具绝不误判））→ `blocked`（失败/中止，含限额 `provider.quota`）→ `waiting_job`（有在跑后台 job、引擎 `inboxList` 有待投递项或接续宽限内）→ `done`。计时与节拍：Root 未结时三车道 `turnKey` 统一 `rootId`、`turnStartAt` 取 `originAt`（跨 synthetic 与车道切换走 `reanchor`，外部/steer 中途并入只归并标识与更早起点不清零 `stallBaseAt`；`finishProgressNotice` 对已送达 `sent=true` 消息即便随后 `aborted` 也推进 `lastNoticeAt` 守住 15 分钟间隔）；原简报卡片字段不改写，末尾追加「原始任务累计」行。推送分工（零双发、防投递期抢跑）：`rootSettlingSessions` 覆盖前台/`bgWaits`/steer 终结与结果投递全程并纳入 `rootGapLaneFree`；车道拉窗后共享 `rootFetchAt`（监控不重复拉窗），统一车道 quiet/免打扰抑制下移到 `decideRoutineNotice` 发出层（照常 60s 采样、外部 TTL 续期与 Root 刷新，只不发例行卡，与 `bg` 车道同构），审批等待等未拉窗时由 `rootTaskMonitorTick` 兜底收养（建账与推送偏好解耦）；`/stop` 与 `abortMarks` 用户中止按 `cancelled` 结清；`done` 候选未立即结清的过渡期（车道 `deferDone` 结算期与缝隙 `fromGap` 10s 二次确认首拍）写入独立未结相位 `settling`（`rootPhaseLabel` 为「收尾确认中（结果已产出，待确认结清）」，不再伪装成 `waiting_job`；持久化与 `/status` 保留未结累计计时）；`rootTaskMonitorTick` 仅在 `rootGapLaneFree` 且 `isBoundSession`（先于拉窗）的真缝隙期工作：仅 `waiting_job` 与未超时 `active` 按 15 分钟节拍发简报（`settling` 白名单与 `rootDoneCandidate.has(sid)` 双重拦截，绝不发「仍在执行」过程简报）（等后台永不报停滞、服从静默），`blocked` 立即发受阻告警（30 分钟固定去抖按受阻原因签名 `lastBlockReason` 区分：新出现的不同受阻原因立即告警不被旧去抖遮蔽，相同原因不随短暂相位翻动清零、投递前占位、失败 60 秒重试、展示字段经 `redactSecrets`），`done` 经连续两拍（≥10s 且尾部消息与 `lastIdleAt` 不变）复核且 `inboxList` 为空后结清（空窗一律跳过评估），未 `deferDone` 结清前查 `inboxList` 防引擎待投递触发被提前结清；前台/`bgWaits`/steer 回合末经 `settleRootAfterTurnEnd` 同步结算（失败/中止已由车道自行提示时只标 `blocked` 并记 `lastBlockNoticeAt` 不重复告警；新实质指令前先做新鲜度结算防已 done 旧 Root 起点带入新任务）。账本原子落盘 `root-tasks.json`（仅在相位/job/活跃事实变化时写盘，重启恢复 `originAt`）；`/status`、`/progress` 与 `deliverLiveSessionSnapshot` 附 Root 行（完成后 2 小时内显示上一任务总用时） | `core/root-task.ts`、`core/progress-notice.ts`、`core/busy-choice.ts`、`bridge.ts` |
| 后台通知卡与偏好 | 按钮数据 `t:"notify"`（与审批 `approval`、忙时 `busy` 判别隔离），单行【查看进度】【静音提醒】，按钮 id ASCII、限点一次、组 `notify`（`QQ_BUTTON_GROUP=0` 关闭）；点击者须等于卡片归属用户且卡 id 单用一次，先验本人再消费，非本人或失效卡拒识并给限频提示；业务同步落盘在互动 ACK 之前完成（复用 `gateway-policy`）；按钮只做只读查进度与偏好写入（中止与续作留给 `/stop` 与文字指令），键盘被拒时经 `delivery` 自动降级纯文本且正文自带 `/progress` 与 `/notify` 口令；用户偏好落盘角色目录 `notify-prefs.json`（原子写，重启保留） | `core/notify-card.ts`、`core/notify-prefs.ts`、`core/notice-onboarding.ts`、`core/delivery.ts` |
| 流活性监督与续作 | 锚定 assistant 最后活动超过 `QQ_BG_STREAM_DEAD_MS`（默认 15min，running 工具在 `QQ_BG_TOOL_GRACE_MS` 默认 60min 豁免窗内保活）判死回合；判死先 abort（记录 `abortConfirmed`）再自动续作（上限 `QQ_BG_RESUME_MAX` 默认 3，落盘 `resumeCount` 重启不洗白），超限 `expired` 结清并放行队列；死在工具内续作附只读核查提示；`resumeDead` 以 `resuming` 防构造期重入，在每个网络 `await` 后复查 `cancelled`/`finished`（`/stop` 取消后绝不 POST 幽灵续作 prompt）；续作 `promptAndWait` 抛 `TurnFailedError`/`TurnInterruptedError`（已受理新回合自身终结）时不发「续作重派失败/监督继续」，统一交本 `bgWait` `finish` 按真实结局唯一销账回传；仅未受理重派异常保留「续作重派失败」提示（过 `redactSecrets`） | `core/error-rescue.ts` |
| 引用上下文 | 引用解析 LRU 缓存（QQ 103 内嵌被引正文优先，本地缓存兜底）+ 出站回复登记；用户引用机器人自己消息时附 `[message_id: …]` 供撤回工具用 | `core/context-buffer.ts`、`core/quote-context.ts` |
| 错误救援 | `error`/`formatToolAction` 动作摘要只采纳前 2 条有效行内的中文说明注释作标题，英文代码注释与多行内嵌代码块一律按真实脚本/命令提炼短动作；provider 错误分类按「明确状态码/强特征 > 限额频率 > 弱余额词 > 弱 key 词」排序：`402`/`insufficient balance` → `billing`，`401`/`unauthorized`/`invalid key` → `auth`（防 401 文案含 `rate limit` 被误判限额），`429`/`rate limit`/`usage limit`/`insufficient_quota` → `quota`（429 含 `balance`/`api key` 仍归 `quota`），`quota exceeded` 等弱余额词沿用 `billing`+ 恢复路径话术（`/models` 切换、`Use balance` 按量计费或等窗口重置、桌面更新 key）；前台 `promptAndWait` 抛 `TurnFailedError`/`TurnInterruptedError`（穿透轮询容错 catch）由 bridge 按 `error`/`cancelled` 结清并发对应话术（`abortMarks` 命中的用户主动中止静默），后台 `bgWait`、steer 失败通知与僵尸收割（reaper）共用同一结局文案，重启对账 `classifyInflight` 遇失败/中止 `idle` 判 `running` 重挂监督而非误报「已有答案」或重派 | `core/error-rescue.ts`、`core/turn-outcome.ts` |
| 审批 | 见 §3.6；SSE `permission.asked` + 会话级轮询兜底共用同一延迟闸 | `core/permission.ts` |
| 表单/提问 | 见 §3.6；`question` 工具经引擎包装为 `metadata.kind="question"` 的 Form 由 `form-bridge` 承接（正文 `description` 为主问题、`title` 为 tab 短标签）；占位退化表单识别与一键忽略解卡；`custom` 自定义与 `when` 条件字段、`external` 链接表单支持 | `core/form-bridge.ts`、`core/form-journal.ts` |
| 观察/镜像 | 开关唯一入口为 `/status` 驾驶舱（`/status watch on\|off`、`/status mirror on\|off`）；`/watch`、`/mirror` 独立命令已退役（只留迁移提示）；里程碑观察 ≥2s 节流合并 | `core/mirror.ts` |
| 媒体出站 | 主通道 = 插件经 `tool.transform` 注册的一等**直调工具** `qq_send_file`（`options:{namespace:"qq", codemode:false}`，宿主有效 id = `namespace_name` 且必须 `codemode:false` 才进模型直调 `definitions` 而非 CodeMode 目录；引擎宿主进程执行）→ 写 `send-requests/` 文件请求 → bot 消费器经 `sendLocalFileAiOnce` 调 `sendLocalFile` 全量安全链（白名单、20MB 上限、拒识规则）发送并回执；降级通道 `QQ_SEND_FILE:` 由 `delivery.deliver` 统一兜底（见 §3.7），与工具队列共享 10 分钟跨通道去重账；`/send <路径>` 命令直接调 `sendLocalFile`（不受 AI 去重限制） | `core/send-requests.ts`、`core/send-media.ts`、`core/delivery.ts` |
| 撤回出站 | 插件注册的 `recall_message`（`qq.recall_message`）工具 → 写 `recall-requests/` 文件请求 → bot 校验所有权（仅限本 bot 发给该用户的消息、仅单聊、平台 2min 时限）与计划后撤回并回执；用户引用机器人消息时附其消息 id | `core/recall-requests.ts` |
| 服务健康 | SSE 断线退避重连 + `/status` 服务探活；`discovery` 自动发现端口漂移（`OPENCODE_BASE_URL` 未固定时自动纠正） | `core/discovery.ts` |
| 引擎命令路由 | `/compact` → `POST /session/:id/compact`；`/btw` → `POST /session/:id/generate`（不写入历史）；`/redo` → `DELETE /session/:id/revert`；`/goal`、`/review`、`/init`、`/automation` 先查 `GET /command` 注册表再 `POST /session/:id/command`（注册表外直接拒绝；镜像关闭时 `/review`、`/init`、`/automation` 拒发并返回先开镜像的指引，`/goal` 不受限） | `core/engine-command.ts`、`core/model-ref.ts` |
| 纯函数决策与状态册 | 回合修正纯函数（忙时模式 `resolveBusyMode`、amend prompt 构造与条目选择、最新 user 边界 `lastUserMessageId`、文本提取、goal 状态报文解析）；会话消息时间序归一纯函数 `chronologicalMessages`；自 steer 接管提示标记册；主动中止回合标记册；数据根与角色目录路径解析唯一出口 | `core/turn-correction.ts`、`core/message-order.ts`、`core/steer-notice.ts`、`core/abort-marks.ts`、`core/storage.ts` |

**命令面（`src/commands.ts` 权威清单，机器闸与 switch 双向比对）**：

<!-- CMD-OVERVIEW -->
- `/new` 创建新会话（继承模型与 Agent）
- `/stop` 停止当前任务：清队列与挂起审核/表单/序号选择并中止运行回合；对 QQ 独立在途回合同步做 `/undo` 暂存回滚（`/redo` 可恢复），桌面/外部/纯 steered 回合或空闲只停不撤
- `/status` 驾驶舱：服务器/会话/模型/Agent/观察/镜像/队列台账摘要/巡检/日志；开关入口 `/status watch on|off`、`/status mirror on|off`
- `/sessions` 列出历史会话（带目录），回复序号或 `序号` 切换
- `/help` 查看帮助
- `/models` 列出可用模型与推理强度变体，或按 `<provider/model[#强度]>`、`<序号>`、`<序号>#<强度>`、`<序号> <强度>` 切换；`default` 为模型默认强度（直接指定模型前对照实时模型列表做存在性校验）
- `/agents` 列出可用 Agent 或按名称/序号切换
- `/rename` 重命名当前会话
- `/history` 查看当前会话最近 N 轮历史（默认 3，最多 10）
- `/send` 把白名单目录内的本地文件/图片发到 QQ
- `/progress` 查询进度（工具调用/失败统计、忙闲状态，零模型调用）
- `/notify` 后台通知偏好（默认推送、默认无免打扰）：查看当前模式，或设置 quiet 手动静音（只发结果与审批）/ normal 标准定时心跳 / verbose 详细 / reset 恢复全局默认
- `/queue` 队列与台账派生视图；子命令 `all` / `clear` / `drop <编号>`；`/queue <文本>` 显式入队
- `/ledger` 台账快照；子命令 `orphan` / `rejected` / `inflight` / `settled` / `<尾号>` 详情 / `check` / `settle <尾号> confirm`
- `/goal` 引擎目标模式直通（设定/查状态/pause/resume/clear）
- `/compact` 压缩当前会话上下文（引擎专用端点）
- `/redo` 取消暂存回滚、恢复现场（`DELETE /revert`）
- `/btw` 侧问（`POST /generate`，结果不写入会话历史）
- `/undo` 撤销最后一条 user 消息边界并恢复文件（官方 stage 暂存语义，运行中先中止；发新消息提交，`/redo` 反悔）
- `/amend` 忙时插话：优先 steer 并入当前回合，被拒回落中止+回滚+合并原指令续跑
- `/review` 审查代码改动（引擎注册表命令，结果经摘要镜像推送）
- `/init` 引导生成项目 AGENTS.md（引擎注册表命令）
- `/automation` 创建/查看/管理自动化定时任务（引擎注册表命令）
<!-- /CMD-OVERVIEW -->

**已退役命令（仍受理，仅回迁移提示，机器闸校验）**：

<!-- RETIRED-OVERVIEW -->
- `/watch` 与 `/mirror`：已退役 → 改用 `/status watch on|off`、`/status mirror on|off`
- `/cancel`：已退役 → 改用 `/stop`（对齐官方端无 cancel slash、QQ 端命名 `/stop`）
<!-- /RETIRED-OVERVIEW -->

模型引用解析唯一出口是 `core/model-ref.ts`：引擎写入推理强度变体时不校验合法性，因此切换前必须对照模型目录 `variants`
归一与校验；绑定记录保存变体，`/new` 一并继承。命令门前置表情规范化（faceType 实体 + emoji 字符剥离）。

**会话消息域分层与统一出口（架构边界，机器闸强制）**：

- **纯逻辑唯一出口 `core/message-order.ts`**（零 IO、零网络、不反向依赖 `opencode` 类型）：集中定义时序归一（`chronologicalMessages` / `newestFirstMessages`）、
  锚点与切片（`locatePromptAnchorIndex` / `slicePromptWindow`）、回合触发边界（`isTriggerBoundary` / `lastTriggerBoundaryIndex`）、
  回合状态与文本（`TurnState` / `SupersededError` / `turnStateOf` / `collectReplyText` / `finalAnswerText` / `fallbackAnswerStolen` / `lastUserMessageId`）
  以及分页补抓纯判定（`needOlderMessagesPage`）。`client.ts` / `bridge.ts` / `turn-correction.ts` 只做原路径 re-export 保持导入与 `instanceof` 兼容，禁止重复实现。
- **IO 抓取唯一出口 `opencode/message-fetch.ts`**：除 `client.ts` 内的 `session.messages` 底层 HTTP 方法外，全仓业务代码不得直接调用 `session.messages(...)`，
  必须经 `fetchSessionPage` / `fetchSessionWindow` / `fetchSessionHistory` 读取（底层仍调 `client.session.messages`，因此测试注入 mock `session.messages` 的接缝保持不变）。
  `client.ts` 中 `/message` HTTP URL 只构造一次，`limit` 缺省即为 200、夹紧上限 200（即使底层被直接调用也不会回落到引擎默认 50）。
- **两种显式边界语义（按名区分，不混用）**：
  - 用户 prompt 轮次边界（`isPromptBoundary`：`type=user`）——用于 `turnStateOf` 回合状态、`/undo` 回滚边界、对账切轮（`classifyInflight` 经 `slicePromptWindow` 同切片）；
    `lastUserMessageId` 恒取时间最新 user，`fallbackAnswerStolen` 恒按最新 user 之前的历史 assistant 正文判归属。
  - 回合触发边界（`isTriggerBoundary` / `lastTriggerBoundaryIndex`：`user` 或 `synthetic`）——用于摘要三函数（`buildDigest` / `digestTurnKey` / `digestAnchorUserId`）；
    摘要 `synthetic`（后台任务结果、目标续跑）回合的身份守卫键就是该 `synthetic` 行 id，绝不退化成更早的 QQ user prompt id 触发 `qqPromptIds` 误拦截。
- 时间序规则：所有按先后切分边界的计算先经 `chronologicalMessages` 归一为时间升序（有 `time.created` 排序、无时按约定翻转/保持），不依赖输入数组升/降/乱序。
- 分页规则：引擎 `GET /session/:id/message` 缺省降序（最新在前）、默认页 50、`limit` 硬上限 200；游标 `cursor.next` 沿当前序向更旧翻页（跟游标不混传 `order`）。
  多页拼接与窗口补抓都在 `message-fetch.ts` 内按 `id` 去重并做游标回显保护；`fetchRecoveryMessages`（bridge 导出）为 `fetchSessionHistory` 的兼容薄包装。
- `/undo` 非运行路径经 `fetchSessionWindow` 取窗口并以 `lastUserMessageId` 取时间最新 user 边界，只调 `revertStage`（`files: true`）暂存、不 `commit`；运行中先遇 409 经 `undo-flow` 中止后暂存。
  `/history` 经 `fetchSessionWindow` 取窗口后由 `renderHistory` 按 `user` 切轮取末尾最近 N 轮（`renderHistory` 用户正文优先顶层 `text`、回落 `content` 文本块）。

### 3.4 消息管道与队列

**入站幂等与重放防线**：

| 防线 | 键 | 窗口与语义 | 模块路径 |
|---|---|---|---|
| 入站重放闸（`createReplayGuard`） | msgId | 防「已处理完毕后」的同 msgId 平台重放（RESUME 回补/重试）落在在途账空档：认领 → 处理 → 提交；处理失败释放认领允许再来；已提交默认保留 24h（`QQ_INBOUND_DEDUPE_HOURS` 可调，≤0 关闭）；未提交认领 10min 后视为认领方已死可重认 | `core/replay-guard.ts`、`core/throttled-store.ts` |
| K1 msgId 原子认领 | msgId | 在途台账 `claimDetailed` 跨进程文件锁临界区内认领；同 msgId 仍 `inflight` → `duplicate-msgid` 静默跳过 | `core/inbound-dedupe.ts`、`core/inflight-journal.ts` |
| K2 内容指纹 | 用户 + 归一化意图键的哈希（`stableIntentText` 仅剥高熵尾段：≥10 位纯字母数字且字母数字交替 ≥3 次的随机 nonce 尾，或 ≥13 位纯数字 epoch 时间戳，且剥离后前缀非空、token 不含汉字；普通型号 `nodejs22`、含连字符型号、6 至 8 位日期/订单号不剥，整条无空格中文含 `L3` 等编号不被清空） | 同指纹仍有 `inflight` 记录（含排队、待选择、steered 未结清）→ `duplicate-intent`，回一句「正在处理中」并忽略；结清即释放指纹，重发按新消息放行（不加结清后冷却窗） | `core/inbound-dedupe.ts`、`core/message-queue.ts` |

**忙时语义（缺省 `ask`）**：

`QQ_BUSY_DEFAULT` 取值 `ask` / `steer` / `queue`（大小写与首尾空白容忍，非法值按 `ask`）：

- `ask`（缺省）：文字消息在忙时先弹选择卡（`core/busy-choice.ts`），展示新消息预览与两个按钮「并入当前任务」「排队等回复」（外部回合与 QQ 回合均先问用户，不自动 steer 打断外部回合）。
  纯外部回合忙导致弹卡时，卡片首行明确写「当前会话有外部任务在执行（非你的上一条 QQ 消息）」并附当前在跑来源与已持续分钟数；QQ 自有回合弹卡文案保持原版。
  同 lane 后续忙时消息并入同一张卡；待选期间台账 `stage=held`（不判孤儿）；别人点的与已失效卡片点击忽略。
  没点到时当前回合或外部回合结束即按排队放行、卡片随之失效；`/stop`、`/queue clear` 连同待选一并清掉。
- `steer`：文字消息自动尝试 `steer` 并入在途回合，被引擎拒绝时回落排队。
- `queue`：文字消息直接入 FIFO 排队，不弹卡也不自动 steer。
- 附件消息在三种模式下都不弹卡也不 steer，直接走排队前预下载附件再入队。

**「忙」的判定不分回合来源**：`laneBusy` 对 QQ 自有回合（`busyUsers`）、外部回合（引擎命令/桌面端/后台通知，`external-turns` 登记）与未结 steer lane 一致判忙；`/status` 摘要行（`formatStatusLine`）在 `externalTurns` 有当前会话记录时把外部在跑数计入「在途/执行中」显示并标注「（含外部 N）」、另附一行「外部任务：N 个非 QQ 派发回合在跑（已持续约 X 分钟…）」，**保证 `laneBusy` 为 true 时 `/status` 绝不显示在途与执行中全为 0**（杜绝「显示在途 0 却弹选择卡」的自相矛盾）。`external-turns` 区分 `since`（首次登记时刻，用于已持续时长与心跳计时）与 `lastActiveAt`（最近活跃时刻，TTL 过期判定唯一基准，`activeAtOf` 供内存 `list()` 与跨进程 `readExternalTurns` 共用）：外部回合任何后续非结束活跃事件均滚动刷新 `lastActiveAt` 并按 10 秒节流原子落盘（新增/清除立即落盘），防长外部回合超 30 分钟 TTL 被提前误判空闲。忙时若收到纯进度/结果询问（`isProgressQueryText` 短句白名单匹配且动作/写入词强排除，最多 24 字去标点）：**不弹选择卡、不入队、不 steer 打断**，立即调用只读 `deliverLiveSessionSnapshot(..., { terse: true })`（全量查询零模型调用、标明当前在跑为外部任务及持续分钟、无尾部口令说教）回当前进度，认领账按 `answered` 结清。**统一过程通知（三车道同源）**：QQ 前台、QQ 后台（`bgWait` 自驱）、外部回合、steer 并入回合共用同一策略函数 `decideRoutineNotice` 与同一份每回合一钟（`core/progress-notice.ts`，每会话恒同一对象原地更新；`turnKey` 相同才 `reanchor` 沿用计数，不同则 `beginProgressTurn` 重置起点与计数且保留 `lastNoticeAt`）。每会话每轮严格只取一个属主车道目标（`bySid` 按会话去重，优先级：后台 > 前台 > 并入 > 外部；前台目标取自精确句柄表 `activeFgBySession`（前台 `onAccepted` 注册、`finally` 按 `trackId` 身份摘除，与 `busyUsers` 及队列 lane 桶零耦合，杜绝双键污染），杜绝同一回合双发与多目标换钟风暴。前台/外部/并入由独立固定 12 秒定时器 `progressNoticeTick` 驱动（**不依附权限/表单轮询开关** `QQ_INTERACTION_WATCH_SECONDS`，其设 `0` 只关交互监听，不关过程通知；测试回调返回 Promise 可直接 await）：空闲常态（`activeFgBySession`、steerWatches、外部登记全空）零台账磁盘 IO；拉窗口只按每 60 秒 `sampleDue` 门（不随失败后 `noticeDue` 退化为 12s 高频拉窗），拉窗前先做推送门 `isBoundSession` 预检（用户切走绑定期间零拉窗零发送尝试，切回自动恢复）；首样只建立指纹基线不计「有进展」，此后指纹变化才算进展清零；过程卡 `ctx.msgId` 前台/并入传本条回合自身消息 id、外部传空串（骑窗仍由 `delivery` 内部 `selectRideMsgId` 决定），绝不借用 `lastCtx` 里无关旧 `msgId` 发被动回复扣其额度；窗口统一从 `scope` 计算（`progressScopeFor`：前台为锚定 prompt 窗口、并入为最后一条 steer user 到下一 user 的封口窗口、外部为最后一个触发边界之后的窗口），工具在跑判定用 `runningToolDetailsIn(scope)`，不使用越界扫描且会被历史 idle 短路的 `streamLivenessDetail`。等待用户（审批/表单/question，按会话匹配）时不发、状态收进钟 `setProgressWaiting`；`quiet` 或免打扰命中不发；已终结不再发（窗口含 idle，或非并入的前台窗口已被后续 user 封闭 superseded）。统一车道新建钟的节拍起点一律取**建钟当前时刻**（运行时间展示另取 `turnStartAt` 真实起点），避免旧起点/迟挂载场景建钟即补发或误报 30 分钟无进展；发送前网络 await 后同时复查车道有效与 `progressClocks.get(sid) === clock`（Map 内仍是本钟对象，防游离对象写入），随后 `tryBeginProgressNotice` 同步段内原子占位，下一行立即进 `try/finally` 释放 `inFlight` 与引导占位；跨会话 `Promise.all` 并发不队头阻塞。文案按车道取标题与完成去向（`PROGRESS_LANE_TEXT`：任务进度·完成后直接回复结果 / 后台任务进度·完成后自动回传结果 / 外部任务进度·结束后经摘要镜像回传 / 并入任务进度·合并回合结束后统一回传），停滞提示三道同规则（外部回合受 30 分钟在途登记 TTL 约束）。外部回合结果仍由摘要镜像回传，不重复打扰；`/amend` 回落链入队桶统一用 `laneOf(userId, session.sessionId)`（与 `drainQueue` 出队桶一致）并同时清 `activeLane` 与会话 lane 忙锁，避免 null-lane 时补充消息落入 `"u|"` 桶永久取不到。

**steer 生命周期契约（`steer-tracker` + bridge 跟踪器）**：

- 官方 `delivery:"steer"` 的语义是「在下一次模型调用前投递进正在跑的回合」，HTTP 返回只表示消息已排队入 inbox，
  投递给 agent 后才移入 `message.list`。**因此 steer 成功不等于回合结束**。
- `steerIntoSession` 受理成功后不 `settle`：调用 `markSteered` 原地保持 `state=inflight`，记 `steeredAt`、`stage=running`，
  回填 `sessionId` 并以本次 steer 自身 `promptId` 覆盖锚点；指纹保持 K2 在途覆盖；lane 由 `steeredLanes`（派生自台账未结 `steeredAt` 条目）保持算忙。
  凡引擎已受理的 steer 必有跟踪：若 `markSteered` 因并发 `/stop` 等已把原账结清而返回 false，立即补建以 `promptId` 为键的跟踪账并挂跟踪器，不制造无人回传的孤儿 steer。
- 会话级 steer 跟踪器由 SSE（`session.idle` / `session.execution.succeeded|failed|interrupted`）触发并叠加周期轮询
  （`QQ_STEER_POLL_MS` 默认 3s）：只有本批全部 steer 的 user 行都出现在消息列表、且最后一条并入 user 行之后、下一条 user 行之前的封口窗口内出现 `idle` 标记
  才算完成（无 `idle` 行引擎由消费后即复位的 SSE 结束信号兜底，且答案只取 completed 纯文本，绝不跨下一 user 偷后续回合正文）。完成后按 `outcome` 结清（`succeeded` → `answered`；`interrupted` → `cancelled`；
  `failed` → 有正文答 `answered`、无正文 `error`），只对 `inflight.settle` 返回 true 的条目按用户合并回传一次正文（`answer` 只取无工具段纯文本终稿不掺工具前导语，`failed` 无纯文本才销 `error`；`error` 失败文案带错误摘要与限额/鉴权救援话术），并通知镜像按 QQ 回合同口径去重摘要、放行队列。
- steer 并入在途（`steerSessionActive`：`steerWatches` 未结或台账有未销 `steeredAt`）时，前台 `promptAndWait` 与后台 `bgWait` 传
  `allowNextTurnDone=false` 禁用 `nextTurnStarted`：被并入 user 行切开但未产生自身 `idle` 的前台回合按 `superseded` 退出，
  静默结清旧账（不补投旧窗口切片文本、不发外部接管提示），合并终稿由 `steerCompletion` 唯一回传；lane 忙仍由 `steeredAt` 保持至真完成。
  `SupersededError` 分支的自 steer 归属判据为「`steerSessionActive` 在途或切开本窗口的下一 user id 命中 `SteerMarks` 的 steer promptId 身份册」（替代 10min TTL 粗标记猜测，残留 TTL 标记不吞后续真外部接管）；
  自 steer 早退且 `steerSessionActive` 仍在途时 `finally` 跳过 `releaseHeldAsQueued`，其他未点按钮的待选留给 steer 跟踪完成时统一放行；
  非自 steer 的外部接管抢救补投只认边界内确有自身 `idle` 的完成回合，不冒称半路纯文本进展为已完成。
- **steer 单一回传与镜像互斥**：所有 steer 入口（忙时选择卡并入、`QQ_BUSY_DEFAULT=steer` 自动并入、`/amend`）统一经 `steerIntoSession` 挂跟踪器与 `steeredAt` 账
  （`/amend` 以 steer 自身 `promptId` 建跟踪账；steer 被拒时仍回落原 abort+revert 链）；受理成功即刻调用 `mirror.markQqPrompt` + `mirror.beginTurn`。
  镜像持有 `steerActiveOf`（= `steerSessionActive`）：steer 在途时镜像不解锁 `qqTurnActive`、不登记外部回合、不投摘要；`steerCompletion` 完成时给本批全部 steered `promptId` 补身份标记——
  合并回合对用户只由 steer 跟踪回传一次终稿，不再出现「一条桌面问答摘要 + 一条合并回复」双发。
- 跟踪器生命周期与引擎 inbox 一致性：每次 `checkSteerWatch` 拉取后重验 `steerWatches.get(sid)` 实例未变并按活账过滤（`/stop` 同步 `teardownSteerWatch`，在飞旧轮询不补投）；
  引擎 `interrupt` 不清 `session_inbox`，故 `/stop`、`/undo` 与 `/amend` 回落链在 `abort` 前先经 `inboxList` 核对并用 `inboxCancel`（`DELETE /session/{id}/inbox/{inboxID}`）取消本 bot 仍滞留的未投递 steer；
  明确 `promptId` 未落消息列表时，**仍在 inbox 或 inbox 查询未知均不按未投递 `expired`**（inbox 项后续还会执行，重发即双执行）；仅当消息表与 `inboxItemIds` 双侧确认均无且过 10s 宽限才判 `expired` 并提示。跟踪上限 24h。
- bot 重启后内存跟踪器不存在，落盘的 `steeredAt` 条目由启动对账 `recoverInflightRounds` 的 **steer 专管分支**接管（不走普通 `classifyInflight`/`bgWait`）：
  仍在引擎 inbox / 已在消息表 / inbox 状态未知的一律重挂 `trackSteeredEntry` 并登记镜像 QQ 身份（由跟踪器到真完成统一回传一次）；
  消息表与 inbox 双侧确认均无（引擎 inbox 删除仅 deliver 同事务或显式 cancel 两途，故双侧无 = 被取消/撤销而非链路丢失）按 `cancelled` 结清并告知「未自动重发，需要请重发」，绝不自动重派造成双执行。

**显式入队与 `/amend`**：

- `/queue <文本>`：不弹选择卡，直接对当前绑定会话 FIFO `push` 并触发 `drainQueue`；空闲立即执行，忙时排队等前序完成。
  条目 `msgId` 为空，不经 K1/K2 认领。
- `/amend <补充>`：优先向绑定会话发 `delivery:"steer"`（前缀 `【补充指令】`）；若 steer 被拒（旧引擎/竞态），回落链为：
  选本会话最新一条有 `promptId` 的在途账 → 杀 bgWait → `interrupt` → 结清 `cancelled` → 尝试 `revertStage`+`revertCommit` 清残骸
  （失败回落读历史续跑）→ 把「原 prompt + 补充」合成消息入队并释放 lane drain。
- 撤销回滚流统一由 `core/undo-flow.ts` 编排：`revertStage` 遇 409（会话忙）时先调 `abortOwnedTurns` 再退避重试，结果区分 `ok`/`stillBusy`/失败。

**队列（`core/message-queue.ts`）**：每 lane 一条 FIFO，上限 20（`QUEUE_MAX`）。**入队即锚定 sessionId 快照，drain 按锚定会话派发**——
排队期间绑定切走仍回原锚定会话执行；无绑定消息落 null lane，派发时经 `getOrCreate` 解析落会话。

| 概念 | 语义 | 复用规则 |
|---|---|---|
| 票号 `#N` | 该用户入队序号，只增不减 | 永不复用（drop/日志/台账关联） |
| 位置 `第M位` | 当前实际排队次序 | 出队/删除后前移 |

忙时入队回执：`已排队 #N（第 M 位[，前面还有 X 条]），当前任务结束后自动执行。` 附 `/queue`、`/stop`、`/amend` 口令提示行；显式 `/queue <文本>` 回执：空闲时 `📥 已入队 #N，当前空闲，立即执行`，忙时 `📥 已排队 #N（第 M 位），当前任务结束后自动执行`；队列满拒绝回执固定文案并指向 `/queue clear`。

**通用文件请求队列（`core/request-queue.ts`，网关断线请求适配在 `core/gateway-drop-requests.ts`）**：发文件、撤回消息、网关断线演练共用同一文件协议——
写 `<id>.json` → 原子认领改名 `.processing` → 解析（坏请求隔离 `.bad.json` 并立即回失败回执）→ 处理（异常也回执）→
结果 `<id>.result.json`（先 `.tmp` 后改名）→ 归档 `.done`；启动时 `.processing` 归队、超期回执归档。业务方只提供解析与处理函数。

**定时提醒（`core/cron-reminders.ts`）**：正文内嵌 `QQBOT_PAYLOAD` 标记的单次提醒（`{"type":"cron_reminder","at":"in 30m","text":"…"}`），
标记在投递前剥离；在册提醒落 `cron-reminders.json` 重启重新上弦：未到点恢复，过点 30 分钟内补投，更早的丢弃并留日志。

**出站推送门（persona 面单活绑定）**：QQ 窗只呈现当前绑定会话的对话流——出站直答/队列回执/摘要镜像/里程碑观察/审批卡/告警
在 `delivery` 投递时校验「`ctx.anchorSessionId` = 当前绑定」；绑定已切走则不推（`[push-gate]` 日志留痕），结果仍可经会话历史或桌面端查看。
锚定会话在入队/派发时快照到 `ctx.anchorSessionId`。

**入站摘要锚点门**：与出站推送门对称，见 §3.8.3。

**派生视图（`core/queue-view.ts` 的 `deriveQueueView` 纯函数）**——输入为台账条目 + 队列 jobs + 运行态 + `now`，输出可复算；
join 键优先级 `msgId` → `queueId` → `fingerprint`；每次视图计算实时 join，不产生新事实。

| 状态 | 含义 | 判定 |
|---|---|---|
| `queued` | 排队中 | 与队列 job join 命中的台账 inflight（或队列无台账对应但缺 msgId 的无主行） |
| `held`（归入 `claimed` 组展示） | 待选择 | 台账 inflight 且 `stage=held`，或超龄未满的待选择项；不判孤儿 |
| `claimed` | 派发中 | 台账 inflight、不在队列/后台/running/dispatched、且 `stage` 未到 dispatched 且 `now - at ≤ orphanMs` |
| `dispatched`（`dispatchedOthers`） | 已派发，无运行标记 | 有 `sessionId` 或 `stage≥dispatched`、但 lane 不忙也无 `bgSession` 命中 |
| `running` | 执行中 | `laneHit`（`busyLanes` 含条目自身会话 lane，busyLanes 由 bridge 传入 `busyUsers ∪ steeredLanes`）且（有 `promptId` 或 `stage≥dispatched`） |
| `background` | 后台等待 | 条目 `sessionId` 命中 `runtime.bgSessions` |
| `orphan` | 孤儿 | `stage` 未达 dispatched、无 `sessionId` 且 `now - at > orphanMs`（默认 90s，`QQ_ORPHAN_MS` 可调） |
| `ghost` | 幽灵 | 队列有 job（有 msgId）但台账无对应 inflight |
| `settled` | 已答/已结 | 台账 `state=settled`；`settledRecent` 展示最新 20 条 |
| `rejected` | 最近拒绝（白名单） | `settleReason ∈ REJECTED_REASONS`（`error`、`queue-full`、`duplicate-msgid`、`duplicate-intent`、`blocked`、`expired`）且结清时刻 `updatedAt`（缺省回退 `at`）距 `now` 满足 `0 ≤ age ≤ rejectedWindowMs`（默认 30 分钟） |
| `cancelled` | 最近取消（单列，不算拒绝） | `settleReason ∈ {cancelled, dropped}` 且满足同一窗口与上下界 |

- 排序与展示：`queued` 按 FIFO 顺序赋 `position`（1 起）；`rejected` 与 `cancelled` 按结清时刻新到旧排序；
  `/status` 摘要行固定为 `队列/台账：排队 X · 在途 Y · 执行中 Z · 孤儿 W · 最近拒绝 R`，取消数 `>0` 时追加 `· 最近取消 C`；有外部回合在跑时 `Y`、`Z` 各计入外部数并标注「（含外部 N）」，另附「外部任务：N 个非 QQ 派发回合在跑（已持续约 X 分钟…）」一行（见本节「忙的判定」）。
- `settleReason` 为 `answered`、`steered`（历史遗留记录）、`superseded`、`redispatch`、`manual` 绝不计入 `rejected`；
  未知字符串原因仅原样显示在 `/ledger` 详情，不进 `rejected`。
- `I3` 不变量：`settled` 条目仍出现在队列（msgId 命中）时只写 `warnings` 不改状态。其余不变量：`I1`（队列有台账无 = ghost）、
  `I2`（inflight 分类归属）、`I4`（长度 ≤ 上限与票号递增）、`I5`（入队时间序）、`I6`（`at ≤ now`、`updatedAt ≥ at`），违例只进 `warnings` 观测面。

**重启恢复顺序**（`recoverInflightRounds`）：

1. 读取台账全部 `state=inflight` 条目（保留文件）。
2. 无 `sessionId` 且无 `promptId` 且未超恢复窗口（`QQ_REDISPATCH_MAX_AGE_MS` 默认 2h）→ 视为重启前未派发的排队/认领项，按 lane 与 `enqueuedAt/at` 重建内存队列，超容量项按 `queue-full` 结清并通知。
3. 有 `sessionId` 的其余 inflight 经 `classifyInflight`（文本探针 100 字 + 时间锚 ±2min 找 user 行，检查该行之后、下一 user 之前的 `idle` 与最终正文）分类：
   - `answered` → 补投答案并按 `answered` 结清；
   - `running` → 重挂 `bgWait`（恢复 `resumeCount`、sessionId/promptId 台账跟踪与镜像 QQ 回合并标记）；
   - `lost` → 窗口内重派（旧账 `redispatch` 结清后走新 `handleMessage`），超窗 `expired` 结清并仅通知请用户重发。
   - 窗口内 `idle` 为 `failed`/`interrupted` → 判 `running` 重挂 `bgWait`（不误报「已有答案」、不重派），由其 `finish` 按真实结局以 `error`/`cancelled` 销账回传。
4. 无 `sessionId` 且超窗/非排队恢复项按 `expired` 结清并通知；超 24h 的 inflight 一律 `expired` 清账。台账保留 inflight 全部、settled 按 `at` 留 24h 内最新 20 条。

**孤儿巡检与僵尸收割**：

- 孤儿巡检（`QQ_ORPHAN_SCAN_SECONDS` 周期）：仅对「新增孤儿且距上次提醒超过间隔」发汇总，不刷屏；
  修复路径为 `/ledger check`（自动分类与建议）和 `/ledger settle <尾号> confirm`（人工结清）；禁止无原因删除，结清必带 `settleReason`。
- 僵尸 lane 收割（`core/zombie-reaper.ts` 纯决策 + bridge 60s 扫描）：处理「lane 长时间忙、无 `bgWait`、台账有/无悬挂」的兜底——
  年龄门（`QQ_REAPER_MIN_AGE_MS` 默认 40min，台账 `updatedAt` 60s 内活跃跳过）+ 引擎历史探针（`turnStateOf` 锚定后按 `resolveTurnEndKind` 分流：完成且有终稿 → 补投并按 `answered` 结清；`failed` → `error` 结清 + 失败话术；`interrupted` → `cancelled` 结清 + 中止交代；完成无正文 → 与静默强杀同走 `expired`）；
  未完成且静默超 `QQ_REAPER_SILENCE_MS`（默认 30min）→ 单会话 `abort` + `expired` 结清；动作前重验 lane 仍忙与 `attemptId` 一致，单 tick 至多 1 收、per-lane 冷却 5min；纯悬挂 lane 标志（无在途账）直接清锁放行。

**与官方 QQ 插件的并发模型对照**：

- 官方 QQ 插件 SDK 中间件链为 errorHandler → messageFilter（回声/去重）→ 访问控制（空名单 fail-closed）→ 历史/清洗 → 限流 → 斜杠命令 → 待答截获 → `concurrencyGuard` → 附件上下文。
  官方 `concurrencyGuard` 按 peer 串行，命令与问答截获在队列前；本项目在此基础上把并发单元细化为 `(用户, 会话)` lane（`per-session-peer` 缺省），并增加跨进程在途台账、重启对账、重放闸与僵尸监督。
- 差异取舍：官方有 merge 合并策略，本项目保留「一条消息一回合」FIFO 逐条语义（需合并时用户可 `/amend` 或 steer）；队列满明确回执而非静默丢弃；被动窗与主动日配额/分钟限速按平台约束执行。

### 3.5 会话与台账（`inflight-journal`）

**台账条目（`InflightEntry`，可选字段向后兼容旧文件）**：

| 字段 | 类型/取值语义 | 用途 |
|---|---|---|
| `msgId` | QQ 消息 ID（或重派合成键） | 主键，join 最高优先级 |
| `userId` / `text` / `at` | 用户 / 正文截 300 字 / 受理时刻 | 基本事实与对账探针 |
| `fingerprint` | 内容指纹 | K2 去重与队列回退 join |
| `attemptId` | 投递代次 ID | `settle`/`markStage` 代次匹配，防旧代次迟到回调误销新回合 |
| `sessionId` / `promptId` | 目标会话 / 锚定 user prompt 消息 ID | 会话归属、running 派生、`turnStateOf` 边界锚 |
| `state` | `inflight` / `settled` | 权威二元状态 |
| `stage` | `claimed`、`held`、`queued`、`dispatched`、`running`、`background`、`settled` | 可观测阶段（默认只前进不回退，重启恢复排队可 `force`） |
| `steeredAt` | steer 并入受理时刻（毫秒） | 标记「已 steer 并入但所在回合未结束」；保持 inflight 与指纹直到回合真结束 |
| `queueId` / `enqueuedAt` / `updatedAt` | 票号 / 入队时刻 / 最后状态变更时刻 | 队列对齐与重启 FIFO 重建；`updatedAt` 也是「最近拒绝/取消」窗口锚 |
| `settleReason` | 见下方枚举 | `/ledger` 与拒绝/取消分类 |
| `resumeCount` | 死回合自动续作已消耗次数 | 重启对账按已消耗次数续算，重启不洗白上限 |
| `ownerPid` / `lastError` | 受理进程 pid / 错误摘要截 200 字 | 跨进程存活判定与诊断 |

**`settleReason` 枚举**（定义于 `src/core/inflight-journal.ts`）：

| 取值 | 标签与语义 | 归属视图 |
|---|---|---|
| `answered` | 已答（正常直答、补投、steer 回合完成回传） | `settled` |
| `steered` | 已并入当前任务（仅历史兼容枚举值；现行 steer 完成后统一按实际结局 `answered`/`cancelled`/`error` 结清） | `settled`（不进拒绝） |
| `superseded` / `redispatch` / `manual` | 被新回合取代 / 重启重派旧账 / 人工结清 | `settled`（不进拒绝） |
| `cancelled` / `dropped` | 主动取消（`/stop`、`/queue clear`、undo 中止） / 队列定点删除（`/queue drop`） | `cancelled`（最近取消） |
| `error` / `queue-full` / `duplicate-msgid` / `duplicate-intent` / `blocked` / `expired` | 执行失败 / 排队满 / K1 重复 / K2 重复意图 / 安全或权限门拦截 / 超时未执行 | `rejected`（最近拒绝白名单） |

**台账实现与存储纪律**：

- 所有写操作经文件锁（`inflight.json.lock`，30s 陈旧锁接管、5s 等待超时）临界区内重新读盘后原子写（`tmp` + `rename`），跨进程不丢更新；
  读取直接读盘（不依赖进程内缓存，其他进程认领可见）。
- 幂等与代次：`settle` 传 `attemptId` 时双匹配；`recordInflight` 对 `inflight` 幂等补空，对 `settled` 重新激活时换新 `attemptId` 并清空 `settleReason` 与 `steeredAt`。
- 结账纪律：所有终态路径必须落账结清（`/queue drop` → `dropped`、`/queue clear` 与 `/stop` → `cancelled`、队列满 → `queue-full`、权限/锚点拦截 → `blocked`、异常 → `error`），禁止静默删除。

**对账回复契约**（命令路径零模型调用，单条 ≤ 1800 字符分页）：

- `/queue`：头两行 `当前任务：…` 与 `队列：N/20 · 台账在途：M 条`；队列项 `#票号 · 第M位 · 相对时间 · 预览 · 阶段`；
  执行中、后台等待、孤儿、幽灵、最近拒绝、最近取消分区展示；空队列且无孤儿/拒绝时才显示「队列：空（0/20）」。
- `/queue all [页码]`：页大小 20，附 `msg` 与 `att` 尾 6 位。
- `/ledger`：快照分页；子命令 `orphan` / `rejected` / `inflight` / `settled`、纯数字参数消歧（尾号唯一命中 → 详情、多条 → 歧义提示、零命中 → 页码）、
  `<尾号>` 详情（含 msgId、attemptId、指纹、会话、promptId、队列编号、受理与更新时间、结清原因、ownerPid、lastError）、
  `check`（逐条 `classifyInflight` 给状态与建议）、`settle <尾号> confirm`（人工结清）。
- `/status`：驾驶舱含 `queue.summary`（`formatStatusLine`）与日志最后写入时间（>5min 提示停滞）；开关只走 `/status watch|mirror on|off`。
- 排版：数字与分隔符用 `·`，禁用 QQ 端易错位的 Markdown 表格。

### 3.6 审批与交互

| 组件路径 | 设计 |
|---|---|
| 审批模型（`core/permission.ts`） | 引擎权限请求在服务端 deferred 挂起；bot 用 `delivery:"steer"` 声明前台在场使审批门闭合。SSE `permission.asked` + 会话轮询兜底双通道发现；轮询对账：同一请求连续 2 轮在引擎侧已不存在且创建已超 `QQ_PERM_RECONCILE_MIN_AGE_MS`（默认 20000ms）时按拒绝代答放开 waiter 并清槽（`replied` 事件丢失时防永久悬挂）。REST `reply`（`once`/`always`/`reject`）结算；`reject` 即由引擎 DeclinedError 释放回合，不再额外 cancel；无匹配裁决 fail-closed。挂起 10min 未裁决发一次保险网告警（30min TTL 自动拒）。 |
| 权限实例上下文 | 引擎权限仓按 `location` 实例隔离：解析顺序为查询参数 `directory` → 请求头 `x-opencode-directory` → 服务端 cwd。因此 `list`、`reply`、轮询反查与延迟闸反查全部必须携带会话自身 `location.directory` 对应的 `x-opencode-directory` 头（缺缓存时经会话详情解析回填）。全局 `GET /permission/request` 只列调用方实例待审，监听兜底使用按会话端点 `GET /session/:id/permission`（由服务端按会话实例路由）。 |
| 弹卡延迟闸与防死卡 | `permission.asked` 与轮询兜底共用延迟闸（`QQ_PERM_DEFER_MS` 默认 500ms）：窗口内被桌面 autoApprove 解决则反查已消失 → 弃推。`sendApprovalCard` 在 token 后与 QQ API 前还要复查取消标记并受 `QQ_PERM_SEND_GRACE_MS`（默认 1000ms）可取消发送窗约束；`clearIfResolved`/`resolve`/TTL 均记录 `resolvedRecently` 防迟到死卡。 |
| 桌面端先审后的提示收尾 | 提示（卡片或文字菜单）已真实投递才发收尾；未投递则不补「自动关闭」消息。已投递后由桌面端或轮询对账清槽时：单聊且记录到卡片 `messageId` 且未超平台 2 分钟时限 → 优先调用撤回接口撤回死卡（成功则不再补发任何消息）；群聊、超 2 分钟、无 id 或撤回失败 → 补发「QQ 审批自动关闭」回执。 |
| 审批卡片（`core/card-approval.ts`） | 单行三键：`✅ 允许一次` / `⭐ 总是允许` / `❌ 拒绝`（同组 `group_id`、限点一次、点中打勾回显；「忽略」不做按钮，不点即挂起到 TTL）。文字裁决等价且只认精确短词/命令（问句与包含「不」的否定语境不误放行；`/always` 等命令形态分开）。按钮与卡片/文字发送失败退避重试；按钮数据绑定 `request.id` 防槽位替换后点旧卡。点旧卡/已失效卡给明确「已处理或已失效，以最新审批为准」提示（60s 内同请求去重）。 |
| 表单桥（`core/form-bridge.ts`、`core/form-journal.ts`） | 12s REST 轮询 `client.form.list`（按唯一 `sessionID` 并发去重拉取，`notePollResult` 保持逐绑定用户）→ 先 `formBridge.reconcile(sessionID, knownForms)` 对账再推送（`reconcile` 可复用预取列表不重复打 HTTP）；启动 `perm.restore()` 旁同步调用 `formBridge.restore()`（恢复 pending 槽与 TTL 使重启前旧按钮/文字即可作答）并异步逐会话 `reconcile` 清理桌面已处理项、续交崩溃前 `submitting`；推送门 `canDeliver`（生产传 `isBoundSession`）统一约束：推送门不通过时 `pushForm` 不投递也不写活跃 `pending`、`restore` 不恢复非当前绑定会话的槽（只清本地非终态台账），并约束裸 `sendReply`/`sendFormCard` 与全部 `sendText` 提示；`liveCtx.anchorSessionId` 设为 `form.sessionID` 使 `safeDeliver` 自带绑定校验。`tryResolveText` 校验 `expectedSessionId`（bridge 传当前 `anchorSid`）与 `canDeliver` 双门，非当前会话或推送门不过一律返回 `false` 不吞字；切走绑定后旧卡按钮不提交、发可见提示（无 anchor ctx 不被 pushGate 吞）。`reconcile` 在所有分支前跳过 `skipPending`/`cancelling`/`replying` 中条目（在途提交/取消由自身回执清槽，`reconcile` 不抢先清槽发矛盾或冒领「桌面处理」的通知），列表解析校验 `Array.isArray`；`restore` 恢复 `state==="expired"` 持久化旧槽时不排过期 timer 立即重发 cancel（防与启动首对账并发打出两条矛盾消息），统一由 `reconcile` 按服务端事实单线裁决；`expireEntry` 的 cancel `catch` 先查 `isCurrent`（防迟到通知与孤儿 timer）并将 404/`FormNotFoundError`/409/`AlreadySettled` 视同已失效清槽关闭（仅发 1 条温和失效通知，不报「取消失败」不重试），真实网络/5xx 失败才按 `cancelRetryMax` 有界重试且文案明示「期间你的新消息可正常发送」（`expired` 状态 `tryResolveText` 恒返回 `false` 不吞字）。排版与作答：`isQuestionForm`（`metadata.kind==="question"`）时按引擎契约把 `field.description`（`question` 正文）作为主问题、`title`（`header` 短标签）仅用于多题题号标签，`title="Questions"` 不印英文占位标题；选项统一展示 `label（description）`。`isPlaceholderForm`（字段正文命中 `__xxx__` 哨兵，或 ≤2 字符字母占位题且选项亦占位词且占比过半）追加告警提示与「忽略并继续」按钮（与普通选项同 `group_id` 互斥，仅附加不剥夺正常作答），并支持文字口令「忽略提问/跳过提问」——二者均调用 `client.form.cancel` 携带官方 `query.message`（未作答原因）传模型（引擎 `question` 工具对带 `message` 的 cancelled 把 `message` 文本原样返回给模型；超时 `expireEntry` 的 `cancel` 同样携带超时原因 message），不调用 `form.reply` 伪造选项答案；`skipPendingForm` 不占用 `expired` 状态，以 `skipPending` 标志调度 timer 重试（`clearEntry` 可随 `/stop` 清 timer 终止重试），重试退避窗口非口令文字 `tryResolveText` 返回 `false` 交回正常管线不吞字、也不被 `reconcile` 劫持成超时原因；`client.form.cancel` 支持可选 `message` 拼 `?message=`。作答解析：单字段 `string` 带 `options` 与 `multiselect`（含多题路径）均在 `custom===true`（`question` 兜底允许）时接受自定义答案（多选支持选项与自定义词混合），非 custom 严格匹配选项（引擎对非 custom 非选项值返回 400 `FormInvalidAnswerError`）；字符串题做 `minLength`/`maxLength`/`pattern`（非法正则拒绝）与 `format`（`email`/`uri`/`date`/`date-time`）本地校验，与引擎服务端校验对齐防 400。多题状态机按官方 TUI `when`（`eq`/`neq`，依赖未答时为 false）推进时跳过不成立字段，提交与超时必填校验经 `prepareSubmitAnswer`（`computeActiveMap`）裁剪未生效 key；`external` 类型字段渲染完整 `url` 与浏览器指引、无键盘、普通文字回复不写 `answer`，支持回「已完成/完成/已授权」提交 `{ [key]: true }`（官方 `T$` external 确认契约）或回「忽略提问」跳过，>50 字长句放行；多题非必填支持「跳过/跳过此题」单题口令（不写该 key，缺省展示 `Unanswered`），必填题禁跳提示。`submit` 单点 `prepareSubmitAnswer` 经 `computeActiveMap` 按 `form.fields` 顺序前向单趟求值（引擎 `when` 只引用前序字段故单趟即拓扑序）：`when` 不成立字段既不写 key 也不贡献 `default`/值给下游 `when`（防条件 `default` 污染下游 `when` 触发 `Form field is not active` 400）；生效 `hidden` 合入其 `default`（对齐官方 TUI——`hidden` 跳过交互但其 `default` 仍随答案提交防 `Missing required form field` 400）；生效可见字段取用户显式值，未答且未被跳过时才回退 `default`；`multi.skipped`（条件跳过与用户单题跳过 key 列表，随 `form-journal` 持久化）阻止被跳过字段回塞 `default`。按钮 `data`：选项 `value` ≤40 字符原样编码 `v`（兼容旧卡与测试），>40 字符改用下标 `n` 紧凑编码、点击后按 `n` 取回完整 `opt.value`；旧 `v` 编码按钮永久兼容。仅非 `custom` 严格选择题挂起时收到 >50 字且匹配不上任何选项的长句视为新指令放行（提示一次后返回 `false`，文案如实说明将进忙碌选择/排队流程；`custom===true` 长句属合法自定义答案正常 `form.reply`），自由文本题可收长文本；已过期 `expired` 槽的文字一律返回 `false` 不吞；`submit` 错误三分流：已结算冲突（`AlreadySettled`/404/409）清槽、HTTP 400/`FormInvalidAnswerError` 答案校验错回退 `pending` 清坏答案并永久停止 `reconcile` 自动重发（多题回退到最后一个生效的显式作答题并 `sendMultiFieldPrompt` 重发该题卡，不落被 `when` 跳过字段）、网络/5xx 瞬态错带 60s→120s→180s 退避（`nextSubmitRetryAt`）与最多 3 次自动重试上限（超限回退 `pending` 停自动重发，失败提示最多 3 条）；`restore` 带 `answer` 的 `submitting`/`clickReceived` 留 30s 续交宽限且 `expireEntry` 优先续交 `submit` 不被立即过期抢跑；终态回执只在 `clearEntry` 真清当前槽时发出避免与 `/stop` 双发；命令由 bridge 的 `!isCommand` 前置门放行，`/stop` 调 `cancelForUser` 静默清本地挂起（引擎侧表单随回合 abort 终结，不发引擎 cancel、不发单独通知）。超时 TTL 30min（多题必填已齐按已答提交、缺必填走有界重试 cancel，重试耗尽释放本地槽防入站锁死）；新表单替换旧挂起并同步清理旧台账防僵尸累积。 | `core/form-bridge.ts`、`core/form-journal.ts` |
| 提问（`core/question-form.ts`） | 纯函数题库：schema 归一（合并 `*_custom`），支持字母、序号、原文、自定义与多选解析；可选题未答跳过（部分答案 accept），必答题未答中止（cancel）。 |
| 文案与按钮分组 | `core/button-group.ts`（QQ 按钮 `group_id` 开关 `QQ_BUTTON_GROUP`）、`core/notices.ts`（通知文案目录、`cmdInput`/`cmdEnter` 指令标签构造与纯文本剥离 `stripInteractionTags`）。 |

### 3.7 投递与渲染（delivery）

| 机制路径 | 设计 |
|---|---|
| 长文分割（切分实现 `qq/sender.ts` 的 `splitMessage`，单条上限 60232 字节；续片前缀由 `core/delivery.ts` 补） | 按字节/长度阈值切分为多个气泡；摘要续片切分后补受控前缀；每分片成功回调 `onSent(receipt)` 供登记 `ref_idx` 与已发消息索引。 |
| 分片部分失败 | 已有分片成功后再失败抛 `PartialReplyError`，禁止全文降级重发造成重复；保留 24h 去重占位，尽力补一条「仅部分送达」说明，`deliver` 返回失败信号；bridge 据此按 `error` 结清（不冒称 24h 同文去重，也不误标 answered）。 |
| 出站去重与队列（`core/delivery.ts`、`core/sent-index.ts`） | 基于投递内容指纹的 24h 去重（仅对 200 字及以上正文生效，防补投/重挂/延迟回调重复发同一答案；被去重拦截且未投递时 bridge 按 `error` 结清并提示）；串行推送队列按用户隔离（`scopeKeyOf` 仅用于已发消息索引归属）；已发消息索引（`sent-index.ts` 小账本节流落盘）记录本 bot 发出的消息 id，用于撤回所有权判定与「用户引用机器人消息」识别。 |
| 被动限额、限速与主动配额（`core/reply-limiter.ts`、`core/delivery.ts`） | 被动限额：同一 msgId 最多 4 次回复、窗口 1h，耗尽或过期直接转主动（`reply-limiter.ts`）；主动消息分钟滑动窗等待式节流（默认 `QQ_ACTIVE_MINUTE_LIMIT=20`，超限睡到窗口滑动再发）+ 单关系日配额（`QQ_ACTIVE_DAILY_LIMIT` 默认 1000，耗尽拒发并告警一次；落盘持久化重启不归零）；路由规则：`deliver` 只在 `ctx.msgId` 非空且被动额度可用时先试被动 `sendReply`；`ctx.msgId` 为空（如 `openqq notify`）或被动过期/耗尽时，必须先尝试骑最近入站被动窗口（`QQ_PASSIVE_RIDE_WINDOW_MS`，缺省单聊 30min、群 5min），骑不到才走 `sendActive` 真主动并计入上述分钟节流与日配额，不得借 `sendReply` 空 `msgId` 提前返回绕过；发送错峰 `QQ_STREAM_STAGGER_MS` 默认 300ms。 |
| 排版三层对策（`core/qq-instructions.ts`、`core/markdown.ts`、`core/delivery.ts`） | ① 系统级通道指令 `session.instructions.entry`（key=qq）注入 `<context key=qq>`（不入用户消息历史；旧引擎回落 context hook，再回落 prompt 尾注 `QQ_LIST_FORMAT_HINT`）；② 出站 Markdown 围栏归一；③ 行首有序列表 `N.␣` → `N、` 平面化（代码围栏内不改、幂等）与纯文本降级剥离交互标签（`notices.ts`）。 |
| 脱敏与共用工具 | 出站文本由各调用方经 `redactSecrets` 脱敏（掩 token/密钥；`deliver` 入口不重复脱敏，新增出站路径须自行调用）；`core/outbound-sanitize.ts` 清洗出站文本残留标记；`core/util.ts` 提供 `truncate` 等纯函数。 |
| 文件标记统一兜底（`core/delivery.ts`、`core/send-media.ts`） | `deliver`/`safeDeliver` 出站统一调用 `extractSendFileMarkers` 剥离并发送 `QQ_SEND_FILE:` 标记行（覆盖镜像摘要、后台完成、steer 回传、重启/收割补投等非前台路径；前台直答在 bridge 先剥离）。围栏内与含反引号的说明行不识别；支持列表项前缀。文件失败只发干净原因提示，绝不把原始标记行发给用户；文件经 `sendLocalFileAiOnce` 与工具队列共享去重，发送成功后才占去重位（正文重试不重复发图）。提示词文案单源 `QQ_SEND_FILE_GUIDANCE_TEXT`（`qq-instructions` 与 `delivery.ts` 常量 `QQ_SEND_FILE_HINT` 共用，系统指令文本变更经 `entry.put` 覆盖存量会话） |
| 受理回执 | 「✅ 已收到」短回执开关制：`QQ_ACK_RECEIPT` 开启才发（默认关）；队列回执「已排队」与 drain「开始执行队列」为功能性提示，drain 重入不重复发受理回执。 |

### 3.8 镜像与通知

#### 3.8.1 镜像订阅：绑定集合的幂等对账

镜像只跟随**当前绑定集合**，不恢复跨会话旁听。每角色维护一份订阅表，其期望状态由当前绑定事实派生：

```
desired = distinct(sessions.all().sessionId)     // 外部回合在途登记要求即使镜像关闭也保持订阅
对账：取消 actual - desired 的物理监听，补齐 desired - actual；已存在监听复用
摘要投递另按 mirrorState.enabled 开关过滤；外部回合在途登记不受镜像开关影响
```

实现位于 `core/mirror.ts`，依赖 `opencode/mirror.ts` 的摘要拼装：

- **物理去重与逻辑状态分离**：多个用户绑定同一 sessionId 共享一份物理 SSE 监听，投递按 `owners`（当前绑定该会话的用户）逐用户经推送门判定；
  取消订阅不立即清洗回合幂等记录（`qqTurnActive`/`qqPromptIds`/`mirroredTurns`），这些记录按独立 TTL/LRU 收口。
- **触发点**：启动、`sessions.onBindingChange`（绑定新增/替换/驱逐）、镜像开关切换后立即对账，外加 60s 周期兜底。
- **外部回合在途登记（`core/external-turns.ts`）**：绑定会话上出现 `session.execution.started`/`step.started`/`tool.called` 且 `!qqTurnActive` 时记一条外部在途；
  `session.idle`、`execution.succeeded`/`failed`/`interrupted` 到达一律**同步立即清除**外部标记并回调 bridge `onExternalTurnEnd`（放行待选并按序 drain；若处真缝隙 `rootGapLaneFree` 即无 steer/前台/bgWait 等车道接管，立即 `settleRootAfterTurnEnd` 按窗口事实结算 Root，已交付当场结清不等 24s 轮询；有专用车道在飞的仍归其自身结束钩子结算不抢窗口读取）；外部摘要成功镜像投递后触发 `onDigestMirrored` 在真缝隙再复核一次 Root（终报送达与结清同拍完成，杜绝收到终报后又收到「仍在执行」简报）；清除先于镜像摘要投递执行，摘要在途或迟到 `finally` 均不再持有 `clearExternal`（防镜像慢投递期间外发迟到的外部简报，或迟到清掉新开始的外部回合标记）。`idle`/`succeeded` 绝不进入活跃续期分支。
  记录带 30min TTL 防残留，落盘 `mirror-inflight.json`，文件由 `bot-control.countInflight` 一并计入空闲判据（重启/停止/看门狗/巡检共用）；除 SSE 事件外，统一过程通知每 60s 拉窗口采样时在 `scope` 观测到 running 工具（`QQ_BG_TOOL_GRACE_MS` 豁免窗内）或指纹有进展，也调用 `externalTurns.mark` 续期 `lastActiveAt`——防止静默长工具（>30min 无 SSE 输出）被 TTL 误判结束而令 `laneBusy` 与 `countInflight` 假空闲（耗尽豁免窗的疑似卡死工具不无限续期）。
- **并发防线**：订阅对账只决定收哪些事件；`mirrorTurn` 投递前按当前 `sessions.all()` 重算 `owners`，`deliver` 推送门再核对「锚定会话 = 当前绑定」。

#### 3.8.2 摘要身份与回复锚点

摘要首行包含类型标记（`📋 桌面问答摘要` / `🎯 目标续跑摘要` / `🤖 后台任务结果`）+ 会话标题（单行、限宽 20 列、超限 `...` 截断）与 sessionId 短码，
第二行说明「引用回复仅在该会话仍为当前绑定时受理」。标题与正文同口径 `redactSecrets`；标题读取失败显示「未命名会话」并保留 sessionId 短码。
长文拆片时首片可兼容「此前有未能送达的消息」前缀，续片加 `📋 摘要续 · 会话短码`（或对应类型）受控前缀；任一片都带可识别的摘要来源身份。

**键口径：`ref_idx` 为主索引，消息 `id` 为同用户/TTL 下的兼容回退键；入站索引按官方 103 优先级解析**：

- 发送成功响应的 `ext_info.ref_idx` 是标准引用索引，`id` 是消息 ID（用于撤回、诊断，以及入站只回带消息 ID 时的兼容锚点回退查找）；
- 入站引用索引 `referencedMessageId` 对齐官方 SDK `parseRefIndices`：`message_type=103` 且 `msg_elements[0].msg_idx` 非空时最优先，其次 `message_scene.ext` 的 `ref_msg_idx=`（兼容 `refMsgIdx:`），最后回退 `message_reference.message_id`，归一写入 `ctx.referencedMsgId`；
- 103 内嵌被引正文只作 `quoteText` 识别摘要身份，绝不替代锚点归属核验；锚点 lookup 由 `mirror-anchors.resolve` 在锁/快照内按 `refIdx` 或 `messageId` 双键匹配。

`core/mirror-anchors.ts` 锚点表字段：

| 字段 | 语义 |
|---|---|
| `refIdx` | 发送响应 `ext_info.ref_idx`；入站引用 lookup 主键 |
| `messageId` | 发送响应 `id`；兼容回退 lookup 键（与 `refIdx` 同权，同样要求 `userId` 一致且未超 TTL） |
| `userId` / `sessionId` | 摘要接收者 / 摘要来源会话（隔离查找边界为 `(role, userId, refKey)`，存储主键去重仍按 `refIdx`） |
| `title` / `sentAt` | 发送时标题脱敏快照 / 实际发送成功时间 |

- **登记与持久化**：推送门放行且某分片真实发送成功后登记该分片锚点（去重抑制、推送门拦截、发送失败均不登记）；原子写 `mirror-anchors.json`，启动加载，保留 24h、每用户上限 500 条；文件损坏保留原件并 fail-closed。
- **降级**：平台未返回 `ref_idx` 或落盘失败时不重发、不伪报可路由，记告警；后续引用按「锚点未知」拒绝。

#### 3.8.3 入站锚点门：只允许当前绑定，禁止一次性跨会话写入

门的位置：**命令/待选择项分流之后，K1/K2 认领之后，忙时选择卡、忙时 steer、显式 `/queue <文本>` 及普通 FIFO 入队之前**（即任何执行路径先过同一判定）。

摘要识别先看引用索引是否命中锚点；未命中时只看 QQ 103 **内嵌被引正文**是否以受控摘要类型前缀开头（绝不能用用户本次新输入文本来触发或绕过）。

| 入站形态 | 判定与动作 |
|---|---|
| 无引用 | 以入站时当前绑定建立 `ctx.anchorSessionId` 快照 |
| 引用命中本人有效摘要锚点，且来源会话 = 当前绑定（`anchorSid`） | 接受，显式把来源 sessionId 写入 `ctx.anchorSessionId` |
| 引用命中本人有效摘要锚点，但来源会话 ≠ 当前绑定 | 拒绝：不 steer、不入队、不下发 prompt；提示摘要来源与当前绑定，请 `/sessions` 切回后重发 |
| 识别为摘要引用，但锚点缺失/过期/跨用户/存储不可读 | fail-closed 拒绝并提示「无法确认这条引用的摘要锚点，当前会话绑定未改动」（不再误导切会话），用户可去掉引用后直接发到当前会话 |
| 非摘要引用 | 保持「引用内容作上下文、发到当前绑定」语义，不扩张跨会话路由 |

- 「当前绑定」指**入站开始时的 `anchorSid` 快照**，排队后不再改读实时绑定。拒绝回执用当前绑定或无会话锚的控制面上下文（严禁带旧摘要锚导致回执被自己 push gate 拦截）。
- 已认领台账的拒绝条目按 `blocked` 结清并记 `lastError=anchor-conflict|anchor-unknown`；拒绝前不置 lane 忙、不进 `mirror.beginTurn`。
- 不自动切换绑定、不支持 follow 旁听、不向旧摘要会话一次性路由（后者会被出站推送门拦截，形成桌面执行了但 QQ 看不到的隐式写操作）。
- 观测前缀：`[mirror-reconcile]`、`[mirror-anchor]`、`[anchor-gate]`（只记状态与短码，不记完整 refIdx 或引用全文）。

**离线通知与工具侧通道**：`core/linkwatch.ts`（链接/文件监视）、`core/notify-sink.ts` 与 `core/outbox.ts` 提供离线通知出队与消费
（TTL、日配额、幂等键，CLI 可离线入队，角色目录隔离：`roles/<appId>/outbox.json`，`--bot` 显式指定或按收件人唯一匹配角色）。
- `outbox` 原子写耐久与自愈契约：临时文件必须先 `fsyncSync(fd)` 数据落盘再关闭并 `renameSync`（Windows 目标瞬时占用短退避，目录 fsync 尽力而为）；
  写 mutation 在文件锁内读改，非写热读利用原子 rename 直读完整 JSON、异常时回落锁内安全读；仅对 `OutboxDocumentCorruptError`（JSON 解析失败、`version:1` 结构损坏或 `entries` 含 `null`/残缺畸形元素）执行原子改名隔离为 `outbox.json.corrupt-<时间戳>`（`ENOENT` 读取竞态按无文件处理；
  `EPERM`/`EBUSY`/`EISDIR` 等文件系统 I/O 错误原样抛出绝不搬动或清空文件），原字节 100% 保留；
  整份结构损坏时重建干净空台账，含畸形元素时把筛出的结构健康兄弟条目一并保留进新干净台账继续投递，并在锁释放后触发 `onQuarantine`（附 `recoveredCount`）；并发多实例经同一文件锁只隔离一次。
  `recover()` 先直读预检，无可恢复 `sending` 项时不抢写锁也不重写落盘（消除空轮询每秒空写 fsync）。
- `start()` 用 `try/catch` 兜住启动 `recover` 异常后无条件建立轮询定时器（`pollIntervalMs=0` 除外），瞬时锁/IO 失败在后续轮询中重试自愈，不再一次失败终身停摆；
  `notify-sink` 收到 `onQuarantine` 时经直连 `deliver`（不经 outbox 自身）向 `allowedUsers` 发送隔离与恢复告知。

### 3.9 运维监督

| 模块路径 | 设计 |
|---|---|
| 单实例锁（`core/instance-lock.ts`） | 默认普通持锁 + 60s 自检 / stale 判定 / 锁 mtime touch 心跳；`QQ_INSTANCE_LOCK=try` 抢不到即退出（监督拉起器注入并武装孤儿退役看护），`false` 关闭锁；锁文件按 appId 命名 `openqq-<appId>.lock` |
| 生命周期原语（`core/bot-control.ts`） | `countInflight` 是唯一空闲判据出口：全部角色台账 `state=inflight` 条数 + 未过期外部回合登记条数；`waitUntilIdle` 默认 60min 超时、10s 轮询；`startBot` 经 `bot-launcher` detached 拉起；`restartBot`/`stopBot` 调 `superviseOnce` |
| 拉起与配置装配（`core/bot-launcher.ts`、`core/bot-config.ts`） | 运行时探测（优先 bun，回落 node）与静默拉起计划（windowsHide、剥离冲突环境变量、`.env` 单点注入）；行为配置 `config.json` 在 `.env` 加载后以「已设不覆盖」叠加进 `process.env`（层级：继承环境 > `.env` > `config.json`）；插件整目录部署与哈希对账在部署脚本侧完成 |
| 端口发现（`core/discovery.ts`） | OpenCode 端口扫描（Windows `netstat`、Linux `ss` 兜底 `netstat`、macOS `netstat` 兜底 `ss`，命令失败降级）与 `/info` 版本探测，识别「服务可达但鉴权不符」；发现端口漂移自动 `rebase` REST 客户端并对**全部角色**的事件流换基（`rebaseAllStreams`，只换首角色会让其余角色 SSE 永久连旧端口） |
| 选主与巡检审计（`core/supervisor-election.ts`、`core/patrol-audit.ts`） | service 与 plugin 双监督通道租约选主（service 优先）；就绪/卸任审计行写统一日志（每插件实例状态变化各记一次） |
| 孤儿 bot 看护（`core/orphan-watch.ts`） | 仅受监督拉起（try 锁）的 bot 武装：周期消费 `supervisor-lease.json`，连续超过 `QQ_ORPHAN_GRACE_MS`（默认 30min，0 关闭）无有效租约即退役退出；手动前台运行不武装 |
| 僵尸围栏（`core/fence.ts`） | 围栏记录读写（`fence.json`）、真身判定（pid 相等且进程启动早于围栏写入时刻减容差）、bot 侧守卫（5s 定时器异步读 + 出站咽喉点 `apiRequest` 与网关 `connect` 拦截，2s 缓存） |
| 监督器本体（`core/watchdog.ts`） | `superviseOnce` 监督矩阵唯一执行器；`HEARTBEAT_STALE_MS` 默认 5min、`LOCK_STALE_MS` 30s；杀前健康复核与人工入口复核策略 |
| 版本平滑替换与启动诊断（`core/version-upgrade.ts`、`core/start-error.ts`） | `runtime-version.json` 记录运行中 bot 版本；监督者发现磁盘安装版本严格大于运行版本（或旧进程无版本记录，或记录 pid 与实例锁 pid 不符）且空闲时触发平滑替换（同版本或降级绝不自动重启，保证本地 deploy 不自动激活）；启动失败把任意抛出值格式化并附环境诊断包落日志 |
| 统一日志与轮转（`core/file-log.ts`、`core/log-rotate.ts`、`core/log-time.ts`） | 进程内控制台输出与文件双写到统一日志 `~/.openqq/openqq.log`（看门狗审计与 bot 输出同一文件、本地时区带偏移时间戳）；滚动与总容量预算清理（`QQ_LOG_MAX_MB`、`QQ_LOG_KEEP`、`QQ_LOG_TOTAL_MB`） |

#### 3.9.1 杀与重启（系统唯一权威）

**唯一权威 = `superviseOnce`**：所有「杀 bot / 拉 bot / 停 bot」都经由它，不存在第二套杀逻辑。五个入口全部是调用方：

| 入口 | 形态 |
|---|---|
| 独立看门狗任务（`openqq service install` 注册） | 周期巡检 `openqq-watchdog.js --once`（Linux systemd timer / macOS launchd / Windows schtasks）；常驻机器必须安装 |
| 插件引导器巡检（`plugin-entry.ts`） | OpenCode 宿主内每 5min；**仅随 location services 存活**（location 空闲约 1h 被驱逐即卸任），重载后恢复；兼管磁盘新版本替换（同版本 deploy 不触发） |
| `openqq restart [--force] [--timeout-min N]` | 人工重启：默认先 `waitUntilIdle` 等空闲再 `superviseOnce({ request: "manual-restart" })`；`--force` 跳过等空闲（仅限安全紧急场景） |
| `openqq stop [--timeout-min N]` | 人工受控停止：默认等空闲，`manual-stop` 优雅停后不拉起、不计重启强度账，并写 `supervisor-hold.json`（hold 期间健康巡检不拉起，`restart` 清除 hold） |
| `openqq service uninstall --stop-bot` | 完整停用：注销 OS 自启任务并经同一 `manual-stop` 停止 bot |

**生命周期语义**：

- bot 独立存活是**故障隔离**，不是脱离用户控制：插件卸载只停宿主内引导与巡检，不杀独立 bot；`service uninstall` 只注销自启；
  `openqq stop` 与 `service uninstall --stop-bot` 才是 bot 的显式停止入口。
- `manual-stop` 与 `manual-restart` 对「杀前健康复核」豁免（人工意图即权威，健康 bot 也可被要求重启/停止），但仍受 `superviseOnce` 的认领互斥约束；`manual-restart` 另受重启强度/冷却约束，`manual-stop` 不受强度/冷却拦截（强度上限场景下必须能停机）且不计强度账。
- 插件缓存漂移闭环：插件巡检自检其加载目录是否仍存在，缓存代次目录被移除即卸任停拉；受监督 bot 由 `orphan-watch` 在无租约超宽限后退役；
  启动时检测同 tag 多时间戳目录并存给出告警。`service-main.ts` 看门狗任务自愈**只修不装**（已注册任务的目标脚本不存在或指向同 tag 旧代次时用当前代次路径重注册并透传 `--interval-min` 原周期，未注册绝不自动安装；三平台 `schtasks` XML / `systemd` unit / `launchd` plist 同一口径），`service status` 对「已注册但目标失效」报 FAIL。

**监督者租约（`supervisor-election`）**：文件 `supervisor-lease.json` 记录 `{channel, until, pid}`（`pid` 仅诊断）：

- 优先级恒定 `service > plugin`：service 租约新鲜时 plugin 整轮让贤（连 `superviseOnce` 都不进）；service 停摆租约过期后 plugin 自动接管，service 恢复后抢回。
  例外（service 破格接管）：plugin 持租约但 bot 已失能时 service 照常接管（无人监督比双触发更危险）；plugin 侧无对称破格。
- 同通道规则：service（`--once` 短进程）每轮新 pid 照常续租覆盖；plugin 同 channel 不同 pid 且租约新鲜时让贤（防多 location 重复巡检）。
- fail-open：租约文件不可写或损坏时放行监督，避免因选主异常导致无人看护。
- 分层：租约决定「谁该当值」，认领锁决定「同时不双杀」，二者互不替代。

**监督矩阵（观测 → 动作）**：

| 观测 | 动作 |
|---|---|
| 心跳新鲜 | 不动（常规巡检零副作用） |
| 无锁 / 锁 pid 已死 | 清锁并拉起（受 hold 约束：`supervisor-hold` 存在且非人工 restart 时不拉起） |
| pid 活 + 心跳陈旧（默认 >5min） | 优雅杀：`SIGTERM` → 8s 宽限 → `SIGKILL` → **确认死亡才拉** |
| TERM/KILL 后仍存活（同 pid 第 1 轮） | 登记判据与 `unkillable` 状态、`kills.log` 记 `unterminated`、QQ 告警（30min 去抖），本轮不拉替身；`kill` 抛错码（`EPERM`/`ESRCH` 等）写进审计与告警 |
| 同 pid 连续第 2 轮且距首轮满 4min | **围栏**：写 `fence.json` → 按 pid 清其全部实例锁 → 拉替身；审计标「围栏拉新」，告警不受首轮去抖 |
| `manual-stop` 且杀不掉 | 首轮即围栏并立 `supervisor-hold`，不拉起 |
| 距上次重启 <2min | 冷却跳过（防多入口互踢；人工入口同受此矩阵约束） |
| 15min 内已重启 ≥3 次 | **give-up**：本轮不拉起 + QQ 告警（30min 去抖）；巡检循环继续，强度窗口滑动后自动恢复 |

**不变约束**：绝不杀自身 pid（`killPid === process.pid` 拒杀）；确认死亡才拉（严禁边杀边拉）；被清锁范围覆盖被终止 pid 持有的全部实例锁。

**僵尸围栏（`fence.ts`）机制细则**：

- **成因与分流**：「杀不动」主要源于 Windows 完整性级别差（Medium 完整性的巡检无权终止由提权上下文/WinRM 拉起的 High 完整性 bot，`process.kill` 抛 `EPERM` 被旧版吞掉），
  此时 `process.kill(pid, 0)` 仍判存活；少数为主线程/内核态冻结。处置相同：首轮上报并留错误码（EPERM 告警建议到非提权终端执行 `openqq restart`），连续两轮且满 4min 后围栏拉替身。
- **bot 侧守卫**：被围栏进程用异步读读 `fence.json`（不在咽喉点引入同步 I/O），5s 定时器或出站咽喉（所有 QQ REST 请求 `apiRequest`、网关 `connect`）命中即自行退出；
  读取带 2s 缓存。真身判定要求 pid 相等且进程启动时间早于围栏写入（容差 2s），pid 复用的新进程不误伤。`fencedPid` 消失后围栏由后续巡检退役（pid 复用兜底 7 天 TTL）。
- **已知残余边界**：状态落盘尚无全部模块统一原子入口，极端主线程冻死进程若恰好卡在某次写入中途，解卡后旧数据可能短暂覆盖新状态（下一次状态变更自愈）；
  围栏治症状，预防「无权终止」的根本是避免从提权上下文拉起 bot。

**判活与审计**：心跳 5min 未刷新判僵死（心跳文件缺失不判死，由锁 mtime 与 pid 存活兜底）；锁 mtime 每 10s touch、30s 未更新判陈旧；loop-lag >5s 记遥测告警；
强度账落 `supervisor.json`；`kills.log`（JSONL 机器可解析）记录判据快照、动作升级链与后果强度账，与统一日志同口径轮转；`decideWatchdog` 等纯函数供测试调用，生产入口只有 `superviseOnce`。

### 3.10 入口、CLI 与插件引导器

| 模块路径 | 职责与规则 |
|---|---|
| `index.ts` | bot 进程入口：抢实例锁 → 写心跳 → 连接检查（OpenCode 未就绪自动发现端口并重试：20s 重试、15 分钟上限，429 按 `Retry-After` 退避；鉴权 401 连续 3 次快速退出交还锁）→ 装配角色 bridge 与网关（端口漂移时对全部角色的事件流换基）→ 优雅关闭清理定时器；启动异常经 `formatStartupError` 写完整诊断；多角色启动告警经首角色首用户发送 |
| `config.ts` | 首启配置与凭据加载（`layerConfig`）：先读 `.env`（`~/.openqq/.env`；仍未取得凭据时才读 cwd `.env` 作凭据兜底），再以「已设不覆盖」叠加 `config.json`（`applyConfigOverlay`，层级见 §5）；继承环境已有凭据时 `.env` 照读（它同时是行为调参来源）；仍无凭据时交互式问答引导写入（扫码绑定走 `openqq-setup`）；POSIX 目录权限 0700 |
| `plugin-entry.ts` | OpenCode 插件入口（构建为 `dist/opencode-qqbot-plugin.js`）：经 `tool.transform` 在 `qq` 命名空间注册直调工具 `qq_send_file`（`options:{namespace:"qq", codemode:false}`，入参 `path`（含 description）与 `caption`）与 `qq_recall_message`（入参 `message_id` 或 `last` 1 至 5，二选一，同为 `codemode:false`）；启动时触发看门狗任务自愈（只修不装）并拉起/接管插件巡检；按周期续租（`service` 优先让贤）；unload 绝不杀 bot；`QQ_EVENT_PROBE` 事件探针按需落事件诊断 |
| `bin/openqq.js` | `openqq` 命令分发 shim：`watchdog` → `dist/openqq-watchdog.js`；`restart`/`stop`/`service`/`gateway-drop` → `dist/openqq-cli.js`；`setup` → `bin/openqq-setup.mjs`；`notify` → `dist/notify-cli.js`；无子命令即启动 bot（有 bun 跑源码，否则 `dist/openqq-bot.js`）。路由必须覆盖 `openqq-cli.js` 的全部子命令——漏一项即落到默认分支拉起 bot（`test/bin-smoke-cases.ts` 对账） |
| `cli/openqq-main.ts` | 运维 CLI（产物 `dist/openqq-cli.js`，经 `bin/openqq.js` 分发）：`restart [--force] [--timeout-min]`、`stop [--timeout-min]`、`gateway-drop [--wait-sec]`（经文件请求队列演练断线并在统一日志核对重连就绪，两次至少间隔 10s）、`service install\|uninstall [--stop-bot]\|status [--interval-min N]` |
| `cli/watchdog-main.ts` | 独立看门狗进程入口（产物 `dist/openqq-watchdog.js`）：`--once` 单次巡检或 `--loop` 常驻循环（按 `--interval-min` 周期），经选主租约后调 `superviseOnce` |
| `cli/service-main.ts` | 自启注册器：win32 生成 schtasks 任务（三级梯队：S4U XML → `conhost --headless` → Interactive，`service status` 报注册形态），linux 生成 systemd user service+timer，darwin 生成 launchd plist；三平台生成器纯函数可测；提供任务自愈（只修不装）与状态检查（注册项指向失效即 FAIL） |
| `cli/notify.ts` / `cli/notify-main.ts` | 离线通知 CLI（`openqq notify`）：先读 `.env` 再叠加 `config.json`（层级与 bot 入口一致），按角色解析目标写入对应 `outbox.json`，供独立脚本/外部工具投递通知 |

## 4. 关键设计决策

| 决策 | 现行规则 | 设计依据 |
|---|---|---|
| 单实例 + 精确可动作单例 | 锁 pid 唯一仲裁、独立心跳、持锁自检；杀不动的进程经围栏剥夺对外动作后拉替身 | QQ 网关单连接与防「暗 believer」；「可对外动作实例恰好一个」比「进程恰好一个」可执行 |
| 僵尸围栏 | 两轮杀不动（满 4min）或 manual-stop 首轮杀不动即写围栏、清锁、拉替身；bot 侧 5s 与出站咽喉自退；kill 错误码入审计 | 区分「无权终止（EPERM）」与「真卡死」；停机不应当被单个杀不掉的僵尸绑架 |
| 独立看门狗必装 | 插件巡检随宿主 location 存活（空闲约 1h 可卸任）；常驻依赖独立 `service` 巡检，租约 `service > plugin` | 看护者不能依赖被看护者的健康来唤醒自己 |
| 入站三层幂等 | 重放闸（已提交 24h）+ K1 在途 msgId 原子认领 + K2 在途指纹；结清释放 K1/K2 | 同时覆盖并发双投递、在途同文案重发与回合结束后的平台重放，又不拦用户结清后的主动重发 |
| steer 不提前销账 | steer 并入后保持 inflight 与指纹（记 `steeredAt`），等回合 `idle` 后按结局结清回传 | 官方 steer 是「下一次模型调用前投递」，HTTP 返回 ≠ 回合结束；提前销账会同时破坏在途统计、防重与停止归属 |
| 「最近拒绝」白名单 + 取消单列 | `rejected` 仅收白名单失败原因且按 `updatedAt` 限窗口；`cancelled`/`dropped` 单列 | 已并入、主动取消、被接管都不是「拒绝」，混算会制造「消息被拒绝」假象 |
| 网关状态持久化 | session/seq 落盘，重启优先 RESUME，事件回放观测 | 重启失忆全量重放会与台账/对账叠加成消息风暴 |
| 杀/重启归一 | 唯一权威 `superviseOnce`（§3.9.1）：优雅杀、冷却、强度上限、hold、租约选主 | 分散 kill/spawn 必然互杀与边杀边拉；所有生命周期动作必须受控可审计 |
| 生命周期边界 | bot 独立存活是故障隔离；卸载插件 ≠ 停 bot，停止只走 `openqq stop` / `service uninstall --stop-bot` | 消除「插件删了 bot 为何还在跑」与外部裸杀不可归因两类误区 |
| 台账与队列恢复 | 重启后未派发项重建队列继续排队而非重跑；已派发项按历史对账补投/重挂/重派；禁无原因删账 | 重跑一条已完成动作有真实副作用；继续排队保持用户意图顺序 |
| 会话隔离与锚定 | `QQ_LANE_SCOPE` 缺省 `per-session-peer`；入队锚定快照，drain 按锚定派发；出站推送门要求锚定 = 当前绑定 | 长任务只堵所在会话；切绑后不把旧会话消息误投到当前聊天流，也不对旧会话隐形写入 |
| 摘要引用 fail-closed | 摘要带会话身份；用 `ref_idx` 建 `(角色, 用户, refIdx)` 锚点；引用仅放行来源 = 当前绑定 | 已送达旧摘要无法撤回；跨会话隐式写入的结果会被推送门隐藏，用户不可见却改了文件 |
| 审批 fail-closed 与实例定位 | 无匹配裁决拒绝；权限 REST 全程带 `x-opencode-directory`；弹卡统一延迟闸 + 桌面先审撤回死卡 | 权限仓按 location 实例隔离；桌面自动审批与 QQ 卡片并发必须靠统一延迟闸与撤回避免死卡与误拒 |
| 回合边界与防早交 | `turnStateOf` 以 `promptId` 锚定；`text` 首选无 tool 段纯文本（落 `idle` 后纯文本为空才回退含工具段消息的非空 text），接替完成要求末条 `time.completed` 纯文本终稿；steer 在途禁用接替完成 | 共享会话中无锚点的文本启发式会串回合；权限挂起中提前交付会产出「假完成」；未落 `idle` 的工具前导语是工作稿而非终稿；steer 的 user 行插入在途回合不等于前回合已结束 |
| 超时语义 | 前台回合超 `OPENCODE_TURN_TIMEOUT_MINUTES`（默认 30min）不杀任务，转 `bgWait` 后台等待；24h 上限；审批挂起时间不计入前台超时 | 长任务合法，硬杀会引发 `-32603` 占用与重复执行；终稿提取首选纯文本、落 `idle` 后回退非空 text，跳过纯工具工作稿 |
| 过程通知三车道同源 | QQ 前台/后台/外部/steer 并入共用 `decideRoutineNotice` 与每回合一钟；`turnKey` 区分同回合交接与新回合；`lastNoticeAt`（送达口径）与 `lastAttemptAt`（重试口径）分离；每会话单属主目标；交接提示服从同一 15 分钟间隔；等待用户的时长不算无进展；完成回传通道与监督动作按归属各走各的 | 节拍规则长在某一道的实现里，就会出现「谁不是它谁没有」的不对称；节拍是体验问题应统一，归属是正确性边界不应统一；换钟回退时刻或把未送达当送达都会制造风暴或误压 |
| 官方端透传与来源分级 | QQ 竞品（openclaw/dsh/SDK）用于消息链路参照；交互与命令行为以 OpenCode 官方端（TUI/Desktop）与官方 OpenAPI/文档为 P0 基准 | 本项目是 OpenCode 的客户端，宿主端交互语义以宿主官方实现为准，不自行发明命令映射 |

## 5. 数据与配置

数据根目录默认 `~/.openqq/`（`QQ_DATA_DIR` 可覆盖角色级数据目录，仅供测试/隔离部署；进程与监督共享文件与 `.env` 不受其影响，固定在 `~/.openqq/`）：只放配置、台账、锁与日志，**不放任何运行时代码**。

主要文件与目录：

- 配置面：`.env`（凭据与密钥唯一落盘位置）、`config.json`（可选，行为调参平铺 JSON，键名同 env，禁放密钥）。
- 角色数据：`roles/<appId>/` 下的 `sessions.json`、`inflight.json`、`forms.json`、`gateway-state.json`、`mirror-anchors.json`、
  `outbox.json`、`send-requests/`、`recall-requests/`、`mirror-inflight.json`、`settings.json`（镜像开关等角色偏好）、`notify-prefs.json`、`notice-onboarding.json`、
  `pending-permissions.json`、`quota.json`、`greeted.json`、`replay-guard.json`、`delivery-dedupe.json`、`cron-reminders.json`、`qq-system-instructions.json`。
  未配 `QQ_BOTS` 的单角色（legacy）直接落在数据根目录对应文件；root 下的 legacy 文件在多角色模式下惰性不消费。
- 进程与监督共享文件：`heartbeat`、`openqq-<appId>.lock`、`supervisor.json`（重启强度账）、`supervisor-lease.json`（选主租约）、`supervisor.lock`（监督认领互斥）、
  `supervisor-hold.json`（人工停止保持）、`fence.json`（僵尸围栏）、`runtime-version.json`（运行中 bot 版本记录）、
  `openqq.log`（统一日志，滚动多代）、`kills.log`（监督决策专线 JSONL）、`opencode-events.jsonl`（插件事件探针，`QQ_EVENT_PROBE` 开启时）、`gateway-drop/`（断线演练文件请求队列）、`last-discovered.json`。

### 5.1 多角色（单进程多 QQ bot 身份）

配置 `QQ_BOTS`（JSON 数组）即可单进程同时挂多个 appId：

- 形态：`QQ_BOTS=[{"appId":"…","secret":"…","sandbox":false,"name":"开发角色","allowedUsers":["openid…"]}]`（每角色独立凭据、独立沙箱标志与 `allowedUsers`）。
- 隔离：每角色独立 token 刷新槽、独立 `bridge`、独立网关连接、独立在途台账实例（`createInflightJournal(file)`）与角色数据目录 `roles/<appId>/`；
  单实例锁按 appId 分文件（`openqq-<appId>.lock`），进程级 `heartbeat`、`openqq.log`、选主与强度账全局共享。
- 传参纪律：角色上下文显式传参（实例字段/参数透传），不使用 AsyncLocalStorage（避免异步跨上下文串写角色文件）。
- 角色源优先级：`QQ_BOTS` > 单角色 legacy 键（`QQ_APP_ID`/`QQ_APP_SECRET`/`ALLOWED_USERS`/`QQ_SANDBOX`）；推荐统一用 `QQ_BOTS`（单角色也写单元素数组），legacy 键仅作未配 `QQ_BOTS` 时的兼容兜底。

**配置层级与主要环境变量**：

配置优先级（高 → 低）：**继承环境变量 > `~/.openqq/.env` > `~/.openqq/config.json` > 内置默认**。
`config.json` 为平铺 JSON、键名与 env 相同（经 `core/bot-config.ts` 在 `.env` 加载之后以「已设不覆盖」叠加进 `process.env`；两层同为不覆盖语义，先 `.env` 后 `config.json` 才成立上述优先级），只承载行为调参；
密钥与凭据（`QQ_APP_SECRET`、`QQ_BOTS`、`OPENCODE_PASSWORD`、`QQ_STT_API_KEY` 等）只放 `.env`。

下列为常用键及缺省值（缺省口径与代码一致；完整可选列表以源码 `process.env` 读取点为准）：

- 凭据与接入：`QQ_BOTS`（多角色数组 JSON）、`QQ_APP_ID`/`QQ_APP_SECRET`（legacy 单角色）、`ALLOWED_USERS`（白名单，空名单 fail-closed）、
  `QQ_SANDBOX`（默认 false）、`OPENCODE_BASE_URL`（不设则自动发现并记忆上次端口）、`OPENCODE_PASSWORD`、`QQ_TRANSPORT`（缺省 `sdk-full`）、`QQBOT_DEFAULT_CWD`（缺省 bot 进程 cwd）、`QQ_GATEWAY_STATE_MAX_HOURS`（网关会话状态保留小时数，默认 6，超龄作废改全量重连）。
- 隔离、忙时与 steer：
  - `QQ_LANE_SCOPE`：`per-session-peer` / `per-peer`，缺省 `per-session-peer`（见 §2.3）。
  - `QQ_BUSY_DEFAULT`：`ask` / `steer` / `queue`，缺省 `ask`（见 §3.4）。
  - `QQ_STEER_POLL_MS`：steer 回合跟踪轮询间隔毫秒，合法 100 至 60000，缺省 `3000`（见 `core/steer-tracker.ts`）。
- 队列、台账与重放：`QQ_ORPHAN_MS`（孤儿年龄阈，默认 90000，合法 5000 至 3600000）、`QQ_REDISPATCH_MAX_AGE_MS`（重启重派窗口，默认 7200000，0 关闭自动重派只通知）、
  `QQ_INBOUND_DEDUPE_HOURS`（重放闸已提交保留小时数，默认 24，≤0 关闭）、`QQ_QUEUE_RECEIPTS`（队列完成回执开关，默认关）、`QQ_ACK_RECEIPT`（「已收到」受理回执开关，默认关）、
  `QQ_ORPHAN_SCAN_SECONDS`（孤儿扫描周期秒数，默认 60）。
- 回合超时与后台监督：`OPENCODE_TURN_TIMEOUT_MINUTES`（前台回合超时时长分钟，默认 30，超时转 bgWait 而非杀任务）、`QQ_INTERACTION_WATCH_SECONDS`（常驻交互轮询周期秒数，默认 12，0 关闭——只关权限/表单交互轮询，过程通知由独立 12 秒调度驱动不受影响）、`QQ_DISPATCH_STALL_MS`（派发后无进展判定阈，默认 120000，合法 30000 至 3600000）、`QQ_BG_STREAM_DEAD_MS`（流活性判死阈，默认 900000，合法 1 至 60 分钟）、
  `QQ_BG_TOOL_GRACE_MS`（running 工具豁免窗，默认 3600000，合法 5 分钟至 4 小时）、`QQ_BG_RESUME_MAX`（死回合自动续作上限，默认 3，合法 0 至 5，0 关闭）、
  `QQ_REAPER_SCAN_SECONDS`（默认 60）、`QQ_REAPER_MIN_AGE_MS`（僵尸收割年龄门，默认 2400000）、`QQ_REAPER_SILENCE_MS`（僵尸收割静默门，默认 1800000）。
  后台通知模式与节奏：`QQ_NOTIFICATION_PROFILE`（缺省 `normal` 默认推送过程通知，可选 `quiet` 手动静音 / `normal` 标准 / `verbose` 详细）、
  `QQ_NOTIFICATION_QUIET_HOURS`（免打扰时段，缺省 `off` 不免打扰、照常推送；仅显式配置形如 `23-8` 时对 `normal` 常规过程提醒生效）、`QQ_NOTIFY_CARD_BUTTONS`（后台通知卡按钮开关，默认开，`0` 或 `off` 关闭）、
  `QQ_PROGRESS_PATTERN`（可选进度比例正则，命名组 `cur`/`total` 或捕获组 1/2，默认空表示只统计工具次数）。
- 审批与表单：`QQ_PERM_DEFER_MS`（弹卡延迟闸窗口，默认 500，0 至 10000ms）、`QQ_PERM_SEND_GRACE_MS`（发卡前可取消发送窗，默认 1000，0 至 10000ms，0 关闭）、
  `QQ_PERM_RECONCILE_MIN_AGE_MS`（轮询对账最小请求年龄，默认 20000ms）、`QQ_BUTTON_GROUP`（按钮 `group_id` 分组开关：`form`/`all` 开启、`0`/`off` 关闭，默认开）、`QQ_FORM_JOURNAL_FILE`（测试覆盖表单账路径用）。
- 投递与主动配额：`QQ_ACTIVE_DAILY_LIMIT`（默认 1000 条/关系/天）、`QQ_ACTIVE_MINUTE_LIMIT`（默认 20 条/分钟滑动窗）、
  `QQ_PASSIVE_RIDE_WINDOW_MS`（缺省单聊 30min、群 5min；设值统一覆盖，0 关闭）、`QQ_STREAM_STAGGER_MS`（默认 300）、`QQ_DIGEST_ANSWER_MAX_CHARS`（镜像摘要正文字数上限）、
  `QQ_SEND_EXTRA_ROOTS`（`/send` 与发文件工具额外允许读取的目录白名单扩展，逗号分隔）。
- 历史与离线通知：`QQ_HISTORY_USER_CLIP`（`/history` 用户正文截断字数，默认 500）、`QQ_HISTORY_TEXT_CLIP`（助手正文截断字数，默认 1200）、
  `QQ_NOTIFY_TTL_HOURS`（`openqq notify` 队列等待上限小时，默认 24）、`QQ_NOTIFY_MAX_ATTEMPTS`（单条通知最大投递尝试次数）、`OPENCODE_LINKWATCH_MINUTES`（链路自愈巡检周期分钟，默认 30）。
- 语音转写：`QQ_STT_API_KEY`、`QQ_STT_BASE_URL`、`QQ_STT_MODEL`（默认 `whisper-1`）及备用链 `QQ_STT_FALLBACK_BASE_URL`、`QQ_STT_FALLBACK_API_KEY`、`QQ_STT_FALLBACK_MODEL`（仅备用链单独覆盖时生效）。
- 运维、围栏与日志：`QQ_WATCHDOG_INTERVAL_MS`（插件巡检间隔，默认 300000ms；独立看门狗周期由 `--interval-min` 指定，默认 10 分钟）、`QQ_ORPHAN_GRACE_MS`（孤儿 bot 退役宽限，默认 30min，0 关闭）、
  `QQ_INSTANCE_LOCK`（缺省普通持锁自检；`try` 抢不到即退出，由监督拉起器注入并启用孤儿退役看护；`false` 关闭锁）、`QQ_EVENT_PROBE`（插件事件探针，默认关）、`QQ_LOG_FILE`（日志路径覆盖或 `off` 关闭）、
  `QQ_LOG_MAX_MB`（单代轮转大小，默认 20）、`QQ_LOG_KEEP`（保留代数，默认 4）、`QQ_LOG_TOTAL_MB`（日志总预算 MB，默认 100）、`QQ_API_CALL_TIMEOUT_MS`（单次 REST 请求超时兜底，默认 30000ms）、
  `QQ_SSE_SILENCE_MS`（SSE 静默重连阈值，默认 120000ms）、`QQ_SESSION_IDLE_HOURS`（bridge 闲置会话 SSE 退订阈值，默认 6h）。
- 测试/隔离专用路径覆盖键（生产不设）：`QQ_CONFIG_FILE`（覆盖 `config.json` 路径）、`QQ_INFLIGHT_FILE`、`QQ_FORM_JOURNAL_FILE`、`QQ_DELIVERY_DEDUPE_FILE`、`QQ_OUTBOX_FILE`（`openqq notify` 出队文件路径覆盖）、`QQ_DATA_DIR`。

## 6. 部署与验证

- **双通道同源**：
  - 本地开发通道：`bun run deploy:plugin`（先跑 `build:bundle`、`build:notify`、`build:plugin`、`build:watchdog`、`build:cli` 五件构建，
    再执行 `scripts/deploy-plugin.mjs`：本地 `npm pack` → 解包到目标插件目录（默认 `~/.config/opencode/plugins/opencode-qqbot/`）→ 与打包源逐文件 SHA-256 哈希对账）。
    安装态会覆盖最小 loader 友好 `package.json`（`exports` 指向 `./index.js`）并生成根 `index.js` shim 转发 `dist` 入口（这两件不参与哈希对账），兼容宿主全局插件目录扫描；`npm plugins` 安装通道不受影响。
    部署脚本本身不执行构建，开头与解包后都会校验五件 `dist` 必需产物齐全，缺一直接拒绝部署（防打出无 dist 的空包）。
  - 应用者 npm 通道：`opencode plugin add @linjz/opencode-qqbot@latest`（或插件数组加包名），两通道打包内容同源。
- **部署与激活分离**：部署（拷 bundle / 本地安装目录替换）不重启 bot；激活重启必须显式经 `openqq restart`（默认等空闲）。
  同版本号的本地部署不触发监督器自动换班（`core/version-upgrade.ts` 只在磁盘严格更高版本时平滑替换）；发版与版本号变更必须逐次单独授权。
- **进程与生命周期红线**：禁止裸杀（`taskkill` / `Stop-Process` / 任务管理器强杀 bot）；重启/停止唯一入口 `openqq restart` / `openqq stop`；
  不要在提权上下文/WinRM 会话里执行 `openqq restart` 拉起 bot（会把 bot 拉成高完整性导致巡检无法终止）；长回合期间不反复重启。
- **多会话并行纪律**：改动前查 `git status`、远端 `git fetch` 核实与统一日志尾部；精确路径 `git add`（禁 `git add -A`）；测试在 `test/<域>-cases.ts`（check/PASS 风格），
  `scripts/run-tests.mjs` 按文件名后缀 `-cases.ts` 自动发现并并发执行（每套件独立进程 + `test/guard.ts` 数据目录隔离，不依赖手维护的测试链列表）。
- **验证门禁**：`bun run verify`（`tsc --noEmit` + 全量 `-cases.ts` 套件）必须全绿才可提交与部署；`verify:full` 另含 `test:e2e` 按需执行。
  文档与命令一致性由 `test/docs-drift-cases.ts` 在 `verify` 中机器把关（命令面 switch / help / README 中英表 / design 命令块与退役块四方一致、关键缺省值一致、模块地图全量登记、无幽灵命令）。
- **日志规范**：统一日志 `~/.openqq/openqq.log`（bot 与看门狗审计同时间线，本地时区带偏移），`kills.log` 专记监督动作决策链；
  结构化 `k=v` 与固定域前缀（`[queue]`/`[journal]`/`[bridge]`/`[perm]`/`[plugin]` 等），密钥永不落日志。
