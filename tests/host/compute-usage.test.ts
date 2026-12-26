import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { COMPUTE_TASKS, type ComputeTask } from '../../src/contracts/compute.ts'
import { backgroundSession } from '../../src/host/dsh/background-model.ts'
import { currentUsageTask, withUsageTask } from '../../src/host/dsh/compute-usage.ts'
import { reportTokenUsage } from '../../src/host/dsh/token-pricing.ts'
import { createTokenUsageStore, installTokenUsageObserver } from '../../src/host/dsh/token-usage.ts'

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10, totalTokens: 180 }
const name = 'qwen3.8-flash'
const quote = (100 * 0.15 + 20 * 0.47 + 50 * 0.016 + 10 * 0.20) / 1e6

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'compute-usage-'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  let time = Date.parse('2026-12-25T23:59:59Z')
  const reopen = () => createTokenUsageStore(db, () => time)
  const store = reopen()
  const report = (days = 1) => reportTokenUsage(store, dir, days)
  return { db, dir, store, reopen, report, nextDay: () => { time += 86_400_000 } }
}

test('按日合并旧表和新账，旧调用只计入 other，重启及重复查询不重复累计', t => {
  const { db, store, reopen, dir, nextDay } = fixture(t)
  const legacy = db.prepare('INSERT INTO companion_token_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  legacy.run('2026-12-25', 'opencode-go', name, 2, 1, 100, 20, 50, 10, 180, 160)
  withUsageTask('chat', () => store.record('opencode-go', name, usage))
  store.record('opencode-go', name, usage)
  nextDay()
  reopen().record('opencode-go', name, usage, 'memory')
  for (const days of [7, 30, 7]) {
    const report = reportTokenUsage(reopen(), dir, days)
    assert.equal(report.models.length, 1)
    assert.equal(report.models[0]?.calls, 5)
    assert.equal(report.models[0]?.measuredCalls, 4)
    assert.equal(report.models[0]?.totalTokens, 720)
    assert.equal(report.models[0]?.estimatedUsd, 4 * quote)
    assert.deepEqual(report.features.map(f => [f.task, f.calls, f.costUsd, f.unpricedCalls]), [
      ['chat', 1, quote, 0], ['memory', 1, quote, 0], ['other', 3, 2 * quote, 1],
    ])
    assert.equal(report.features.reduce((n, f) => n + f.input + f.output + f.cacheRead + f.cacheWrite, 0), 720)
    assert.equal('taskModels' in report, false)
  }
  assert.deepEqual(reportTokenUsage(store, dir, 1).features, [
    { task: 'memory', calls: 1, input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: quote, unpricedCalls: 0 },
  ])
  assert.equal(db.prepare('SELECT calls FROM companion_token_usage').get()?.calls, 2)
  assert.equal('taskModels' in store.report(7), false)
  assert.equal('task' in store.report(7).models[0]!, false)
})

test('按用途复用模型别名和覆盖价，部分缺价和缺计量不吞掉其余已知费用，零价可辨', t => {
  const { store, dir, report } = fixture(t)
  withUsageTask('vision', () => {
    store.record('opencode-go-vision', name, usage)
    store.record('opencode-go-vision', name)
    store.record('fixture', 'unknown', usage)
  })
  withUsageTask('video', () => {
    store.record('custom-openai', 'clip', usage)
    store.record('custom-openai', 'clip', { inputTokens: -1, outputTokens: 0 })
  })
  const first = report()
  assert.deepEqual(first.features, [
    { task: 'vision', calls: 3, input: 200, output: 40, cacheRead: 100, cacheWrite: 20, costUsd: quote, unpricedCalls: 2 },
    { task: 'video', calls: 2, input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: null, unpricedCalls: 2 },
  ])
  writeFileSync(join(dir, 'token-prices.json'), JSON.stringify({
    'opencode-go-vision/qwen3.8-flash': { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 3 },
    'custom-openai/clip': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }))
  const priced = report()
  assert.deepEqual(priced.features.map(f => [f.costUsd, f.unpricedCalls]), [[195 / 1e6, 2], [0, 1]])
  assert.equal(priced.models.find(m => m.model === 'clip')?.priceSource, 'configured')
})

test('同用途同模型有无写缓存单价分开核算，不额外计入仅配置未调用的视觉模型', t => {
  const { store, dir } = fixture(t)
  const routes = [{ provider: 'opencode-go-vision', model: name, visionRoles: ['vision' as const] }]
  assert.deepEqual(reportTokenUsage(store, dir, 1, routes).features, [])
  withUsageTask('review', () => {
    store.record('deepseek-official', 'deepseek-flash', usage)
    store.record('deepseek-official', 'deepseek-flash', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 })
    store.record('deepseek-official', 'deepseek-flash')
  })
  const { models, features } = reportTokenUsage(store, dir, 1, routes)
  assert.equal(models.length, 2)
  assert.equal(models[0]?.estimatedUsd, features[0]?.costUsd)
  assert.equal(models[1]?.estimatedUsd, null)
  assert.deepEqual(features, [{ task: 'review', calls: 3, input: 200, output: 40, cacheRead: 100, cacheWrite: 10,
    costUsd: (100 * 0.30 + 20 * 1.20 + 50 * 0.006) / 1e6, unpricedCalls: 2 }])
})

