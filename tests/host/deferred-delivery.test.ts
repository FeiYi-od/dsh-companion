import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { deliverySummary } from '../../client/api/platforms.ts'
import { createSqliteInbox } from '../../src/infrastructure/storage/deferred-sqlite.ts'
import { createDeferredInboxStore } from '../../src/infrastructure/storage/deferred-inbox.ts'
import type { BilibiliInbound } from '../../src/channels/bilibili/channel-client.ts'
import type { InboundMessage } from '../../src/channels/onebot11/inbound.ts'
import { selectReplyAvailability } from '../../src/core/life/reply-availability.ts'
import type { Happening } from '../../src/core/world/happenings.ts'
import { createDeferredDelivery, type DeferredReason, type PlatformInbound } from '../../src/host/dsh/deferred-delivery.ts'

const sleep = {
  blockId: 'fixture-sleep', activityKind: 'sleep',
  startIso: '2026-12-03T23:00:00+08:00', endIso: '2026-12-04T07:00:00+08:00',
}
const bedtime = Date.parse(sleep.startIso)
const morning = Date.parse(sleep.endIso)
const qqGroup = 'qq-fixture:group:10000103'
const sender = '10200011'
const anotherSender = '10200012'

function qq(id: number, text: string, overrides: Partial<InboundMessage> = {}): InboundMessage {
  const sentAt = bedtime + id * 1000
  return {
    eventId: `message-${id}`, messageId: String(id), sentAt,
    platform: 'qq-napcat', endpointId: 'qq-fixture', botUin: '10000104',
    conversation: qqGroup, senderId: sender, senderName: '甲', atMe: false,
    receivedAt: new Date(sentAt).toISOString() as InboundMessage['receivedAt'],
    text, ownerActionText: text, raw: { envelope: 'discarded fixture' }, media: [], ...overrides,
  }
}

function bili(id: number, text: string): BilibiliInbound {
  return {
    eventId: `message-${id}`, platform: 'bilibili', endpointId: 'bilibili-fixture', botUin: '10000105',
    conversation: `bilibili:dm:${sender}`, senderId: sender, senderName: '甲', atMe: false,
    receivedAt: new Date(bedtime + id * 1000).toISOString(), text, raw: { envelope: 'discarded fixture' },
  }
}

async function inboxFile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dshc-deferred-delivery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'inbox.json')
}

test('SQLite 原子迁移旧队列，成功回放与撤回后跨重启拒绝重复上游消息', async (t) => {
  const file = await inboxFile(t)
  const legacy = createDeferredInboxStore<PlatformInbound>(file)
  legacy.put({ id: 'legacy-id', receivedAtMs: bedtime, holdReason: 'sleep', payload: qq(1, '私密原文') })
  const delivered: string[] = []
  const config = {
    file, sqliteFile: file + '.db', now: () => morning, availability: () => ({ available: true as const }),
    canDeliver: () => true,
    async deliver(msg: PlatformInbound) { delivered.push(msg.text); return 'accepted' as const },
    onFault(problem: string) { assert.fail(problem) },
  }
  const inbox = createDeferredDelivery(config)
  t.after(inbox.dispose)
  assert.equal(createDeferredInboxStore(file).list().length, 0)
  const messages = [qq(1, '私密原文'), qq(2, '已撤回')]
  assert.ok(inbox.defer(messages, 'sleep'))
  assert.equal(inbox.status().queued, 2)
  inbox.recall({ messageId: '2', senderId: sender, conversation: qqGroup })
  const snapshot = inbox.status()
  assert.equal(snapshot.queued, 1)
  assert.equal(snapshot.storage, 'sqlite')
  assert.ok(inbox.alreadyQueued(qq(1, '发送方重试')))
  assert.equal(snapshot.oldestMs, morning - bedtime)
  assert.doesNotMatch(JSON.stringify(snapshot), /私密原文|10200011|10000103|10000104/u)
  assert.match(deliverySummary(snapshot)!.detail, /QQ 1 条/u)
  await inbox.drain()
  assert.equal(inbox.status().lastAcceptedAt, morning)
  inbox.dispose()
  const reopened = createDeferredDelivery(config)
  t.after(reopened.dispose)
  assert.ok(reopened.alreadyQueued(qq(1, '唤醒后重试')))
  assert.ok(reopened.alreadyQueued(qq(2, '已撤回重试')))
  assert.equal(reopened.alreadyQueued(qq(1, '其他人', { senderId: anotherSender })), false)
  assert.ok(reopened.defer(messages, 'sleep'))
  await reopened.drain()
  assert.deepEqual(delivered, ['私密原文'])
  reopened.dispose()
})

