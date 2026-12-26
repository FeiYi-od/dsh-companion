import assert from 'node:assert/strict'
import test from 'node:test'
import { getEventListeners } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { createRecoveryLedger } from '../../src/host/dsh/recovery-ledger.ts'
import { createModelRecovery } from '../../src/host/dsh/recovery-model.ts'
import { CUSTOM_PROVIDER, type ModelRoute, type ModelRoutePolicy } from '../../src/host/dsh/model-routing.ts'
import type { HealthEvent, HealthSignal } from '../../src/host/dsh/recovery-types.ts'

const main = { provider: 'host', model: 'primary' }
const first = { provider: 'alt', model: 'backup' }
const second = { provider: 'alt', model: 'next' }
const policy: ModelRoutePolicy = { ...main, fallbacks: [first] }
const budget = { timeoutMs: 10_000 }
function fixture() {
  let at = 1_800_000_000_000
  const events: HealthEvent[] = []
  const states: HealthSignal[] = []
  const now = () => at
  const api = createModelRecovery({ now, record: e => events.push(e), signal: s => states.push(s) })
  return { ...api, events, states, now, tick: (ms: number) => { at += ms } }
}

function deferred<T>() {
  let done!: (value: T) => void
  const promise = new Promise<T>(resolve => { done = resolve })
  return { promise, done }
}

test('健康主路由只调用一次，保留泛型结果，面板回调失败不重复生成', async () => {
  const api = createModelRecovery({ now: () => 10, record() { throw Error() }, signal() { throw Error() } })
  let calls = 0
  const result = await api.run(policy, async (route, signal) => {
    assert.deepEqual(route, main)
    assert.equal(signal.aborted, false)
    calls++
    return false
  }, budget)
  assert.equal(result, false)
  assert.equal(calls, 1)
})

test('仅尝试显式有效模型对，去重且每轮最多三次，不借用自定义端点凭据', async () => {
  const f = fixture()
  const key = 'fake-credential'
  const baseUrl = 'https://synthetic.invalid/private'
  const custom = { provider: CUSTOM_PROVIDER, model: 'private-model', baseUrl, apiKey: key }
  const untrusted = { ...first, apiKey: 'second-secret', baseUrl, fallbacks: [main] }
  const selected: ModelRoutePolicy = {
    ...custom, maxAttempts: 20,
    fallbacks: [{ ...custom, model: 'other' }, { provider: '', model: 'bad' }, untrusted, first, second, main],
  }
  const calls: ModelRoute[] = []
  const value = await f.run(selected, async route => {
    calls.push(route)
    if (route.model === custom.model) throw Error('503 ' + key + ' ' + baseUrl + ' synthetic-prompt')
    return route.model === second.model ? 0 : undefined
  }, budget)
  assert.equal(value, 0)
  assert.deepEqual(calls, [{ provider: CUSTOM_PROVIDER, model: custom.model }, first, second])
  assert.equal(f.states.at(-1)?.state, 'ok')
  assert.equal(f.events[0]?.phase, 'retrying')
  assert.equal(f.events.at(-1)?.phase, 'recovered')
  assert.equal(f.events.at(-1)?.action, 'fallback')
  for (const record of [...f.events, ...f.states]) {
    assert.equal(record.service, 'model')
    assert.equal(record.feature, 'model')
    assert.doesNotMatch(JSON.stringify(record), /private|synthetic|secret|credential|503|primary|backup|https/iu)
  }
  const rest: ModelRoute[] = []
  await f.run({ ...main, fallbacks: [first, second, { ...first, model: 'third' }] }, async r => {
    rest.push(r)
    return undefined
  }, budget)
  assert.deepEqual(rest, [main, first, second])
})

test('没有可用备用时不长时间停用主模型，重复失败收敛，成功后恢复', async () => {
  const f = fixture()
  const calls: ModelRoute[] = []
  const single = { ...main, fallbacks: [main, { provider: CUSTOM_PROVIDER, model: 'missing' }] }
  for (let i = 0; i < 4; i++) {
    assert.equal(await f.run(single, async route => { calls.push(route); return undefined }, budget), undefined)
  }
  assert.deepEqual(calls, [main, main, main, main])
  assert.equal(f.events.length, 1)
  assert.equal(f.events[0]?.phase, 'failed')
  assert.equal(f.states.at(-1)?.state, 'failed')
  assert.equal(await f.run(single, async () => '新任务', budget), '新任务')
  assert.equal(f.events.at(-1)?.phase, 'recovered')
  assert.equal(f.states.at(-1)?.state, 'ok')
})

