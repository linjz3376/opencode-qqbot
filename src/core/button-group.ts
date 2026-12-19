// @input:  process.env（QQ_BUTTON_GROUP）
// @output: buttonGroupEnabled
// @pos:    core - 键盘按钮分组开关
//
// 同一张卡的按钮带相同的 group_id 时，点一个后其余由 QQ 客户端置灰（单选互斥）。平台对由实体 id
// 派生的长值（含 - 与 _）会整条拒收并静默降级纯文本（腾讯官方参考实现 dsh-qqbot #56），所以各处
// 只用固定的短纯字母常量。QQ_BUTTON_GROUP=0 关闭：平台拒收卡片时的应急开关。
export function buttonGroupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.QQ_BUTTON_GROUP ?? "").trim() !== "0"
}
