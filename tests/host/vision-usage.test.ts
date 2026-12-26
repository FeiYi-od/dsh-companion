import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configuredVisionModels, reportTokenUsage } from '../../src/host/dsh/token-pricing.ts'
import { createTokenUsageStore } from '../../src/host/dsh/token-usage.ts'

test('独立视觉模型零调用可见，跨天合并实测量，识图跳过和价目互不影响', async () => {
  const db = new DatabaseSync(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'vision-report-'))
  try {
    const provider = 'opencode-go'
    const vision = { provider, model: 'hy4-preview' }
    const visionDetail = { provider, model: 'qwen3.8-flash' }
    const rows = await configuredVisionModels({ read: () => ({ vision, visionDetail }) }, {
      async resolveModelInfo(provider, id) {
        return { provider, id, name: id, inputModalities: id === vision.model ? ['text'] : ['text', 'image'] }
      },
    })
    assert.deepEqual(rows.map(r => r.imageInput), ['skipped', 'supported'])
    let time = Date.parse('2026-12-10T23:59:59Z')
    const store = createTokenUsageStore(db, () => time)
    store.record(provider, visionDetail.model, { inputTokens: 123, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 20 })
    time += 2000
    const today = reportTokenUsage(store, dir, 1, rows)
    assert.deepEqual(today.models.map(m => [m.calls, m.estimatedUsd]), [[0, null], [0, null]])
    assert.equal(store.report(1).models.length, 0)
    assert.equal(today.models[0]?.rates?.input, 0.834)
    const week = reportTokenUsage(store, dir, 7, rows)
    assert.equal(week.models.length, 2)
    assert.equal(week.models[0]?.estimatedUsd, (123 * 0.15 + 30 * 0.47 + 10 * 0.016 + 20 * 0.2) / 1e6)
    assert.deepEqual(week.models[0]?.visionRoles, ['visionDetail'])
    store.record(provider, vision.model, { inputTokens: 3, outputTokens: 2, cacheReadTokens: 1 })
    assert.equal(reportTokenUsage(store, dir, 1, rows).models[0]?.estimatedUsd, (3 * 0.834 + 2 * 2.501 + 0.042) / 1e6)
    store.record(provider, vision.model, { inputTokens: 3, outputTokens: 2, cacheWriteTokens: 1 })
    assert.equal(reportTokenUsage(store, dir, 1, rows).models[0]?.estimatedUsd, (3 * 0.834 + 2 * 2.501 + 0.042) / 1e6)
    writeFileSync(join(dir, 'token-prices.json'), JSON.stringify({ 'opencode-go/hy4-preview': { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } }))
    assert.equal(reportTokenUsage(store, dir, 1, rows).models[0]?.estimatedUsd, 21 / 1e6)
    store.record('other', vision.model, { inputTokens: 42, outputTokens: 10 })
    assert.equal(reportTokenUsage(store, dir, 30, rows).models.find(m => m.provider === 'other')?.estimatedUsd, null)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OpenCode Go 视觉通道按真实模型单独计价', async () => {
  const db = new DatabaseSync(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'video-report-'))
  try {
    const store = createTokenUsageStore(db)
    const provider = 'opencode-go-vision'
    const video = { provider, model: 'mimo-v2.6-flash' }
    const vision = { provider, model: 'hy4-flash' }
    const models = await configuredVisionModels({ read: () => ({ video, vision }) })
    assert.deepEqual(models.map(m => m.visionRoles), [['vision'], ['video']])
    for (const { model } of models) store.record(provider, model, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 })
    const rows = reportTokenUsage(store, dir, 1, models).models
    assert.equal(rows.length, 2)
    assert.equal(rows[0]?.estimatedUsd, (100 * 0.07 + 20 * 0.281 + 50 * 0.003) / 1e6)
    assert.equal(rows[1]?.estimatedUsd, (100 * 0.14 + 20 * 0.28 + 50 * 0.0028) / 1e6)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('同模型两种视觉用途只查一次目录，忽略自定义密钥，目录异常仍能读用量', async () => {
  const custom = { provider: 'custom-openai', model: 'fixture', apiKey: 'private', baseUrl: 'http://localhost/' }
  const route = { provider: 'fixture', model: 'text' }
  let n = 0
  const llm = { async resolveModelInfo(): Promise<never> { n++; throw Error('offline') } }
  const models = await configuredVisionModels({ read: () => ({ vision: route, visionDetail: route }) }, llm)
  assert.deepEqual(models, [{ ...route, visionRoles: ['vision', 'visionDetail'], imageInput: 'unknown' }])
  const local = await configuredVisionModels({ read: () => ({ vision: custom }) }, llm)
  assert.deepEqual(local, [{ provider: 'custom-openai', model: 'fixture', visionRoles: ['vision'] }])
  assert.deepEqual(await configuredVisionModels({ read() { throw Error() } }, llm), [])
  assert.equal(n, 1)
})
