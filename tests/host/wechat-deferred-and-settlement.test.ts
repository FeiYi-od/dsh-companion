import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent, type AgentFactory } from '@deepseek-ai/dsh-agent'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import type { BilibiliInbound } from '../../src/channels/bilibili/channel-client.ts'
import type { InboundMessage } from '../../src/channels/onebot11/inbound.ts'
import type { WechatInbound } from '../../src/channels/wechat/channel-client.ts'
import type { XiaoheiheInbound } from '../../src/channels/xiaoheihe/channel-client.ts'
import { createContactStore } from '../../src/core/identity/contacts.ts'
import { selectReplyAvailability } from '../../src/core/life/reply-availability.ts'
import { synthesizeWeek } from '../../src/core/life/schedule-synth.ts'
import { emptyState } from '../../src/core/persona/settlement.ts'
import { loadWorldModel } from '../../src/core/world/world-model.ts'
import { createDeferredDelivery, type PlatformInbound } from '../../src/host/dsh/deferred-delivery.ts'
import { createDynamicStateStore } from '../../src/host/dsh/dynamic-state.ts'
import {
  canDeliverDeferredMessage,
  composeCompanion,
  isBlockedInboundMessage,
  isGroupInboundMessage,
  mergeCharacterWithDynamicState,
  modelWithDynamicNpcs,
} from '../../src/index.ts'

import { createFixturePersona } from './synthetic-persona.ts'

async function setupHostContext(t: TestContext) {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  const factory: AgentFactory = {
    async createAgent(ownerCtx: Context, opts: { sessionId?: string }) {
      const agent = {
        id: String(opts.sessionId),
        session: { id: String(opts.sessionId) as never },
        status: 'idle',
        options: {},
        followup() {},
        steer() {},
        cancel() {},
        async whenIdle() {},
        async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>) {
          return task(new AbortController().signal)
        },
        send() {},
        inject() {},
      } as unknown as Agent
      const scope = createScope(ownerCtx, agent)
      Object.assign(agent, { ctx: scope.ctx })
      const detach = ctx.agents.enter(agent, undefined)
      await ctx.agents.announce(agent, 'startup')
      return { agent, dispose: async () => detach() }
    },
    async resume(ownerCtx: Context, opts: { resumeSessionId?: string }) {
      return factory.createAgent(ownerCtx, { sessionId: String(opts.resumeSessionId) as never })
    },
  }
  ctx.agents.setFactory(factory)
  return ctx
}

test('settleDay 使用真实日程块 activityKind/expectedOutput/实际时长 与 NPC 时长结算', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dshc-host-settle-'))
  const dataDir = join(dir, 'data')
  const personaDir = join(dir, 'persona')
  createFixturePersona(personaDir)

  const ctx = await setupHostContext(t)
  const nowMs = Date.parse('2026-12-04T22:00:00+08:00')
  const runtime = await composeCompanion(ctx, {
    dataDir,
    personaDir,
    now: () => nowMs,
    nowIso: '2026-12-04T08:00:00+08:00',
    enableProactive: true,
    enableLifeEngine: true,
  })
  t.after(() => {
    runtime.dispose()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore windows sqlite handle race */ }
  })

  runtime.proactiveTick({ nowMs })

  const state = createDynamicStateStore({ dataDir }).read()
  assert.equal(state.settledThrough, '2026-12-04')
  // blk-fine (90m) + blk-practice (90m) = 180 min matching 手工装帧
  assert.ok((state.interests['int-craft']?.heat ?? 0) > 60)
  assert.ok((state.interests['int-craft']?.skill ?? 0) > 30)
  assert.ok((state.goals['goal-craft']?.progress ?? 0) > 10)
  assert.ok((state.npcs['npc-mentor']?.closeness ?? 0) > 60)
})

