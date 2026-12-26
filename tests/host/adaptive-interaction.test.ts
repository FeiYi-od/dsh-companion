import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate, setTimeout as wait } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, assembleContextFor, emitAgentEvent, type Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { OutboundIntent } from '../../src/contracts/events.ts'
import type { QuickCapabilities } from '../../src/contracts/providers/panel-capabilities.ts'
import type { ProactiveCandidate } from '../../src/core/proactive/policy.ts'
import { PANEL_ROUTES } from '../../src/host/dsh/client-routes.ts'
import { discoveryShareCandidate } from '../../src/host/dsh/discovery-share.ts'
import type { LanguageInput } from '../../src/host/dsh/language-inputs.ts'
import { createModelRouteStore, CUSTOM_PROVIDER } from '../../src/host/dsh/model-routing.ts'
import { composeCompanion } from '../../src/index.ts'

const qq = { platform: 'qq-snowluma', conversationId: 'snowluma:private:110033' }
const wechat = { platform: 'wechat', conversationId: 'wechat:dm:wxid_fixture' }
const guest = { ...wechat, conversationId: 'wechat:dm:wxid_guest' }
const material = '天文摄影中如何拍出清晰的流星轨迹'
const sequel = '天文摄影下一集讲流星拍摄时如何用三脚架抵消风振'
const speech = '我总觉得流星的轨迹像是夜空里的一笔签名。'
const tip = '风一吹三脚架也会抖，难怪星星会拖出小尾巴。'
const followup = '你在 QQ 发的天文摄影那条，流星轨迹怎么拍？还有下一集吗？'
const weather = '明天天气怎么样？'
type History = {
  items: { intentKey: string; deliveredState: string; replyAt?: string; feedback?: string }[]
  today: { replied: number }
}

// 直接走面板注册的处理器，保留请求解析和 CSRF 校验，不监听端口。
function panel(ctx: Context) {
  type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
  let handle: Handler | undefined
  ctx.provide('webServer', { register(route: { handler: Handler }) {
    handle = route.handler
    return () => { handle = undefined }
  } })
  ctx.provide('connection', { requestRejection: () => undefined })
  return async function request<T>(url: string, body?: unknown) {
    assert.ok(handle)
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      url, method: body === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', cookie: 'dsh_panel_csrf=fixture', 'x-dsh-csrf': 'fixture' },
    })
    let payload = ''
    const res = { statusCode: 0, setHeader() {}, end(value: string) { payload = value } }
    await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    assert.equal(res.statusCode, 200, url + ' ' + payload)
    return (JSON.parse(payload) as { data: T }).data
  }
}

async function until(done: () => boolean, message: string) {
  for (let i = 0; i < 100 && !done(); i++) await wait(10)
  assert.ok(done(), message)
}