test('冷却期间使用可用备用，新请求复测主模型，成功即回切，旧任务不回放', async () => {
  const f = fixture()
  const calls: string[] = []
  const call = (id: string, primaryWorks: boolean) => f.run(policy, async r => {
    calls.push(id + '/' + r.model)
    return r.model === main.model && !primaryWorks ? undefined : { id }
  }, budget)
  assert.deepEqual(await call('a', false), { id: 'a' })
  const retryAt = f.events[0]?.nextAt
  assert.ok(retryAt && retryAt > f.now())
  f.tick(retryAt - f.now() - 1)
  assert.deepEqual(await call('b', true), { id: 'b' })
  f.tick(1)
  assert.deepEqual(await call('c', true), { id: 'c' })
  assert.deepEqual(await call('d', true), { id: 'd' })
  assert.deepEqual(calls, ['a/primary', 'a/backup', 'b/backup', 'c/primary', 'd/primary'])
  assert.equal(f.events.at(-1)?.action, 'retest')
})

test('整链失败后有界退避；删除备用、切换地址、换密钥或重建实例即按新配置生效', async () => {
  const f = fixture()
  const base = { ...policy, provider: CUSTOM_PROVIDER, baseUrl: 'https://a.invalid/', apiKey: 'dummy-one' }
  const calls: string[] = []
  const fail = async (r: ModelRoute) => { calls.push(r.model); throw Error('503') }
  await f.run(base, fail, budget)
  assert.equal(f.events.at(-1)?.phase, 'failed')
  const until = f.events.at(-1)?.nextAt
  assert.ok(until && until > f.now())
  await f.run({ ...base }, fail, budget)
  assert.deepEqual(calls, ['primary', 'backup'])
  for (const other of [{ ...base, fallbacks: [] }, { ...base, apiKey: 'dummy-two' }, { ...base, baseUrl: 'https://b.invalid/' }]) {
    assert.equal(await f.run(other, async r => r.model, budget), 'primary')
  }
  assert.equal(await fixture().run(base, async r => r.model, budget), 'primary')
  f.tick(until - f.now())
  await f.run(base, fail, budget)
  assert.ok(f.events.at(-1)!.nextAt! - f.now() > until - 1_800_000_000_000)
  f.tick(180_000)
  assert.equal(await f.run(base, async r => r.model, budget), 'primary')
  assert.equal(f.events.at(-1)?.phase, 'recovered')
})

test('外部取消立即停止，不走备用、不计故障、释放外部监听器', async () => {
  const f = fixture()
  const cancel = new AbortController()
  const opts = { ...budget, signal: cancel.signal }
  const started = deferred<AbortSignal>()
  const late = deferred<string>()
  const calls: string[] = []
  const work = f.run(policy, async (route, signal) => {
    calls.push(route.model)
    started.done(signal)
    return late.promise
  }, opts)
  const signal = await started.promise
  cancel.abort('private-cancel-reason')
  assert.equal(await work, undefined)
  assert.equal(signal.aborted, true)
  assert.equal(getEventListeners(cancel.signal, 'abort').length, 0)
  assert.equal(await f.run(policy, async () => { calls.push('cancelled'); return 'late' }, opts), undefined)
  late.done('旧答案')
  assert.deepEqual(calls, ['primary'])
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.states, [])
  assert.equal(await f.run(policy, async r => r.model, budget), 'primary')
})

test('切换中同步取消也不遗留重试中的事件，后续备用不会启动', async () => {
  const f = fixture()
  const parent = new AbortController()
  const calls: string[] = []
  const result = await f.run({ ...main, fallbacks: [first, second] }, async route => {
    calls.push(route.model)
    if (route.model === first.model) parent.abort()
    throw Error('拒绝')
  }, { ...budget, signal: parent.signal })
  assert.equal(result, undefined)
  assert.deepEqual(calls, ['primary', 'backup'])
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.states, [])
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
})