test('SQLite 回放中崩溃或通道返回未知结果时只标记待核对，其他消息仍能前进', async (t) => {
  const file = await inboxFile(t)
  const sqliteFile = file + '.db'
  const disk = createSqliteInbox<PlatformInbound>(sqliteFile, file, msg => msg.eventId)
  disk.put({ id: 'interrupted', receivedAtMs: bedtime, holdReason: 'busy', payload: qq(1, '中断') })
  disk.transition!(['interrupted'], 'sending')
  disk.close!()
  const delivered: string[] = []
  const config = {
    file, sqliteFile, availability: () => ({ available: true as const }), canDeliver: () => true,
    async deliver(msg: PlatformInbound) {
      delivered.push(msg.text)
      return msg.text === '不确定' ? 'review' as const : 'accepted' as const
    },
    onFault(problem: string) { assert.fail(problem) },
  }
  const inbox = createDeferredDelivery(config)
  t.after(inbox.dispose)
  inbox.defer([qq(2, '不确定'), bili(3, '正常')], 'busy')
  await inbox.drain()
  inbox.dispose()
  const restarted = createDeferredDelivery(config)
  t.after(restarted.dispose)
  await restarted.drain()
  assert.deepEqual(delivered, ['不确定', '正常'])
  assert.equal(restarted.status().review, 2)
  assert.equal(restarted.status().queued, 0)
  assert.match(deliverySummary(restarted.status())!.detail, /2 条投递结果待核对/u)
  restarted.dispose()
})

test('SQLite 重试退避跨重启保序，不阻塞别的发送者', async (t) => {
  const file = await inboxFile(t)
  let clock = morning
  const calls: string[] = []
  const config = {
    file, sqliteFile: file + '.db', now: () => clock, availability: () => ({ available: true as const }),
    canDeliver: () => true,
    async deliver(msg: PlatformInbound) {
      calls.push(msg.text)
      return calls.length === 1 ? 'retry' as const : 'accepted' as const
    },
    onFault(problem: string) { assert.fail(problem) },
  }
  const inbox = createDeferredDelivery(config)
  t.after(inbox.dispose)
  inbox.defer([qq(1, '第一条')], 'sleep')
  await inbox.drain()
  inbox.dispose()
  const reopened = createDeferredDelivery(config)
  t.after(reopened.dispose)
  reopened.defer([qq(2, '第二条'), qq(3, '其他人', { senderId: anotherSender })], 'sleep')
  await reopened.drain()
  assert.deepEqual(calls, ['第一条', '其他人'])
  assert.equal(reopened.status().retrying, 1)
  clock += 10_000
  await reopened.drain()
  assert.deepEqual(calls, ['第一条', '其他人', '第一条\n第二条'])
  reopened.dispose()
})

