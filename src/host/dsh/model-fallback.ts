/**
 * 带替补链的模型调用（2026-11-09）。
 *
 * ## 这个文件解决的唯一问题
 *
 * 「主模型失败 5 次之后自动换下一个」。
 *
 * DSH 自己的 `retry-policy` 只做**同一 provider 内的重试**（默认 5 次），
 * 换模型这件事 DSH 不管 —— 而用户要的正是"这个模型不行就换那个"。
 *
 * ## 为什么能在插件里做
 *
 * `ctx.llm.stream(options)` 的 options 是**调用方构造的**，
 * 不是宿主 agent loop 的 deep-frozen 请求。所以改 `provider` / `model`
 * 完全合法。这是唯一能改的地方：loop 请求一旦构建就冻结，
 * 在 `llm/stream` waterfall 里改会抛错。
 *
 * ## 失败怎么分类
 *
 * ```
 * 可换模型的失败   网络错误、超时、5xx、限流、空响应、输出不是合法 JSON
 * 不该换的失败     鉴权失败（换哪个都一样）、参数错误（是代码 bug）
 * ```
 * 鉴权失败**也换**——因为不同 provider 的 key 不同，换一个可能就有 key 了。
 * 参数错误不换 —— 那是我们这个调用方写错了，换模型只是把同一个错误重复 N 次。
 */

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

import type { ModelRoute, ModelRoutePolicy } from './model-routing.ts'
import { DEFAULT_CALL_TIMEOUT_MS, DEFAULT_MAX_ATTEMPTS } from './model-routing.ts'

/** 模型流：和 `MemoryExtractionStream` 同形。 */
export type ModelStream = (options: GenerateOptions) => AsyncIterable<StreamChunk>

/**
 * 失败类别。
 *
 * 加这个字段是因为**只靠 reason 里的中文去正则匹配太脆**：
 * 2026-11-09 就踩过一次 —— `raceAgainstAbort` 抛的错被归成「被取消」，
 * 而 `allTimeout` 那条 `/超时|timeout|abort/` 匹配不到中文「被取消」，
 * 于是"全部模型都超时"被误报成 `model-error`，面板上看不出该换模型。
 *
 * 现在归因走这个显式字段，不再猜字符串。
 */
export type FailureKind =
  /** 参数错误（调用方 bug，换模型无用） */
  | 'invalid-argument'
  /** 被取消（外部主动取消，不是超时） */
  | 'cancelled'
  /** 超时（这次值得换模型/重试） */
  | 'timeout'
  /** 跑通了但输出不可用（模型没按格式走） */
  | 'invalid-output'
  /**
   * 模型自己说停下的原因不正常（如 `max-tokens` 截断）。
   *
   * 和 `invalid-output` 分开：那个是"格式不对，重试可能好"，
   * 这个是"预算不够/被拦，重试必然一样" —— 所以**不重试、直接终止**。
   */
  | 'terminal'
  /** 其它（网络、5xx、限流……） */
  | 'error'

/** 一次尝试的结果。 */
interface AttemptOutcome {
  readonly ok: boolean
  /** 失败原因（给日志和面板看）。 */
  readonly reason: string
  /** 是否值得换模型重试。 */
  readonly retryable: boolean
  readonly kind: FailureKind
}

