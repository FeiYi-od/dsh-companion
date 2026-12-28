import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { DEFAULT_POLICY, ProactiveQueue } from '../../src/core/proactive/index.ts'
import { discoveryShareCandidate, mentionsDiscovery } from '../../src/host/dsh/discovery-share.ts'
import { createPlatformSessionMap } from '../../src/core/turn/platform-session-map.ts'
import { createScheduledBrowseRuns } from '../../src/host/dsh/scheduled-browse-runs.ts'
import { createModelRouteStore, CUSTOM_PROVIDER } from '../../src/host/dsh/model-routing.ts'
import { composeCompanion } from '../../src/index.ts'

const dateKey = '2026-12-06'
const nowMs = Date.parse(dateKey + 'T20:00:00+08:00')
const target = { contactId: 'fixture', conversationId: 'snowluma:private:fixture', platform: 'qq-snowluma' }
const news = { url: 'https://www.chinanews.com.cn/gn/2026/12-06/1.shtml', title: '深海热液口附近发现新群落',
  summary: '微生物利用硫化物提供能量，研究员记录了连续数月的地形与温度变化。', source: '中国新闻网' }

test('discovery candidates carry real source material and deduplicate across tracking links and restarts', () => {
  assert.equal('perContactDailyBudget' in DEFAULT_POLICY, false)
  assert.equal('globalDailyBudget' in DEFAULT_POLICY, false)
  assert.equal('cooldownMinutes' in DEFAULT_POLICY, false)
  const atIso = new Date(nowMs - 60_000).toISOString()
  const record = { ...news, dateKey, atIso }
  const candidate = discoveryShareCandidate(record, target, nowMs)
  assert.ok(candidate)
  const duplicate = discoveryShareCandidate({ ...record, url: news.url + '?utm_source=rss#top' }, target, nowMs)
  assert.equal(duplicate?.dedupeKey, candidate.dedupeKey)
  assert.notEqual(discoveryShareCandidate({ ...record, dateKey: '2026-12-07' }, target, nowMs)?.dedupeKey, candidate.dedupeKey)
  assert.equal(discoveryShareCandidate(record, target, nowMs + 3 * 3_600_000), undefined)
  assert.equal(candidate.importance, 0.65)
  assert.equal(candidate.relevance, 0.68)

  const queue = new ProactiveQueue(DEFAULT_POLICY)
  const accepted = queue.enqueue(candidate, nowMs)
  assert.ok(accepted.ok && accepted.value.queued)
  const restored = new ProactiveQueue(DEFAULT_POLICY)
  restored.restore(queue.snapshot())
  const result = restored.tick({ nowMs, dayKey: dateKey, localMinuteOfDay: 1200, quietHours: false })
  assert.ok(result.ok)
  assert.match(result.value.deliveries[0]?.discoveryText ?? '', /中国新闻网.*深海热液口.*硫化物/u)
})

test('reply matching recognizes a distinctive topic in a shorter paraphrase', () => {
  assert.equal(mentionsDiscovery('刚好看到深海热液口的报道，硫化物能给微生物提供能量。', news.title), true)
  assert.equal(mentionsDiscovery('我也看到一条新发现，等会儿细聊。', news.title), false)
  assert.equal(mentionsDiscovery('Those Webb telescope mirrors use a gold coating.', 'Why Webb telescope mirrors use gold'), true)
})