test('缺少接收账号的私信由拉取通道重试，匿名直播弹幕仍可暂存', async (t) => {
  const faults: string[] = []
  const inbox = createDeferredDelivery({
    file: await inboxFile(t), canDeliver: () => false, availability: () => undefined,
    async deliver() { assert.fail('未登录不得回放') },
    onFault(problem) { faults.push(problem) },
  })
  t.after(inbox.dispose)
  const dm = { ...bili(1, '私信'), botUin: '' }
  const live = { ...dm, conversation: 'bilibili:live:100' }
  assert.equal(inbox.defer([dm], 'sleep'), false)
  assert.equal(inbox.waitingReason(dm), undefined)
  assert.equal(inbox.defer([live], 'sleep'), true)
  assert.equal(inbox.waitingReason(live), 'sleep')
  assert.deepEqual(faults, ['account'])
})

test('睡中与短暂醒转都留存消息，真正起床后按平台、会话及发送者排序合批', async (t) => {
  const file = await inboxFile(t)
  let now = bedtime
  const wakeAt = bedtime + 4 * 60 * 60_000
  const insomnia: Happening = {
    happeningId: 'fixture-awake', kind: 'incident', replyException: 'insomnia',
    atIso: new Date(wakeAt).toISOString(), minutes: 8, title: '醒了几分钟',
    causeRefs: [sleep.blockId], effects: [], shareable: false,
  }
  const received: { message: PlatformInbound; reason: DeferredReason }[] = []
  const inbox = createDeferredDelivery({
    file, now: () => now, canDeliver: () => true,
    availability: () => selectReplyAvailability({ nowMs: now, blocks: [sleep], settled: [insomnia] }),
    async deliver(message, reason) { received.push({ message, reason }); return 'accepted' },
    onFault(problem) { assert.fail(problem) },
  })
  t.after(inbox.dispose)
  inbox.defer([qq(3, 'QQ 同一人第二句', { atMe: true }), bili(2, 'B 站一句'), qq(1, 'QQ 同一人第一句'),
    qq(4, '群里另一个人', { senderId: anotherSender }), qq(5, '同一人另一群', { conversation: 'qq-fixture:group:10000106' }),
    bili(6, 'B 站第二句')], 'sleep')
  inbox.defer([qq(1, '重放不应覆盖原句')], 'sleep')
  await inbox.drain()
  now = wakeAt + 60_000
  await inbox.drain()
  assert.deepEqual(received, [])

  now = morning
  await inbox.drain()
  assert.deepEqual(received.map(({ message, reason }) => [message.platform, message.senderId, message.conversation, message.text, reason]), [
    ['qq-napcat', sender, qqGroup, 'QQ 同一人第一句\nQQ 同一人第二句', 'sleep'],
    ['bilibili', sender, `bilibili:dm:${sender}`, 'B 站一句\nB 站第二句', 'sleep'],
    ['qq-napcat', anotherSender, qqGroup, '群里另一个人', 'sleep'],
    ['qq-napcat', sender, 'qq-fixture:group:10000106', '同一人另一群', 'sleep'],
  ])
  assert.equal(received[0]?.message.atMe, true)
  assert.ok(received.every(({ message }) => message.raw === null))
  const first = received[0]?.message
  assert.equal(first && 'ownerActionText' in first ? first.ownerActionText : undefined, '')
  await inbox.drain()
  assert.equal(received.length, 4)
})

test('重启后恢复过夜留存，QQ 撤回仅移除原消息的发送者与会话键', async (t) => {
  const file = await inboxFile(t)
  const otherGroup = 'qq-fixture:group:10000106'
  const delivered: string[] = []
  let now = bedtime
  const options = {
    file, now: () => now, canDeliver: () => true,
    availability: () => selectReplyAvailability({ nowMs: now, blocks: [sleep], settled: [] }),
    async deliver(message: PlatformInbound) { delivered.push(message.text); return 'accepted' as const },
    onFault(problem: string) { assert.fail(problem) },
  }
  const initial = createDeferredDelivery(options)
  initial.defer([
    qq(7, '原消息该撤回'), qq(7, '同号的其他群员', { senderId: anotherSender }),
    qq(7, '同号的其他群', { conversation: otherGroup }), bili(7, '同号的 B 站消息'), qq(8, '原发送者的其他条目'),
  ], 'sleep')
  initial.dispose()

  now = morning
  const restored = createDeferredDelivery(options)
  restored.recall({ conversation: qqGroup, senderId: sender, messageId: '7' })
  await restored.drain()
  assert.deepEqual(delivered, ['同号的其他群员', '同号的其他群', '同号的 B 站消息', '原发送者的其他条目'])
  restored.dispose()

  const reopened = createDeferredDelivery(options)
  t.after(reopened.dispose)
  await reopened.drain()
  assert.equal(delivered.length, 4)
})

