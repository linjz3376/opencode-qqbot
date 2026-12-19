// @input:  process.env（QQ_BUTTON_GROUP）
// @output: buttonGroupMode, buttonGroupEnabled
// @pos:    core - 键盘按钮分组开关
//
// 同一张卡的按钮带相同的 group_id 时，点一个后其余由 QQ 客户端置灰（单选互斥）。分组值只用固定的
// 短纯字母常量：由实体 id 派生的长值会被平台整条拒收并静默降级纯文本（腾讯官方参考实现 dsh-qqbot #56）。
// 平台对「分组 + 按钮」的校验比不分组严，真机判别实验的结论决定各卡默认值：
// - 问答卡（单行或每行 2 个）：按钮 id 只用 ASCII、每个按钮限点一次（click_limit）后带分组；
// - 审批卡（2×2 布局）：带分组曾被平台以「rows.buttons.id 无效」拒收，默认不分组，QQ_BUTTON_GROUP=all 才开。
// QQ_BUTTON_GROUP：未设或 form = 只给问答卡分组；all = 问答卡与审批卡；0 或 off = 都不分组。
export type ButtonGroupMode = "off" | "form" | "all"

export function buttonGroupMode(env: NodeJS.ProcessEnv = process.env): ButtonGroupMode {
  const raw = (env.QQ_BUTTON_GROUP ?? "").trim().toLowerCase()
  if (raw === "0" || raw === "off") return "off"
  if (raw === "all") return "all"
  return "form"
}

/** 问答卡是否带分组 */
export function buttonGroupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return buttonGroupMode(env) !== "off"
}
