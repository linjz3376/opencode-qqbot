// @input:  （错误消息文本）
// @output: classifyProviderError, rescueText, ProviderErrorKind
// @pos:    core - 模型侧错误救援话术（billing 余额 / quota 限额与频率 / auth 鉴权 → 可操作恢复路径）
//
// 余额/限额/鉴权类错误时，不给"处理失败：xxx"的死胡同文案，而是报出类别 + 原文摘要 + 可立即执行的恢复路径。
// 安全边界：不提供"把 key 发给 bot"的通道（模型 key 归 opencode 侧管理，bot 不经手）。

export type ProviderErrorKind = "billing" | "quota" | "auth" | null

/** 分类：402/余额不足 → billing；429/usage limit/rate limit 限额频率 → quota；401/key 失效 → auth；其余 → null */
export function classifyProviderError(message: string): ProviderErrorKind {
  const m = message.toLowerCase()
  // 优先级：明确状态码/强鉴权特征 > 限额频率 > 弱余额词 > 弱 api key 词（防 401 文案含 rate limit 被误判限额、429 含 api key 被误判鉴权）
  if (/\b402\b|payment required|insufficient balance|余额不足|额度不足/i.test(m)) return "billing"
  if (/\b401\b|unauthorized|invalid.{0,20}(key|token)|鉴权|密钥错误/i.test(m)) return "auth"
  if (/\b429\b|too many requests|\brate.?limit|\busage.?limit|freelimit|free usage|gousagelimit|insufficient_quota|exceeded.{0,30}\bquota\b|限流|频率限制|请求过于频繁/i.test(m)) return "quota"
  if (/insufficient|balance|余额|quota exceeded|credit/i.test(m)) return "billing"
  if (/api.?key/i.test(m)) return "auth"
  return null
}

/** 救援话术；kind 为 null 时返回 null（调用方走普通错误文案） */
export function rescueText(kind: ProviderErrorKind, rawMessage: string): string | null {
  if (!kind) return null
  const clipped = rawMessage.replace(/\s+/g, " ").trim()
  const raw = clipped.length > 200 ? `${clipped.slice(0, 200)}…` : clipped // 截断必带省略号
  if (kind === "quota") {
    return [
      "❌ 当前模型的调用额度/频率限额已到达上限，暂时无法继续",
      `服务端原文：${raw}`,
      "",
      "恢复方式（都不用等模型在线）——",
      "1. 换有额度的模型：发 /models 看列表，或 /models provider/id 直接切换后重发问题",
      "2. OpenCode Go 额度：在桌面端 opencode 对应工作区开启 Use balance 按量计费，或等额度窗口重置后重发",
    ].join("\n")
  }
  const head = kind === "billing" ? "❌ 当前模型的余额/额度不足，暂时无法继续对话" : "❌ 当前模型的鉴权信息失效（401/key 无效）"
  return [
    head,
    `服务端原文：${raw}`,
    "",
    "恢复方式（都不用等模型在线）——",
    "1. 换现成模型：发 /models 看列表，或 /models provider/id 直接切换",
    "2. 更新 key：在桌面端 opencode 里更新该服务的 key 后，直接重发你的问题",
  ].join("\n")
}
