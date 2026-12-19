// @input:  process.env（QQ_BUTTON_GROUP）
// @output: ButtonGroupMode, buttonGroupMode, buttonGroupEnabled, approvalGroupEnabled
// @pos:    core - 键盘按钮分组开关
//
// 同一张卡的按钮带相同的 group_id 时，点一个后其余由 QQ 客户端置灰（单选互斥）。分组值只用固定的
// 短纯字母常量：由实体 id 派生的长值会被平台整条拒收并静默降级纯文本（腾讯官方参考实现 dsh-qqbot #56）。
// 平台对「分组 + 按钮」的校验比不分组严，真机判别实验定下的形状：按钮 id 只用 ASCII、卡内唯一，
// 每个按钮限点一次（click_limit），再带分组。问答卡（2026-12-19 真机通过）与审批卡（单行三键，
// 与 openclaw-qqbot 9fcfdb9 同形，owner 2026-12-19 定）都是这个形状。
// QQ_BUTTON_GROUP：未设、form、all = 分组开；0 或 off = 全关（平台拒收时的应急开关）。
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

/** 审批卡是否带分组（与问答卡同一开关；form 与 all 现在等效，保留 all 是为了不破坏已有配置） */
export function approvalGroupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return buttonGroupMode(env) !== "off"
}
