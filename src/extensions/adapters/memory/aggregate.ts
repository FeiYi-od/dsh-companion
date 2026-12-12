/**
 * 扩展适配 · 跨 Provider 聚合召回（§09.10）
 *
 * 语义（**只读**）：
 * - 聚合检索**永不写入**；它是"把已有记忆读出来"的能力，不是第二写入源。
 * - 每条命中必须保留 `providerId` 与原始来源，面板要能回答"这条记忆来自哪个后端"。
 * - 同一 `memoryId` 在多个 Provider 出现时按 `score` 取最高，**不合并正文**
 *   （合并正文会让"来源"变模糊，而来源正是聚合最需要保住的东西）。
 * - **只有 `authoritative` 参与权威召回**；`readonly` 可在显式要求时纳入；
 *   `mirror` **恒不参与权威召回**，只在 `includeMirrors: true` 时作为补充来源。
 *
 * 失败语义：单个 Provider 失败不影响整体（`degraded: true` + 计数），
 *          全部失败才返回失败；**不抛异常**。
 * 超时行为：每个 Provider 各自超时（由适配壳负责），聚合层只做整体预算裁剪。
 */
import type { CallOptions, Result } from '../../../contracts/common.ts'
import type { MemoryProvider, RecallHit, RecallRequest, RecallResult } from '../../../contracts/providers/memory.ts'
import { fail, ok } from '../../../core/memory/result.ts'

/** 聚合选项。 */
export interface AggregateRecallOptions {
  /** 是否把 `readonly` Provider 也纳入（默认 `false`：权威召回只信权威源）。 */
  readonly includeReadonly?: boolean
  /** 是否把 `mirror` Provider 纳入补充来源（默认 `false`；纳入后结果按分数混排）。 */
  readonly includeMirrors?: boolean
  /** 每个 Provider 最多取多少条（默认 20）。 */
  readonly perProviderLimit?: number
}

/** 聚合结果。 */
export interface AggregateRecallOutcome {
  readonly hits: readonly RecallHit[]
  /** 实际参与的 Provider id（按调用顺序）。 */
  readonly providerIds: readonly string[]
  /** 是否有 Provider 降级（超时/失败）。 */
  readonly degraded: boolean
  /** 失败/超时的 Provider id；面板诊断用。 */
  readonly failedProviderIds: readonly string[]
}

/** 召回结果总预算（§6.5 合计上限）。 */
const DEFAULT_TOTAL_ITEMS = 18
const DEFAULT_TOTAL_CHARS = 1100

/**
 * 跨 Provider 聚合召回。
 *
 * @param providers 已注册的 Provider（顺序即优先级，同分时前者在前）。
 * @param request 召回请求（`budget` 会作为**总预算**使用）。
 * @param options 是否纳入 readonly / mirror。
 */
export async function aggregateRecall(
  providers: readonly MemoryProvider[],
  request: RecallRequest,
  options?: AggregateRecallOptions,
): Promise<Result<AggregateRecallOutcome>> {
  const includeReadonly = options?.includeReadonly ?? false
  const includeMirrors = options?.includeMirrors ?? false
  const perProviderLimit = options?.perProviderLimit ?? 20

  const selected = providers.filter((provider) => {
    const authority = provider.capabilities.authority
    if (authority === 'authoritative') return true
    if (authority === 'readonly') return includeReadonly
    // mirror：**恒不参与权威召回**；只有显式要求时才作为补充来源
    return includeMirrors
  })

  if (selected.length === 0) {
    return ok({ hits: [], providerIds: [], degraded: false, failedProviderIds: [] })
  }

  const perProviderBudget = {
    maxItems: Math.min(perProviderLimit, Math.max(1, request.budget.maxItems)),
    maxChars: request.budget.maxChars,
  }
  const callOptions: CallOptions = { caller: { kind: 'internal' } as CallOptions['caller'] }

  const settled = await Promise.all(
    selected.map(async (provider) => {
      const providerId = provider.describe().providerId
      try {
        const result = await provider.recall({ ...request, budget: perProviderBudget }, callOptions)
        if (!result.ok) {
          // 读失败不致命：该 Provider 记为失败，其它照常
          return { providerId, hits: [] as RecallHit[], failed: true, degraded: false }
        }
        const value: RecallResult = result.value
        return { providerId, hits: value.hits, failed: false, degraded: value.degraded }
      } catch {
        return { providerId, hits: [] as RecallHit[], failed: true, degraded: false }
      }
    }),
  )

  const failedProviderIds = settled.filter((s) => s.failed).map((s) => s.providerId)
  if (failedProviderIds.length === settled.length) {
    return fail('UNAVAILABLE', 'all memory providers failed during aggregate recall', {
      retryable: true,
    })
  }

  // 去重：同 memoryId 保留最高分；不合并正文（保住来源）
  const byId = new Map<string, RecallHit>()
  const order: string[] = []
  for (const entry of settled) {
    for (const hit of entry.hits) {
      const key = String(hit.memoryId)
      const existing = byId.get(key)
      if (existing === undefined) {
        byId.set(key, hit)
        order.push(key)
        continue
      }
      if (hit.score > existing.score) byId.set(key, hit)
    }
  }

  const merged = order
    .map((key) => byId.get(key))
    .filter((hit): hit is RecallHit => hit !== undefined)
    .sort((a, b) => b.score - a.score)

  // 总预算裁剪：条数 + 字符双上限
  const hits: RecallHit[] = []
  let usedChars = 0
  for (const hit of merged) {
    if (hits.length >= request.budget.maxItems) break
    const nextChars = usedChars + hit.content.length
    if (nextChars > request.budget.maxChars && hits.length > 0) break
    hits.push(hit)
    usedChars = nextChars
  }

  return ok({
    hits,
    providerIds: settled.map((s) => s.providerId),
    degraded: settled.some((s) => s.degraded || s.failed),
    failedProviderIds,
  })
}

/** 供诊断：默认总预算常量。 */
export const AGGREGATE_DEFAULT_BUDGET = {
  maxItems: DEFAULT_TOTAL_ITEMS,
  maxChars: DEFAULT_TOTAL_CHARS,
} as const
