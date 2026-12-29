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
import {createShareFeedback} from '../../src/host/dsh/share-feedback.ts'
import {careOpportunity} from '../../src/core/proactive/initiative.ts'
import { createOwnerSharing } from '../../src/host/dsh/owner-sharing.ts'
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
    const text = input.includes('未完对话') && input.includes('旧吉他') ? '旧吉他修得怎么样啦？' :
      input.includes('午间饭点之后') ? '今天有睡午觉吗？' : input.includes('中午的饭点') ? '你中午吃了什么呀？' :
      input.includes(first) ? '我总觉得流星的轨迹像是夜空里的一笔签名。'
      : input.includes(second) ? '原来修复旧书的时候，纸张也得先慢慢放松呀。' : '深海里没阳光也能长出这样的小花园，真奇妙。'
    const content = JSON.stringify({ action: 'send', text })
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
    function policy(options: Pick<Parameters<typeof createOwnerSharing>[1], 'match' | 'feedback' | 'persona'> = {}) {
      return createOwnerSharing(db, {
        now: () => clock, day: at => new Date(at + 8 * HOUR).toISOString().slice(0, 10),
        ids: () => runtime.identityIds(),
        verified: target => [qq, wechat].some(x => x.platform === target.platform && x.conversationId === target.conversationId),
        ...options,
      })
    }
    return { runtime, db, id, signal, close, inbound, tick, policy }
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

const neutral = { warmth: 0.5, silent: 0, moodDelta: 0, busy: false, interests: [], state: '', reason: '', prompt: '', pending: 0 }

test('独立接话须匹配实时计划，未开口的计划可撤销，真实回执后不会重发',async t=>{
  const f=fixture(t)
  const h=await f.open()
  const text='我送去返修的旧吉他今天应该有消息'
  const now=f.now()
  const rev='instrument'
  const item={...candidate('thread:'+rev,text,now),threadRef:rev,purpose:'followup' as const}
  assert.equal(h.tick([item]).deliveries.length,0)
  h.db.prepare("insert into companion_open_topic (id,persona,scope,origin,kind,text,created_at,expires_at) values (?,?,'owner',?,'conversation',?,?,?)")
    .run('id',h.id,'fixture',text,now-HOUR,now+HOUR)
  h.db.prepare("insert into companion_thread_plan(id,persona,role,offer,revision,changed_by) values (?,?,'user',?,?,?)")
    .run('id',h.id,now,rev,'fixture')
  const dry=h.tick([item])
  assert.equal(dry.deliveries.length,1,dry.skippedReason)
  assert.equal(f.sent.length,0)
  h.db.prepare("update companion_open_topic set status='dismissed' where id='id'").run()
  assert.equal(h.tick([item]).deliveries.length,0)
  h.db.prepare("update companion_open_topic set status='open' where id='id'").run()
  assert.equal(h.tick([item],false).deliveries.length,1)
  await until(()=>h.runtime.outboxEntries()[0]?.state==='acked')
  assert.equal(h.db.prepare('select asked from companion_thread_plan').get()?.asked,1)
  assert.equal(h.tick([item],false).deliveries.length,0)
  assert.equal(f.sent.length,1)
})

