/**
 * 记忆核心 · 契约结果信封与错误构造
 *
 * 依据：`src/contracts/common.ts` 的 `Result<T>` / `CompanionError` / `CompanionErrorCode`。
 *
 * 作用域：默认记忆服务内部把"可预期的业务失败"包成 `Result`，**不用异常传递业务失败**。
 * 异常只留给真正的编程错误（契约违例、不变量被破坏）。
 *
 * 失败语义：`fail()` 产出的 `error.message` **不得**包含正文、凭据、文件路径（§13.5）。
 * 超时行为：超时统一用 `code: 'TIMEOUT'`；写入路径超时用 `'UNCERTAIN_RESULT'`（§09.11）。
 */
import type { CompanionError, CompanionErrorCode, Result } from '../../contracts/common.ts'

/** 成功分支。 */
export function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

/**
 * 失败分支。
 *
 * @param code 契约错误码（不得自造）。
 * @param message 面向开发者的一句话；**不含正文/凭据/路径**。
 * @param extra 可选的 `retryable` / `resource` / `detail`。
 */
export function fail<T>(
  code: CompanionErrorCode,
  message: string,
  extra?: {
    readonly retryable?: boolean
    readonly retryAfterMs?: number
    readonly resource?: string
    readonly detail?: Readonly<Record<string, string | number | boolean>>
  },
): Result<T> {
  const error: CompanionError = {
    code,
    message,
    // 缺省不可重试：宁可让调用方显式声明，也不要让写路径被自动重试放大成双写。
    retryable: extra?.retryable ?? false,
    ...(extra?.retryAfterMs === undefined ? {} : { retryAfterMs: extra.retryAfterMs }),
    ...(extra?.resource === undefined ? {} : { resource: extra.resource }),
    ...(extra?.detail === undefined ? {} : { detail: extra.detail }),
  }
  return { ok: false, error }
}

/** 读路径超时：允许重试（读是幂等的）。 */
export function readTimeout<T>(operation: string, timeoutMs: number): Result<T> {
  return fail<T>('TIMEOUT', `${operation} timed out after ${String(timeoutMs)}ms`, {
    retryable: true,
    retryAfterMs: 0,
    detail: { operation, timeoutMs },
  })
}

/**
 * 写路径超时：**结果不确定**，必须按同一幂等键重试同一后端（§09.11）。
 *
 * 为什么单列一个函数：这个语义最容易被写成普通 `TIMEOUT` 然后被上层自动切后端重试，
 * 直接产出双份记录。用独立函数名把语义钉在调用点上。
 */
export function writeUncertain<T>(operation: string, idempotencyKey: string): Result<T> {
  return fail<T>(
    'UNCERTAIN_RESULT',
    `${operation} result is uncertain; retry the same backend with the same idempotency key`,
    { retryable: false, detail: { operation, idempotencyKey } },
  )
}

/** 乐观并发冲突：调用方必须重新读取后再试，**不得**自动"读到最新再写"。 */
export function revisionConflict<T>(
  memoryId: string,
  expectedRevision: number,
  currentRevision: number,
): Result<T> {
  return fail<T>('CONFLICT_REVISION', 'expected revision does not match current revision', {
    retryable: false,
    resource: memoryId,
    detail: { expectedRevision, currentRevision },
  })
}
