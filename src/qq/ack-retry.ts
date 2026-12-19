// @input:  (none)
// @output: acknowledgeWithAuthRetry
// @pos:    qq - 互动回应的鉴权失败重试：两种传输实现共用的一份策略
//
// 平台规定同一条互动只能回应一次。鉴权失败（token 在取用之间失效）时平台没有受理这次回应，
// 所以清缓存重取后重试一次不违反该规定；非鉴权失败原样抛出。

export interface AckRetryDeps {
  interactionId: string
  /** 发一次回应 */
  send: () => Promise<void>
  /** 清 token 缓存，随后由 send 重取 */
  clearCache: () => void
  isAuthFailure: (error: unknown) => boolean
  warn: (line: string) => void
}

export async function acknowledgeWithAuthRetry(deps: AckRetryDeps): Promise<void> {
  try {
    await deps.send()
  } catch (error) {
    if (!deps.isAuthFailure(error)) throw error
    deps.warn(`互动 ACK 鉴权失败，清缓存重取后重试一次: /interactions/${deps.interactionId}`)
    deps.clearCache()
    await deps.send()
  }
}