test('动态状态回灌 scheduleForDate 与 modelWithDynamicNpcs（不修改原始 character.json）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dshc-host-dyn-sched-'))
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  const dataDir = join(dir, 'data')
  const personaDir = join(dir, 'persona')
  const { character, worldbook } = createFixturePersona(personaDir)
  const rawCharBefore = readFileSync(join(personaDir, 'character.json'), 'utf8')

  const dynStore = createDynamicStateStore({ dataDir })
  dynStore.write({
    settledThrough: '2026-12-04',
    interests: { 'int-craft': { heat: 95, skill: 55 } },
    identities: { 'id-main': { seniority: 80, status: 'ended', title: '前店员' } },
    goals: { 'goal-craft': { progress: 72 } },
    npcs: { 'npc-mentor': { closeness: 92, tension: 5, trend: 'warming', scale: 'stored-5' } },
    history: [],
  })

  // Direct merge helper immutability & correctness
  const merged = mergeCharacterWithDynamicState(character as Record<string, unknown>, dynStore.read())
  assert.notEqual(merged, character)
  assert.equal((character.interests[0] as { heat: number }).heat, 60)
  assert.equal(((merged['interests'] as { heat: number; skill: number }[])[0])?.heat, 95)
  assert.equal(((merged['interests'] as { heat: number; skill: number }[])[0])?.skill, 55)
  assert.equal(((merged['identities'] as { status: string; title?: string; seniority: number }[])[0])?.status, 'ended')
  assert.equal(((merged['identities'] as { status: string; title?: string; seniority: number }[])[0])?.title, '前店员')
  assert.equal(((merged['longTermGoals'] as { progress: number }[])[0])?.progress, 72)

  const loadedModel = loadWorldModel(worldbook, character)
  assert.equal(loadedModel.ok, true)
  if (loadedModel.ok) {
    const updatedModel = modelWithDynamicNpcs(loadedModel.value, dynStore.read())
    assert.equal(loadedModel.value.actors.get('npc-mentor')?.closeness, 3)
    assert.equal(updatedModel.actors.get('npc-mentor')?.closeness, 92)
    assert.equal(updatedModel.actors.get('npc-mentor')?.tension, 5)
    assert.equal(updatedModel.actors.get('npc-mentor')?.trend, 'warming')

    // synthesizeWeek with merged character skips ended identity '书店值班'
    const synth = synthesizeWeek({ model: updatedModel, character: merged, weekStart: '2026-12-07', seed: 11 })
    assert.equal(synth.ok, true)
    if (synth.ok) {
      const titles = synth.value.days.flatMap((d) => d.blocks).map((b) => b.title)
      assert.equal(titles.includes('书店值班'), false)
    }
  }
  assert.equal(readFileSync(join(personaDir, 'character.json'), 'utf8'), rawCharBefore)
})