/** 把未知错误翻译成「可换 / 不可换」。 */
export function classifyFailure(error: unknown): AttemptOutcome {
  const message = error instanceof Error ? error.message : String(error)
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : ''

  /*
   * 终止性失败（2026-11-09）：模型明确说"我停下来的原因是 X"。
   *
   * 典型是 `finish.reason.kind === 'max-tokens'` —— 输出被截断，
   * 再试 5 次还是同样被截断。这类失败**不该重试**，也不该被归成
   * "输出格式不对"（那是提示词问题，这个是预算问题）。
   *
   * 判据用显式 code，不猜字符串。
   */
  if (/TERMINAL_FINISH|MAX_TOKENS|CONTENT_FILTER/i.test(`${code} ${message}`)) {
    return { ok: false, reason: `模型提前结束：${message.slice(0, 120)}`, retryable: false, kind: 'terminal' }
  }

  /*
   * 不可换：参数错误是调用方 bug，换多少次都一样。
   * 注意 AUTH 是可换的 —— 不同 provider 的 key 不同，换一个可能就有。
   */
  if (/INVALID_ARGUMENT|INVALID_REQUEST|BAD_REQUEST|invalid.*(argument|parameter|schema)/i.test(`${code} ${message}`)) {
    return { ok: false, reason: `参数错误（换模型无用）：${message.slice(0, 120)}`, retryable: false, kind: 'invalid-argument' }
  }

  /*
   * 超时**先于**取消判断。
   *
   * `raceAgainstAbort` 抛的是 `code: 'ABORT_ERR'` —— 它既是"abort"也是"超时"。
   * 如果先命中下面的 `/ABORT|cancel/` 分支，超时会被归成"被取消（不可换）"，
   * 那正好把最该换模型的情况排除掉了。
   *
   * 判据：`withTimeout` 的 abort reason 是带「超时」字样的 Error；
   * 外部取消的 reason 通常没有。两条都认，宁可把超时判成可换。
   */
  if (/timeout|超时|timed?\s*out/i.test(`${code} ${message}`)) {
    return { ok: false, reason: `请求超时：${message.slice(0, 120)}`, retryable: true, kind: 'timeout' }
  }

  if (/ABORT|cancel|取消/i.test(`${code} ${message}`)) {
    return { ok: false, reason: '被取消', retryable: false, kind: 'cancelled' }
  }

  return { ok: false, reason: message.slice(0, 160), retryable: true, kind: 'error' }
}

/** 一整轮（主 + 替补）跑完的结果。 */
export interface FallbackOutcome<T> {
  readonly ok: boolean
  readonly value?: T
  /** 最终失败的原因。 */
  readonly reason?: string
  /** 每次尝试的轨迹 —— 面板上要显示"试了哪个模型、为什么失败"。 */
  readonly attempts: readonly {
    readonly provider: string
    readonly model: string
    readonly round: number
    readonly ok: boolean
    readonly reason?: string
    /** 失败类别；成功时为 `undefined`。 */
    readonly kind?: FailureKind
  }[]
}

/** 展开成「主模型 + 备用链」的完整顺序。 */
export function routeOrderOf(policy: ModelRoutePolicy): readonly ModelRoute[] {
  return [{ provider: policy.provider, model: policy.model }, ...(policy.fallbacks ?? [])]
}

/**
 * 按策略跑一次调用。
 *
 * `run` 拿到一个 route 就执行一次；返回 `undefined` 表示"这次跑通了但没产出"
 * （比如模型输出不是合法 JSON —— 那算失败但值得重试）。
 *
 * 顺序：
 * ```
 * 主模型 × maxAttempts
 *   → 全失败 → 备用 1 × maxAttempts
 *   → 全失败 → 备用 2 ...
 *   → 全失败 → 返回 ok:false + 完整轨迹
 * ```
 */
