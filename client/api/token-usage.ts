/**
 * 模型用量（陪伴面板「模型用量」页）。
 *
 * 契约（服务已定，前端不推断字段）：`call(transport, 'tokenUsage', undefined, { days })`
 * → GET /dsh-companion/models/usage，返回按「服务商 × 模型」聚合的统计。
 *
 * 两个容易读错的数：
 *   - `measuredCalls` 是「服务商有返回 usage 的请求数」，`calls` 是全部请求数；
 *     两者的差不是错误，只是服务商没报用量。
 *   - `cacheKnownInputTokens` 是「知道缓存情况的那部分输入」，命中率的分母就是它；
 *     为 0 时只能显示「—」，不能当成 0% 来报。
 */

import { COMPUTE_TASKS, type ComputeFeature, type ComputeSnapshot, type ComputeTask } from '../../src/contracts/compute.ts'
import { call, PanelApiError, type AnyTransport } from './transport.ts'

export type TokenUsageDays = 1 | 7 | 30

export type PriceSource = 'mistral-list' | 'opencode-reference' | 'deepseek-peak' | 'configured'
type VisionRole = 'vision' | 'visionDetail' | 'video'

function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export interface TokenUsageModel {
  readonly provider: string
  readonly model: string
  readonly calls: number
  readonly measuredCalls: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalTokens: number
  readonly cacheKnownInputTokens: number
  readonly estimatedUsd: number | null
  readonly priceSource: PriceSource | null
  readonly rates?: { input: number; output: number; cacheRead: number; cacheWrite?: number }
  readonly visionRoles?: readonly VisionRole[]
  readonly imageInput?: 'supported' | 'skipped' | 'unknown'
}

export interface TokenUsageSnapshot {
  readonly since: string
  readonly until: string
  readonly models: readonly TokenUsageModel[]
  readonly features?: readonly ComputeFeature[]
  readonly compute?: ComputeSnapshot
}

// 新版字段可整段缺省。出现时只读取契约内的字段，未知数值不能按零展示。
function invalidCompute(): never {
  throw new PanelApiError('BACKEND_ERROR', '功能用量或算力数据格式有误，请刷新后重试。')
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidCompute()
  return value as Record<string, unknown>
}

function rows<T>(value: unknown, parse: (row: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(value)) invalidCompute()
  return value.map(item => parse(object(item)))
}

function task(value: unknown): ComputeTask {
  return COMPUTE_TASKS.find(name => name === value) ?? invalidCompute()
}

function metric(value: unknown): number {
  return isRate(value) ? value : invalidCompute()
}

function nullableMetric(value: unknown): number | null {
  return value === null ? null : metric(value)
}

function parseFeatures(value: unknown): ComputeFeature[] {
  return rows(value, row => ({
    task: task(row.task), calls: metric(row.calls), input: metric(row.input), output: metric(row.output),
    cacheRead: metric(row.cacheRead), cacheWrite: metric(row.cacheWrite),
    costUsd: nullableMetric(row.costUsd), unpricedCalls: metric(row.unpricedCalls),
  }))
}

