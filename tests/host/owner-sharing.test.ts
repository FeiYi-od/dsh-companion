import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { composeCompanion, type CompanionInit } from '../../src/index.ts'
import { createPlatformSessionMap } from '../../src/core/turn/platform-session-map.ts'
import { createModelRouteStore, CUSTOM_PROVIDER } from '../../src/host/dsh/model-routing.ts'
import { createDailyReflection } from '../../src/host/dsh/daily-reflection.ts'
import { createSharedLinkInbox } from '../../src/host/dsh/shared-link-inbox.ts'
import { discoveryShareCandidate } from '../../src/host/dsh/discovery-share.ts'
import { readCapabilityToggle } from '../../src/contracts/providers/panel-capabilities.ts'
import { duplicateShare, ownerTopics, sharePrint } from '../../src/core/proactive/owner-topics.ts'
import type { ProactiveCandidate } from '../../src/core/proactive/policy.ts'

const HOUR = 3600000
const qq = { platform: 'qq-snowluma', conversationId: 'snowluma:private:110033' }
const wechat = { platform: 'wechat', conversationId: 'wechat:dm:wxid_fixture' }
const start = Date.parse('2026-12-25T09:00:00+08:00')
const first = '天文摄影中如何拍出清晰的流星轨迹'
const second = '古籍修复时怎么保护脆弱的书页'
const third = '深海热液口附近的奇特微生物群落'
const interests = '我很喜欢天文摄影和古籍修复，也喜欢深海热液口'
const candidate = (key: string, text: string, at: number, target = qq): ProactiveCandidate => ({
  ...target, contactId: target.conversationId.split(':').at(-1), createdAtMs: at,
  intentKey: 'share:p-owner:' + key, dedupeKey: 'share:' + key, materialIds: [key],
  materialText: text, importance: 0.95, relevance: 0.98,
})

function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-owner-sharing-'))
  const token = Symbol()
  const sent: string[] = []
  const prompts: string[] = []
  let clock = start
  const live = new Set<Awaited<ReturnType<typeof composeCompanion>>>()
  const handles = new Set<DatabaseSync>()
  t.after(() => {
    for (const db of handles) if (db.isOpen) db.close()
    for (const runtime of live) runtime.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })
  writeFileSync(join(dataDir,'owner-bindings.json'), JSON.stringify({
    bindings: [{platform:'wechat', accountId:'fixture_owner', peerId:'wxid_fixture'}], removed: [],
  }))
  createModelRouteStore(dataDir).write({ proactive: { provider: CUSTOM_PROVIDER, model: 'mock', baseUrl: 'http://127.0.0.1:18080' } })
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    if (!String(url).startsWith('http://127.0.0.1:18080/')) throw Error('isolated test')
    const input = String(init?.body)
    prompts.push(input)
    const content = input.includes(first) ? '我总觉得流星的轨迹像是夜空里的一笔签名。'
      : input.includes(second) ? '原来修复旧书的时候，纸张也得先慢慢放松呀。' : '深海里没阳光也能长出这样的小花园，真奇妙。'
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
  })
  async function open(options: CompanionInit = {}) {
    const ctx = new Context()
    new SystemPrompt(ctx, {})
    new ToolRuntime(ctx, { mode: 'native' })
    new AgentRegistry(ctx)
    const runtime = await composeCompanion(ctx, {
      dataDir, trustedIngressToken: token, ownerUin: '110033', now: () => clock, nowIso: new Date(clock).toISOString(),
      utcOffsetMinutes: 480, enableLifeEngine: false, syncBilibiliHistory: false, proactiveIntervalMs: 3600000,
      sendOutbound: async intent => {
        assert.equal(intent.targetContactId, 'p-owner')
        sent.push(String(intent.conversationId))
        return { action: 'send_msg', kind: 'ok', httpStatus: 200, status: 'ok', retcode: 0, elapsedMs: 0, echo: null, dataPresent: true }
      },
      ...options,
    })
    live.add(runtime)
    const id = JSON.stringify(runtime.identityIds())
    const db = new DatabaseSync(runtime.dbPath)
    handles.add(db)
    function close() { if (db.isOpen) db.close(); runtime.dispose(); live.delete(runtime) }
    function signal(text = interests, role = '主人', identity = id, at = clock - HOUR) {
      db.prepare("INSERT INTO companion_owner_continuity (identity,channel,role,text,at_ms) VALUES (?,'wechat',?,?,?)")
        .run(identity, role, text, at)
    }
    async function inbound(senderId: string, text: string, trusted = true) {
      const conversation = 'wechat:dm:' + senderId
      const mapping = { conversation, platform: 'wechat', endpointId: 'wechat-bot', kind: 'private' as const }
      const mapped = createPlatformSessionMap(db).ensure(mapping)
      assert.ok(mapped.ok)
      const sid = SessionId(mapped.value.dshSessionId)
      const agent = { id: sid, session: { id: sid }, options: {}, status: 'idle', followup() {} } as unknown as Agent
      Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
      const detach = ctx.agents.enter(agent, undefined)
      try {
        await ctx.agents.announce(agent, 'startup')
        const result = await runtime.enterTurn({ ...mapping, senderId, senderName: 'fixture', text, receivedAt: clock,
          eventId: 'e' + clock, ...(trusted ? { verifiedPlatform: { token, accountId: 'bot',
            samples: [{ event: 'e' + clock, speaker: senderId, at: clock, text }] } } : {}) })
        assert.ok(result.ok && result.value.queued)
      } finally { detach() }
    }
    const tick = (rows: ProactiveCandidate[], dryRun = true) => runtime.proactiveTick({ candidates: rows, dryRun })
    return { runtime, db, id, signal, close, inbound, tick }
  }
  return { open, dataDir, sent, prompts, now: () => clock, advance: (hours: number) => { clock += hours * HOUR } }
}

