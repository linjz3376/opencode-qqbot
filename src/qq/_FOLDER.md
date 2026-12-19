# qq

QQ Bot 接入层：WebSocket 连接、REST API 封装、消息收发。
代码主体从 sliverp/qqbot 剥离，去除 OpenClaw 依赖。

## 文件

| 文件 | 职责 |
|------|------|
| types.ts | QQ Bot 消息事件和协议类型定义 |
| api.ts | QQ Bot REST API 鉴权+请求封装 (Token singleflight + 后台刷新) |
| gateway.ts | WebSocket Gateway 状态机 (心跳/重连/消息分发) |
| transport.ts | 传输层接缝：业务只依赖 `QQTransport` 接口，`getTransport()` 未显式设置时为手写协议层 |
| sdk-transport.ts | 传输层缺省实现：REST 经官方 SDK；`QQ_TRANSPORT=handwritten` 时回退到手写实现 |
| sdk-gateway.ts | 网关缺省实现：连接、心跳、重连、会话恢复经官方 SDK；`QQ_TRANSPORT=handwritten` 或 `sdk` 时仍用手写网关 |
| gateway-drop.ts | 网关断线演练：跟踪活着的网关连接，按需强制断开一次（供 `openqq gateway-drop`），两种网关实现通用 |
| media.ts | 附件下载与本地文件整理（附件签名 URL 与本地盘，不经传输层） |
| sender.ts | 消息发送 (Markdown格式化 + 分割 + 被动回复)，发送经 `transport.ts` 接缝 |