function fixture(t: TestContext, waitForDecision?: Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-adaptive-interaction-'))
  const token = Symbol()
  let clock = Date.parse('2026-12-25T20:00:00+08:00')
  let serial = 0
  const advance = (minutes: number) => { clock += minutes * 60_000 }
  const sent: OutboundIntent[] = []
  const shares = () => sent.filter(row => row.producedBy === 'proactive')
  let close: (() => void) | undefined
  t.after(() => {
    close?.()
    rmSync(dataDir, { recursive: true, force: true })
  })
  writeFileSync(join(dataDir, 'owner-bindings.json'), JSON.stringify({
    bindings: [{ platform: 'wechat', accountId: 'fixture_owner', peerId: 'wxid_fixture' }], removed: [],
  }))
  const baseUrl = 'https://adaptive.invalid'
  createModelRouteStore(dataDir).write({
    proactive: { provider: CUSTOM_PROVIDER, model: 'share', baseUrl },
    chat: { provider: CUSTOM_PROVIDER, model: 'coverage', baseUrl },
    vision: { provider: CUSTOM_PROVIDER, model: 'vision', baseUrl },
  })
  const generate = t.mock.fn(async (prompt: string) => {
    const text = prompt.includes(sequel) ? tip : prompt.includes(material) ? speech : undefined
    if (!text) throw Error('unexpected material')
    await waitForDecision
    return JSON.stringify({ action: 'send', text })
  })
  let unexpectedFetches = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    if (String(url) !== baseUrl + '/v1/chat/completions') {
      unexpectedFetches++
      throw Error('offline fixture')
    }
    const { model, messages } = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] }
    const content = model === 'coverage' ? '[]'
      : model === 'vision' ? '一名短发角色。\n<cast>{"fiction":true,"ids":["gpt"],"features":["短发"],"confidence":0.55}'
      : await generate(messages.map(m => m.content).join('\n'))
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
  })
  t.after(() => assert.equal(unexpectedFetches, 0, '离线宿主不应尝试解析跳转或调用其他服务'))

  async function open() {
    close?.()
    const ctx = new Context()
    new SystemPrompt(ctx, {})
    new ToolRuntime(ctx, { mode: 'native' })
    new AgentRegistry(ctx)
    const request = panel(ctx)
    const inbox: Parameters<Agent['followup']>[0][] = []
    const detach: (() => void)[] = []
    ctx.agents.setFactory({
      async createAgent(ownerCtx, { sessionId: id }) {
        const agent = { id, session: { id }, status: 'idle', options: {},
          followup: (message: Parameters<Agent['followup']>[0]) => { inbox.push(message) },
        } as unknown as Agent
        Object.assign(agent, { ctx: createScope(ownerCtx, agent).ctx })
        const leave = ctx.agents.enter(agent, undefined)
        detach.push(leave)
        await ctx.agents.announce(agent, 'startup')
        return { agent, dispose: async () => leave() }
      },
      async resume(ownerCtx, { resumeSessionId }) {
        return this.createAgent(ownerCtx, { sessionId: resumeSessionId })
      },
    })
    const runtime = await composeCompanion(ctx, {
      dataDir, trustedIngressToken: token, ownerUin: '110033', now: () => clock,
      nowIso: new Date(clock).toISOString(), utcOffsetMinutes: 480, enableLifeEngine: false,
      syncBilibiliHistory: false, connectedBrowsePlatforms: () => [], proactiveIntervalMs: 3_600_000,
      platformReplySleep: async () => {},
      log: (level, message) => {
        if (level !== 'info' && /主动投递|主动分享/u.test(message)) t.diagnostic(message)
      },
      sendOutbound: async intent => {
        sent.push(intent)
        return { action: 'send_msg', kind: 'ok', httpStatus: 200, status: 'ok', retcode: 0,
          elapsedMs: 0, echo: null, dataPresent: true }
      },
    })
    close = () => {
      for (const leave of detach) leave()
      runtime.dispose()
    }

    async function chat(target: typeof qq, text: string, answer: string,
      extra: Pick<LanguageInput, 'messageId' | 'quoteId' | 'pages'> = {}) {
      const turn = ++serial
      const event = 'turn-' + turn
      const senderId = target.conversationId.split(':').at(-1)!
      const entered = await runtime.enterTurn({
        platform: target.platform, conversation: target.conversationId, kind: 'private', senderId,
        endpointId: target.platform === 'wechat' ? 'wechat-bot' : 'snowluma', senderName: 'fixture',
        receivedAt: clock, text, eventId: event,
        verifiedPlatform: { token, accountId: 'bot', samples: [{ event, speaker: senderId, at: clock, text, ...extra }] },
      })
      assert.ok(entered.ok && entered.value.queued)
      const agent = ctx.agents.get(SessionId(entered.value.dshSessionId))
      const message = inbox.shift()
      assert.ok(agent && message)
      assert.ok(JSON.stringify(message.content).includes(text))
      ctx.emit('session/event', agent.session, { type: 'turn/start', data: { turn } } as never)
      emitAgentEvent(ctx, agent, 'agent/inbox/claimed', { turn, message })
      const prompt = await ctx.systemPrompt.assemble(assembleContextFor(agent))
      ctx.emit('session/event', agent.session, { type: 'user/message', data: message } as never)
      const start = sent.length
      ctx.emit('session/event', agent.session, { type: 'assistant/message', data: {
        turn, message: { content: [{ type: 'text', text: answer }] },
      } } as never)
      ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn, reason: 'idle' } } as never)
      await until(() => sent.length > start, '普通私聊应有文字回复')
      const reply = sent[start]!
      assert.equal(reply.producedBy, 'conversation')
      assert.equal(reply.conversationId, target.conversationId)
      assert.ok(reply.segments.some(s => s.type === 'text' && s.normalized?.text?.includes(answer)))
      return JSON.stringify(prompt.contexts)
    }

    const history = () => request<History>(PANEL_ROUTES.sharingHistory)
    async function preview() {
      const { proactiveShare } = await request<QuickCapabilities>(PANEL_ROUTES.quickCapabilities)
      assert.ok(proactiveShare.available && proactiveShare.preview)
      return proactiveShare.preview
    }
    const candidate = (target = qq, key = 'meteor', materialText = material): ProactiveCandidate => ({
      ...target, contactId: 'p-owner', createdAtMs: clock, materialText, materialIds: [key],
      intentKey: 'share:p-owner:' + key, dedupeKey: 'share:' + key, importance: 0.95, relevance: 0.98,
    })
    async function prepare() {
      await chat(wechat, '我很喜欢天文摄影，最近也在学着拍星空', '那下次一起看星星呀')
      advance(60)
      return candidate()
    }
    async function deliver(row: ProactiveCandidate) {
      const prior = shares().length
      const result = runtime.proactiveTick({ candidates: [row] })
      assert.equal(result.deliveries[0]?.intentKey, row.intentKey, result.skippedReason)
      await until(() => runtime.outboxEntries().some(e => e.intentKey === row.intentKey && e.state === 'acked'),
        row.intentKey + ' 应收到模拟通道确认')
      assert.equal(shares().length, prior + 1)
      const share = shares()[prior]!
      assert.equal(share.targetContactId, 'p-owner')
      assert.equal(share.conversationId, row.conversationId)
      const detail = row.materialText === sequel ? '三脚架' : '夜空里的一笔签名'
      assert.ok(share.segments.some(s => s.type === 'text' && s.normalized?.text?.includes(detail)))
      return share
    }
    return { runtime, request, history, preview, chat, candidate, prepare, deliver }
  }
  return { open, advance, sent, shares, generate, now: () => clock }
}