test('单次预算到期会中止忽略信号的流，保留备用时间，迟到结果不串入下一任务', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  const started = deferred<AbortSignal>()
  const late = deferred<string>()
  const calls: string[] = []
  const work = f.run(policy, async (route, signal) => {
    calls.push(route.model)
    if (route.model === main.model) {
      started.done(signal)
      return late.promise
    }
    return '本次备用'
  }, { timeoutMs: 2000 })
  const signal = await started.promise
  f.tick(1000)
  t.mock.timers.tick(1000)
  assert.equal(await work, '本次备用')
  assert.equal(signal.aborted, true)
  assert.deepEqual(calls, ['primary', 'backup'])
  late.done('过期回复')
  assert.equal(await f.run(policy, async () => '另一条请求', budget), '另一条请求')
})

test('不接受无效预算，超出总时限不再启动备用，单路由超时也能结束', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  const calls: string[] = []
  const run = (timeoutMs: number) => f.run(policy, async r => {
    calls.push(r.model)
    f.tick(2000)
    return '超过截止时间'
  }, { timeoutMs })
  for (const n of [NaN, Infinity, 0, -10]) assert.equal(await run(n), undefined)
  assert.equal(await run(2000), undefined)
  assert.deepEqual(calls, ['primary'])
  const started = deferred<AbortSignal>()
  const stuck = f.run({ ...main, timeoutMs: 250 }, async (_, signal) => {
    started.done(signal)
    return new Promise<never>(() => {})
  }, budget)
  const signal = await started.promise
  t.mock.timers.tick(250)
  assert.equal(await stuck, undefined)
  assert.equal(signal.aborted, true)
})

test('拒绝生成、参数错误及主动中断不能换模型重试，也不污染冷却状态', async () => {
  const f = fixture()
  const calls: string[] = []
  for (const error of [Error('CONTENT_FILTER'), Error('INVALID_ARGUMENT'), { code: 'CONTENT_FILTER' }, new DOMException('停止', 'AbortError')]) {
    assert.equal(await f.run(policy, async r => { calls.push(r.model); throw error }, budget), undefined)
  }
  assert.deepEqual(calls, ['primary', 'primary', 'primary', 'primary'])
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.states, [])
})

test('同一冷却路由只允许一个复测，新请求独立生成，不共享进行中的回复', async () => {
  const f = fixture()
  await f.run(policy, async r => r.model === 'primary' ? undefined : '初始备用', budget)
  f.tick(60_000)
  const started = deferred<string>()
  const probe = deferred<string>()
  const task = f.run(policy, async r => { started.done(r.model); return probe.promise }, budget)
  assert.equal(await started.promise, 'primary')
  const separate = await f.run(policy, async r => '乙/' + r.model, budget)
  assert.equal(separate, '乙/backup')
  probe.done('甲/primary')
  assert.equal(await task, '甲/primary')
  assert.equal(await f.run(policy, async r => r.model, budget), 'primary')
})

test('先发任务迟到的失败不能盖过新任务成功，也不会复用新任务的结果', async () => {
  const f = fixture()
  const older = deferred<undefined>()
  const started = deferred<void>()
  const pending = f.run(policy, async r => {
    if (r.model !== main.model) return '早期任务自己的备用'
    started.done()
    return older.promise
  }, budget)
  await started.promise
  assert.equal(await f.run(policy, async () => '新任务', budget), '新任务')
  const current = [...f.events]
  older.done(undefined)
  assert.equal(await pending, '早期任务自己的备用')
  assert.equal(await f.run(policy, async r => r.model, budget), 'primary')
  assert.deepEqual(f.events, current)
})

test('内存台账记录实际备用尝试，重启后首次成功可关闭遗留故障，健康调用不产生虚假故障', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const ledger = createRecoveryLedger(db)
  let at = 10_000
  const build = () => createModelRecovery({ now: () => at, record: ledger.record, signal: ledger.signal })
  const f = build()
  const routes = { ...policy, fallbacks: [first, second] }
  await f.run(routes, async () => 'ok', budget)
  assert.deepEqual(ledger.snapshot().incidents, [])
  await f.run(routes, async route => route.model === second.model ? 'ok' : undefined, budget)
  assert.equal(ledger.current('model', 'model')?.attempts, 2)
  assert.equal(ledger.snapshot().resolved, 1)
  at += 60_000
  await f.run(routes, async () => undefined, budget)
  assert.equal(ledger.snapshot().open, 1)
  at++
  await build().run(routes, async () => 'ok', budget)
  assert.equal(ledger.snapshot().open, 0)
  assert.equal(ledger.snapshot().signals[0]?.state, 'ok')
})
