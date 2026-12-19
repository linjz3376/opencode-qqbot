// @input:  命令名、GET /command 注册表
// @output: EngineCommandRoute, routeEngineCommand, ENGINE_COMMAND_USAGE, registryCommandGateText,
//          registryCommandAcceptedText
// @pos:    core层 - 引擎命令路由（2026-12-06 ISSUE + owner 透传基准）：TUI 斜杠动作 ≠ 服务端命令。
//
// 背景：/compact /redo /btw 曾统一走 POST /session/{id}/command，但 2.4.4 命令注册表
// 只有 init/review/goal/automation，三者必然 CommandNotFoundError。owner 基准（2026-12-06）：
// 官方指令透传，不私下改语义。正确映射（2.4.4 OpenAPI 核对）：
//   compact → POST /session/{id}/compact（专用端点）
//   btw     → POST /session/{id}/generate（侧问，不写入会话历史）
//   redo    → DELETE /session/{id}/revert（取消暂存回滚，官方 /redo 语义；
//             有无暂存对象由引擎判定，bot 不预设——/undo 已回官方 stage 暂存模型）
//   goal 等 → POST /session/{id}/command（仅限注册表内名字）

export type EngineCommandRoute = "compact" | "generate" | "revert-discard" | "registry-command" | "unknown"

/** 命令名 → 端点路由；registry=GET /command 返回的名字集（注册表外一律 unknown，不发请求）。 */
export function routeEngineCommand(name: string, registry: readonly string[]): EngineCommandRoute {
  if (name === "compact") return "compact"
  if (name === "btw") return "generate"
  if (name === "redo") return "revert-discard"
  if (registry.includes(name)) return "registry-command"
  return "unknown"
}

export const ENGINE_COMMAND_USAGE: Record<string, string> = {
  btw: "用法：/btw <问题>——基于当前会话上下文侧问一次，不写入会话历史",
}

export function unknownEngineCommandText(name: string, registry: readonly string[]): string {
  return `引擎不支持命令 /${name}（服务端注册表：${registry.join(" / ") || "空"}）。/compact /redo /btw 已走专用端点`
}

/**
 * 注册表命令的执行前置（2026-12-20 指令集对照）：/review /init /automation 由引擎在当前会话跑一轮，
 * 结果靠摘要镜像推送（与 goal 的 kickoff 回合同一通道）。镜像关着时结果到不了 QQ——返回指引文案，
 * 调用方据此拒发；放行返回 null。goal 另有状态轮询通知，不受此门限制。
 */
export function registryCommandGateText(name: string, mirrorEnabled: boolean): string | null {
  if (name === "goal" || mirrorEnabled) return null
  return `📋 /${name} 的结果要经摘要镜像推送到 QQ：先发 /status mirror on 开启镜像，再发 /${name}`
}

/** 注册表命令发起后的回执：引擎对多数命令不回文本，如实说明结果从哪里来。 */
export function registryCommandAcceptedText(name: string): string {
  return `✅ /${name} 已发起（引擎无即时文本回执）；结果作为当前会话的回复，经摘要镜像推送到这里`
}