test('只在回执后交给通用模型判断，跨平台主人回来撤下关心候选',async t=>{
  const f=fixture(t)
  f.advance(3)
  const h=await f.open()
  const at=f.now()
  const meal={...candidate('greeting:meal:noon','中午的饭点，想问你吃了什么。',at),greeting:'meal' as const}
  const count=()=>h.db.prepare('select count(*) as n from companion_thread_input').get()!.n
  assert.equal(h.tick([meal]).deliveries.length,1)
  assert.equal(count(),0)
  assert.equal(h.tick([meal],false).deliveries.length,1)
  await until(()=>h.runtime.outboxEntries()[0]?.state==='acked')
  assert.equal(count(),1)
  f.advance(1)
  const feedback=createShareFeedback(h.db,{identity:()=>h.id,now:f.now,minute:at=>Math.floor((at+8*HOUR)/60000)%1440})
  const window=feedback.care(f.now())!
  assert.equal(window?.period,'noon')
  const care=careOpportunity({...qq,contactId:'p-owner'},f.now(),window)
  assert.equal(h.tick([care]).deliveries.length,1)
  f.advance(.5)
  await h.inbound('wxid_fixture','睡醒啦，我回来了')
  assert.deepEqual(h.db.prepare('select role from companion_thread_input order by seq').all().map(r=>r.role),['share','user'])
  assert.equal(feedback.care(f.now()),undefined)
  assert.equal(feedback.inspect(f.now()).moodDelta,0)
  assert.equal(h.tick([care]).deliveries.length,0)
  assert.equal(f.sent.length,1)
})

test('今日见闻先等兴趣匹配，允许一次有内容的探索，和问候、闲聊分开',async t=>{
  const f=fixture(t)
  const h=await f.open()
  const p=h.policy()
  const firstTime=f.now()
  const external=(n:number)=>discoveryShareCandidate({
    title:n===1?first:third,atIso:new Date(firstTime).toISOString(),dateKey:'2026-12-25',
    url:'https://example.org/stories/'+n,source:'报道',
    summary:'天文学家将几百张长曝光照片合在一起，还原了整个夜空里清晰的弧线。'
  },{...qq,contactId:'p-owner'},f.now(),.7,'daily')!
  assert.ok(external(1).dailyDiscovery)
  assert.equal(p.inspect(f.now()).check(external(1)).match,undefined)
  const hello={...candidate('greeting:wake:day','睡醒想说声早安',f.now()),greeting:'wake' as const}
  assert.ok(p.reserve(hello,'早安呀，今天也要开开心心的。',h.id))
  f.advance(.5)
  const inspect=p.inspect(f.now())
  assert.equal(inspect.lastOutbound,0)
  assert.equal(inspect.personalSilent,0)
  assert.match(inspect.check(external(1)).reason,/今天还没有/)
  assert.ok(p.reserve(external(1),'流星的轨迹像是夜空里的一笔签名。',h.id))
  f.advance(2)
  assert.equal(p.inspect(f.now()).check(external(2)).match,undefined)
  const noisy=h.policy({feedback:()=>({...neutral,silent:3,pending:2,moodDelta:-.18,warmth:.3})}).inspect(f.now())
  const life={...candidate('day','我把小夜灯的开关修好了',f.now()),purpose:'life' as const}
  assert.ok(noisy.check(life).match)
  assert.equal(noisy.personalSilent,0)
  assert.ok(noisy.personalDesire>noisy.desire)
  assert.ok(noisy.check({...life,purpose:'company'}).match)
})

test('QQ and WeChat share dedupe across restarts, including an in-chat mention', async t => {
  const f = fixture(t)
  const a = await f.open()
  a.signal()
  const firstRow = candidate('one', first, f.now())
  assert.equal(a.tick([firstRow], false).deliveries.length, 1)
  assert.equal(a.tick([firstRow], false).deliveries.length, 0)
  await until(() => a.runtime.outboxEntries()[0]?.state === 'acked')
  a.policy().mentioned('share:two', second, f.now())
  a.close()
  const b = await f.open()
  assert.match(b.tick([candidate('repeat', first, f.now(), wechat)]).skippedReason ?? '', /相同|相似/u)
  assert.match(b.tick([candidate('mentioned', second, f.now(), wechat)]).skippedReason ?? '', /相同|相似/u)
  assert.equal(b.policy().inspect(f.now()).used, 1)
  assert.deepEqual(f.sent, [qq.conversationId])
  assert.equal(f.prompts.length, 1)
  assert.ok(!f.prompts[0]?.includes(interests))
})

