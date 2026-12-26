import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { QuickCapabilities } from '../../src/contracts/providers/panel-capabilities.ts'
import type { BrowsePages } from '../../src/host/dsh/daily-study.ts'
import { PANEL_ROUTES } from '../../src/host/dsh/client-routes.ts'
import { createKnowledgeStore } from '../../src/host/dsh/knowledge-store.ts'
import { composeCompanion } from '../../src/index.ts'

function panelHost() {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  type Handle = (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let handler: Handle | undefined
  ctx.provide('webServer', { register(route: { handler: Handle }) {
    handler = route.handler
    return () => { handler = undefined }
  } })
  ctx.provide('connection', { requestRejection: () => undefined })
  async function request<T>(path: string, body?: unknown): Promise<T> {
    assert.ok(handler)
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      url: path, method: body === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', cookie: 'dsh_panel_csrf=fixture-csrf', 'x-dsh-csrf': 'fixture-csrf' },
    })
    let response = ''
    const res = {
      statusCode: 0, setHeader() {},
      end(payload: string) { response = payload },
    }
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    assert.equal(res.statusCode, 200, response)
    return (JSON.parse(response) as { data: T }).data
  }
  return { ctx, request }
}

test('the persisted panel switch suppresses proactive pushes while scheduled news, study and archiving continue', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-proactive-capability-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const date = '2026-12-07'
  let clock = Date.parse(date + 'T08:00:00+08:00')
  const headline = '深海热液口附近发现新群落'
  const researchText = '研究人员持续测量海底温度，发现硫化物能为深海微生物提供能量。'.repeat(16)
  const studyCalls: Parameters<BrowsePages>[0][] = []
  const options = {
    dataDir, ownerUin: '110033', now: () => clock, nowIso: new Date(clock).toISOString(), timezoneOffset: '+08:00',
    browseNews: async () => [{ title: headline, url: 'https://www.chinanews.com.cn/gn/2026/12-07/999.shtml',
      summary: researchText.slice(0, 320), fullText: researchText }],
    browseZhihu: async () => [], browseXiaoheihe: async () => [],
    browseStudy: async (input: Parameters<BrowsePages>[0]) => {
      studyCalls.push(input)
      return [{ title: '深海热液口生态指南', url: 'https://example.org/ocean-vents', text: researchText,
        observationQuery: headline }]
    },
  }
  const first = panelHost()
  const run = await composeCompanion(first.ctx, options)
  try {
    const initial = await first.request<QuickCapabilities>(PANEL_ROUTES.quickCapabilities)
    assert.equal(initial.proactiveShare.enabled, true)
    assert.equal(initial.proactiveShare.available, true)
    const preview = initial.proactiveShare.preview
    assert.ok(preview && preview.desire >= 0 && preview.desire <= 100)
    assert.equal('dailyLimit' in preview || 'intervalHours' in preview, false)
    assert.equal(preview.used, 0)
    const history = await first.request<{ today: { count: number } }>(PANEL_ROUTES.sharingHistory)
    assert.equal(history.today.count, 0)
    const saved = await first.request<QuickCapabilities>(PANEL_ROUTES.saveQuickCapability, {
      key: 'proactiveShare', enabled: false, frequency: { dailyLimit: 1, intervalHours: 8 },
    })
    assert.equal(saved.proactiveShare.enabled, false)
    assert.equal(saved.proactiveShare.preview?.reason, '主动消息开关已关闭')
    assert.deepEqual({ ...saved, proactiveShare: initial.proactiveShare }, initial)
    const calendar = await first.request<{ blocks: readonly { kind: string; dateIso: string; startIso: string; endIso: string }[] }>(
      PANEL_ROUTES.lifeCalendar + '?range=week&date=' + date)
    const newsBlock = calendar.blocks.find((block) => block.kind === 'news-browse' &&
      calendar.blocks.some((study) => study.dateIso === block.dateIso && study.kind === 'study'))
    assert.ok(newsBlock, 'fixture calendar has both study and news on a single day')
    const studyBlock = calendar.blocks.find((block) => block.kind === 'study' && block.dateIso === newsBlock.dateIso)
    assert.ok(studyBlock)
    clock = Date.parse(newsBlock.startIso) + 60_000
    const off = run.proactiveTick({ nowMs: clock, candidates: [{
      intentKey: 'share:owner:fixture', dedupeKey: 'share:fixture', contactId: 'owner',
      conversationId: 'snowluma:private:110033', platform: 'qq-snowluma', materialIds: ['fixture'],
      importance: 1, relevance: 1, createdAtMs: clock,
    }] })
    assert.deepEqual(off.deliveries, [])
    assert.equal(off.skippedReason, '主动消息开关已关闭')
    await setImmediate()

    clock = Math.max(clock + 60_000, Date.parse(studyBlock.endIso) + 60_000)
    assert.equal(run.proactiveTick({ nowMs: clock }).skippedReason, '主动消息开关已关闭')
    for (let i = 0; i < 50; i++) {
      await setTimeout(20)
      const db = new DatabaseSync(run.dbPath)
      try {
        const row = db.prepare('SELECT discovery FROM companion_daily_study WHERE day = ?').get(newsBlock.dateIso)
        if (typeof row?.discovery === 'string') break
      } finally { db.close() }
    }
    const db = new DatabaseSync(run.dbPath)
    try {
      const browse = db.prepare('SELECT videos FROM companion_news_browse WHERE day = ? AND videos IS NOT NULL').get(newsBlock.dateIso)
      assert.match(String(browse?.videos), /深海热液口/u)
      assert.ok(studyCalls.some(({ observations }) => observations?.includes(headline)))
      const study = db.prepare('SELECT title FROM companion_daily_study WHERE day = ?').get(newsBlock.dateIso)
      assert.equal(study?.title, '深海热液口生态指南')
    } finally { db.close() }
    assert.ok((await createKnowledgeStore({ dataDir }).listDocs())
      .some((doc) => doc.title === headline && doc.fullTextChars === researchText.length))
    assert.deepEqual(run.outboxEntries(), [])
  } finally {
    run.dispose()
  }

  const second = panelHost()
  const restarted = await composeCompanion(second.ctx, { ...options, nowIso: new Date(clock).toISOString() })
  try {
    const persisted = await second.request<QuickCapabilities>(PANEL_ROUTES.quickCapabilities)
    assert.equal(persisted.proactiveShare.enabled, false)
    assert.equal(persisted.proactiveShare.preview?.reason, '主动消息开关已关闭')
    assert.equal(restarted.proactiveTick({ nowMs: clock }).skippedReason, '主动消息开关已关闭')
    const enabled = await second.request<QuickCapabilities>(PANEL_ROUTES.saveQuickCapability, { key: 'proactiveShare', enabled: true })
    assert.equal(enabled.proactiveShare.enabled, true)
    const restored = enabled.proactiveShare.preview
    assert.ok(restored && restored.desire >= 0 && restored.desire <= 100)
    assert.equal('dailyLimit' in restored || 'intervalHours' in restored, false)
  } finally {
    restarted.dispose()
  }
})
