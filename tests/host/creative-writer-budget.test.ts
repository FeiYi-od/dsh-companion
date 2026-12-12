import assert from 'node:assert/strict'
import test from 'node:test'
import type { DiaryStream } from '../../src/host/dsh/diary-writer.ts'
import { creativeCallCost, writeCreativeDraft } from '../../src/host/dsh/creative-writer.ts'

const route = { provider: 'fixture', model: 'primary', fallbacks: [{ provider: 'fixture', model: 'backup' }] }
const draft = '标题：潮汐时刻\n\nfunction formatTide(hour, minute) {\n  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return "";\n  return String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0");\n}\nconsole.log(formatTide(8, 30));\n'
const prompt = {
  system: '请给出一个完整的离线工具。',
  user: '输入时分，输出标准格式。',
  signal: new AbortController().signal,
  maxTokens: 4_000,
  artifactKind: 'script' as const,
  maxArtifactBytes: 8_192,
}

test('备用调用继续扣除提示词和前一个调用的预算', async () => {
  const calls: { model: string; maxTokens: number }[] = []
  const stream: DiaryStream = async function* (options) {
    assert.deepEqual(options.tools, [])
    calls.push({ model: options.model, maxTokens: options.maxTokens ?? 0 })
    yield { type: 'text-delta', index: 0, text: draft }
    yield { type: 'finish', reason: { kind: options.model === 'primary' ? 'max-tokens' : 'stop' } }
  }
  const attemptTokenBudget = 2 * creativeCallCost(prompt, 0) + 5_000
  const written = await writeCreativeDraft(stream, route, { ...prompt, attemptTokenBudget })
  assert.deepEqual(calls, [{ model: 'primary', maxTokens: 4_000 }, { model: 'backup', maxTokens: 1_000 }])
  assert.ok(written.ok)
  assert.match(written.body, /function formatTide/u)
  assert.equal(written.model, 'fixture/backup')
})

test('大稿可以用足创作分配的输出额度，同时遵守路由上限和剩余总预算', async () => {
  const limits: number[] = []
  const stream: DiaryStream = async function* (options) {
    limits.push(options.maxTokens ?? 0)
    yield { type: 'text-delta', index: 0, text: draft }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  for (const [maxTokens, available] of [[0, 20_000], [6_000, 20_000], [12_000, 5_000]] as const) {
    const result = await writeCreativeDraft(stream, { ...route, maxTokens }, {
      ...prompt, maxTokens: 12_288, attemptTokenBudget: creativeCallCost(prompt, available),
    })
    assert.ok(result.ok)
  }
  assert.deepEqual(limits, [12_288, 6_000, 5_000])
})

test('预算低于一次完整调用就不请求模型', async () => {
  let requests = 0
  const stream: DiaryStream = async function* () { requests++ }
  const result = await writeCreativeDraft(stream, route, { ...prompt, attemptTokenBudget: creativeCallCost(prompt, 255) })
  assert.equal(result.ok, false)
  assert.equal(requests, 0)
})

test('供方回报超出预算就停止，且不尝试备用模型', async () => {
  let requests = 0
  const stream: DiaryStream = async function* () {
    requests++
    yield { type: 'text-delta', index: 0, text: draft }
    yield { type: 'usage', usage: { inputTokens: 19_900, outputTokens: 1_000, cacheReadTokens: 100, totalTokens: 21_000 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const result = await writeCreativeDraft(stream, route, { ...prompt, attemptTokenBudget: 20_000 })
  assert.equal(result.ok, false)
  assert.equal(requests, 1)
})


test('返回截断和产物不合规分别携带具体原因', async () => {
  const single = { ...route, fallbacks: [] }
  const truncated: DiaryStream = async function* () {
    yield { type: 'text-delta', index: 0, text: draft }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  }
  const result = await writeCreativeDraft(truncated, single, { ...prompt, attemptTokenBudget: 8000 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /返回截断/u)
  const unsafe: DiaryStream = async function* () {
    yield { type: 'text-delta', index: 0, text: 'fetch("network");' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const invalid = await writeCreativeDraft(unsafe, route, { ...prompt, attemptTokenBudget: 4000 })
  assert.equal(invalid.ok, false)
  assert.match(invalid.reason, /restricted-api.*fetch/u)
  assert.match(invalid.reason, /剩余 Token 预算不足/u)
})

test('累计记录多个模型上报的用量，单次输出越限即中止', async () => {
  const usage: number[] = []
  const requests: string[] = []
  const stream: DiaryStream = async function* ({ model, maxTokens }) {
    requests.push(model)
    yield { type: 'text-delta', index: 0, text: draft }
    yield { type: 'finish', reason: { kind: model === 'primary' ? 'max-tokens' : 'stop' } }
    const outputTokens = model === 'primary' ? 300 : (maxTokens ?? 0) + 1
    yield { type: 'usage', usage: { inputTokens: 300, outputTokens } }
  }
  const result = await writeCreativeDraft(stream, route, {
    ...prompt, attemptTokenBudget: 20_000,
    onProgress(progress) { if (progress.tokensUsed !== undefined) usage.push(progress.tokensUsed) },
  })
  assert.deepEqual(requests, ['primary', 'backup'])
  assert.deepEqual(usage, [600, 4901])
  assert.equal(result.ok, false)
  assert.match(result.reason, /超.*输出上限/u)
})
