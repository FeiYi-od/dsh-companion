import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelUsage, TokenUsageStore } from './token-usage.ts'

interface TokenRates {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite?: number
}

type PriceSource = 'mistral-list' | 'opencode-reference' | 'configured'
interface Quote { readonly rates: TokenRates; readonly source: PriceSource }

// USD per 1M tokens. Go uses the public Console list as a comparison value.
const BUILTIN: Readonly<Record<string, Quote | undefined>> = {
  'mistral/deepseek-v4-1-flash-1017': {
    rates: { input: 0.30, output: 1.20, cacheRead: 0.007 },
    source: 'mistral-list',
  },
  'opencode-go/deepseek-v4.1-flash': {
    rates: { input: 0.30, output: 1.20, cacheRead: 0.006 },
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
  const quote = override === undefined ? BUILTIN[key] : { rates: override, source: 'configured' as const }
  if (quote === undefined || model.measuredCalls === 0 || (model.cacheWriteTokens > 0 && quote.rates.cacheWrite === undefined)) {
    return { estimatedUsd: null, priceSource: quote?.source ?? null }
  }
  const { rates, source } = quote
  const estimatedUsd = (model.inputTokens * rates.input + model.outputTokens * rates.output
    + model.cacheReadTokens * rates.cacheRead + model.cacheWriteTokens * (rates.cacheWrite ?? 0)) / 1_000_000
  return { estimatedUsd, priceSource: source }
}

export function reportTokenUsage(store: TokenUsageStore, dataDir: string, days: number) {
  const report = store.report(days)
  const prices = configuredRates(dataDir)
  return { ...report, models: report.models.map((model) => ({ ...model, ...modelCost(model, prices) })) }
}
