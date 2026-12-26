// @input:  会话消息列表（含或不含 time.created 的消息项）
// @output: chronologicalMessages, ChronoMessage
// @pos:    core - 会话消息时间序归一（纯函数）：消除调用方对 REST 返回升/降序的隐式假设
//
// 依据（OpenCode V2 OpenAPI 与实测）：GET /session/:id/message 缺省返回最新在前（降序），
// 默认页大小 50、limit 上限 200；cursor.next 沿当前序向更早翻页。所有需要按时间正序判定
// 回合边界的纯函数先经本模块归一，避免把「输入必须降序/升序」当隐含契约扩散到各调用点。

export interface ChronoMessage {
  time?: { created?: number }
}

/**
 * 归一为时间升序（旧在前、新在后）的新数组，不修改入参：
 * - 任一项带正数 time.created → 按 time.created 稳定升序排序（同毫秒保持原相对序），与输入升/降/乱序无关；
 * - 全部无时间戳（极简调用方/旧测试数据）→ 按 reverseWhenUntimed 决定翻转（默认 true，适配 REST 降序输入）或保持原序（false）。
 */
export function chronologicalMessages<T extends ChronoMessage>(
  messages: readonly T[],
  opts?: { reverseWhenUntimed?: boolean },
): T[] {
  const copy = [...messages]
  const hasTime = copy.some((m) => (m.time?.created ?? 0) > 0)
  if (hasTime) {
    return copy.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
  }
  return opts?.reverseWhenUntimed === false ? copy : copy.reverse()
}