test('有可投递素材时反复 dryRun 与面板试算均不生成、不发出、不消费机会', async t => {
  const f = fixture(t)
  const h = await f.open()
  const row = await h.prepare()
  const before = await h.preview()
  assert.equal(before.used, 0)
  assert.equal(before.pending, 0)
  const count = f.sent.length
  for (let i = 0; i < 2; i++) {
    const result = h.runtime.proactiveTick({ candidates: [row], dryRun: true })
    assert.equal(result.deliveries[0]?.intentKey, row.intentKey, result.skippedReason)
    const panel = await h.request<{ dryRun: boolean; deliveries: number }>(PANEL_ROUTES.tick, { dryRun: true })
    assert.equal(panel.dryRun, true)
    assert.equal(panel.deliveries, 0, '前一次试算的候选不能泄漏到宿主队列')
  }
  await setImmediate()
  assert.deepEqual(await h.preview(), before)
  assert.deepEqual(h.runtime.outboxEntries(), [])
  assert.deepEqual(await h.runtime.dispatchQueued(), [])
  const restarted = await f.open()
  assert.equal(restarted.runtime.proactiveTick({ candidates: [row], dryRun: true }).deliveries[0]?.intentKey, row.intentKey)
  assert.deepEqual(restarted.runtime.outboxEntries(), [])
  assert.equal(f.generate.mock.callCount(), 0)
  assert.equal(f.sent.length, count)
})

test('模型选择暂存时只增加面板待选数，预览和重启不触发补发', async t => {
  const f = fixture(t)
  const a = await f.open()
  const row = await a.prepare()
  f.generate.mock.mockImplementation(async () => JSON.stringify({ action: 'hold' }))
  assert.equal(a.runtime.proactiveTick({ candidates: [row] }).deliveries[0]?.intentKey, row.intentKey)
  await setImmediate()
  const view = await a.preview()
  assert.equal(view.day, '2026-12-25')
  assert.equal(view.used, 0)
  assert.ok(Number.isFinite(view.desire) && view.desire >= 0 && view.desire <= 100)
  assert.ok(typeof view.state === 'string' && view.state.trim())
  assert.ok(typeof view.reason === 'string' && view.reason.trim())
  assert.ok(Array.isArray(view.interests) && view.interests.every(item => typeof item === 'string'))
  assert.equal(view.pending, 1)
  assert.ok(!('dailyLimit' in view) && !('intervalHours' in view))
  const b = await f.open()
  assert.deepEqual(await b.preview(), view)
  assert.deepEqual(b.runtime.proactiveTick({ candidates: [row] }).deliveries, [])
  assert.deepEqual(b.runtime.outboxEntries(), [])
  assert.equal(f.generate.mock.callCount(), 1)
  assert.deepEqual(f.shares(), [])
})

