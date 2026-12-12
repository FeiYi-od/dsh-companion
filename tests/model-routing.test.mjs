import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createModelRouteStore, validateModelRoutes } from '../src/host/dsh/model-routing.ts'
import { createAgentAdapter } from '../src/host/dsh/agents.ts'
import { authorizePanelRequest, handlePanelRequest, PANEL_ROUTES } from '../src/host/dsh/client-routes.ts'
import { call } from '../client/api/transport.ts'

test('模型配置持久化、空值继承、拒绝半配置与未知字段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-model-test-'))
  try {
    const store = createModelRouteStore(dir)
    assert.deepEqual(store.read(), {})
    store.write({ chat: { provider: 'provider-a', model: 'model-a' }, memory: { provider: '', model: '' } })

    /*
     * `select` 返回的是**完整策略**（provider/model + maxAttempts/timeoutMs/maxTokens）。
     *
     * 2026-11-09 改：原来断言 `{ provider, model }` 两字段，但
     * `validateModelRoutes` 一直都会把三个默认值补上 —— 断言和实现对不上，
     * 只是之前这条测试被 model-extraction 的挂死挡住了没跑到。
     *
     * 这里改成"先断言必有的两字段，再断言三个默认值"，而不是把整个对象写死：
     * 将来加新策略字段时这条不用改。
     */
    const chat = createModelRouteStore(dir).select('chat')
    assert.equal(chat.provider, 'provider-a')
    assert.equal(chat.model, 'model-a')
    assert.equal(chat.maxAttempts, 5)
    assert.equal(chat.timeoutMs, 15000)
    assert.equal(chat.maxTokens, 0)

    assert.equal(store.select('memory'), undefined)
    assert.throws(() => store.write({ chat: { provider: 'a', model: '' } }))
    assert.throws(() => validateModelRoutes({ chat: { provider: 'a', model: 'b', apiKey: 'secret' } }))
    assert.doesNotMatch(readFileSync(join(dir, 'model-routes.json'), 'utf8'), /secret/)
    assert.deepEqual(store.select('chat'), chat)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('新建和恢复各功能 Agent 时向宿主传入对应模型；未配置时继承宿主', async () => {
  const seen = []
  const ctx = { agents: {
    create: async (opts) => { seen.push(opts); return { agent: { status: 'idle' } } },
    resume: async (opts) => { seen.push(opts); return { agent: { status: 'idle' } } },
  } }
  const adapter = createAgentAdapter(ctx, { selectModel: (task) => task === 'chat' ? { provider: 'p', model: 'chat-model' } : task === 'memory' ? { provider: 'q', model: 'memory-model' } : undefined })
  await adapter.ensure({ conversationId: 'a', dshSessionId: 'a' })
  await adapter.ensure({ conversationId: 'b', dshSessionId: 'b', resume: true, modelTask: 'memory' })
  await adapter.ensure({ conversationId: 'c', dshSessionId: 'c', modelTask: 'life' })
  assert.deepEqual(seen[0].agentOptions, { provider: 'p', model: 'chat-model' })
  assert.deepEqual(seen[1].agentOptions, { provider: 'q', model: 'memory-model' })
  assert.equal('agentOptions' in seen[2], false)
  adapter.dispose()
})

test('独立写作优先于旧版日记路由，且不用于聊天的隐式回退', () => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-writing-route-test-'))
  try {
    const store = createModelRouteStore(dir)
    assert.equal(store.selectWriting(), undefined)
    const legacy = { provider: 'previous', model: 'diary' }
    const writing = { provider: 'writer', model: 'long-form' }
    const chat = { provider: 'conversation', model: 'fast' }
    store.write({ life: legacy })
    assert.equal(store.selectWriting().model, legacy.model)
    store.write({ life: legacy, writing, chat })
    assert.equal(createModelRouteStore(dir).selectWriting().model, writing.model)
    assert.equal(store.select('life').model, legacy.model)
    assert.equal(store.select('chat').model, chat.model)
    assert.equal(store.selectDefault().model, chat.model)
    store.write({ writing, vision: { provider: 'images', model: 'image-reader' } })
    assert.equal(store.selectWriting().model, writing.model)
    assert.equal(store.selectDefault(), undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('模型配置写入必须 POST、管理员与 CSRF', () => {
  const base = { channel: 'http', method: 'POST', path: '/dsh-companion/models/save', headers: {}, origin: 'http://localhost', sessionId: 'valid' }
  const options = { allowedOrigins: ['http://localhost'], roleOfSession: () => 'owner' }
  assert.equal(authorizePanelRequest({ ...base, method: 'GET' }, options).ok, false)
  assert.equal(authorizePanelRequest(base, options).ok, false)
  assert.equal(authorizePanelRequest({ ...base, csrfCookie: 'x', csrfHeader: 'x' }, options).ok, true)
  assert.equal(authorizePanelRequest({ ...base, csrfCookie: 'x', csrfHeader: 'x' }, { ...options, roleOfSession: () => 'guest' }).ok, false)
})

const ownerRequest = {
  channel: 'http',
  method: 'POST',
  headers: {},
  origin: 'http://localhost',
  sessionId: 'valid',
  csrfCookie: 'csrf',
  csrfHeader: 'csrf',
}
const ownerPolicy = { allowedOrigins: ['http://localhost'], roleOfSession: () => 'owner' }

test('自定义模型探测只接收 POST JSON，要求角色与 CSRF，响应不回显密钥', async (t) => {
  const secret = 'test-model-fixture-key'
  const address = 'http://127.0.0.1:11434'
  const stored = { life: { provider: 'custom-openai', model: 'fixture', baseUrl: address, apiKey: secret } }
  const probe = t.mock.fn(async ({ apiKey }) => ({
    ok: true, models: ['fixture', apiKey], reason: `测试错误中含 ${apiKey}`,
  }))
  const dependencies = { auth: ownerPolicy, api: { models: { read: () => stored, probeCustom: probe } } }
  const path = PANEL_ROUTES.modelsCustomProbe

  const old = await handlePanelRequest({ ...ownerRequest, path, method: 'GET', query: { apiKey: secret } }, dependencies)
  assert.equal(old.status, 405)
  const noCsrf = await handlePanelRequest({ ...ownerRequest, path, csrfHeader: undefined, body: { baseUrl: address } }, dependencies)
  assert.equal(noCsrf.status, 403)
  const denied = await handlePanelRequest({ ...ownerRequest, path, body: { baseUrl: address } }, {
    ...dependencies, auth: { ...ownerPolicy, roleOfSession: () => 'guest' },
  })
  assert.equal(denied.status, 403)
  assert.equal(probe.mock.callCount(), 0)

  const valid = await handlePanelRequest({ ...ownerRequest, path, body: { baseUrl: address, task: 'life' } }, dependencies)
  assert.equal(valid.status, 200)
  assert.equal(probe.mock.calls[0].arguments[0].apiKey, secret)
  assert.deepEqual(valid.body.data.models, ['fixture'])
  assert.equal(JSON.stringify(valid.body).includes(secret), false)
  await handlePanelRequest({ ...ownerRequest, path, body: { baseUrl: 'https://another.invalid', task: 'life' } }, dependencies)
  assert.equal(probe.mock.calls[1].arguments[0].apiKey, undefined)
})

test('模型读取和保存不返回密钥，只有同端点省略密钥会保留原值', async () => {
  const secret = 'test-model-fixture-key'
  const policy = { provider: 'custom-openai', model: 'fixture', baseUrl: 'http://127.0.0.1:11434' }
  let stored = validateModelRoutes({ life: { ...policy, apiKey: secret } })
  const dependencies = {
    auth: ownerPolicy,
    api: { models: { read: () => stored, write: (body) => (stored = validateModelRoutes(body)) } },
  }
  const read = await handlePanelRequest({ ...ownerRequest, method: 'GET', path: PANEL_ROUTES.modelsGet }, dependencies)
  assert.equal(read.body.data.life.apiKeyConfigured, true)
  assert.equal(JSON.stringify(read.body).includes(secret), false)

  const save = async (life) =>
    await handlePanelRequest({ ...ownerRequest, path: PANEL_ROUTES.modelsSave, body: { life } }, dependencies)
  const update = await save({ ...policy, model: 'another-model' })
  assert.equal(update.status, 200)
  assert.equal(stored.life.apiKey, secret)
  assert.equal(JSON.stringify(update.body).includes(secret), false)
  await save({ ...policy, apiKey: '' })
  assert.equal(stored.life.apiKey, undefined)
  await save({ ...policy, apiKey: secret })
  await save({ ...policy, baseUrl: 'https://another.invalid' })
  assert.equal(stored.life.apiKey, undefined)
})

test('客户端把自定义探测的密钥放入 POST 正文且发送 CSRF 头', async (t) => {
  const secret = 'test-model-fixture-key'
  const probe = t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, PANEL_ROUTES.modelsCustomProbe)
    assert.equal(request.method, 'POST')
    assert.equal(request.headers['x-dsh-csrf'], 'csrf')
    assert.equal(JSON.parse(request.body).apiKey, secret)
    return Response.json({ data: { ok: true, models: ['fixture'] } })
  })
  await call({ kind: 'http', csrfToken: () => 'csrf' }, 'modelsCustomProbe', {
    baseUrl: 'http://127.0.0.1:11434',
    apiKey: secret,
  })
  assert.equal(probe.mock.callCount(), 1)
})