test('Prompt 实时感知进行中活动/地点与下一件事，attentionSnapshot 正确读取 LifeStateView 扁平字段', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dshc-host-prompt-att-'))
  const dataDir = join(dir, 'data')
  const personaDir = join(dir, 'persona')
  createFixturePersona(personaDir)

  let nowMs = Date.parse('2026-12-04T09:30:00+08:00')
  const ctx = await setupHostContext(t)
  const runtime = await composeCompanion(ctx, {
    dataDir,
    personaDir,
    now: () => nowMs,
    nowIso: '2026-12-04T08:00:00+08:00',
    enableProactive: true,
    enableLifeEngine: true,
  })
  t.after(() => {
    runtime.dispose()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  runtime.proactiveTick({ nowMs })

  const entered = await runtime.enterTurn({
    conversation: 'wechat:dm:wxid_peer_1',
    platform: 'wechat',
    endpointId: 'wechat-bot',
    kind: 'private',
    senderId: 'wxid_peer_1',
    senderName: '朋友',
    text: '在干嘛呀',
    receivedAt: nowMs,
  })
  assert.equal(entered.ok, true)
  if (!entered.ok) return
  runtime.bindSession(entered.value.dshSessionId, 'wxid_peer_1')
  const agent = ctx.agents.get(entered.value.dshSessionId as never)!

  // 1) During ongoing synthesized block (09:30 inside 09:00-11:30 手工装裱值班 at 书店整理室)
  const ongoingAssembly = await ctx.systemPrompt.assemble({ scope: scopeOf(agent.ctx) })
  const ongoingLife = ongoingAssembly.sections.find((s) => s.name === 'dsh-companion.life-state')?.text ?? ongoingAssembly.text ?? ''
  assert.ok(ongoingLife.includes('书店整理室'), `期望包含当前地点 书店整理室，实际: ${ongoingLife} (sections=${ongoingAssembly.sections.map((s) => s.name).join(',')})`)
  assert.ok(ongoingLife.includes('正在做：古籍装裱师'), `期望包含正在做的活动，实际: ${ongoingLife}`)

  // 2) Between blocks (11:40 right after 09:00-11:30 shift, before lunch)
  nowMs = Date.parse('2026-12-04T11:40:00+08:00')
  runtime.proactiveTick({ nowMs })
  const betweenAssembly = await ctx.systemPrompt.assemble({ scope: scopeOf(agent.ctx) })
  const betweenLife = betweenAssembly.sections.find((s) => s.name === 'dsh-companion.life-state')?.text ?? betweenAssembly.text ?? ''
  assert.ok(/下一件：.+（周五 \d{2}:\d{2} 起）/.test(betweenLife), `期望包含下一件与开始时间，实际: ${betweenLife}`)

  // 3) attentionSnapshot reads flat LifeStateView + ongoing block (overnight sleep block -> asleep)
  const sleepAttempt = runtime.ingest({
    messageId: 'att-sleep-1',
    conversationKind: 'private',
    atMs: Date.parse('2026-12-04T02:00:00+08:00'),
  })
  assert.equal(sleepAttempt.delivered, false)
  assert.equal(sleepAttempt.verdict?.reason, 'asleep')

  // 4) attentionSnapshot during hands-busy shift (09:30 手工装裱值班) -> phone not nearby -> deferred-no-phone
  nowMs = Date.parse('2026-12-04T09:30:00+08:00')
  const fineWorkAttempt = runtime.ingest({
    messageId: 'att-fine-1',
    conversationKind: 'group',
    mentionsBot: false,
    atMs: Date.parse('2026-12-04T09:30:00+08:00'),
  })
  assert.equal(fineWorkAttempt.delivered, false)
  assert.equal(fineWorkAttempt.verdict?.proximity, false)
  assert.equal(fineWorkAttempt.verdict?.reason, 'deferred-no-phone')
})

test('微信与小黑盒延迟队列投递、拉黑拦截与群聊识别正确工作', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dshc-wechat-defer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const inboxFile = join(dir, 'deferred.json')

  const wechatMsg = (id: string, conversation = 'wechat:dm:wxid_friend_1', overrides: Partial<WechatInbound> = {}): WechatInbound => ({
    eventId: id,
    platform: 'wechat',
    endpointId: 'wechat-wxid_bot_1',
    botUin: 'wxid_bot_1',
    conversation,
    senderId: 'wxid_friend_1',
    senderAlias: 'real_alice',
    senderName: 'Alice',
    text: `微信消息-${id}`,
    atMe: false,
    receivedAt: '2026-12-04T23:10:00+08:00',
    raw: {},
    ...overrides,
  })

  const xhhMsg = (id: string): XiaoheiheInbound => ({
    eventId: id,
    platform: 'xiaoheihe',
    endpointId: 'xiaoheihe-xhh_bot_1',
    botUin: 'xhh_bot_1',
    conversation: 'xiaoheihe:dm:xhh_user_1',
    senderId: 'xhh_user_1',
    senderName: '盒友',
    text: `黑盒消息-${id}`,
    atMe: false,
    receivedAt: '2026-12-04T23:11:00+08:00',
    raw: {},
  })

  // 1) canDeliverDeferredMessage + createDeferredDelivery flush when free + loggedIn
  const sleepBlock = {
    blockId: 'sleep-1',
    activityKind: 'sleep',
    startIso: '2026-12-04T23:00:00+08:00',
    endIso: '2026-12-05T07:00:00+08:00',
  }
  let now = Date.parse('2026-12-04T23:15:00+08:00')
  let wechatStatus: { loggedIn: boolean; uid?: string } = { loggedIn: false, uid: 'wxid_bot_1' }
  let xhhStatus: { loggedIn: boolean; uid?: string } = { loggedIn: false, uid: 'xhh_bot_1' }
  const flushed: PlatformInbound[] = []

  const deferred = createDeferredDelivery({
    file: inboxFile,
    now: () => now,
    availability: () => selectReplyAvailability({ nowMs: now, blocks: [sleepBlock], settled: [] }),
    canDeliver: (msg) => canDeliverDeferredMessage(msg, { wechat: wechatStatus, xiaoheihe: xhhStatus }),
    async deliver(msg) {
      flushed.push(msg)
      return 'accepted'
    },
    onFault(problem) {
      assert.fail(`unexpected deferred fault: ${problem}`)
    },
  })
  t.after(deferred.dispose)

  deferred.defer([wechatMsg('w1'), xhhMsg('x1')], 'sleep')
  await deferred.drain()
  assert.equal(flushed.length, 0)

  // Wake up, but channels still loggedOut -> stays queued
  now = Date.parse('2026-12-05T08:00:00+08:00')
  await deferred.drain()
  assert.equal(flushed.length, 0)

  // WeChat logs in -> only WeChat flushes; Xiaoheihe logs in -> Xiaoheihe flushes
  wechatStatus = { loggedIn: true }
  xhhStatus = { loggedIn: true, uid: 'xhh_bot_2' }
  await deferred.drain()
  assert.deepEqual(flushed, [])
  assert.equal(canDeliverDeferredMessage(wechatMsg('missing', undefined, { botUin: '' }),
    { wechat: { loggedIn: true, uid: 'wxid_bot_1' } }), false)
  wechatStatus = { loggedIn: true, uid: 'wxid_bot_1' }
  await deferred.drain()
  assert.deepEqual(flushed.map((m) => m.platform), ['wechat'])

  xhhStatus = { loggedIn: true, uid: 'xhh_bot_1' }
  await deferred.drain()
  assert.deepEqual(flushed.map((m) => m.platform), ['wechat', 'xiaoheihe'])

  // 2) isBlockedInboundMessage for wechat (by peerId, wechatId, and senderAlias), qq, bilibili
  const contacts = createContactStore()
  const blockedPeer = contacts.upsert({
    botIdentityId: 'active',
    key: { kind: 'wechat', wechatId: null, pendingBindId: 'pb-1', protocol: { peerId: 'wxid_blocked_peer' } },
    displayName: '坏人A',
    source: 'test',
    verification: 'pending-review',
  }).contact
  contacts.setRelation(blockedPeer.contactId, 'blocked')

  const blockedAlias = contacts.upsert({
    botIdentityId: 'active',
    key: { kind: 'wechat', wechatId: 'bad_wechat_alias', pendingBindId: 'pb-2', protocol: { peerId: 'wxid_other' } },
    displayName: '坏人B',
    source: 'test',
    verification: 'verified',
  }).contact
  contacts.setRelation(blockedAlias.contactId, 'blocked')

  const allowedContact = contacts.upsert({
    botIdentityId: 'active',
    key: { kind: 'wechat', wechatId: 'good_alias', pendingBindId: 'pb-3', protocol: { peerId: 'wxid_good' } },
    displayName: '好人',
    source: 'test',
    verification: 'verified',
  }).contact
  contacts.setRelation(allowedContact.contactId, 'friend')

  assert.equal(
    isBlockedInboundMessage(contacts.list(), wechatMsg('b1', 'wechat:dm:wxid_blocked_peer', { senderId: 'wxid_blocked_peer', senderAlias: undefined })),
    true,
  )
  assert.equal(
    isBlockedInboundMessage(contacts.list(), wechatMsg('b2', 'wechat:dm:wxid_new', { senderId: 'wxid_new', senderAlias: 'bad_wechat_alias' })),
    true,
  )
  assert.equal(
    isBlockedInboundMessage(contacts.list(), wechatMsg('g1', 'wechat:dm:wxid_good', { senderId: 'wxid_good', senderAlias: 'good_alias' })),
    false,
  )

  const qqBlocked: InboundMessage = {
    eventId: 'q1',
    messageId: '1',
    sentAt: now,
    platform: 'qq-snowluma',
    endpointId: 'ep',
    botUin: '100',
    conversation: 'qq-snowluma:private:999',
    senderId: '999',
    senderName: 'QQ',
    atMe: false,
    receivedAt: new Date(now).toISOString() as InboundMessage['receivedAt'],
    text: 'hi',
    ownerActionText: 'hi',
    raw: {},
    media: [],
  }
  const biliBlocked: BilibiliInbound = {
    eventId: 'bl1',
    platform: 'bilibili',
    endpointId: 'bili',
    botUin: '200',
    conversation: 'bilibili:dm:888',
    senderId: '888',
    senderName: '坏人B站',
    atMe: false,
    receivedAt: new Date(now).toISOString(),
    text: 'hi',
    raw: {},
  }
  assert.equal(isBlockedInboundMessage(contacts.list(), qqBlocked), false)
  assert.equal(isBlockedInboundMessage(contacts.list(), biliBlocked), false)

  // 3) isGroupInboundMessage for WeChat group formats
  assert.equal(isGroupInboundMessage(wechatMsg('wg1', 'wechat:group:9988@chatroom')), true)
  assert.equal(isGroupInboundMessage(wechatMsg('wg2', '9988@chatroom')), true)
  assert.equal(isGroupInboundMessage(wechatMsg('wd1', 'wechat:dm:wxid_friend_1')), false)
  assert.equal(isGroupInboundMessage(biliBlocked), false)
})
