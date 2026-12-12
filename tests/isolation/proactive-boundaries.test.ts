/**
 * 主动队列边界回归（task-22 第 4 项，§14 验收组 8「主动消息」）
 *
 * 六类边界各一组断言：安静时段 / 冷却 / 单联系人预算 / 全局预算 / 去重（按联系人不是按账号）/ 重启恢复；
 * 外加跨日：**预算重置，去重键不重置**。
 *
 * 每个断言都把"是哪条策略在拦"写进证据（配置值 + 命中原因），失败时不用猜。
 */
import test from 'node:test'
import { DEFAULT_POLICY, ProactiveQueue, decideDelivery } from '../../src/core/proactive/index.ts'
import type { ProactiveCandidate } from '../../src/core/proactive/index.ts'
import type { ProactiveGate } from '../../src/contracts/life-events.ts'
import { assertTrueWithEvidence, assertWithEvidence } from '../life-consistency/acceptance-helpers.ts'
import { localMinute } from './helpers.ts'

const NOW = Date.parse('2026-11-03T20:00:00+08:00')
const DAY = '2026-11-03'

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
  return { nowMs: NOW, localMinuteOfDay: localMinute('20:00'), dayKey: DAY, quietHours: false, ...overrides }
}

test('边界① 安静时段：不投递、不丢弃、不消耗预算', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), NOW)
  const result = queue.tick(tickInput({ quietHours: true }))
  assertTrueWithEvidence(result.ok, { what: 'tick 不应失败', group: '组8', evidence: () => 'tick returned failure' })
  if (!result.ok) return
  assertWithEvidence(result.value.deliveries.length, 0, {
    what: '安静时段不得投递',
    group: '组8 §08.22',
    evidence: () => `quietHours 配置 ${DEFAULT_POLICY.quietHours.start}–${DEFAULT_POLICY.quietHours.end}`,
  })
  assertWithEvidence(result.value.held.length, 1, {
    what: '安静时段应"缓一缓"而不是丢弃',
    group: '组8 §08.22',
    evidence: () => JSON.stringify(result.value.held),
  })
  assertTrueWithEvidence((result.value.held[0]?.reason ?? '').includes('安静时段'), {
    what: 'hold 原因必须写明是安静时段拦的',
    group: '组8 §08.22',
    evidence: () => result.value.held[0]?.reason ?? '(空)',
  })
  assertWithEvidence(queue.stats().globalUsed, 0, {
    what: '被安静时段拦住不该消耗预算',
    group: '组8 §08.22',
    evidence: () => `globalUsed=${queue.stats().globalUsed}`,
  })
})

test('边界② 冷却：距上次主动消息太近就缓一缓', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.markDelivered('share:contact-a:earlier', 'contact-a|earlier', NOW - 20 * 60_000, 'acked', DAY)
  queue.enqueue(candidate(), NOW)
  const result = queue.tick(tickInput())
  assertTrueWithEvidence(result.ok, { what: 'tick', group: '组8', evidence: () => '' })
  if (!result.ok) return
  assertWithEvidence(result.value.deliveries.length, 0, {
    what: '冷却期内不得投递',
    group: '组8 §08.22',
    evidence: () => `cooldown=${DEFAULT_POLICY.cooldownMinutes} 分钟，距上次仅 20 分钟`,
  })
  assertTrueWithEvidence((result.value.held[0]?.reason ?? '').includes('冷却'), {
    what: 'hold 原因必须写明是冷却拦的',
    group: '组8 §08.22',
    evidence: () => result.value.held[0]?.reason ?? '(空)',
  })
})

