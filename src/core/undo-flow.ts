// @input:  注入的 stage（引擎暂存回滚）与 onAbort（首次确认忙碌时的中止处置）
// @output: stageRevertWithAbort, isSessionBusyRevertError, DEFAULT_STAGE_RETRY_DELAYS_MS
// @pos:    core层 - /undo 撤销编排（对齐官方端「运行中撤销 = 先中止，再暂存回滚」）
//
// 引擎事实（本机 2.5.1 openapi）：POST /session/{id}/revert/stage 对运行中的会话返回
// 409 SessionBusyError；POST /session/{id}/interrupt 中止本进程持有的执行。
// 编排：stage 遇 409 → 仅首次中止（标记册、台账结清、后台等待在 onAbort 内处理）→
// 退避重试。之后的 409 不再中止（可能是队列下一条或他端新回合，不得误杀），退避
// 梯子走完如实失败，不提交、不改会话。

export const DEFAULT_STAGE_RETRY_DELAYS_MS = [300, 700, 1500, 3000, 5000]

/** 引擎「会话忙碌」判定：stage 的 409（错误体带 SessionBusyError）。 */
export function isSessionBusyRevertError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const body = (error as { body?: unknown }).body
  if (typeof body === "string" && body.includes("SessionBusyError")) return true
  return /^OpenCode API 409\b/.test(error.message)
}

export interface StageRevertDeps {
  /** 调引擎暂存回滚；会话运行中时抛 409 */
  stage: () => Promise<void>
  /** 首次确认忙碌时执行一次：标记册 + 台账结清 + 中止在途回合；内部异常由调用方自兜 */
  onAbort: () => Promise<void> | void
  isBusyError?: (error: unknown) => boolean
  /** 各次重试前的等待（毫秒），长度即最大重试次数 */
  delaysMs?: number[]
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
}

export type StageRevertOutcome =
  | { ok: true; aborted: boolean; attempts: number }
  | { ok: false; aborted: boolean; attempts: number; stillBusy: boolean; error: unknown }

export async function stageRevertWithAbort(deps: StageRevertDeps): Promise<StageRevertOutcome> {
  const isBusy = deps.isBusyError ?? isSessionBusyRevertError
  const delays = deps.delaysMs ?? DEFAULT_STAGE_RETRY_DELAYS_MS
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const log = deps.log ?? (() => {})
  let aborted = false
  let attempts = 0
  let lastError: unknown
  for (let i = 0; ; i++) {
    if (i > 0) await sleep(delays[i - 1] ?? 0)
    attempts++
    try {
      await deps.stage()
      return { ok: true, aborted, attempts }
    } catch (error) {
      if (!isBusy(error)) return { ok: false, aborted, attempts, stillBusy: false, error }
      lastError = error
      if (!aborted) {
        // 仅首次 409 中止：此后再忙即别的回合（队列下一条/他端输入），不得误杀
        aborted = true
        log(`[undo] 会话运行中：先中止在途回合再暂存回滚（第 ${attempts} 次 stage 遇 409）`)
        try {
          await deps.onAbort()
        } catch (abortError) {
          // 中止处置失败不阻断重试：回合可能恰好已自行结束
          log(`[undo] 中止处置异常（继续重试 stage）: ${abortError instanceof Error ? abortError.message : String(abortError)}`)
        }
      }
      if (i >= delays.length) return { ok: false, aborted, attempts, stillBusy: true, error: lastError }
      log(`[undo] stage 仍遇 409，${delays[i]}ms 后重试`)
    }
  }
}
