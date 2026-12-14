import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validUsageModel, type ModelUsage, type TokenUsageStore } from './token-usage.ts'
import { CUSTOM_PROVIDER, type ModelRouteStore } from './model-routing.ts'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'

interface TokenRates {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite?: number
}

type PriceSource = 'mistral-list' | 'opencode-reference' | 'deepseek-peak' | 'configured'
interface Quote { readonly rates: TokenRates; readonly source: PriceSource }

// USD / 1M, checked 2026-12-14. Go subscription reference rates, not actual debits.
// https://models.opencode.ai/providers/opencode-go/
// https://github.com/anomalyco/models.dev/tree/dev/providers/opencode-go/models
// Daily aggregates cannot be split by hour. Use the peak reference for both Flash routes.
// https://api-docs.deepseek.com/quick_start/pricing/
const BUILTIN: Readonly<Record<string, Quote | undefined>> = {
  'mistral/deepseek-v4-1-flash-1017': {
    rates: { input: 0.30, output: 1.20, cacheRead: 0.007 },
    source: 'mistral-list',
  },
  'opencode-go/deepseek-v4.1-flash': {
    rates: { input: 0.30, output: 1.20, cacheRead: 0.006 },
    source: 'opencode-reference',
  },
  'deepseek-official/deepseek-flash': {
    rates: { input: 0.30, output: 1.20, cacheRead: 0.006 },
    source: 'deepseek-peak',
  },
  'opencode-go/qwen3.8-flash': {
    rates: { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.20 },
    source: 'opencode-reference',
  },
  'opencode-go/hy4-preview': {
    rates: { input: 0.834, output: 2.501, cacheRead: 0.042 },
    source: 'opencode-reference',
  },
  'opencode-go/hy4': {
    rates: { input: 0.834, output: 2.501, cacheRead: 0.042 },
    source: 'opencode-reference',
  },
  'opencode-go/hy4-flash': {
    rates: { input: 0.07, output: 0.281, cacheRead: 0.003 },
    source: 'opencode-reference',
  },
  'opencode-go/mimo-v2.6-flash': {
    rates: { input: 0.14, output: 0.28, cacheRead: 0.0028 },
    source: 'opencode-reference',
  },
}

function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000
}

function ownObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function configuredRates(dataDir: string): ReadonlyMap<string, TokenRates> {
  const prices = new Map<string, TokenRates>()
  try {
    const contents = readFileSync(join(dataDir, 'token-prices.json'))
    if (contents.length > 32_768) return prices
    for (const [key, value] of Object.entries(ownObject(JSON.parse(contents.toString('utf8'))))) {
      const { input, output, cacheRead, cacheWrite } = ownObject(value)
      if (!isRate(input) || !isRate(output) || !isRate(cacheRead) || (cacheWrite !== undefined && !isRate(cacheWrite))) continue
      prices.set(key, { input, output, cacheRead, ...(cacheWrite === undefined ? {} : { cacheWrite }) })
    }
  } catch { /* Unconfigured file. Fall back to the published catalogue. */ }
  return prices
}

function modelCost(model: ModelUsage, prices: ReadonlyMap<string, TokenRates>) {
  const key = `${model.provider}/${model.model}`
  const override = prices.get(key)
  const goAlias = model.provider === 'opencode-go-vision' || model.provider === 'opencode-go-vision-detail'
  const quote = override === undefined ? BUILTIN[goAlias ? 'opencode-go/' + model.model : key] : { rates: override, source: 'configured' as const }
  if (!quote) return { estimatedUsd: null, priceSource: null }
  const { rates, source } = quote
  if (model.measuredCalls === 0 || (model.cacheWriteTokens > 0 && rates.cacheWrite === undefined)) {
    return { estimatedUsd: null, priceSource: source, rates }
  }
  const estimatedUsd = (model.inputTokens * rates.input + model.outputTokens * rates.output
    + model.cacheReadTokens * rates.cacheRead + model.cacheWriteTokens * (rates.cacheWrite ?? 0)) / 1_000_000
  return { estimatedUsd, priceSource: source, rates }
}

type VisionRole = 'vision' | 'visionDetail' | 'video'
interface VisionInfo {
  provider: string
  model: string
  visionRoles: VisionRole[]
  imageInput?: 'supported' | 'skipped' | 'unknown'
}

// Resolve the same metadata as chat-attachments, without submitting an image or opening a stream.
export async function configuredVisionModels(routes: Pick<ModelRouteStore, 'read'>, llm?: Pick<LlmRuntime, 'resolveModelInfo'>) {
  const result: VisionInfo[] = []
  let config
  try { config = routes.read() } catch { return result }
  for (const role of ['vision', 'visionDetail', 'video'] as const) {
    const selection = config[role]
    if (!selection) continue
    const { provider, model } = selection
    if (!validUsageModel(provider, model)) continue
    const existing = result.find(row => row.provider === provider && row.model === model)
    if (existing) existing.visionRoles.push(role)
    else result.push({ provider, model, visionRoles: [role] })
  }
  await Promise.all(result.map(async row => {
    if (row.provider === CUSTOM_PROVIDER) return
    row.imageInput = 'unknown'
    if (!llm) return
    const signal = AbortSignal.timeout(1500)
    try {
      const info = await Promise.race([
        llm.resolveModelInfo(row.provider, row.model, signal),
        new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
      ])
      if (info) row.imageInput = info.inputModalities?.includes('image') ? 'supported' : 'skipped'
    } catch { /* Metadata can be offline while the local usage database is available. */ }
  }))
  return result
}

export function reportTokenUsage(store: TokenUsageStore, dataDir: string, days: number, vision: readonly VisionInfo[] = []) {
  const report = store.report(days)
  const prices = configuredRates(dataDir)
  // Keep real counts (including old models) and add missing primary routes only in this view.
  const models: (ModelUsage & Partial<VisionInfo>)[] = [...report.models]
  for (const row of vision) {
    const index = models.findIndex(m => m.provider === row.provider && m.model === row.model)
    if (index >= 0) models[index] = { ...models[index]!, ...row }
    else models.push({ ...row, calls: 0, measuredCalls: 0, inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cacheKnownInputTokens: 0 })
  }
  return { ...report, models: models.map(model => ({ ...model, ...modelCost(model, prices) })) }
}
