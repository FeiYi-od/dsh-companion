import type { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ComputeTask } from '../../contracts/compute.ts'
import { currentUsageTask, usageTask } from './compute-usage.ts'

export interface ModelUsage {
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
}

export type TaskModelUsage = ModelUsage & { readonly task: ComputeTask }

export interface TokenUsageStore {
  record(provider: string, model: string, usage?: TokenUsage, task?: ComputeTask): void
  report(days: number, byTask?: boolean): {
    readonly since: string
    readonly until: string
    readonly models: readonly ModelUsage[]
    readonly taskModels?: readonly TaskModelUsage[]
  }
}

function validCount(count: unknown): count is number {
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
}

export function validUsageModel(provider: string, model: string) {
  if (typeof provider !== 'string' || typeof model !== 'string' ||
      !/^[\w.-]{1,96}$/u.test(provider) || !model.trim() || model.length > 256) return false
  // Pricing needs the catalog ID, never a request URL, local path, credential or session label.
  const privateId = /(?:^|[^\w])(?:sk-[\w-]{10,}|ghp_\w+|bearer\s+|(?:api[_-]?key|token|authorization|cookie|password)\s*[:=])|^companion-(?:[a-z]+-)?[a-f\d-]{32,36}$/iu
  return !/[\p{C}\\?]|:\/\/|^\/|[\w.+-]+@[\w.-]+\.\w+/u.test(model) &&
    !privateId.test(provider) && !privateId.test(model)
}

function normalize(usage: TokenUsage | undefined) {
  if (usage === undefined || usage === null || !validCount(usage.inputTokens) || !validCount(usage.outputTokens)) return undefined
  if (usage.cacheReadTokens !== undefined && !validCount(usage.cacheReadTokens)) return undefined
  if (usage.cacheWriteTokens !== undefined && !validCount(usage.cacheWriteTokens)) return undefined
  const allInput = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  const calculatedTotal = allInput + usage.outputTokens
  if (!Number.isSafeInteger(calculatedTotal)) return undefined
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    read: usage.cacheReadTokens ?? 0,
    write: usage.cacheWriteTokens ?? 0,
    total: validCount(usage.totalTokens) && usage.totalTokens >= calculatedTotal ? usage.totalTokens : calculatedTotal,
    known: usage.cacheReadTokens === undefined ? 0 : allInput,
  }
}

const utcDay = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10)

export function createTokenUsageStore(db: DatabaseSync, now: () => number = Date.now): TokenUsageStore {
  // The old table stays intact. Each new call updates exactly one task bucket.
  // Separate cache writes so a missing write rate cannot hide prices for other calls.
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_token_usage (
      day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      calls INTEGER NOT NULL, measured INTEGER NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
      total INTEGER NOT NULL, cache_known_input INTEGER NOT NULL,
      PRIMARY KEY (day, provider, model)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS companion_token_usage_task (
      day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      task TEXT NOT NULL, wrote_cache INTEGER NOT NULL,
      calls INTEGER NOT NULL, measured INTEGER NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
      total INTEGER NOT NULL, cache_known_input INTEGER NOT NULL,
      PRIMARY KEY (day, provider, model, task, wrote_cache)
    ) WITHOUT ROWID
  `)
  const insert = db.prepare(`
    INSERT INTO companion_token_usage_task VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, provider, model, task, wrote_cache) DO UPDATE SET
      calls = calls + 1,
      measured = measured + excluded.measured,
      input = input + excluded.input,
      output = output + excluded.output,
      cache_read = cache_read + excluded.cache_read,
      cache_write = cache_write + excluded.cache_write,
      total = total + excluded.total,
      cache_known_input = cache_known_input + excluded.cache_known_input
  `)
  const columns = 'day, provider, model, calls, measured, input, output, cache_read, cache_write, total, cache_known_input'
  const aggregate = (byTask: boolean) => db.prepare(`
    SELECT ${byTask ? 'task,' : ''} provider, model, SUM(calls) AS calls, SUM(measured) AS measuredCalls,
      SUM(input) AS inputTokens, SUM(output) AS outputTokens,
      SUM(cache_read) AS cacheReadTokens, SUM(cache_write) AS cacheWriteTokens,
      SUM(total) AS totalTokens, SUM(cache_known_input) AS cacheKnownInputTokens
    FROM (
      SELECT 'other' AS task, ${columns} FROM companion_token_usage
      UNION ALL
      SELECT task, ${columns} FROM companion_token_usage_task
    )
    WHERE day BETWEEN ? AND ?
    GROUP BY provider, model ${byTask ? ', task, (cache_write > 0)' : ''}
    ORDER BY totalTokens DESC, provider, model
  `)
  const select = aggregate(false)
  const selectTasks = aggregate(true)
  return {
    record(provider, model, usage, task = currentUsageTask()) {
      if (!validUsageModel(provider, model)) return
      const counts = normalize(usage)
      insert.run(utcDay(now()), provider, model, usageTask(task), counts?.write ? 1 : 0, counts === undefined ? 0 : 1,
        counts?.input ?? 0, counts?.output ?? 0, counts?.read ?? 0,
        counts?.write ?? 0, counts?.total ?? 0, counts?.known ?? 0)
    },
    report(days, byTask = false) {
      const time = now()
      const length = days === 1 || days === 30 ? days : 7
      const since = utcDay(time - (length - 1) * 86_400_000)
      const until = utcDay(time)
      return {
        since, until, models: select.all(since, until) as unknown as ModelUsage[],
        ...(byTask ? { taskModels: selectTasks.all(since, until) as unknown as TaskModelUsage[] } : {}),
      }
    },
  }
}

/** Observe DSH's normalized usage before it is assembled into a session message. */
export function installTokenUsageObserver(ctx: Context, store: Pick<TokenUsageStore, 'record'>,
  observe?: (sid: string, model: string, elapsed?: number, tokens?: number) => void): () => void {
  return ctx.on('llm/stream', async function* (options, next) {
    const { provider, model } = options
    const at = Date.now()
    const sid = String(options.sessionId ?? '')
    const task = currentUsageTask(sid)
    if (sid) { try { observe?.(sid, model) } catch { /* Diagnostic only. */ } }
    let usage: TokenUsage | undefined
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'usage' && normalize(chunk.usage) !== undefined) usage = chunk.usage
        yield chunk
      }
    } finally {
      try { store.record(provider, model, usage, task) } catch { /* Model responses remain usable if accounting is unavailable. */ }
      if (sid) { try { observe?.(sid, model, Date.now() - at, usage?.totalTokens) } catch { /* Diagnostic only. */ } }
    }
  })
}