test('边界③ 单联系人预算：这个人今天说够了，别人不受影响', () => {
  const config = { ...DEFAULT_POLICY, cooldownMinutes: 0, perContactDailyBudget: 1, globalDailyBudget: 10 }
  const queue = new ProactiveQueue(config)
  queue.markDelivered('share:contact-a:prev', 'contact-a|prev', NOW - 3_600_000, 'acked', DAY)
  queue.enqueue(candidate({ intentKey: 'share:contact-a:mat-2', dedupeKey: 'contact-a|second' }), NOW)
  queue.enqueue(
    candidate({ intentKey: 'share:contact-b:mat-1', contactId: 'contact-b', conversationId: 'conv-b', dedupeKey: 'contact-b|first' }),
    NOW
  )
  const result = queue.tick(tickInput())
  assertTrueWithEvidence(result.ok, { what: 'tick', group: '组8', evidence: () => '' })
  if (!result.ok) return
  assertWithEvidence(result.value.deliveries.length, 1, {
    what: '只有一个联系人还有额度',
    group: '组8 §08.22',
    evidence: () => `perContactDailyBudget=${config.perContactDailyBudget}；deliveries=${JSON.stringify(result.value.deliveries.map((d) => d.contactId))}`,
  })
  assertWithEvidence(result.value.deliveries[0]?.contactId, 'contact-b', {
    what: '放行的应该是另一个联系人',
    group: '组8 §08.22',
    evidence: () => JSON.stringify(result.value.deliveries),
  })
  assertTrueWithEvidence(
    result.value.held.some((held) => held.reason.includes('联系人') && held.reason.includes('预算')),
    {
      what: 'contact-a 的理由必须写明是"这个联系人的预算用完"',
      group: '组8 §08.22',
      evidence: () => JSON.stringify(result.value.held),
    }
  )
})

test('边界④ 全局预算：所有人加起来不能超', () => {
  const config = { ...DEFAULT_POLICY, cooldownMinutes: 0, perContactDailyBudget: 5, globalDailyBudget: 1 }
  const queue = new ProactiveQueue(config)
  queue.markDelivered('share:someone:prev', 'someone|prev', NOW - 3_600_000, 'acked', DAY)
  queue.enqueue(candidate(), NOW)
  const result = queue.tick(tickInput())
  assertTrueWithEvidence(result.ok, { what: 'tick', group: '组8', evidence: () => '' })
  if (!result.ok) return
  assertWithEvidence(result.value.deliveries.length, 0, {
    what: '全局预算用完后不得投递',
    group: '组8 §08.22',
    evidence: () => `globalDailyBudget=${config.globalDailyBudget}，已用 ${queue.stats().globalUsed}`,
  })
  assertTrueWithEvidence((result.value.held[0]?.reason ?? '').includes('全局'), {
    what: 'hold 原因必须写明是全局预算拦的（不是"联系人的"）',
    group: '组8 §08.22',
    evidence: () => result.value.held[0]?.reason ?? '(空)',
  })
})

test('边界⑤ 去重按联系人而非账号：QQ 与 B站 同一人只说一次', () => {
  const queue = new ProactiveQueue({ ...DEFAULT_POLICY, cooldownMinutes: 0 })
  const first = queue.enqueue(candidate(), NOW)
  assertTrueWithEvidence(first.ok && first.value.queued, {
    what: '首条应入队',
    group: '组8 §08.22',
    evidence: () => (first.ok ? first.value.reason : first.error.message),
  })

  // 同一联系人、不同会话/平台（intentKey 不同，dedupeKey 相同）
  const crossPlatform = queue.enqueue(
    candidate({ intentKey: 'share:contact-a:mat-1:bili', conversationId: 'conv-a-bili', platform: 'bilibili' }),
    NOW
  )
  assertTrueWithEvidence(crossPlatform.ok && crossPlatform.value.queued === false, {
    what: '同一联系人的同一件事不得在第二个平台再排一次（去重键必须按联系人，不是按账号/端点）',
    group: '组8 §08.22',
    evidence: () =>
      `dedupeKey=${candidate().dedupeKey}；结果=${crossPlatform.ok ? crossPlatform.value.reason : crossPlatform.error.message}`,
  })
  assertWithEvidence(queue.size, 1, {
    what: '队列里只应有一条',
    group: '组8 §08.22',
    evidence: () => `pending=${queue.size}`,
  })
})