test('proactive tick requires owner evidence before delivering a same-day news discovery once', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-discovery-tick-'))
  const priorOwner = process.env['DSH_COMPANION_OWNER_UIN']
  process.env['DSH_COMPANION_OWNER_UIN'] = '123456'
  t.after(() => {
    if (priorOwner === undefined) delete process.env['DSH_COMPANION_OWNER_UIN']
    else process.env['DSH_COMPANION_OWNER_UIN'] = priorOwner
    rmSync(dataDir, { recursive: true, force: true })
  })
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  let clock = nowMs
  const sent: string[] = []
  createModelRouteStore(dataDir).write({ proactive: { provider: CUSTOM_PROVIDER, model: 'fixture', baseUrl: 'http://127.0.0.1:18080' } })
  t.mock.method(globalThis, 'fetch', async (url: unknown, q?: RequestInit) => {
    if (!String(url).startsWith('http://127.0.0.1:18080/') || !String(q?.body).includes(news.title)) throw Error('isolated test')
    const content = JSON.stringify({ action: 'send', text: '深海里的微生物连硫化物都能当饭吃，真有点神奇。' })
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
  })
  const runtime = await composeCompanion(ctx, {
    dataDir, now: () => clock, nowIso: new Date(clock).toISOString(), utcOffsetMinutes: 480,
    sendOutbound: async intent => {
      sent.push(intent.intentKey)
      return { action: 'send_msg', kind: 'ok', httpStatus: 200, status: 'ok', retcode: 0, elapsedMs: 0, echo: null, dataPresent: true }
    },
    browseNews: async () => [], browseZhihu: async () => [], browseXiaoheihe: async () => [], browseStudy: async () => [],
  })
  try {
    const identity = JSON.stringify(runtime.identityIds())
    const db = new DatabaseSync(join(dataDir, 'companion.db'))
    try {
      const runs = createScheduledBrowseRuns(db, 'news', async () => [news])
      await runs.run({ identity, dateKey, blockId: 'test-news', nowMs: clock - 60_000, topics: [] })
      const input = db.prepare("insert into companion_owner_continuity(identity,channel,role,text,at_ms) values (?,'qq',?,?,?)")
      input.run(identity, '你', '我喜欢深海热液口', clock - 3600000)
      // A scheduled meal greeting needs no interest evidence. A news item still does.
      const preview = runtime.proactiveTick({ dryRun: true }).deliveries
      assert.ok(preview.every(row => row.dedupeKey.startsWith('share:greeting:meal:') && !row.discoveryText))
      input.run(identity, '主人', '我喜欢深海热液口', clock - 3600000)
    } finally {
      db.close()
    }

    assert.equal(runtime.proactiveTick({ dryRun: true }).deliveries.length, 1)
    assert.deepEqual(runtime.outboxEntries(), [])
    const first = runtime.proactiveTick({ nowMs: clock })
    assert.match(first.deliveries[0]?.discoveryText ?? '', /深海热液口.*硫化物/u, first.skippedReason)
    assert.equal(first.deliveries[0]?.reason, '匹配主人明确兴趣')
    assert.deepEqual(runtime.proactiveTick({ nowMs: clock }).deliveries, [])
    await setImmediate()
    clock += 46 * 60_000
    const second = runtime.proactiveTick({ nowMs: clock })
    assert.deepEqual(second.deliveries, [])
    assert.deepEqual(sent, [first.deliveries[0]?.intentKey])
    assert.equal(runtime.outboxEntries()[0]?.state, 'acked')
    await setImmediate()
  } finally {
    runtime.dispose()
  }
})