test('关闭主动分享并重启后，原本符合条件的分享被拦截，普通私聊仍可回发', async t => {
  const f = fixture(t)
  const a = await f.open()
  const row = await a.prepare()
  assert.equal(a.runtime.proactiveTick({ candidates: [row], dryRun: true }).deliveries.length, 1)
  await a.request(PANEL_ROUTES.saveQuickCapability, { key: 'proactiveShare', enabled: false })
  const b = await f.open()
  assert.equal((await b.request<QuickCapabilities>(PANEL_ROUTES.quickCapabilities)).proactiveShare.enabled, false)
  assert.deepEqual(b.runtime.proactiveTick({ candidates: [row] }).deliveries, [])
  await b.chat(qq, '晚饭吃什么好？', '来一碗热汤面吧')
  assert.deepEqual(f.shares(), [])
})

test('QQ 已确认的分享重启后只向同一主人微信追问提供出处，并把回应归到原记录', async t => {
  const f = fixture(t)
  const a = await f.open()
  await a.deliver(await a.prepare())
  f.advance(2)
  const b = await f.open()
  const other = await b.chat(guest, followup, '你说的是哪一条呀')
  assert.ok(!other.includes(material) && !other.includes('夜空里的一笔签名'))
  assert.equal((await b.history()).today.replied, 0)
  const before = await b.preview()
  assert.equal(before.used, 1)
  f.advance(1)
  const prompt = await b.chat(wechat, followup, '拍流星可以先把相机架稳')
  assert.ok(prompt.includes(material), '主人追问应带上实际分享的来源摘录')
  assert.ok(prompt.includes('夜空里的一笔签名'), '主人追问应能看到 QQ 原话')
  const history = await b.history()
  assert.equal(history.items.length, 1)
  assert.equal(history.items[0]?.intentKey, f.shares()[0]?.intentKey)
  assert.equal(history.items[0]?.replyAt, new Date(f.now()).toISOString())
  assert.equal(history.items[0]?.feedback, '已接话')
  assert.equal(history.today.replied, 1)
  const after = await b.preview()
  assert.ok(after.desire > before.desire)
  assert.match(after.interests.join(' '), /流星|天文摄影/u)
  assert.deepEqual(await b.runtime.dispatchQueued(), [])
  assert.equal(f.shares().length, 1)
  assert.deepEqual(b.runtime.proactiveTick({ candidates: [b.candidate(qq, 'tripod', sequel)], dryRun: true }).deliveries, [],
    '微信上的追问不能触发 QQ 催问')
  await b.deliver(b.candidate(wechat, 'tripod', sequel))
})

test('微信问天气照常回复，不把 QQ 分享标成已接话，跨日重启也不补发', async t => {
  const f = fixture(t)
  const a = await f.open()
  await a.deliver(await a.prepare())
  const next = a.candidate(wechat, 'tripod', sequel)
  const interests = (await a.preview()).interests
  f.advance(30)
  const prompt = await a.chat(wechat, weather, '出门可以带把伞')
  assert.ok(!prompt.includes(material), '无关来信不应召回旧分享的来源')
  f.advance(25)
  assert.deepEqual(a.runtime.proactiveTick({ candidates: [next], dryRun: true }).deliveries, [],
    '聊天保护期结束后，天气问题也不应放行同系列下一条')
  const history = await a.history()
  assert.equal(history.items[0]?.deliveredState, 'acked')
  assert.equal(history.today.replied, 0)
  assert.equal(history.items[0]?.replyAt, undefined)
  assert.equal(history.items[0]?.feedback, '已送达')
  assert.deepEqual((await a.preview()).interests, interests)
  f.advance(12 * 60)
  const b = await f.open()
  const view = await b.preview()
  assert.equal(view.day, '2026-12-26')
  assert.equal(view.used, 0)
  const after = await b.history()
  assert.equal(after.items.length, 1)
  assert.equal(after.items[0]?.replyAt, undefined)
  assert.equal(after.items[0]?.feedback, '未接话')
  assert.deepEqual(b.runtime.proactiveTick({ candidates: [b.candidate(wechat, 'again')] }).deliveries, [])
  assert.deepEqual(await b.runtime.dispatchQueued(), [])
  assert.equal(f.shares().length, 1)
})