test('同模型跨任务与旧账只加可估价分组，保留模型字段、原始计数和部分缺价覆盖', t => {
  const { db, store, reopen, dir } = fixture(t)
  const provider = 'deepseek-official', model = 'deepseek-flash'
  const legacy = db.prepare('INSERT INTO companion_token_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  legacy.run('2026-12-24', provider, model, 1, 1, 100, 20, 50, 10, 180, 160)
  legacy.run('2026-12-25', provider, model, 1, 1, 1_000_000, 0, 0, 0, 1_000_000, 0)
  store.record(provider, model, { inputTokens: 0, outputTokens: 1_000_000 }, 'chat')
  store.record(provider, model, usage, 'writing')
  const result = reportTokenUsage(reopen(), dir, 7)
  assert.deepEqual(result.models, [{
    provider, model, calls: 4, measuredCalls: 4, inputTokens: 1_000_200, outputTokens: 1_000_040,
    cacheReadTokens: 100, cacheWriteTokens: 20, totalTokens: 2_000_360, cacheKnownInputTokens: 320,
    priceSource: 'deepseek-peak', rates: { input: 0.30, output: 1.20, cacheRead: 0.006 }, estimatedUsd: 1.5,
  }])
  assert.deepEqual(result.features.map(f => [f.task, f.costUsd, f.unpricedCalls]), [
    ['chat', 1.2, 0], ['writing', null, 1], ['other', 0.3, 1],
  ])
  assert.equal(result.models[0]?.estimatedUsd, result.features.reduce((sum, f) => sum + (f.costUsd ?? 0), 0))
})

test('旧日汇总无法拆分写缓存时保留 null，明确免费分组才允许模型估价为零', t => {
  const { db, store, dir } = fixture(t)
  const provider = 'fixture', model = 'write-missing'
  writeFileSync(join(dir, 'token-prices.json'), JSON.stringify({
    'fixture/write-missing': { input: 0, output: 0, cacheRead: 0 },
  }))
  db.prepare('INSERT INTO companion_token_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('2026-12-25', provider, model, 2, 2, 100, 20, 50, 10, 180, 160)
  const legacy = { record() {}, report: (days: number) => store.report(days) }
  for (const source of [store, legacy]) {
    const view = reportTokenUsage(source, dir, 1)
    assert.equal(view.models[0]?.estimatedUsd, null)
    assert.equal(view.features[0]?.costUsd, null)
    assert.equal(view.features[0]?.unpricedCalls, 2)
  }
  store.record(provider, model, { inputTokens: 100, outputTokens: 10 }, 'other')
  const priced = reportTokenUsage(store, dir, 1)
  assert.equal(priced.models[0]?.estimatedUsd, 0)
  assert.equal(priced.features[0]?.costUsd, 0)
  assert.equal(priced.features[0]?.unpricedCalls, 2)
})

test('异步归因隔离并行任务，嵌套、抛错和同步返回不污染后续调用', async t => {
  const { store, report } = fixture(t)
  const reference = { tag: 1 }
  assert.equal(withUsageTask('review', () => reference), reference)
  await Promise.all(COMPUTE_TASKS.map((task, index) => withUsageTask(task, async () => {
    await new Promise<void>(done => setImmediate(done))
    assert.equal(currentUsageTask(), task)
    assert.throws(() => withUsageTask('repair', () => { throw new Error('synthetic') }))
    await assert.rejects(withUsageTask('review', async () => { throw new Error('synthetic') }))
    assert.equal(currentUsageTask(), task)
    store.record('custom-openai', 'same', { inputTokens: index + 1, outputTokens: 0 })
  })))
  assert.equal(currentUsageTask(), 'other')
  const result = report()
  assert.deepEqual(result.features.map(f => [f.task, f.calls, f.input, f.unpricedCalls]),
    COMPUTE_TASKS.map((task, i) => [task, 1, i + 1, 1]))
  assert.equal(result.models[0]?.calls, COMPUTE_TASKS.length)
})

test('仅识别宿主已知前缀，普通聊天、后台生成与视觉用途互不混淆', () => {
  assert.equal(currentUsageTask('companion-00000000-1111-4222-8333-123456789abc'), 'chat')
  assert.equal(currentUsageTask('companion-proactive-voice'), 'proactive')
  assert.equal(currentUsageTask('companion-vision-' + 'a'.repeat(32)), 'vision')
  for (const [purpose, task] of [
    ['coverage', 'review'], ['creative', 'writing'], ['diary', 'writing'], ['repair', 'repair'],
    ['proactive', 'proactive'], ['memory', 'memory'], ['video', 'video'],
  ] as const) assert.equal(currentUsageTask(backgroundSession(purpose)), task)
  for (const sid of ['', 'private-vision', 'anything-companion-memory-id', 'companion-unknown-1', 'companion-memory-',
    'companion-videox-123', 'companion-repair-123?chat=private']) assert.equal(currentUsageTask(sid), 'other')
})

test('真实 DSH observer 优先取调用上下文，重复帧、取消与缺用量流每次仅一笔，数据库无会话或正文', async t => {
  const { store, report, db } = fixture(t)
  const ctx = new Context()
  const runtime = new LlmRuntime(ctx)
  class Adapter extends LlmAdapter {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'usage', usage: { ...usage, inputTokens: 10, totalTokens: 90 } }
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const unregister = runtime.registerAdapter(['fixture'], new Adapter())
  const stop = installTokenUsageObserver(ctx, store)
  t.after(() => { stop(); unregister() })
  const run = async (session: string, cancel = false, provider = 'fixture') => {
    for await (const _ of runtime.stream({
      provider, model: 'example', sessionId: SessionId(session),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic-sensitive-input' }] }],
    })) { if (cancel) break }
  }
  await Promise.all([
    withUsageTask('schedule', () => run('companion-memory-private-session')),
    run('companion-memory-private-session'),
    run('companion-video-private-session', true),
    run('companion-coverage-private-session', false, 'missing'),
  ])
  withUsageTask('synthetic-sensitive-input' as ComputeTask, () => store.record('fixture', 'example', usage))
  const result = report()
  assert.deepEqual(result.features.map(f => [f.task, f.calls, f.input]), [
    ['memory', 1, 100], ['review', 1, 0], ['schedule', 1, 100], ['video', 1, 10], ['other', 1, 100],
  ])
  assert.equal(result.models.reduce((n, m) => n + m.calls, 0), 5)
  const rows = db.prepare('SELECT * FROM companion_token_usage_task').all()
  assert.doesNotMatch(JSON.stringify({ rows, result }), /private-session|synthetic-sensitive-input|companion-coverage/u)
})

test('只提供旧 report 方法的计量端口也能显示 other', t => {
  const { store, dir } = fixture(t)
  store.record('opencode-go', name, usage)
  const legacy = { record() {}, report: (days: number) => store.report(days) }
  const result = reportTokenUsage(legacy, dir, 7)
  assert.equal(result.features[0]?.task, 'other')
  assert.equal(result.features[0]?.costUsd, quote)
})

test('拒绝端点、密钥和私有会话误作模型标识，老账保留数量且仅展示安全标签', t => {
  const { db, store, report } = fixture(t)
  const secret = 'synthetic-private'
  const session = backgroundSession('memory')
  for (const model of [session, 'https://example.invalid/' + secret, 'Bearer ' + secret, 'token=' + secret,
    'C:\\' + secret, '/home/' + secret, 'sk-' + secret, 'model?key=' + secret]) {
    store.record('fixture', model, usage, 'chat')
  }
  store.record('sk-' + secret, 'example', usage)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companion_token_usage_task').get()?.n, 0)
  db.prepare('INSERT INTO companion_token_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('2026-12-25', 'fixture', 'https://example.invalid/' + secret, 1, 1, 100, 20, 50, 10, 180, 160)
  const result = report()
  assert.equal(result.models[0]?.calls, 1)
  assert.equal(result.features[0]?.task, 'other')
  assert.equal(result.features[0]?.unpricedCalls, 1)
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private|example\.invalid/u)
})

test('损坏任务名不会进入功能报表，新增记录保留互斥的输入、输出和两类缓存', t => {
  const { db, store, report } = fixture(t)
  store.record('opencode-go', name, { ...usage, totalTokens: 500 }, 'tts')
  db.prepare('UPDATE companion_token_usage_task SET task = ?').run('unsafe-task-value')
  const view = report()
  assert.doesNotMatch(JSON.stringify(view), /unsafe-task-value/u)
  assert.equal(view.models[0]?.totalTokens, 500)
  assert.deepEqual(view.features, [
    { task: 'other', calls: 1, input: 100, output: 20, cacheRead: 50, cacheWrite: 10, costUsd: quote, unpricedCalls: 0 },
  ])
})
