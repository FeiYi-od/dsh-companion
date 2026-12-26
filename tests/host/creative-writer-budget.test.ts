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
const singleRoute = { ...route, fallbacks: [] }

function requestDetails(options: Parameters<DiaryStream>[0]) {
  const part = options.messages[0]?.content[0]
  assert.ok(part?.type === 'text')
  const system = options.system ?? ''
  const user = part.text
  const limit = options.maxTokens ?? 0
  return { model: options.model, system, user, limit, reserved: creativeCallCost({ system, user }, limit) }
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

test('按产物类型开放单次输出额度，脚本和小游戏 32K，文字作品 16K', async () => {
  const limits: number[] = []
  const game = '<!doctype html><html><head></head><body><script>console.log(1)</script></body></html>'
  for (const artifactKind of ['script', 'game', 'fiction', 'essay', 'cultivation'] as const) {
    const stream: DiaryStream = async function* ({ maxTokens }) {
      limits.push(maxTokens ?? 0)
      yield { type: 'text-delta', index: 0, text: artifactKind === 'game' ? game : draft }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const result = await writeCreativeDraft(stream, singleRoute, {
      ...prompt, artifactKind, maxTokens: 32_000, attemptTokenBudget: 36_000,
    })
    assert.ok(result.ok)
  }
  assert.deepEqual(limits, [32_000, 32_000, 16_384, 16_384, 16_384])
})

test('截断后在同一模型接续，保留接缝空白，单独计时并按实报超出预留的部分扣减下次额度', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = '标题：潮汐时刻\n\nconst name = "北岸 '
  const ending = ' 夜潮";\nconsole.log(name);'
  const calls: ReturnType<typeof requestDetails>[] = []
  const usage: number[] = []
  const stream: DiaryStream = async function* (options) {
    calls.push(requestDetails(options))
    assert.deepEqual(options.tools, [])
    t.mock.timers.tick(119_999)
    assert.equal(options.signal?.aborted, false)
    const initial = calls.length === 1
    yield { type: 'text-delta', index: 0, text: initial ? first : ending }
    yield { type: 'finish', reason: { kind: initial ? 'max-tokens' : 'stop' } }
    yield { type: 'usage', usage: initial
      ? { inputTokens: 4_300, outputTokens: 4_000, cacheReadTokens: 120, cacheWriteTokens: 80 }
      : { inputTokens: 100, outputTokens: 50 } }
  }
  const result = await writeCreativeDraft(stream, { ...route, timeoutMs: 1_000 }, {
    ...prompt, attemptTokenBudget: 12_000,
    onProgress(progress) { if (progress.tokensUsed !== undefined) usage.push(progress.tokensUsed) },
  })
  assert.deepEqual(result, { ok: true, model: 'fixture/primary', title: '潮汐时刻', body: 'const name = "北岸  夜潮";\nconsole.log(name);' })
  assert.deepEqual(calls.map(call => call.model), ['primary', 'primary'])
  assert.match(calls[1]!.system, /续写/u)
  assert.ok(calls[1]!.user.endsWith(first))
  assert.ok(calls[0]!.reserved < 8_500)
  assert.equal(calls[1]!.reserved, 12_000 - 8_500)
  assert.deepEqual(usage, [8_500, 8_650])
})

test('文字稿即使首段能过校验也接续，只传完整字符组成的末尾摘录，两次都遵守路由上限', async () => {
  const first = '标题：雨季\n\n' + '雨🌧'.repeat(800) + '他打开窗，'
  const calls: ReturnType<typeof requestDetails>[] = []
  const stream: DiaryStream = async function* (options) {
    calls.push(requestDetails(options))
    yield { type: 'text-delta', index: 0, text: calls.length === 1 ? first : '天放晴了。' }
    yield { type: 'finish', reason: { kind: calls.length === 1 ? 'max-tokens' : 'stop' } }
  }
  const result = await writeCreativeDraft(stream, { ...route, maxTokens: 1_000 }, {
    ...prompt, artifactKind: 'fiction', attemptTokenBudget: 24_000,
  })
  assert.ok(result.ok)
  assert.equal(result.body, first.split('\n\n')[1] + '天放晴了。')
  assert.deepEqual(calls.map(call => call.limit), [1_000, 1_000])
  assert.ok(first.endsWith(calls[1]!.user))
  assert.match(calls[1]!.user, /他打开窗，$/u)
  assert.ok(Buffer.byteLength(calls[1]!.user) <= 4_096)
})

test('即使用量回报低于预留，也不能挪用预留额度发起接续', async () => {
  let requests = 0
  const stream: DiaryStream = async function* () {
    requests++
    yield { type: 'text-delta', index: 0, text: 'const name = "' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  }
  const result = await writeCreativeDraft(stream, singleRoute, {
    ...prompt, attemptTokenBudget: creativeCallCost(prompt, prompt.maxTokens) + 2_048 + 255,
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /返回截断/u)
  assert.equal(requests, 1)
})

test('接续再截断、空白、未正常结束、拼接后不合规或超限均不能保存', async () => {
  for (const [ending, finish, reason] of [
    ['1;', 'max-tokens', /截断/u],
    [' ', 'stop', /截断/u],
    ['1;', undefined, /缺少结束标记/u],
    ['fetch("network");', 'stop', /restricted-api/u],
    ['"字字字字字字字字字字";', 'stop', /artifact-size/u],
  ] as const) {
    let requests = 0
    const stream: DiaryStream = async function* () {
      const initial = ++requests === 1
      yield { type: 'text-delta', index: 0, text: initial ? 'const value = ' : ending }
      if (initial) yield { type: 'finish', reason: { kind: 'max-tokens' } }
      else if (finish !== undefined) yield { type: 'finish', reason: { kind: finish } }
    }
    const result = await writeCreativeDraft(stream, singleRoute, { ...prompt, maxArtifactBytes: 36, attemptTokenBudget: 32_000 })
    assert.equal(result.ok, false)
    assert.match(result.reason, reason)
    assert.equal(requests, 2)
  }
})

test('接续的回报超出剩余预算或本次输出上限时，中止并禁止回退', async () => {
  const attemptTokenBudget = 32_000
  const remaining = attemptTokenBudget - creativeCallCost(prompt, prompt.maxTokens)
  for (const usage of [
    { inputTokens: remaining, outputTokens: 1 },
    { inputTokens: 1, outputTokens: prompt.maxTokens + 1 },
  ]) {
    const requests: string[] = []
    const stream: DiaryStream = async function* ({ model }) {
      requests.push(model)
      const initial = requests.length === 1
      yield { type: 'text-delta', index: 0, text: initial ? 'const value = ' : '1;' }
      yield { type: 'finish', reason: { kind: initial ? 'max-tokens' : 'stop' } }
      if (!initial) yield { type: 'usage', usage }
    }
    const result = await writeCreativeDraft(stream, route, { ...prompt, attemptTokenBudget })
    assert.equal(result.ok, false)
    assert.match(result.reason, /超.*输出上限/u)
    assert.deepEqual(requests, ['primary', 'primary'])
  }
})

test('首轮会用尽预算时，脚本和游戏为一次重写留出额度，修复稿再次校验且不回传坏稿', async () => {
  const game = '<!doctype html><html><head></head><body><button id="score">0</button><script>' +
    'const b = document.getElementById("score"); b.addEventListener("click", () => { b.textContent = "1" })' +
    '</script></body></html>'
  for (const artifactKind of ['script', 'game'] as const) {
    for (const fix of [true, false]) {
      const calls: ReturnType<typeof requestDetails>[] = []
      const steps: string[] = []
      const attemptTokenBudget = 24_000
      const stream: DiaryStream = async function* (options) {
        calls.push(requestDetails(options))
        assert.deepEqual(options.tools, [])
        const valid = artifactKind === 'game' ? game : 'export default 5; console.log(5)'
        const bad = artifactKind === 'game' ? game.replace('const b', 'fetch("bad-marker"); const b')
          : 'document.getElementById("bad-marker");'
        yield { type: 'text-delta', index: 0, text: calls.length === 2 && fix ? valid : bad }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      const result = await writeCreativeDraft(stream, singleRoute, {
        ...prompt, artifactKind, maxTokens: attemptTokenBudget, attemptTokenBudget,
        onProgress: ({ stage }) => { steps.push(stage) },
      })
      assert.deepEqual(steps, ['calling-model', 'validating', 'calling-model', 'validating'])
      const [first, retry] = calls
      assert.ok(first && retry)
      assert.ok(first.limit > retry.limit && retry.limit >= 1024)
      assert.ok(first.reserved + retry.reserved <= attemptTokenBudget)
      assert.equal(retry.user, prompt.user)
      assert.doesNotMatch(retry.system, /bad-marker/u)
      assert.match(retry.system, artifactKind === 'game' ? /addEventListener/u : /Worker/u)
      assert.equal(result.ok, fix)
      if (result.ok) assert.match(result.body, artifactKind === 'game' ? /connect-src 'none'/u : /export default 5/u)
      else assert.match(result.reason, /精简重写后仍未通过校验.*restricted-api/u)
    }
  }
})

test('自定义端点返回 length 时即便正文可通过校验也拒收', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ finish_reason: 'length', message: { content: draft } }],
  }))
  const result = await writeCreativeDraft(undefined, {
    provider: 'custom-openai', model: 'fixture', baseUrl: 'https://fixture.invalid',
  }, { ...prompt, attemptTokenBudget: 32_000 })
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(result.ok, false)
  assert.match(result.reason, /未返回完整正文/u)
})