test('同一主人跨平台明确追问可接续，转话题后终止刚才可用的候选', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.deliver(await h.prepare())
  f.advance(2)
  await h.chat(wechat, followup, '拍流星要先找一片暗一点的天空')
  const next = h.candidate(wechat, 'tripod', sequel)
  const trial = () => h.runtime.proactiveTick({ candidates: [next], dryRun: true })
  const ready = trial()
  assert.equal(ready.deliveries[0]?.intentKey, next.intentKey, ready.skippedReason)
  f.advance(1)
  await h.chat(wechat, '先换个话题吧，明天要带伞吗？', '带把折叠伞吧')
  assert.deepEqual(trial().deliveries, [])
  f.advance(25)
  assert.deepEqual(trial().deliveries, [], '聊天保护期结束后，旧候选也应保持搁置')
  assert.equal(f.shares().length, 1)
})

test('生成 QQ 分享期间主人在微信转话题，旧草稿不能进入发送队列', async t => {
  let finish!: () => void
  const f = fixture(t, new Promise<void>(resolve => { finish = resolve }))
  const h = await f.open()
  const row = await h.prepare()
  const result = h.runtime.proactiveTick({ candidates: [row] })
  assert.equal(result.deliveries[0]?.intentKey, row.intentKey, result.skippedReason)
  try {
    await until(() => f.generate.mock.callCount() > 0, '等待宿主请求改写')
    f.advance(0.1)
    await h.chat(wechat, '先换个话题吧，明天要带伞吗？', '带把折叠伞吧')
  } finally {
    finish()
  }
  await setImmediate()
  assert.deepEqual(h.runtime.outboxEntries(), [])
  assert.deepEqual(f.shares(), [])
  assert.equal((await h.preview()).used, 0)
})

test('send 只附带脱敏后的 B 站分 P 链接，微信回发该链接能关联 QQ 分享', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.prepare()
  const url = 'https://m.bilibili.com/video/BV1xx411c7mD/?vd_source=fixtureTrack&p=2&share_token=fixtureKey#fixtureHash'
  const canonical = 'https://www.bilibili.com/video/BV1xx411c7mD?p=2'
  const row = discoveryShareCandidate({
    dateKey: '2026-12-25', atIso: new Date(f.now()).toISOString(), source: '哔哩哔哩', kind: 'bilibili',
    title: material, url, summary: '对照拍摄不同曝光时间下的星空，观察流星轨迹的变化。',
  }, { ...qq, contactId: 'p-owner' }, f.now())
  assert.ok(row)
  assert.equal(row.shareMeta?.publicLink, canonical)
  // 即使上游传入了未经清洗的地址，宿主出站前也要重新校验。
  const sent = await h.deliver({ ...row, shareMeta: { ...row.shareMeta, publicLink: url } })
  assert.equal(sent.segments.length, 1)
  const segment = sent.segments[0]!
  assert.equal(segment.raw.text, segment.normalized?.text)
  assert.deepEqual(segment.normalized?.text?.match(/https?:\/\/\S+/gu), [canonical])
  assert.doesNotMatch(JSON.stringify([sent, h.runtime.outboxEntries(), await h.history()]), /fixtureTrack|fixtureKey|fixtureHash/u)
  assert.doesNotMatch(f.generate.mock.calls[0]!.arguments[0], /bilibili\.com|fixtureTrack|fixtureKey|fixtureHash/u)
  f.advance(1)
  await h.chat(wechat, canonical, '我收到这个链接了')
  assert.equal((await h.history()).items[0]?.replyAt, new Date(f.now()).toISOString(), '跨平台回发相同的公开链接也应关联原分享')
})