export async function runWithFallback<T>(
  policy: ModelRoutePolicy,
  run: (route: ModelRoute, attempt: { readonly round: number; readonly timeoutMs: number }) => Promise<T | undefined>,
  options?: { readonly signal?: AbortSignal },
): Promise<FallbackOutcome<T>> {
  const maxAttempts = policy.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const timeoutMs = policy.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
  const order = routeOrderOf(policy)

  const attempts: FallbackOutcome<T>['attempts'][number][] = []

  for (const [round, route] of order.entries()) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (options?.signal?.aborted === true) {
        return { ok: false, reason: '被取消', attempts }
      }

      try {
        const value = await run(route, { round, timeoutMs })
        if (value === undefined) {
          /*
           * 跑通了但没产出（比如模型吐了非 JSON）。
           * 记成失败但**可重试** —— 同一个模型再试一次常常就好了（模型有随机性）。
           *
           * `kind: 'invalid-output'` 是给调用方归因用的：它和"网络挂了"是两件事，
           * 面板上要能分开提示（前者多半是提示词/模型能力问题，后者是连接问题）。
           * 只靠 reason 里那句中文去正则匹配太脆 —— 加一个显式的 kind。
           */
          attempts.push({ ...route, round, ok: false, reason: '无有效输出', kind: 'invalid-output' })
          continue
        }
        attempts.push({ ...route, round, ok: true })
        return { ok: true, value, attempts }
      } catch (error: unknown) {
        const failure = classifyFailure(error)
        attempts.push({ ...route, round, ok: false, reason: failure.reason, kind: failure.kind })
        if (!failure.retryable) {
          /* 不可换的失败直接终止 —— 换模型只是把同一个错重复 N 次 */
          return { ok: false, reason: failure.reason, attempts }
        }
        /*
         * 终止性失败（2026-11-09）：模型明确说"我停下来的原因是 X"。
         *
         * 典型是 `finish.reason.kind === 'max-tokens'` —— 输出被截断，
         * 再试 5 次还是同样被截断。这类失败**不该重试**，也不该被归成
         * "输出格式不对"（那是提示词问题，这个是预算问题）。
         *
         * 直接终止并带上 kind，让调用方报 `model-error`。
         */
        if (failure.kind === 'terminal') {
          return { ok: false, reason: failure.reason, attempts }
        }
      }
    }
  }

  const last = attempts[attempts.length - 1]
  return {
    ok: false,
    reason: last?.reason ?? `全部 ${String(order.length)} 个模型都试过了`,
    attempts,
  }
}

/**
 * 给一次 `stream()` 调用加超时。
 *
 * 返回的 `signal` 在超时或外部取消时 abort —— 调用方要把它传给 `stream()`，
 * 否则模型那边不会真的停下，只是我们不等了（那会泄漏连接）。
 *
 * ## 2026-11-09 修：abort 之后必须**不再等流**
 *
 * 原来的实现只把 `signal` 传进去，然后 `await` 整个流跑完：
 *
 * ```ts
 * for await (const chunk of stream({ signal })) { ... }   // ← 卡在这里
 * ```
 *
 * 问题：`signal` 只是**通知**，一个不理会 signal 的流（真实模型连接卡住、
 * 或者测试里的 `await new Promise(() => {})`）会一直挂着 ——
 * 超时形同虚设，`extractMemoryQuotes` 永不返回。
 *
 * 修法是把"等流"和"等超时"变成**竞速**：`raceAgainstAbort()` 在 signal
 * abort 时立刻抛错，不再等流的下一个 chunk。流本身会被 signal 通知到
 * （真实实现会自己断），我们这边不等它。
 */
export function withTimeout(
  timeoutMs: number,
  outer?: AbortSignal,
): { readonly signal: AbortSignal; readonly clear: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`请求超时（${String(timeoutMs)}ms）`))
  }, timeoutMs)

  const onOuterAbort = (): void => {
    controller.abort(outer?.reason)
  }
  if (outer !== undefined) {
    if (outer.aborted) controller.abort(outer.reason)
    else outer.addEventListener('abort', onOuterAbort, { once: true })
  }

  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer)
      outer?.removeEventListener('abort', onOuterAbort)
    },
  }
}

/**
 * 让一个异步操作与 `signal` 竞速：signal 先 abort 就立刻抛错。
 *
 * 为什么需要它（而不是只把 signal 传下去）：`signal` 是**协作式**的 ——
 * 对方不检查 `signal.aborted` 就永远不会停。真实网络流通常检查，
 * 但坏掉的连接、第三方 SDK、测试替身都不保证。
 *
 * 抛出的错误带 `code: 'ABORT_ERR'`，`classifyFailure` 会识别成"被取消"，
 * 不会误判成"可换模型"。
 */
export async function raceAgainstAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError(signal)
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** 把 `signal.reason` 统一成带 `ABORT_ERR` 的 Error。 */
function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : '请求超时'
  return Object.assign(new Error(message), { code: 'ABORT_ERR' })
}