test('verified follow-ups can continue the same series without counting, even with a pending round', async t => {
  const f = fixture(t)
  const h = await f.open()
  h.signal()
  const policy = h.policy({
    feedback: () => ({ ...neutral, warmth: 0.95, pending: 1 }),
    match: title => title.includes('天文摄影') ? { kind: 'continue', key: 'stars' } : { kind: 'new' },
    persona: () => ({ mood: 1, energy: 85, extraversion: 0.9, openness: 0.7 }),
  })
  policy.save(true, { dailyLimit: 1, intervalHours: 24 })
  const bodies = ['流星的轨迹像签名。', '北极星能帮忙找方向呀。', '我还想看看镜头结露的处理方法。', '原来曝光时间也这么重要。']
  for (const [i, detail] of ['流星轨迹', '北极星定位', '镜头结露', '曝光时间'].entries()) {
    const title = '天文摄影入门系列教程第' + (i + 1) + '集：' + detail
    const row = candidate('ep' + i, title, f.now(), i % 2 ? wechat : qq)
    const view = policy.inspect(f.now())
    assert.equal(view.day, '2026-12-25')
    assert.equal(view.used, i)
    assert.equal(view.reason, '')
    assert.ok(view.desire > 58 && view.desire <= 100)
    assert.equal('dailyLimit' in view || 'intervalHours' in view, false)
    const decision = view.check(row)
    assert.equal(decision.match?.kind, 'continue', decision.reason)
    assert.equal(decision.match?.key, 'stars')
    assert.equal(policy.reserve(row, bodies[i]!, h.id), true, title)
    assert.equal(policy.reserve(row, bodies[i]!, h.id), false)
    f.advance(1 / 60)
  }
  const view = policy.inspect(f.now())
  assert.equal(view.used, 4)
  assert.equal(view.check(candidate('other', second, f.now())).match, undefined)
  assert.equal(view.check(candidate('discussion', second, f.now()), '', true).match?.kind, 'new')
  assert.equal(view.check(candidate('copy', first, f.now()), bodies[0]).match, undefined)
  assert.deepEqual(f.sent, [])
})

test('one follow-up cannot fuel an endless burst, and a new owner turn immediately reopens the discussion', async t => {
  const f = fixture(t)
  const h = await f.open()
  const policy = h.policy({ match: () => ({ kind: 'continue', key: 'sky' }), feedback: () => ({ ...neutral, pending: 1 }) })
  let sent = 0
  for (const detail of ['流星轨迹', '北极星定位', '镜头结露', '曝光时间', '星云调色', '三脚架防抖', '滤镜对比', '月球环形山']) {
    const row = candidate(detail, '天文摄影：' + detail, f.now())
    if (!policy.inspect(f.now()).check(row).match) break
    assert.ok(policy.reserve(row, detail, h.id))
    sent++
    f.advance(1 / 60)
  }
  assert.ok(sent >= 3 && sent < 8)
  const next = candidate('sky', '天文摄影里的光污染', f.now())
  assert.equal(policy.inspect(f.now()).check(next).match, undefined)
  h.signal('天文摄影遇到光污染怎么办？', '主人', h.id, f.now())
  assert.equal(policy.inspect(f.now()).check(next).match?.kind, 'continue')
  assert.deepEqual(f.sent, [])
})

test('feedback changes willingness across midnight without crediting unrelated chat or legacy rows', async t => {
  const f = fixture(t)
  const h = await f.open()
  f.advance(14.99)
  h.signal()
  let feedback = { ...neutral }
  const policy = h.policy({ feedback: () => feedback })
  const before = policy.inspect(f.now())
  const row = candidate('interest', first, f.now())
  assert.ok(before.check(row).match)
  feedback = { ...neutral, warmth: 0.2, silent: 3, moodDelta: -0.5 }
  const low = policy.inspect(f.now())
  assert.ok(low.desire < before.desire)
  assert.equal(low.check(row).match, undefined)
  h.signal('明天天气怎么样？', '主人', h.id, f.now())
  f.advance(0.02)
  const after = h.policy({ feedback: () => feedback }).inspect(f.now())
  assert.notEqual(after.day, low.day)
  assert.equal(after.desire, low.desire)
  assert.equal(after.check(row).match, undefined)
  feedback = { ...neutral, warmth: 0.9 }
  assert.ok(policy.inspect(f.now()).check(row).match)
  assert.deepEqual(f.sent, [])
})

