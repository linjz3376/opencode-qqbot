// @input:  (none)
// @output: RATE_LIMIT_RETRY_MAX, RATE_LIMIT_WAIT_CAP_MS, rateLimitWaitMs
// @pos:    qq - 限流（HTTP 429）退避口径：两种传输实现共用
//
// 429 表示请求被拒绝、未生效，重试无副作用。最多再试 2 次，单次等待封顶 30 秒。
// 平台给了 Retry-After（秒）就按它等；没给（SDK 的错误对象不带响应头）按指数退避。

export const RATE_LIMIT_RETRY_MAX = 2
export const RATE_LIMIT_WAIT_CAP_MS = 30_000

/** 第 attempt 次重试（从 0 起）前的等待毫秒数。 */
export function rateLimitWaitMs(attempt: number, retryAfterSec: number | null | undefined, baseDelayMs = 1000): number {
  if (retryAfterSec !== null && retryAfterSec !== undefined) {
    const seconds = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 1
    return Math.min(seconds, RATE_LIMIT_WAIT_CAP_MS / 1000) * 1000
  }
  return Math.min(baseDelayMs * 2 ** attempt, RATE_LIMIT_WAIT_CAP_MS)
}