test('二次变忙暂停排空，重试与断开渠道的消息留待后续处理', async (t) => {
  const file = await inboxFile(t)
  let platformReady = false
  const calls: string[] = []
  const problems: string[] = []
  let firstAttempts = 0
  const inbox = createDeferredDelivery({
    file,
    availability: () => ({ available: true }),
    canDeliver: ({ platform }) => platform !== 'bilibili' || platformReady,
    async deliver({ text }) {
      calls.push(text)
      if (text !== '等候') return 'accepted'
      switch (++firstAttempts) {
        case 1: return 'waiting'
        case 2: return 'retry'
        case 3: throw new Error('fixture send failed')
        default: return 'accepted'
      }
    },
    onFault(problem) { problems.push(problem) },
  })
  t.after(inbox.dispose)
  inbox.defer([qq(1, '等候'), bili(2, '通道重连后读'), qq(3, '同轮其他人', { senderId: anotherSender })], 'class')

  await inbox.drain()
  assert.deepEqual(calls, ['等候'])
  await inbox.drain()
  assert.deepEqual(calls, ['等候', '等候', '同轮其他人'])
  await inbox.drain()
  assert.deepEqual(problems, ['delivery'])
  assert.deepEqual(calls, ['等候', '等候', '同轮其他人', '等候'])
  platformReady = true
  await inbox.drain()
  assert.deepEqual(calls, ['等候', '等候', '同轮其他人', '等候', '等候', '通道重连后读'])
  await inbox.drain()
  assert.equal(calls.length, 6)
})

test('恢复投递时的精确撤回取消当前批的待发回复，保留同批未撤回原文', async (t) => {
  const file = await inboxFile(t)
  const received: string[] = []
  let activeSignal: AbortSignal | undefined
  let entered = () => {}
  let release = () => {}
  const started = new Promise<void>((resolve) => { entered = resolve })
  const finish = new Promise<void>((resolve) => { release = resolve })
  const inbox = createDeferredDelivery({
    file, availability: () => ({ available: true }), canDeliver: () => true,
    async deliver({ text }, _reason, signal) {
      received.push(text)
      if (received.length > 1) return 'accepted'
      activeSignal = signal
      entered()
      await finish
      return 'retry'
    },
    onFault(problem) { assert.fail(problem) },
  })
  t.after(inbox.dispose)
  inbox.defer([qq(1, '回放中撤回'), qq(2, '同一人的第二句留下')], 'sleep')
  const draining = inbox.drain()
  await started
  inbox.recall({ conversation: qqGroup, senderId: anotherSender, messageId: '1' })
  assert.equal(activeSignal?.aborted, false)
  inbox.recall({ conversation: qqGroup, senderId: sender, messageId: '1' })
  assert.equal(activeSignal?.aborted, true)
  release()
  await draining
  await inbox.drain()
  assert.deepEqual(received, ['回放中撤回\n同一人的第二句留下', '同一人的第二句留下'])
})