test('busy, blocked, explicit rejection, missing evidence and unverified targets cannot be bypassed by enthusiasm', async t => {
  const f = fixture(t)
  const h = await f.open()
  const row = candidate('unknown', first, start)
  let busy = true
  let kind: 'continue' | 'revisit' | 'blocked' | 'new' = 'new'
  const policy = h.policy({ feedback: () => ({ ...neutral, warmth: 1, busy }), match: () => ({ kind }) })
  assert.match(policy.inspect(start).reason, /忙/)
  const resting = h.policy({ feedback: () => ({ ...neutral, state: '暂不打扰' }), match: () => ({ kind: 'continue' }) })
  assert.equal(resting.inspect(start).check(row).match, undefined)
  busy = false
  assert.equal(policy.inspect(start).check(row).match, undefined)
  kind = 'continue'
  assert.ok(policy.inspect(start).check(row).match)
  assert.equal(policy.inspect(start).check({ ...row, conversationId: 'guest' }).match, undefined)
  assert.equal(policy.inspect(start).check({ ...row, expiresAtMs: start }).match, undefined)
  assert.equal(policy.inspect(start).check({ ...row, shareValue: 0.1 }).match, undefined)
  kind = 'blocked'
  assert.equal(policy.inspect(start).check(row, '', true).match, undefined)
  kind = 'revisit'
  assert.equal(policy.inspect(start).check(row).match?.kind, 'revisit')
  h.signal('不要再给我发天文摄影')
  kind = 'continue'
  assert.match(policy.inspect(start).check(row).reason, /不感兴趣/u)
  h.signal('我又想看天文摄影了', '主人', h.id, start)
  assert.ok(policy.inspect(start).check(row).match)
  policy.unlink()
  assert.equal(policy.inspect(start).check(row).match, undefined)
})

test('incoming messages, changed topic and competing reservations invalidate drafts across SQLite handles', async t => {
  const f = fixture(t)
  const a = await f.open(), b = await f.open()
  const row = candidate('one', first, start)
  const other = candidate('two', second, start, wechat)
  let key = 'stars'
  const left = a.policy({ match: () => ({ kind: 'continue', key }) })
  const right = b.policy({ match: () => ({ kind: 'continue', key: 'books' }) })
  assert.ok(left.inspect(start).check(row).match)
  b.signal('明天天气怎么样？', '主人', b.id, start)
  assert.equal(left.reserve(row, '流星真漂亮', a.id), false)
  assert.ok(left.inspect(start).check(row).match)
  key = 'changed'
  assert.equal(left.reserve(row, '流星真漂亮', a.id), false)
  assert.ok(left.inspect(start).check(row).match)
  assert.ok(right.inspect(start).check(other).match)
  assert.equal(left.reserve(row, '流星真漂亮', a.id), true)
  assert.equal(right.reserve(other, '修复书页很不容易', b.id), false)
  assert.equal(right.inspect(start).used, 1)
  assert.deepEqual(f.sent, [])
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
  const previous = f.sent[0] === qq.conversationId ? first : second
  assert.match(c.tick([candidate('copy', previous, f.now())]).skippedReason ?? '', /相同|相似/u)
  assert.equal(c.tick([candidate('four', third, f.now())]).deliveries.length, 1)
  assert.equal(f.sent.length, 1)
})