test('send 不跟随或转发无法核实目标的跳转短链，只投递模型短句', async t => {
  const f = fixture(t)
  const h = await f.open()
  const row = await h.prepare()
  const publicLink = 'https://b23.tv/AbCdEf1?share_source=fixtureSecret'
  const sent = await h.deliver({ ...row, shareMeta: { publicLink } })
  assert.doesNotMatch(JSON.stringify([sent, h.runtime.outboxEntries(), await h.history()]), /https?:|b23\.tv|fixtureSecret/u)
  assert.doesNotMatch(f.generate.mock.calls[0]!.arguments[0], /b23\.tv|fixtureSecret/u)
})

test('微信接续已经开始生成时，同毫秒又收到主人消息，在新回合入队前就拦截旧稿', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.deliver(await h.prepare())
  f.advance(2)
  await h.chat(wechat, followup, '拍流星先挑个没有路灯的地方')
  const next = h.candidate(wechat, 'tripod', sequel)
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const started = f.generate.mock.callCount()
  f.generate.mock.mockImplementationOnce(async () => {
    await pending
    return JSON.stringify({ action: 'send', text: tip })
  })
  try {
    const result = h.runtime.proactiveTick({ candidates: [next] })
    assert.equal(result.deliveries[0]?.intentKey, next.intentKey, result.skippedReason)
    await until(() => f.generate.mock.callCount() > started, '应已开始生成接续回复')
    // 对应平台刚收件、尚未合并消息和进入 enterTurn 的时间窗。话题和最后聊天时间都不变。
    h.runtime.noteInboundChat({ platform: wechat.platform, conversation: wechat.conversationId, senderId: 'wxid_fixture' })
  } finally {
    finish()
  }
  await setImmediate()
  assert.deepEqual(await h.runtime.dispatchQueued(), [])
  assert.deepEqual(h.runtime.outboxEntries().map(e => e.intentKey), ['share:p-owner:meteor'])
  assert.equal(f.shares().length, 1)
  assert.equal((await h.preview()).used, 1)
  assert.equal(h.runtime.proactiveTick({ candidates: [next], dryRun: true }).deliveries[0]?.intentKey, next.intentKey,
    '新来信拦下的旧稿不应被记为送达或生成失败')
})

test('平台图片纠错只接受主人在原私聊引用对应图片，重启后访客不能读到确认结果', async t => {
  const f = fixture(t)
  const h = await f.open()
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XJ2sAAAAASUVORK5CYII=', 'base64')
  const picture = { name: 'fixture.png', bytes, expectedImage: true, imageCount: 1 }
  const messageId = 'photo-1'
  const page = await h.runtime.inspectChatAttachment({
    ...picture, privateOwner: true, sessionKey: qq.conversationId, messageId, at: f.now(),
  }, '这张图里是谁？')
  assert.match(page.content ?? '', /待确认/u)
  await h.chat(qq, '这张图里是谁？', '我还没认出来', { messageId, pages: [page] })
  f.advance(1)
  const correction = '这个也是你，只是穿了便服。'
  const other = await h.chat(wechat, correction, '可以引用那张图吗', { quoteId: messageId })
  assert.match(other, /哪一张/u)
  const wrong = await h.chat(qq, correction, '可以再指一下吗', { quoteId: 'photo-missing' })
  assert.match(wrong, /哪一张/u)
  assert.doesNotMatch(wrong, /已按主人纠错/u)
  const confirmed = await h.chat(qq, correction, '我记住这套便服啦', { quoteId: messageId })
  assert.match(confirmed, /已按主人纠错.*便服/u)
  const b = await f.open()
  const check = (privateOwner: boolean) => b.runtime.inspectChatAttachment({
    ...picture, privateOwner, sessionKey: privateOwner ? qq.conversationId : guest.conversationId,
  }, '这是谁？')
  assert.match((await check(true)).content ?? '', /自己的形象.*便服/u)
  const visitor = await check(false)
  assert.match(visitor.content ?? '', /短发角色/u)
  assert.doesNotMatch(visitor.content ?? '', /自己的形象|便服|主人纠错/u)
})