async function until(done: () => boolean) {
  for (let n = 0; n < 100 && !done(); n++) await wait(10)
  assert.ok(done())
}

test('only verified owner messages and manual interests rank material, private third-party and bot activity stay out', async t => {
  const f = fixture(t)
  const h = await f.open()
  const ask = () => h.tick([candidate('a', first, f.now())])
  h.signal(interests, '你')
  h.signal(interests, '主人', 'other-persona')
  h.db.prepare("INSERT INTO companion_activity_marks VALUES (?,'zhihu','u','like','agent',?,?)")
    .run(h.id, first, new Date(start - HOUR).toISOString())
  await h.inbound('wxid_guest', interests)
  await h.inbound('wxid_fixture', interests, false)
  f.advance(1)
  assert.equal(ask().deliveries.length, 0)
  await h.inbound('wxid_fixture', '我喜欢天文摄影。之前聊过古籍修复。别再推深海热液口了。')
  f.advance(1)
  assert.match(ask().deliveries[0]?.reason ?? '', /明确兴趣/u)
  const chosen = h.tick([candidate('old', second, f.now()), candidate('fav', first, f.now())])
  assert.equal(chosen.deliveries[0]?.dedupeKey, 'share:fav')
  assert.match(h.tick([candidate('veto', third, f.now())]).skippedReason ?? '', /不感兴趣/u)
  assert.equal(h.tick([candidate('guest', first, f.now(), { ...qq, conversationId: 'snowluma:private:999999' })]).deliveries.length, 0)
  assert.equal(h.tick([candidate('group', first, f.now(), { ...qq, conversationId: 'snowluma:group:110033' })]).deliveries.length, 0)
  h.db.prepare("INSERT INTO companion_activity_marks VALUES (?,'zhihu','m','save','owner',?,?)")
    .run(h.id, '陶瓷烧制', new Date(f.now() - HOUR).toISOString())
  assert.equal(h.tick([candidate('manual', '陶瓷烧制时釉色如何变化', f.now())]).deliveries.length, 1)
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.prompts, [])
  assert.deepEqual(h.runtime.outboxEntries(), [])
  assert.equal(h.db.prepare('SELECT count(*) n FROM companion_share_ledger').get()?.n, 0)
})

