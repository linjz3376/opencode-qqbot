// @input:  (纯文本工具，无依赖)
// @output: truncate
// @pos:    根层/core - 共用小工具（审批菜单与里程碑格式共用，O7 拆分自 bridge.ts）
// @semantics: max=保留的正文字符数；截断时追加的「…」是标记，不计入 max。

export function truncate(value: string, max: number): string {
  const s = value.replace(/\s+/g, " ").trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}