function parseCompute(value: unknown): ComputeSnapshot {
  const snapshot = object(value)
  const budget = object(snapshot.budget)
  const queue = object(snapshot.queue)
  const { tier, pressure } = budget
  if ((tier !== 'compact' && tier !== 'balanced' && tier !== 'performance') || typeof pressure !== 'boolean') {
    invalidCompute()
  }
  return {
    ...(snapshot.live === true ? { live: true } : {}),
    budget: {
      tier, pressure, cpuCores: metric(budget.cpuCores), cpuPercent: nullableMetric(budget.cpuPercent),
      totalMiB: metric(budget.totalMiB), availableMiB: metric(budget.availableMiB),
      gpuTotalMiB: nullableMetric(budget.gpuTotalMiB), gpuFreeMiB: nullableMetric(budget.gpuFreeMiB),
      parallel: metric(budget.parallel), gpuSlots: metric(budget.gpuSlots), cacheMiB: metric(budget.cacheMiB),
    },
    queue: {
      running: metric(queue.running), waiting: metric(queue.waiting), gpuRunning: metric(queue.gpuRunning),
      rows: rows(queue.rows, row => ({
        task: task(row.task), running: metric(row.running), waiting: metric(row.waiting),
        completed: metric(row.completed), failed: metric(row.failed),
        avgMs: metric(row.avgMs), avgWaitMs: metric(row.avgWaitMs),
      })),
    },
    routes: rows(snapshot.routes, row => {
      if (typeof row.model !== 'string') invalidCompute()
      // 路由只展示模型名，不能回显私有端点、查询串或凭据。
      const model = /:\/\/|[?@=#]|(?:bearer\s|\bsk-)/iu.test(row.model) ? '已隐藏' : row.model.trim()
      return { task: task(row.task), model }
    }),
  }
}

const NUMBER_FIELDS = [
  'calls',
  'measuredCalls',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'cacheKnownInputTokens',
] as const satisfies ReadonlyArray<keyof TokenUsageModel>

const PRICE_SOURCES: readonly PriceSource[] = ['mistral-list', 'opencode-reference', 'deepseek-peak', 'configured']

/**
 * 逐项校验：数值字段必须都是有限数。
 *
 * 不在这里「猜默认值」——缺字段的条目直接让整次读取失败并说明原因，
 * 总比把 undefined 当 0 展示成「没花 token」要好。
 */
export function parseTokenUsage(raw: unknown): TokenUsageSnapshot {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { models?: unknown }).models)) {
    throw new PanelApiError('BACKEND_ERROR', '模型用量接口没有返回模型列表。')
  }
  const record = raw as { since?: unknown; until?: unknown; models: unknown[]; features?: unknown; compute?: unknown }
  if (typeof record.since !== 'string' || typeof record.until !== 'string') {
    throw new PanelApiError('BACKEND_ERROR', '模型用量接口缺少统计时间范围。')
  }
  const models: TokenUsageModel[] = record.models.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new PanelApiError('BACKEND_ERROR', `模型用量第 ${index + 1} 项格式无法识别。`)
    }
    const item = entry as Record<string, unknown>
    if (typeof item.provider !== 'string' || typeof item.model !== 'string') {
      throw new PanelApiError('BACKEND_ERROR', `模型用量第 ${index + 1} 项缺少服务商或模型名。`)
    }
    const counts = {} as Record<(typeof NUMBER_FIELDS)[number], number>
    for (const field of NUMBER_FIELDS) {
      const value = item[field]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new PanelApiError('BACKEND_ERROR', `模型用量「${item.provider}/${item.model}」的 ${field} 不是数字。`)
      }
      counts[field] = value
    }
    const estimatedUsd = item.estimatedUsd
    if (estimatedUsd !== null && (typeof estimatedUsd !== 'number' || !Number.isFinite(estimatedUsd))) {
      throw new PanelApiError('BACKEND_ERROR', `模型用量「${item.provider}/${item.model}」的金额无法识别。`)
    }
    const priceSource = item.priceSource
    if (priceSource !== null && !PRICE_SOURCES.includes(priceSource as PriceSource)) {
      throw new PanelApiError('BACKEND_ERROR', `模型用量「${item.provider}/${item.model}」的价格来源无法识别。`)
    }
    const roles = Array.isArray(item.visionRoles)
      ? item.visionRoles.filter((role): role is VisionRole => role === 'vision' || role === 'visionDetail' || role === 'video') : []
    const imageInput = item.imageInput
    const rates = item.rates as Record<string, unknown> | undefined
    const price = rates && isRate(rates.input) && isRate(rates.output) && isRate(rates.cacheRead) &&
      (rates.cacheWrite === undefined || isRate(rates.cacheWrite))
      ? { input: rates.input, output: rates.output, cacheRead: rates.cacheRead,
        ...(rates.cacheWrite === undefined ? {} : { cacheWrite: rates.cacheWrite }) } : undefined
    return {
      provider: item.provider,
      model: item.model,
      ...(roles.length ? { visionRoles: roles } : {}),
      ...(imageInput === 'supported' || imageInput === 'skipped' || imageInput === 'unknown' ? { imageInput } : {}),
      ...(price ? { rates: price } : {}),
      ...counts,
      estimatedUsd: estimatedUsd as number | null,
      priceSource: priceSource as PriceSource | null,
    }
  })
  return {
    since: record.since, until: record.until, models,
    ...(record.features === undefined ? {} : { features: parseFeatures(record.features) }),
    ...(record.compute === undefined ? {} : { compute: parseCompute(record.compute) }),
  }
}

export async function readTokenUsage(transport: AnyTransport, days: TokenUsageDays): Promise<TokenUsageSnapshot> {
  return parseTokenUsage(await call<unknown>(transport, 'tokenUsage', undefined, { days }))
}

export async function readLiveCompute(transport: AnyTransport): Promise<ComputeSnapshot> {
  return parseCompute(await call<unknown>(transport, 'tokenUsage', undefined, { live: 1 }))
}

export function usageAccessDenied(error: unknown): boolean {
  // call 将 HTTP 401/403 转为面板错误码；IPC 也可能直接返回宿主的鉴权错误码。
  return error instanceof PanelApiError &&
    ['UNAUTHORIZED', 'UNAUTHENTICATED', 'FORBIDDEN', 'FORBIDDEN_SCOPE', 'ROLE_TOO_LOW',
      'IPC_SENDER_REJECTED', 'IPC_NONCE_INVALID', 'ORIGIN_NOT_ALLOWED', 'CSRF_FAILED',
      'SESSION_EXPIRED', 'AUTH_REQUIRED', '401', '403'].includes(error.code)
}