test('longer-term preferences require original evidence and an active verified owner session', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.inbound('wxid_fixture', '你好')
  f.advance(1)
  const sid = createPlatformSessionMap(h.db).lookup(wechat.conversationId)
  assert.ok(sid)
  const { personaId, worldId } = h.runtime.identityIds()
  const at = start - 3 * 24 * HOUR
  const memory = h.db.prepare(`INSERT INTO memory
    (mem_uid,scope,scope_owner_id,persona_id,world_id,kind,content,search_seg,recorded_at,source_kind,status,idem_key,created_at,updated_at)
    VALUES ('fixture','contact_private','p-owner',?,?,'preference',?,'',?,'user_message','active','fixture',?,?)`)
    .run(personaId, worldId, '模型推断喜欢深海热液口', at, at, at)
  h.db.prepare("INSERT INTO memory_evidence(memory_id,ev_kind,quote,trust_level,captured_at,session_id) VALUES (?,'message',?,'user-request',?,?)")
    .run(memory.lastInsertRowid, '我喜欢天文摄影', at, sid)
  const read = (title: string) => h.tick([candidate('memory', title, f.now())]).deliveries.length
  assert.equal(read(third), 0)
  assert.equal(read(first), 1)
  h.db.prepare('UPDATE memory SET archived=1 WHERE id=?').run(memory.lastInsertRowid)
  assert.equal(read(first), 0)
  h.db.prepare("UPDATE memory SET archived=0,scope_owner_id='guest' WHERE id=?").run(memory.lastInsertRowid)
  assert.equal(read(first), 0)
})

test('QQ and WeChat share one quota across restarts, owner replies lift backoff but cannot shorten the four-hour gap', async t => {
  const f = fixture(t)
  const a = await f.open()
  a.signal()
  const firstRow = candidate('one', first, f.now())
  assert.equal(a.tick([firstRow], false).deliveries.length, 1)
  assert.equal(a.tick([firstRow], false).deliveries.length, 0)
  await until(() => a.runtime.outboxEntries()[0]?.state === 'acked')
  a.close()
  const b = await f.open()
  const next = () => candidate('two', second, f.now(), wechat)
  f.advance(5)
  assert.match(b.tick([next()]).skippedReason ?? '', /24 小时/u)
  await b.inbound('wxid_fixture', '纸张那件事好有意思')
  f.advance(0.5)
  assert.match(b.tick([candidate('same', '天文摄影里的北极星定位方法', f.now(), wechat)]).skippedReason ?? '', /相似/u)
  assert.equal(b.tick([next()], false).deliveries.length, 1)
  await until(() => b.runtime.outboxEntries().some(x => x.intentKey === next().intentKey && x.state === 'acked'))
  b.close()
  f.advance(5)
  const c = await f.open()
  c.signal('好的呀')
  assert.match(c.tick([candidate('three', third, f.now())], false).skippedReason ?? '', /额度已用完/u)
  assert.equal(c.db.prepare("SELECT count(*) n FROM companion_share_ledger WHERE kind='send'").get()?.n, 2)
  assert.deepEqual(f.sent, [qq.conversationId, wechat.conversationId])
  assert.equal(f.prompts.length, 2)
  assert.ok(f.prompts.every(text => !text.includes(interests)))
})

test('independent runtimes compete before transport and a restart cannot erase an uncertain reservation', async t => {
  const f = fixture(t)
  const uncertain: CompanionInit = { sendOutbound: async intent => {
    f.sent.push(String(intent.conversationId))
    return { kind: 'uncertain', uncertainReason: 'timeout', action: 'send_msg', httpStatus: 0, status: null,
      retcode: null, elapsedMs: 0, echo: null, dataPresent: false }
  } }
  const a = await f.open(uncertain), b = await f.open(uncertain)
  a.signal()
  a.tick([candidate('one', first, start)], false)
  b.tick([candidate('two', second, start, wechat)], false)
  await until(() => f.sent.length > 0)
  assert.equal(f.prompts.length, 2)
  assert.equal(f.sent.length, 1)
  a.close(); b.close()
  const c = await f.open()
  f.advance(1)
  c.signal('收到了', '主人', c.id, f.now())
  f.advance(2)
  assert.match(c.tick([candidate('three', third, f.now())]).skippedReason ?? '', /不足 4 小时/u)
  f.advance(1)
  assert.equal(c.tick([candidate('four', third, f.now())]).deliveries.length, 1)
  assert.equal(f.sent.length, 1)
})

