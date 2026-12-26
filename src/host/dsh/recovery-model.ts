import { createHash } from 'node:crypto'
import { classifyFailure, raceAgainstAbort, withTimeout } from './model-fallback.ts'
import { CUSTOM_PROVIDER, MAX_FALLBACKS, type ModelRoute, type ModelRoutePolicy } from './model-routing.ts'
import type { HealthEvent, HealthSignal } from './recovery-types.ts'

type Options = {
  now: () => number
  record: (event: HealthEvent) => void
  signal: (signal: HealthSignal) => void
}
type Budget = { timeoutMs: number; signal?: AbortSignal }
type Attempt<T> = (route: ModelRoute, signal: AbortSignal) => Promise<T | undefined>
type Health = { failures: number; nextAt: number; probing: boolean; settled: number }
type Chain = { routes: Health[]; settled: number; failed: boolean }

const maxCalls = 3
const maxPolicies = 64
const maxTimeoutMs = 120_000
const cooldownMs = 15_000
const model = { service: 'model', feature: 'model' } as const

// Pass only provider/model, even for the primary. Only the caller can supply a
// custom primary's endpoint and key. A fallback pair has no endpoint of its own.
function routesOf(policy: ModelRoutePolicy): ModelRoute[] {
  const routes: ModelRoute[] = []
  const backups = Object.hasOwn(policy, 'fallbacks') && Array.isArray(policy.fallbacks)
    ? policy.fallbacks.slice(0, MAX_FALLBACKS) : []
  for (const [index, route] of [policy, ...backups].entries()) {
    const provider = typeof route?.provider === 'string' ? route.provider.trim() : ''
    const name = typeof route?.model === 'string' ? route.model.trim() : ''
    if (!provider || !name || provider.length > 120 || name.length > 200 || /[\p{Cc}\p{Cf}]/u.test(provider + name)) {
      if (index === 0) return []
      continue
    }
    if (provider.toLowerCase() === CUSTOM_PROVIDER && (index !== 0 || provider !== CUSTOM_PROVIDER)) continue
    if (!routes.some(r => r.provider === provider && r.model === name)) {
      routes.push(Object.freeze({ provider, model: name }))
    }
  }
  return routes
}

function chainKey(policy: ModelRoutePolicy, routes: ModelRoute[]) {
  // Rotation or a changed destination must not inherit the old endpoint's outage.
  // The bounded in-memory table holds a fingerprint and counters only.
  const custom = routes[0]?.provider === CUSTOM_PROVIDER
  return createHash('sha256').update(JSON.stringify([routes, custom && policy.baseUrl, custom && policy.apiKey])).digest('hex')
}

const stop = Symbol('cancelled or terminal')
async function invoke<T>(attempt: Attempt<T>, route: ModelRoute, ms: number, outer?: AbortSignal) {
  const timer = withTimeout(ms, outer)
  try {
    // Install the abort race before user code runs, including a synchronous abort.
    const work = Promise.resolve().then(async (): Promise<T | undefined | typeof stop> => {
      if (timer.signal.aborted) return
      try {
        return await attempt(route, timer.signal)
      } catch (error) {
        // Inspect SDK error codes before raceAgainstAbort wraps non-Error rejections.
        // Discard the diagnostic, which may contain prompts or credentials.
        if (error instanceof Error && error.name === 'AbortError') return stop
        if (!classifyFailure(error).retryable) return stop
        return
      }
    })
    const result = await raceAgainstAbort(work, timer.signal)
    return timer.signal.aborted ? undefined : result
  } catch {
    // External cancellation and malformed errors stop the chain. A route
    // deadline alone lets the next explicitly configured route take over.
    if (outer?.aborted || !timer.signal.aborted) return stop
    return
  } finally {
    timer.clear()
  }
}