test('旧版暂存可跨重启去重，同号消息和撤回按人设及 Bot 账号隔离', async (t) => {
  const file = await inboxFile(t)
  let scope = 'first'
  const original = qq(1, '旧版队列')
  await writeFile(file, JSON.stringify({ version: 1, items: [{
    id: JSON.stringify(['qq', qqGroup, sender, '1']), holdReason: 'sleep', receivedAtMs: original.sentAt,
    payload: { ...original, deferScope: scope, raw: null, ownerActionText: '' },
  }] }))
  const received: string[] = []
  const inbox = createDeferredDelivery({
    file, scope: () => scope, availability: () => ({ available: true }), canDeliver: () => true,
    async deliver(message) { received.push(message.text); return 'accepted' },
    onFault(problem) { assert.fail(problem) },
  })
  t.after(inbox.dispose)
  inbox.defer([qq(1, '重放'), qq(1, '其他账号', { botUin: '10000107' })], 'sleep')
  scope = 'second'
  inbox.defer([qq(1, '撤回本条'), qq(1, '保留本条', { botUin: '10000107' })], 'sleep')
  inbox.recall({ conversation: qqGroup, senderId: sender, messageId: '1', platform: original.platform, botUin: original.botUin })
  await inbox.drain()
  scope = 'first'
  await inbox.drain()
  assert.deepEqual(received, ['保留本条', '旧版队列', '其他账号'])
})

test('同一人的前八条重试时不越过它发送第九条，其他人照常投递', async (t) => {
  const calls: string[] = []
  const inbox = createDeferredDelivery({
    file: await inboxFile(t), availability: () => ({ available: true }), canDeliver: () => true,
    async deliver(message) { calls.push(message.text); return calls.length === 1 ? 'retry' : 'accepted' },
    onFault(problem) { assert.fail(problem) },
  })
  t.after(inbox.dispose)
  const messages = Array.from({ length: 9 }, (_, i) => qq(i + 1, String(i + 1)))
  inbox.defer([...messages, qq(10, '其他人', { senderId: anotherSender })], 'busy')
  const first = messages.slice(0, 8).map((m) => m.text).join('\n')
  await inbox.drain()
  assert.deepEqual(calls, [first, '其他人'])
  await inbox.drain()
  assert.deepEqual(calls, [first, '其他人', first, '9'])
})

test('投递成功后清理文件失败只重试清理，不能重复投递', async (t) => {
  const file = await inboxFile(t)
  const calls: string[] = []
  const faults: string[] = []
  const options = {
    file, availability: () => ({ available: true } as const), canDeliver: () => true,
    async deliver(message: PlatformInbound) { calls.push(message.text); return 'accepted' as const },
    onFault(problem: string) { faults.push(problem) },
  }
  const inbox = createDeferredDelivery(options)
  t.after(inbox.dispose)
  inbox.defer([qq(1, '只处理一次')], 'sleep')
  await rename(file, file + '.bak')
  await mkdir(file)
  await inbox.drain()
  assert.deepEqual(faults, ['storage'])
  await rm(file, { recursive: true })
  await rename(file + '.bak', file)
  await inbox.drain()
  inbox.dispose()
  const restarted = createDeferredDelivery(options)
  t.after(restarted.dispose)
  await restarted.drain()
  assert.deepEqual(calls, ['只处理一次'])
})

test('微信通道缺省撤回人 system 时只移除当前账号当前会话的指定消息', async (t) => {
  const calls: string[] = []
  const inbox = createDeferredDelivery({
    file: await inboxFile(t), availability: () => ({ available: true }), canDeliver: () => true,
    async deliver(message) { calls.push(message.text); return 'accepted' },
    onFault(problem) { assert.fail(problem) },
  })
  t.after(inbox.dispose)
  const first = { ...bili(1, '撤回'), platform: 'wechat' as const, conversation: 'wechat:dm:peer', botUin: 'bot1' }
  inbox.defer([first, { ...first, botUin: 'bot2', text: '保留' }], 'busy')
  inbox.recall({ platform: 'wechat', botUin: 'bot1', conversation: first.conversation, senderId: 'system', messageId: first.eventId })
  await inbox.drain()
  assert.deepEqual(calls, ['保留'])
})