test('the host holds during an owner turn and retires a discovery after the reply mentions it', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-discovery-chat-'))
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  const owner = '110022'
  const conversation = 'snowluma:private:' + owner
  let clock = nowMs
  const sent: string[] = []
  const runtime = await composeCompanion(ctx, {
    dataDir, ownerUin: owner, now: () => clock, nowIso: new Date(clock).toISOString(), timezoneOffset: '+08:00',
    browseNews: async () => [], browseZhihu: async () => [], browseXiaoheihe: async () => [], browseStudy: async () => [],
    platformReplySleep: async () => {},
    sendOutbound: async (intent) => {
      sent.push(intent.producedBy)
      return { action: 'send_private_msg', kind: 'ok', httpStatus: 200, status: 'ok', retcode: 0, elapsedMs: 0,
        echo: null, dataPresent: true }
    },
  })
  t.after(() => { runtime.dispose(); rmSync(dataDir, { recursive: true, force: true }) })
  const identity = JSON.stringify(runtime.identityIds())
  const db = new DatabaseSync(runtime.dbPath)
  let id: string
  try {
    await createScheduledBrowseRuns(db, 'news', async () => [news])
      .run({ identity, dateKey, blockId: 'chat-news', nowMs: clock - 60_000, topics: [] })
    db.prepare("insert into companion_owner_continuity(identity,channel,role,text,at_ms) values (?,'qq','主人','我喜欢深海热液口',?)")
      .run(identity, clock - 3600000)
    const mapped = createPlatformSessionMap(db).ensure({
      conversation, platform: 'qq-snowluma', endpointId: 'snowluma', kind: 'private',
    })
    assert.ok(mapped.ok)
    id = mapped.value.dshSessionId
  } finally {
    db.close()
  }
  const sid = SessionId(id)
  const agent = { id: sid, session: { id: sid }, options: {}, status: 'idle' } as Agent
  Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
  const detach = ctx.agents.enter(agent, undefined)
  t.after(detach)
  await ctx.agents.announce(agent, 'startup')
  runtime.noteInboundChat({ conversation, senderId: owner, platform: 'qq-snowluma' })
  function beginTurn(turn: number) {
    ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn } } as never)
    ctx.emit('session/event', agent.session, { type: 'user/message', data: {
      source: { kind: 'user' }, content: [{ type: 'text', text: '最近有读到什么海洋研究吗？' }],
    } } as never)
  }
  beginTurn(1)
  const prompt = () => ctx.systemPrompt.assemble(assembleContextFor(agent))
  const context = JSON.stringify(await prompt())
  assert.match(context, /你今天刚看到还没跟对方提过的小发现/u)
  assert.match(context, /深海热液口附近发现新群落/u)
  clock += 30 * 60_000
  const during = runtime.proactiveTick({ nowMs: clock })
  assert.deepEqual(during.deliveries, [])
  assert.match(during.held[0]?.reason ?? '', /正在聊天中/u)

  ctx.emit('session/event', agent.session, { type: 'assistant/message', data: { turn: 1, message: {
    content: [{ type: 'text', text: '刚好看到深海热液口的报道，有些微生物靠硫化物获取能量。' }],
  } } } as never)
  ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: 'idle' } } as never)
  await setImmediate()
  assert.deepEqual(sent, ['conversation'])
  beginTurn(2)
  assert.doesNotMatch(JSON.stringify(await prompt()), /深海热液口附近发现新群落/u)
  ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 2, reason: 'idle' } } as never)
  clock += 46 * 60_000
  const after = runtime.proactiveTick({ nowMs: clock })
  assert.ok(after.deliveries.every(({ discoveryText }) => !discoveryText?.includes(news.title)))
  await setImmediate()
})

test('discoveryShareCandidate supports fromOwnerLink, ownerNote, keyPoints, and relatedKnowledge without breaking queue delivery', () => {
  const atIso = new Date(nowMs - 60_000).toISOString()
  const candidate = discoveryShareCandidate({
    dateKey,
    atIso,
    title: '为什么手工浆糊修旧书会发脆',
    url: 'https://example.com/archive/paste-aging?utm_source=chat',
    source: '博物馆修复笔记',
    kind: 'study',
    fromOwnerLink: true,
    ownerNote: '你前两天不是说想试试低浓度的麦淀粉浆糊吗，帮我看看这篇靠不靠谱',
    keyPoints: ['浓度过高干燥后会拉扯脆弱纸张', '陈年纸张需先测酸碱度再定浆糊配比'],
    relatedKnowledge: ['水乡市博物馆修补原则：最小干预，可逆为先'],
  }, target, nowMs)

  assert.ok(candidate)
  assert.ok(candidate.shareValue !== undefined && candidate.shareValue > 0.5)
  assert.match(candidate.discoveryText ?? '', /你之前发来的/u)
  assert.doesNotMatch(candidate.discoveryText ?? '', /刚看完/u)
  assert.equal(candidate.shareMeta?.publicLink, undefined)
  assert.match(candidate.discoveryText ?? '', /麦淀粉浆糊/u)
  assert.doesNotMatch(candidate.discoveryText ?? '', /^刚从/u)
  assert.equal(candidate.shareMeta?.fromOwnerLink, true)
  assert.equal(candidate.shareMeta?.keyPoints?.length, 2)
  assert.equal(candidate.shareMeta?.relatedKnowledge?.length, 1)

  const queue = new ProactiveQueue(DEFAULT_POLICY)
  const accepted = queue.enqueue(candidate, nowMs)
  assert.ok(accepted.ok && accepted.value.queued)
  const tick = queue.tick({ nowMs, dayKey: dateKey, localMinuteOfDay: 1200, quietHours: false })
  assert.ok(tick.ok)
  assert.equal(tick.value.deliveries.length, 1)
  assert.equal(tick.value.deliveries[0]?.shareMeta?.fromOwnerLink, true)
  assert.match(tick.value.deliveries[0]?.shareMeta?.ownerNote ?? '', /麦淀粉浆糊/u)
})