/** One run owns one prompt. No work, output, signal or callback is reused by a later run. */
export function createModelRecovery(opt: Options) {
  const chains = new Map<string, Chain>()
  let sequence = 0

  function state(policy: ModelRoutePolicy, routes: ModelRoute[]): Chain {
    const key = chainKey(policy, routes)
    const chain = chains.get(key) ?? {
      routes: routes.map(() => ({ failures: 0, nextAt: 0, probing: false, settled: 0 })),
      settled: 0, failed: false,
    }
    chains.delete(key)
    if (chains.size >= maxPolicies) chains.delete(chains.keys().next().value!)
    chains.set(key, chain)
    return chain
  }

  function record(action: HealthEvent['action'], phase: HealthEvent['phase'], at: number, nextAt?: number) {
    try {
      opt.record({ ...model, kind: 'model', action, phase, at, ...(nextAt === undefined ? {} : { nextAt }) })
    } catch { /* A panel failure must not trigger a second generation. */ }
  }
  function signal(state: HealthSignal['state'], at: number) {
    try { opt.signal({ ...model, state, at }) } catch { /* reporting is best effort */ }
  }

  async function run<T>(policy: ModelRoutePolicy, attempt: Attempt<T>, opts: Budget): Promise<T | undefined> {
    if (opts.signal?.aborted || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) return
    const routes = routesOf(policy)
    if (!routes.length) return
    const chain = state(policy, routes)
    const request = ++sequence
    const started = performance.now()
    const at = opt.now()
    const total = Math.min(opts.timeoutMs, maxTimeoutMs)
    const cap = policy.timeoutMs && policy.timeoutMs > 0 ? Math.min(policy.timeoutMs, total) : total
    const remaining = () => total - Math.max(performance.now() - started, opt.now() - at)
    // A lone primary always gets one chance on the next request. With backups,
    // a single new request tests each cooled route while others use healthy routes.
    const available = (health: Health) => routes.length === 1 || (!health.probing && health.nextAt <= opt.now())
    let calls = 0
    // Report the transition only once this request settles. A cancelled fallback
    // must not leave the panel stuck in 'retrying' or mark the model as down.
    const switches: { at: number; nextAt: number }[] = []
    function reportSwitches() {
      for (const entry of switches) record('fallback', 'retrying', entry.at, entry.nextAt)
    }
    for (const [i, route] of routes.entries()) {
      if (opts.signal?.aborted || calls >= maxCalls) break
      const health = chain.routes[i]!
      if (!available(health)) continue
      const slots = Math.min(maxCalls - calls, chain.routes.slice(i).filter(available).length)
      const ms = Math.ceil(Math.min(cap, remaining() / slots))
      if (ms <= 0) break

      if (calls) {
        const switchedAt = opt.now()
        const retryAt = chain.routes.find(h => h.nextAt > switchedAt)?.nextAt
        switches.push({ at: switchedAt, nextAt: retryAt ?? switchedAt })
      }
      const probe = health.failures > 0
      if (probe && routes.length > 1) health.probing = true
      calls++
      let value: T | undefined | typeof stop
      try {
        value = route.provider === CUSTOM_PROVIDER && !policy.baseUrl?.trim()
          ? undefined : await invoke(attempt, route, ms, opts.signal)
      } finally {
        if (probe) health.probing = false
      }
      if (opts.signal?.aborted || value === stop) return
      const finished = opt.now()
      const success = value !== undefined && remaining() > 0
      // A late result still belongs to its caller but cannot undo newer health evidence.
      if (request > health.settled) {
        health.settled = request
        health.failures = success ? 0 : Math.min(4, health.failures + 1)
        health.nextAt = success || routes.length === 1 ? 0 : finished + cooldownMs * 2 ** (health.failures - 1)
      }
      if (!success) continue
      if (request > chain.settled) {
        // The first successful call after restart or a change of credentials
        // may resolve a persisted incident. The ledger ignores unpaired recovery.
        const reconcile = chain.settled === 0 || chain.failed || probe
        chain.settled = request
        reportSwitches()
        if (switches.length) record('fallback', 'recovered', finished)
        else if (reconcile) record('retest', 'recovered', finished)
        chain.failed = false
        signal('ok', finished)
      }
      return value
    }
    if (calls && !opts.signal?.aborted && request > chain.settled) {
      chain.settled = request
      const finished = opt.now()
      const next = Math.min(...chain.routes.map(h => h.nextAt))
      reportSwitches()
      if (!chain.failed || routes.length > 1) {
        record(calls > 1 ? 'fallback' : 'observe', 'failed', finished, next > finished ? next : undefined)
      }
      chain.failed = true
      signal('failed', finished)
    }
    return
  }
  return { run }
}
