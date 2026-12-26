import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { createPanelApi } from '../../client/api/companion.ts'
import { loadNovelPace, novelProgress } from '../../client/pages/life-projects/novel-progress.ts'
import { composeCompanion } from '../../src/index.ts'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'

test('日历保存 → 实际调度 → 原生工具续读 → 书架进度，共用周频率且显式章数仅覆盖本次', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-novel-entries-'))
  const dataDir = join(root, 'data')
  const personaDir = join(root, 'persona')
  mkdirSync(dataDir)
  mkdirSync(personaDir)
  for (const file of ['character.json', 'worldbook.json']) {
    copyFileSync(new URL('../../persona/packs/whale-default/' + file, import.meta.url), join(personaDir, file))
  }
  writeFileSync(join(dataDir, 'search-config.json'), JSON.stringify({ enabled: false, webReadEnabled: false, onlineStudyEnabled: false }))
  const dir = join(createStoragePolicyStore(dataDir).get().workDir, 'novels')
  mkdirSync(dir, { recursive: true })
  const total = 1200
  writeFileSync(join(dir, '远航.txt'), Array.from({ length: total }, (_, i) =>
    '第' + (i + 1) + '章 雨夜\n她望着港湾的灯光，写下了第' + (i + 1) + '篇航海日记。').join('\n'))
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('离线测试禁止联网') })
  const ctx = new Context()
  new AgentRegistry(ctx)
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
  let handle: Handler | undefined
  ctx.provide('webServer', { register(route: { handler: Handler }) {
    handle = route.handler
    return () => { handle = undefined }
  } })
  ctx.provide('connection', { requestRejection: () => undefined })
  const api = createPanelApi({
    kind: 'ipc', nonce: () => undefined,
    async invoke(path, body, query) {
      assert.ok(handle)
      const params = new URLSearchParams()
      for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) params.set(k, String(v))
      const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
        url: '/dsh-companion/' + path + '?' + params, method: body === undefined ? 'GET' : 'POST',
        headers: { host: 'localhost', cookie: 'dsh_panel_csrf=novel', 'x-dsh-csrf': 'novel' },
      })
      let raw = ''
      await handle(req as unknown as IncomingMessage, {
        setHeader() {}, end(value: string) { raw = value },
      } as unknown as ServerResponse)
      return JSON.parse(raw)
    },
  })
  let clock = Date.parse('2026-12-13T08:00:00+08:00')
  const empty = async () => []
  const runtime = await composeCompanion(ctx, {
    dataDir, personaDir, dshRoot: root, now: () => clock, nowIso: new Date(clock).toISOString(), utcOffsetMinutes: 480,
    connectedBrowsePlatforms: () => [], browseBilibili: empty, browseNews: empty, browseZhihu: empty, browseDouyin: empty,
    browseXiaoheihe: empty, browseTieba: empty, browseStudy: empty, syncBilibiliHistory: false,
    enableOutbound: false, enableProactive: false, enableIdentity: false,
  })
  const db = new DatabaseSync(runtime.dbPath)
  const id = SessionId('novel-test')
  const agent = { id, session: { id, header: { id } }, status: 'idle', options: {} } as Agent
  Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
  const leave = ctx.agents.enter(agent, undefined)
  t.after(async () => {
    leave()
    db.close()
    await runtime.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const settings = {
    rhythm: 'balanced' as const, sensoryDetails: true, enableStudy: false, enableWorldEvents: false, enableNovelReading: true,
    leisureWeights: { bilibili: 0, news: 0, offline: 3, novel: 4 }, dailyLeisureSlots: 1,
  }
  await api.saveLifeScheduleSettings!(settings)
  const calendar = await api.lifeCalendar('week', '2026-12-14')
  const slot = calendar.blocks.find(b => b.kind === 'novel-reading' && b.dateKey! >= '2026-12-14')
  assert.ok(slot?.startIso)
  clock = Date.parse(slot.startIso) + 60_000
  runtime.proactiveTick({ nowMs: clock })
  await setImmediate()
  const plan = await loadNovelPace(api)
  assert.ok(plan?.sessionsPerWeek)
  const count = Math.ceil(total / Math.round(30 * plan.sessionsPerWeek / 7))
  const run = db.prepare('SELECT * FROM companion_novel_runs WHERE block_id = ?').get(slot.blockId)
  assert.equal(run?.chapters_read, count)
  assert.ok(count > 8)
  const shelf = async () => (await api.lifeProjectsOverview!()).novelShelf![0]!
  const book = await shelf()
  assert.equal(book.readChapters, count)
  assert.match(novelProgress(book, plan).summary, new RegExp('自动.*' + count + ' 章.*本周 ' + plan.sessionsPerWeek + ' 次'))
  runtime.proactiveTick({ nowMs: clock })
  assert.equal((await shelf()).readChapters, count)
  const read = async (chapters?: number) => {
    clock += 1000
    const result = await ctx.tools.execute({
      agent, name: 'companion_novel_read', callId: ToolCallId('read-' + clock), signal: new AbortController().signal,
      arguments: { action: 'read_next', ...(chapters === undefined ? {} : { chapters }) },
    })
    assert.equal(result.isError, false, JSON.stringify(result))
    return typeof result.value === 'string' ? JSON.parse(result.value) : result.value
  }
  assert.equal((await read()).chaptersRead, count)
  assert.equal((await read(24)).chaptersRead, 24)
  assert.equal((await read(123)).chaptersRead, 50)
  assert.equal((await read()).chaptersRead, count)
  await api.saveLifeScheduleSettings!({ ...settings, novelReadingMode: 'manual', novelChaptersPerSession: 16 })
  clock += 86_400_000
  assert.equal((await read()).chaptersRead, 16)
  assert.equal((await shelf()).readChapters, count * 3 + 24 + 50 + 16)
  assert.equal(network.mock.callCount(), 0)
})

test('书架不把未完结显示成 100%，暂停或本周无时段时不推算日期', () => {
  const book = {
    bookId: 'a', title: '山河', status: 'reading' as const, totalChapters: 1000, readChapters: 999,
    updatedAt: '', sourceLabel: '本地 TXT',
  }
  const plan = { chaptersPerSession: 24, sessionsPerWeek: 2, paused: false }
  assert.equal(novelProgress(book, plan).percent, 99)
  assert.match(novelProgress({ ...book, readChapters: 880 }, plan).summary, /手动.*24 章.*本周 2 次.*5 次.*18 天/u)
  assert.equal(novelProgress(book, { ...plan, sessionsPerWeek: 0 }).summary, '本周未安排阅读')
  assert.equal(novelProgress(book, { ...plan, paused: true }).summary, '日历已关闭自动安排')
  assert.equal(novelProgress(book).summary, '阅读计划待同步')
  assert.equal(novelProgress({ ...book, status: 'waiting', readChapters: 1000 }, plan).summary, '')
})
