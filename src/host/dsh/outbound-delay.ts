/**
 * 出站打字延迟（2026-11-09）。
 *
 * ## 之前为什么接不上
 *
 * 上一轮我说"真实回复由宿主的 `send_message` 直接发出，插件抓不到那一刻"。
 * **那句话是错的** —— 宿主确实没有"出站钩子"，但 `send_message` 是**工具**，
 * 而 `tools/execute` 是能拦截工具执行的瀑布钩子：
 *
 * ```ts
 * 'tools/execute'(exec, next) => Promise<Result>
 * ```
 *
 * 所以在 `next()` 之前等一下，就是真诚的"打完字再发" —— 不需要宿主配合。
 *
 * ## 边界
 *
 * ```
 * 只拦 send_message        别的工具（读文件、搜索）不该被拖慢
 * 只对陪伴 agent 生效       不拖累宿主自己的其他会话
 * 只延迟、不改内容           `next()` 原样放行，不动参数
 * ```
 *
 * ## 为什么延后的是"打字"而不是"整轮"
 *
 * 因为一轮里可能调好几次工具（先搜索、再总结、再发）。**只有发消息那一刻**
 * 才该等打字时间，前面的工具调用等的是"想"的时间（那在入站时已经等过了）。
 */

import type { Context } from '@deepseek-ai/cordis'

import { planTurnTiming } from '../../core/turn/turn-timing.ts'
import { realSleep, type Sleeper } from '../../core/turn/typing-time.ts'

/**
 * 从工具参数里抠出"要发的正文"。
 *
 * 不写死字段名 —— 不同版本的 `send_message` 可能用 `text` / `message` /
 * `content` / `segments`。策略是**取最长的那个字符串**，因为正文一定最长。
 */
export function extractOutboundText(args: unknown): string {
  if (typeof args === 'string') return args.trim()
  if (typeof args !== 'object' || args === null) return ''

  const record = args as Record<string, unknown>
  let longest = ''

  /*
   * 深度 5 层：`{ data: { segments: [{ text: '正文' }] } }` 是第 4 层，
   * 再深一层留给包了一层的变体。
   */
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5) return
    if (typeof value === 'string') {
      if (value.length > longest.length) longest = value
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value as Record<string, unknown>)) visit(item, depth + 1)
    }
  }

  visit(record, 0)
  return longest.trim()
}

export interface OutboundDelayOptions {
  /**
   * 只对这些工具名生效。
   *
   * 默认只 `send_message` —— 别的工具等打字时间是没道理的。
   */
  readonly toolNames?: readonly string[]
  /** 只对满足条件的 agent 生效（陪伴会话）。省略时对所有 agent 生效。 */
  readonly appliesTo?: (agentId: string) => boolean
  /** 取当前人设（决定打字速度）。 */
  readonly character?: () => unknown
  /** 可注入的 sleep（测试用）。 */
  readonly sleep?: Sleeper
  /** 随机源。 */
  readonly random?: () => number
  /** 上限（毫秒）。默认 120 秒 —— 超过说明回复太长，该分段。 */
  readonly maxDelayMs?: number
  /** 日志出口。 */
  readonly log?: (message: string) => void
}

export interface OutboundDelayHandle {
  /** 卸钩子。 */
  dispose(): void
  /** 累计延迟了多少次 / 多少毫秒（面板与排障用）。 */
  stats(): { readonly count: number; readonly totalMs: number }
}

const DEFAULT_TOOL_NAMES: readonly string[] = ['send_message']

/** Preserve character-to-character differences while tapering long generated replies. */
export function platformTypingMs(text: string, character: unknown): number {
  const { typeMs } = planTurnTiming({ incoming: '', reply: text, character })
  return Math.round(8000 * -Math.expm1(-typeMs / 8000))
}

/**
 * 装出站延迟钩子。
 *
 * 用 `ctx.on('tools/execute', ...)` —— 这是宿主给的瀑布钩子，`next()` 之前
 * 做异步等待是允许的（签名返回 `Promise`）。
 */
export function installOutboundDelay(ctx: Context, options: OutboundDelayOptions = {}): OutboundDelayHandle {
  const toolNames = new Set(options.toolNames ?? DEFAULT_TOOL_NAMES)
  const sleep = options.sleep ?? realSleep
  const random = options.random ?? Math.random
  const maxDelayMs = Math.max(0, options.maxDelayMs ?? 120_000)
  const log = options.log

  let count = 0
  let totalMs = 0

  /*
   * 宿主不给 `tools/execute` 类型时的兜底 —— 用宽类型挂上去。
   * 钩子签名是 `(exec, next) => Promise<Result>`。
   */
  const on = (ctx as unknown as {
    on?: (event: string, listener: (...args: never[]) => unknown) => (() => void) | void
  }).on

  if (typeof on !== 'function') {
    log?.('outbound-delay：宿主没有 ctx.on，跳过（打字延迟不生效）')
    return { dispose: () => undefined, stats: () => ({ count, totalMs }) }
  }

  const disposer = on.call(ctx, 'tools/execute', async (...raw: never[]) => {
    const exec = raw[0] as { name?: unknown; arguments?: unknown; agent?: { id?: unknown } } | undefined
    const next = raw[1] as (() => Promise<unknown>) | undefined

    /* 不是我们要拦的工具 → 原样放行 */
    const toolName = typeof exec?.name === 'string' ? exec.name : ''
    if (!toolNames.has(toolName) || typeof next !== 'function') {
      return next === undefined ? undefined : await next()
    }

    /* agent 过滤：只对陪伴会话生效 */
    if (options.appliesTo !== undefined) {
      const agentId = exec?.agent?.id === undefined ? '' : String(exec.agent.id)
      if (!options.appliesTo(agentId)) return await next()
    }

    const text = extractOutboundText(exec?.arguments)
    if (text.length === 0) return await next()

    /*
     * 只算"打"这一段 —— 读和想已经在入站时等过了。
     * `incoming: ''` 让 readMs/thinkMs 归零，只剩 typeMs。
     */
    const timing = planTurnTiming({
      incoming: '',
      reply: text,
      ...(options.character === undefined ? {} : { character: options.character() }),
      random,
    })

    const delay = Math.min(maxDelayMs, timing.typeMs)
    if (delay <= 0) return await next()

    log?.(`outbound-delay：${text.length} 字，等 ${String(delay)}ms 再发（${timing.reasons.type}）`)
    await sleep(delay)
    count += 1
    totalMs += delay

    return await next()
  })

  return {
    dispose: () => {
      if (typeof disposer === 'function') disposer()
    },
    stats: () => ({ count, totalMs }),
  }
}