test('custom limits are applied across sessions, and simultaneous settings changes are checked before transport', async t => {
  const f = fixture(t)
  const h = await f.open()
  h.signal()
  h.db.exec('INSERT INTO companion_share_frequency VALUES (1,1,8)')
  const row = candidate('pause', first, f.now())
  assert.equal(h.tick([row], false).deliveries.length, 1)
  h.db.exec('INSERT OR REPLACE INTO companion_proactive_share_setting VALUES (1,0)')
  await wait(20)
  assert.equal(f.sent.length, 0)
  h.db.exec('UPDATE companion_proactive_share_setting SET enabled=1')
  assert.equal(h.tick([candidate('approved', first, f.now())], false).deliveries.length, 1)
  await until(() => h.runtime.outboxEntries().some(row => row.state === 'acked'))
  h.close()
  f.advance(5)
  const b = await f.open()
  b.signal('收到')
  const next = [candidate('next', second, f.now(), wechat)]
  assert.match(b.tick(next).skippedReason ?? '', /额度已用完/u)
  b.db.exec('UPDATE companion_share_frequency SET daily=2')
  assert.match(b.tick(next).skippedReason ?? '', /不足 8 小时/u)
  f.advance(3)
  assert.equal(b.tick(next).deliveries.length, 1)
})

test('upgrade merges seven reflected shares, receipts and v1 totals once, quarantines stale work and carries backoff across local midnight', async t => {
  const f = fixture(t)
  const before = await f.open({ enableProactive: false })
  const reflection = createDailyReflection(before.db, 480)
  const records = []
  for (let i = 0; i < 7; i++) {
    const key = 'share:p-owner:legacy-' + i
    const at = start - (7 - i) * HOUR
    reflection.record({ persona: before.id, scope: 'owner', at, id: 'share:' + key, role: 'share', text: '以前的一条分享' })
    if (i === 6) continue
    const stamp = new Date(at).toISOString()
    for (const state of ['queued','sending','acked']) records.push({
      v: 1, intentKey: key, attempts: 1, state, updatedAt: stamp,
      intent: { ...qq, producedBy: 'proactive', targetContactId: 'p-owner', createdAt: stamp, segmentCount: 1 },
    })
  }
  records.push({ ...records[0], intentKey: 'share:p-owner:stale', state: 'queued' },
    { ...records[0], intentKey: 'share:p-owner:failed', state: 'failed' },
    { ...records[0], intentKey: 'conn-alert:qq:old', state: 'acked' })
  before.close()
  writeFileSync(join(f.dataDir, 'outbox.jsonl'), records.map(r => JSON.stringify(r)).join('\n'))
  writeFileSync(join(f.dataDir, 'proactive-queue.json'), JSON.stringify({ version: 1, pending: [candidate('stale',first,start)],
    dayKey: '2026-12-25', globalCount: 7, perContactCount: [['p-owner',7]], deliveredIntentKeys: [], deliveredDedupeKeys: [],
    muted: false, lastShareAtMs: start - HOUR }))
  for (let i = 0; i < 2; i++) {
    const h = await f.open()
    assert.match(h.tick([candidate('fresh', first, f.now())], false).skippedReason ?? '', /额度已用完/u)
    assert.equal(h.db.prepare("SELECT count(*) n FROM companion_share_ledger WHERE kind='legacy'").get()?.n, 7)
    assert.deepEqual(await h.runtime.dispatchQueued(), [])
    h.close()
  }
  f.advance(24)
  const next = await f.open()
  assert.match(next.tick([candidate('other', second, f.now())]).skippedReason ?? '', /48 小时/u)
  next.signal()
  assert.equal(next.tick([candidate('other', second, f.now())]).deliveries.length, 1)
  assert.deepEqual(f.sent, [])
})

