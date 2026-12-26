/**
 * §08.21 §08.22 §08.23 主动消息统一队列：安静时段、复核、统计、去重、跨平台、重启恢复、不串目标。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_POLICY, ProactiveQueue, decideDelivery, inWindow } from '../../src/core/proactive/index.ts'
import type { ProactiveCandidate } from '../../src/core/proactive/index.ts'
import type { ProactiveGate } from '../../src/contracts/life-events.ts'
import { localMinute } from './helpers.ts'

const NOW = Date.parse('2026-11-03T20:00:00+08:00')

function candidate(overrides: Partial<ProactiveCandidate> = {}): ProactiveCandidate {
  return {
    intentKey: 'share:contact-a:mat-1',
    contactId: 'contact-a',
    conversationId: 'conv-a',
    platform: 'qq-napcat',
    materialIds: ['mat-1'],
    importance: 0.8,
    relevance: 0.7,
    createdAtMs: NOW,
    dedupeKey: 'contact-a|blk-mon-lab',
    ...overrides,
  }
}

function tickInput(overrides: Partial<Parameters<ProactiveQueue['tick']>[0]> = {}) {
  return {
    nowMs: NOW,
    localMinuteOfDay: localMinute('20:00'),
    dayKey: '2026-11-03',
    quietHours: false,
    ...overrides,
  }
}

test('安静时段不外发，但仍留在队列里等（hold 不是丢弃）', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), NOW)
  const result = queue.tick(tickInput({ quietHours: true }))
  assert.ok(result.ok)
  assert.equal(result.value.deliveries.length, 0)
  assert.equal(result.value.held.length, 1)
  assert.match(result.value.held[0]?.reason ?? '', /安静时段/)
  assert.equal(queue.size, 1, '安静时段的候选不能被丢掉')
})

test('本轮只选当前最值得说的一条，下一轮重新复核其他素材', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), NOW)
  queue.enqueue(candidate({ intentKey: 'next', dedupeKey: 'next', shareMeta: { publicLink: 'https://example.org/video' } }), NOW)
  const result = queue.tick(tickInput({ review: c => ({ score: c.intentKey === 'next' ? 5 : 2, reason: '已复核' }) }))
  assert.ok(result.ok)
  assert.equal(result.value.deliveries.length, 1)
  assert.equal(result.value.deliveries[0]?.shareMeta?.publicLink, 'https://example.org/video')
  assert.equal(result.value.held.length, 1)
  const changed = queue.tick(tickInput({ review: () => ({ reason: '主人已换话题' }) }))
  assert.ok(changed.ok)
  assert.equal(changed.value.deliveries.length, 0)
  assert.equal(changed.value.dropped[0]?.reason, '主人已换话题')
  assert.equal(queue.size, 0)
})

test('复核采用本轮意愿，同时保留安静时段、暂停和无效评分保护', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate({ sharingDesire: 0.1, shareValue: 0.64 }), NOW)
  const review = () => ({ score: 5.67, reason: '顺着主人正在聊的话题' })
  const quiet = queue.tick(tickInput({ quietHours: true, review }))
  assert.ok(quiet.ok && quiet.value.held.length === 1)
  const fresh = queue.tick(tickInput({ review }))
  assert.ok(fresh.ok && fresh.value.deliveries.length === 1)
  queue.enqueue(candidate(), NOW)
  const muted = queue.tick(tickInput({ muted: true, review }))
  assert.ok(muted.ok && muted.value.dropped.length === 1)
  queue.enqueue(candidate(), NOW)
  const invalid = queue.tick(tickInput({ review: () => ({ score: NaN, reason: '评分异常' }) }))
  assert.ok(invalid.ok && invalid.value.dropped.length === 1)
})

test('聊天保护按本轮每条候选判断，只放行已核实的顺势接话', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  const chatForTarget = (c: ProactiveCandidate) => c.intentKey === 'followup' ? {} : { minutesSinceLastChat: 1 }
  queue.enqueue(candidate(), NOW)
  queue.enqueue(candidate({ intentKey: 'followup', dedupeKey: 'next' }), NOW)
  const result = queue.tick(tickInput({ chatForTarget }))
  assert.ok(result.ok)
  assert.deepEqual(result.value.deliveries.map(d => d.intentKey), ['followup'])
  assert.match(result.value.held[0]?.reason ?? '', /聊天/)
})

test('短时间内可接续不同内容，重复回执只记一次，送达不明不会重投', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  for (let i = 0; i < 5; i++) {
    const key = 'share:contact-a:' + i
    queue.enqueue(candidate({ intentKey: key, dedupeKey: key }), NOW)
    const result = queue.tick(tickInput())
    assert.ok(result.ok)
    assert.equal(result.value.deliveries[0]?.intentKey, key)
    queue.markDelivered(key, key, NOW, 'uncertain', '2026-11-03')
    queue.markDelivered(key, key, NOW, 'acked', '2026-11-03')
    assert.equal(queue.hasSaid(key), true)
  }
  assert.equal(queue.stats().globalUsed, 5)
})

test('同一事件不重复说：入队即去重，跨平台也只说一次', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  const first = queue.enqueue(candidate(), NOW)
  assert.ok(first.ok)
  assert.equal(first.value.queued, true)

  // 同一 intentKey 再来
  const duplicate = queue.enqueue(candidate(), NOW)
  assert.ok(duplicate.ok)
  assert.equal(duplicate.value.queued, false)

  // 同一联系人换到另一个平台（同一 dedupeKey）→ 不再入队
  const crossPlatform = queue.enqueue(
    candidate({
      intentKey: 'share:contact-a:mat-1:bilibili',
      conversationId: 'conv-a-bili',
      platform: 'bilibili',
    }),
    NOW
  )
  assert.ok(crossPlatform.ok)
  assert.equal(crossPlatform.value.queued, false)
  assert.match(crossPlatform.value.reason, /说过|队列/)
})

test('已投递的意图再入队被拒（幂等）', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.markDelivered('share:contact-a:mat-1', 'contact-a|blk-mon-lab', NOW, 'acked', '2026-11-03')
  const again = queue.enqueue(candidate(), NOW)
  assert.ok(again.ok)
  assert.equal(again.value.queued, false)
})

test('暂停状态下全部作废，且不计入投递', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.setMuted(true)
  queue.enqueue(candidate(), NOW)
  const result = queue.tick(tickInput())
  assert.ok(result.ok)
  assert.equal(result.value.deliveries.length, 0)
  assert.equal(result.value.dropped.length, 1)
  assert.match(result.value.dropped[0]?.reason ?? '', /退出|暂停/)
  assert.equal(queue.stats().globalUsed, 0, '暂停不应计入投递')
})

test('不串目标：候选只投给它自己带的联系人/会话', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate({ intentKey: 'share:contact-z:mat-9', contactId: 'contact-z', conversationId: 'conv-z', dedupeKey: 'z|x' }), NOW)
  const result = queue.tick(tickInput())
  assert.ok(result.ok)
  assert.equal(result.value.deliveries.length, 1)
  assert.equal(result.value.deliveries[0]?.contactId, 'contact-z')
  assert.equal(result.value.deliveries[0]?.conversationId, 'conv-z')
})

test('重启恢复：当日统计与去重键都带回来，不重复轰炸', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), NOW)
  const first = queue.tick(tickInput())
  assert.ok(first.ok)
  assert.equal(first.value.deliveries.length, 1)
  const delivered = first.value.deliveries[0]
  assert.ok(delivered)
  queue.markDelivered(delivered.intentKey, delivered.dedupeKey, NOW)
  const snapshot = queue.snapshot()

  const revived = new ProactiveQueue(DEFAULT_POLICY)
  revived.restore(snapshot)
  assert.equal(revived.stats().globalUsed, 1, '当日统计必须一起恢复')
  assert.equal(revived.hasSaid('contact-a|blk-mon-lab'), true, '去重键必须一起恢复')

  const again = revived.enqueue(candidate({ intentKey: 'share:contact-a:mat-1-again' }), NOW)
  assert.ok(again.ok)
  assert.equal(again.value.queued, false, '重启后不能再跟同一个人说同一件事')
})

test('跨日重置当日统计，但去重键不重置', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.markDelivered('share:contact-a:day1', 'contact-a|day1', NOW, 'acked', '2026-11-03')
  assert.equal(queue.stats().globalUsed, 1)
  const nextDay = queue.tick(tickInput({ dayKey: '2026-11-04', nowMs: NOW + 24 * 60 * 60_000 }))
  assert.ok(nextDay.ok)
  assert.equal(queue.stats().globalUsed, 0, '跨日应重置当日统计')
  assert.equal(queue.hasSaid('contact-a|day1'), true, '去重键跨日不能忘，否则会说第二遍')
})

test('分数不够就不说（宁可不开口）', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate({ importance: 0.1, relevance: 0.1, intentKey: 'share:contact-a:low', dedupeKey: 'a|low' }), NOW)
  const result = queue.tick(tickInput())
  assert.ok(result.ok)
  assert.equal(result.value.deliveries.length, 0)
  assert.equal(result.value.dropped.length, 1)
})

test('安静时段跨零点判定正确', () => {
  assert.equal(inWindow(localMinute('23:30'), '23:00', '08:00'), true)
  assert.equal(inWindow(localMinute('03:00'), '23:00', '08:00'), true)
  assert.equal(inWindow(localMinute('12:00'), '23:00', '08:00'), false)
  assert.equal(inWindow(localMinute('09:00'), '08:00', '23:00'), true)
})

test('gate 直接调用也能给出裁决（策略本身可独立测）', () => {
  const gate: ProactiveGate = {
    botIdentityId: 'bot' as ProactiveGate['botIdentityId'],
    contactId: 'contact-a' as ProactiveGate['contactId'],
    conversationId: 'conv-a' as ProactiveGate['conversationId'],
    quietHours: false,
    minutesSinceLastShare: 500,
    budgetUsed: { perContact: 0, global: 0 },
    muted: false,
    evaluatedAt: new Date(NOW).toISOString(),
  }
  const decision = decideDelivery(gate, candidate(), DEFAULT_POLICY, new Set(), localMinute('20:00'))
  assert.equal(decision.decision, 'deliver')
  const muted = decideDelivery({ ...gate, muted: true }, candidate(), DEFAULT_POLICY, new Set(), localMinute('20:00'))
  assert.equal(muted.decision, 'drop')
  const said = decideDelivery(gate, candidate(), DEFAULT_POLICY, new Set(['contact-a|blk-mon-lab']), localMinute('20:00'))
  assert.equal(said.decision, 'drop')
})
