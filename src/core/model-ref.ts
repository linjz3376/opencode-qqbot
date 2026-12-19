// @input:  （纯函数，无依赖）
// @output: ModelRef, DEFAULT_MODEL_VARIANT, parseModelRef, modelRefId, modelRefText, storedVariantOf,
//          resolveModelVariant, variantSwitchNote, variantRefusalText
// @pos:    core - 模型引用 provider/model#variant 的解析、归一与展示（/models 与 /status 的唯一出口）
//
// 推理强度在 OpenCode 里是模型的「变体」（variant）：Model.Ref = { providerID, id, variant? }，
// 变体名取自模型目录（GET /model 的 variants[].id，如 low / high / max）。
// 2026-12-20 活服务探针（2.6.3）实证三点，决定了这里的做法：
//   ① 写入时引擎不校验变体——未知变体照样 204 并原样回读，要到下一次模型请求才失败；
//      所以切换前必须对照模型目录归一与校验（与桌面端、dsh `8df8f70` 一致）。
//   ② 大小写不归一——写 LOW 读回 LOW；这里按目录 id 不区分大小写匹配后写规范 id。
//   ③ default 是保留名：不带变体写入后回读为 default，等价于「模型默认」。

export interface ModelRef {
  providerId: string
  modelId: string
  /** 变体（推理强度）；未设置=模型默认 */
  variant?: string
}

/** 引擎保留的变体名：会话未指定变体时回读为它；写入等价于不带变体 */
export const DEFAULT_MODEL_VARIANT = "default"

/**
 * 解析三种写法：`provider/model`、`provider/model#variant`，以及强度用空格隔开的写法（provider/model + 空格 + variant）。
 * 模型 id 取第一个斜杠之后的整段；两种变体写法不混用；不合法返回 null。
 */
export function parseModelRef(value: string): ModelRef | null {
  const tokens = value.trim().split(/\s+/)
  if (tokens.length > 2 || !tokens[0]) return null
  const [head, effort] = tokens
  const hashIndex = head.indexOf("#")
  const path = hashIndex >= 0 ? head.slice(0, hashIndex) : head
  const hashVariant = hashIndex >= 0 ? head.slice(hashIndex + 1).trim() : ""
  const spaceVariant = effort?.trim() ?? ""
  if (hashVariant && spaceVariant) return null
  const slashIndex = path.indexOf("/")
  if (slashIndex <= 0 || slashIndex === path.length - 1) return null
  const providerId = path.slice(0, slashIndex).trim()
  const modelId = path.slice(slashIndex + 1).trim()
  if (!providerId || !modelId) return null
  const variant = hashVariant || spaceVariant
  return { providerId, modelId, ...(variant ? { variant } : {}) }
}

/** 不带变体的规范 id：`provider/model`（列表、存在性校验与序号选择的键） */
export function modelRefId(ref: Pick<ModelRef, "providerId" | "modelId">): string {
  return `${ref.providerId}/${ref.modelId}`
}

/** 展示用：带变体时 `provider/model#variant`，否则 `provider/model` */
export function modelRefText(ref: ModelRef): string {
  return ref.variant ? `${modelRefId(ref)}#${ref.variant}` : modelRefId(ref)
}

/** 引擎回读的变体 → 绑定里该存的值：保留名 default、空串、非字符串都算「未设置」 */
export function storedVariantOf(value: unknown): string | undefined {
  return typeof value === "string" && value && value !== DEFAULT_MODEL_VARIANT ? value : undefined
}

export type VariantResolution =
  | { ok: true; variant: string | undefined }
  /** unknown：模型有变体但不是其中之一；unsupported：模型没有变体 */
  | { ok: false; reason: "unknown" | "unsupported"; supported: string[] }

/** 用户给的变体对照模型目录归一：不区分大小写匹配成规范 id；`default` 归一为「模型默认」 */
export function resolveModelVariant(
  requested: string | undefined,
  catalogVariants: readonly string[] | undefined,
): VariantResolution {
  if (!requested) return { ok: true, variant: undefined }
  const supported = catalogVariants ? [...catalogVariants] : []
  if (requested.toLowerCase() === DEFAULT_MODEL_VARIANT) return { ok: true, variant: undefined }
  const matched = supported.find((id) => id.toLowerCase() === requested.toLowerCase())
  if (matched) return { ok: true, variant: matched }
  return supported.length
    ? { ok: false, reason: "unknown", supported }
    : { ok: false, reason: "unsupported", supported }
}

/** 切换成功回执里的推理强度说明：选了就写选的；没选而模型有变体，写明「模型默认」与可选项 */
export function variantSwitchNote(variant: string | undefined, catalogVariants: readonly string[] | undefined): string {
  if (variant) return `（推理强度 ${variant}）`
  return catalogVariants?.length ? `（推理强度：模型默认；可选 ${catalogVariants.join("、")}）` : ""
}

/** 切换被拒的回执 */
export function variantRefusalText(ref: Pick<ModelRef, "providerId" | "modelId">, failure: Extract<VariantResolution, { ok: false }>, requested: string): string {
  return failure.reason === "unknown"
    ? `推理强度不可用：${requested}\n${modelRefId(ref)} 可选：${failure.supported.join("、")}（未切换）`
    : `${modelRefId(ref)} 不支持调节推理强度（未切换）`
}