test('a verified owner link survives restart, while a recommendation queued by the agent is not an interest', async t => {
  const f = fixture(t)
  const a = await f.open()
  const url = 'https://example.org/handmade-notebook'
  const title = '手工装订的笔记本怎样平摊在桌上'
  await a.inbound('wxid_fixture', url)
  const inbox = createSharedLinkInbox(a.db)
  const actual = inbox.list(a.id).find(row => row.url === url)
  assert.ok(actual)
  const recommended = inbox.enqueue({ identity: a.id, url: 'https://example.org/recommend', source: 'chat', nowMs: f.now() })
  assert.ok(recommended)
  const other = '工程机械的履带为什么这样设计'
  inbox.markWatched(actual.queueId, { title, watchedAt: f.now() })
  inbox.markWatched(recommended.queueId, { title: other, watchedAt: f.now() })
  a.close()
  f.advance(1)
  const b = await f.open()
  const row = (text: string, url: string) => discoveryShareCandidate({
    url, title: text, dateKey: '2026-12-25', atIso: new Date(start).toISOString(), source: '网页', fromOwnerLink: true,
  }, { ...qq, contactId:'p-owner' }, f.now())!
  assert.equal(b.tick([row(other, recommended.url)]).deliveries.length, 0)
  assert.equal(b.tick([row(title, recommended.url)]).deliveries.length, 0)
  assert.match(b.tick([row(title, url)]).deliveries[0]?.reason ?? '', /主人亲自发来/u)
})

test('a rejected rewrite and an explicit transport failure leave the next opportunity available', async t => {
  const f = fixture(t)
  const h = await f.open({ sendOutbound: async intent => {
    f.sent.push(String(intent.conversationId))
    return { kind: 'failed', action: 'send_msg', httpStatus: 400, status: null, retcode: null, elapsedMs: 0,
      echo: null, dataPresent: false, failure: { code: 'business-error', message: 'fixture' } }
  } })
  h.signal()
  const drift = candidate('drift', '天文摄影时镜头结露怎么办', f.now())
  assert.equal(h.tick([drift], false).deliveries.length, 1)
  await until(() => f.prompts.length === 1 && !h.tick([drift]).skippedReason?.includes('正在处理'))
  assert.equal(f.sent.length, 0)
  assert.equal(h.tick([candidate('failed', first, f.now())], false).deliveries.length, 1)
  await until(() => h.runtime.outboxEntries().some(row => row.state === 'failed'))
  assert.equal(h.db.prepare("SELECT count(*) n FROM companion_share_ledger WHERE kind='send'").get()?.n, 0)
  assert.equal(h.tick([candidate('ok', second, f.now())]).deliveries.length, 1)
  assert.equal(f.sent.length, 1)
})

test('frequency input, fuzzy dedupe and negative evidence fail closed', () => {
  const toggle = { key: 'proactiveShare', enabled: true }
  for (const [dailyLimit, intervalHours] of [[3,4],[0,4],[1,3],[1,4.1],[1,25],['1',4]]) {
    assert.equal(readCapabilityToggle({ ...toggle, frequency: { dailyLimit, intervalHours } }), undefined)
  }
  assert.equal(readCapabilityToggle({ ...toggle, key: 'qqTyping', frequency: { dailyLimit: 1, intervalHours: 4 } }), undefined)
  assert.equal(duplicateShare(sharePrint('a', first, []), sharePrint('b', '天文摄影如何拍出更清晰的流星轨迹？', []), false), true)
  assert.equal(duplicateShare(sharePrint('share:discovery:2026-12-24:same', first, []),
    sharePrint('share:discovery:2026-12-25:same', second, []), false), true)
  assert.equal(ownerTopics([{ kind:'chat', text:'不喜欢天文摄影', at:start }])(candidate('x',first,start)).rank,0)
})