test('边界⑥ 重启恢复：预算与去重键一起回来，不会重复轰炸', () => {
  const config = { ...DEFAULT_POLICY, cooldownMinutes: 0, perContactDailyBudget: 1 }
  const queue = new ProactiveQueue(config)
  queue.enqueue(candidate(), NOW)
  const first = queue.tick(tickInput())
  assertTrueWithEvidence(first.ok, { what: 'tick', group: '组8', evidence: () => '' })
  if (!first.ok) return
  const delivered = first.value.deliveries[0]
  assertTrueWithEvidence(delivered !== undefined, {
    what: '首轮应放行一条',
    group: '组8',
    evidence: () => JSON.stringify(first.value),
  })
  if (!delivered) return
  queue.markDelivered(delivered.intentKey, delivered.dedupeKey, NOW, 'acked', DAY)

  const revived = new ProactiveQueue(config)
  revived.restore(queue.snapshot())
  assertWithEvidence(revived.stats().globalUsed, 1, {
    what: '重启后预算消耗应保留',
    group: '组8 §08.23',
    evidence: () => `snapshot.globalCount=${queue.stats().globalUsed}`,
  })
  const again = revived.enqueue(candidate({ intentKey: 'share:contact-a:mat-1-retry' }), NOW)
  assertTrueWithEvidence(again.ok && again.value.queued === false, {
    what: '重启后不得再跟同一人排同一件事',
    group: '组8 §08.23',
    evidence: () => (again.ok ? again.value.reason : again.error.message),
  })
})

test('跨日：预算重置，但去重键不重置（否则第二天会把昨天的事再说一遍）', () => {
  const config = { ...DEFAULT_POLICY, cooldownMinutes: 0, perContactDailyBudget: 1 }
  const queue = new ProactiveQueue(config)
  queue.markDelivered('share:contact-a:day1', 'contact-a|day1', NOW, 'acked', DAY)
  assertWithEvidence(queue.stats().globalUsed, 1, {
    what: '当天预算已用 1',
    group: '组8 §08.22',
    evidence: () => `globalUsed=${queue.stats().globalUsed}`,
  })

  const nextDay = queue.tick(tickInput({ dayKey: '2026-11-04', nowMs: NOW + 86_400_000 }))
  assertTrueWithEvidence(nextDay.ok, { what: '跨日 tick', group: '组8', evidence: () => '' })
  assertWithEvidence(queue.stats().globalUsed, 0, {
    what: '跨日后预算必须重置',
    group: '组8 §08.22',
    evidence: () => `dayKey 从 ${DAY} 切到 2026-11-04`,
  })
  assertWithEvidence(queue.hasSaid('contact-a|day1'), true, {
    what: '去重键跨日不得重置',
    group: '组8 §08.22',
    evidence: () => `said=${queue.stats().said}`,
  })
})

test('策略函数可独立测：pause / dedupe / 分数不足三种 drop 各有原因', () => {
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
  const okDecision = decideDelivery(gate, candidate(), DEFAULT_POLICY, new Set(), localMinute('20:00'))
  assertWithEvidence(okDecision.decision, 'deliver', {
    what: '无阻拦时应放行',
    group: '组8 §08.21',
    evidence: () => JSON.stringify(okDecision),
  })

  const muted = decideDelivery({ ...gate, muted: true }, candidate(), DEFAULT_POLICY, new Set(), localMinute('20:00'))
  assertWithEvidence(muted.decision, 'drop', {
    what: '暂停状态下应作废',
    group: '组8 §08.22',
    evidence: () => JSON.stringify(muted),
  })

  const said = decideDelivery(
    gate,
    candidate(),
    DEFAULT_POLICY,
    new Set([candidate().dedupeKey]),
    localMinute('20:00')
  )
  assertWithEvidence(said.decision, 'drop', {
    what: '已说过的事件应作废',
    group: '组8 §08.22',
    evidence: () => JSON.stringify(said),
  })

  const lowScore = decideDelivery(
    gate,
    candidate({ importance: 0.1, relevance: 0.1 }),
    DEFAULT_POLICY,
    new Set(),
    localMinute('20:00')
  )
  assertWithEvidence(lowScore.decision, 'drop', {
    what: '分数不够应作废',
    group: '组8 §08.21',
    evidence: () => `minScore=${DEFAULT_POLICY.minScore}；${JSON.stringify(lowScore)}`,
  })
})