test('old settings are ignored while disabling during generation still prevents transport', async t => {
  const f = fixture(t)
  const h = await f.open()
  h.signal()
  h.db.exec('CREATE TABLE IF NOT EXISTS companion_share_frequency(id INTEGER PRIMARY KEY,daily INTEGER,hours INTEGER);' +
    'INSERT OR REPLACE INTO companion_share_frequency VALUES (1,1,8)')
  const row = candidate('pause', first, f.now())
  assert.equal(h.tick([row], false).deliveries.length, 1)
  h.db.exec('INSERT OR REPLACE INTO companion_proactive_share_setting VALUES (1,0)')
  await wait(20)
  assert.equal(f.sent.length, 0)
  h.db.exec('UPDATE companion_proactive_share_setting SET enabled=1')
  assert.equal(h.tick([candidate('approved', first, f.now())], false).deliveries.length, 1)
  await until(() => h.runtime.outboxEntries().some(row => row.state === 'acked'))
  h.close()
  f.advance(1)
  const b = await f.open()
  const view = b.policy().inspect(f.now())
  assert.equal(view.used, 1)
  assert.ok(view.check(candidate('next', second, f.now(), wechat)).match)
  b.db.exec('UPDATE companion_share_frequency SET daily=2,hours=24')
  assert.ok(b.policy().inspect(f.now()).check(candidate('next', second, f.now(), wechat)).match)
})

test('migration counts unique historical events once, ignores snapshot totals and quarantines stale work', async t => {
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
    dayKey: '2026-12-25', globalCount: 57, perContactCount: [['p-owner',57]], deliveredIntentKeys: [], deliveredDedupeKeys: [],
    muted: false, lastShareAtMs: start - HOUR }))
  for (let i = 0; i < 2; i++) {
    const h = await f.open()
    h.signal()
    assert.equal(h.tick([candidate('fresh', first, f.now())]).deliveries.length, 1)
    assert.equal(h.policy().inspect(f.now()).used, 7)
    assert.equal(h.policy().inspect(f.now()).desire, 58)
    assert.equal(h.db.prepare("SELECT count(*) n FROM companion_share_ledger WHERE kind='legacy'").get()?.n, 7)
    assert.deepEqual(await h.runtime.dispatchQueued(), [])
    h.close()
  }
  f.advance(24)
  const next = await f.open()
  assert.equal(next.policy().inspect(f.now()).used, 0)
  assert.equal(next.policy().inspect(f.now()).desire, 58)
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
  assert.ok(b.policy().suppliedLinks(f.now())(url,actual.queueId))
  assert.equal(b.policy().suppliedLinks(f.now())(recommended.url,recommended.queueId),false)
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
  assert.equal(duplicateShare(sharePrint('a', first, []), sharePrint('b', '天文摄影如何拍出更清晰的流星轨迹？', [])), true)
  assert.equal(duplicateShare(sharePrint('share:discovery:2026-12-24:same', first, []),
    sharePrint('share:discovery:2026-12-25:same', second, [])), true)
  assert.equal(duplicateShare(sharePrint('a', first, ['天文摄影']), sharePrint('b', '天文摄影里的北极星定位方法', ['天文摄影'])), false)
  assert.equal(duplicateShare(sharePrint('a', '天文摄影基础教程第1集', []), sharePrint('b', '天文摄影基础教程第2集', [])), false)
  const link = 'https://example.org/watch/1'
  const linked = sharePrint('a', first, [], '', link)
  assert.equal(duplicateShare(linked, sharePrint('b', second, [], '', link)), true)
  assert.ok(!JSON.stringify(linked).includes(link))
  const split = ownerTopics([{ kind: 'chat', text: '不想再看天文摄影，我想再看古籍修复', at: start }])
  assert.ok(split(candidate('x', second, start)).rank > 0)
  assert.ok(split(candidate('y', first, start)).veto)
  for (const text of ['不喜欢天文摄影', '不想再看天文摄影', '别再分享天文摄影']) {
    const topic = ownerTopics([{ kind: 'chat', text, at: start }, { kind: 'interest', text: first, at: start + HOUR }])
    assert.equal(topic(candidate('x', first, start)).veto, true)
  }
})
