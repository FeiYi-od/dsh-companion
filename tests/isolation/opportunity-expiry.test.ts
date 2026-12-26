/**
 * P0-2 队列机会过期（task-36）
 *
 * 修的是一个真 bug：`hold` 没有过期，安静时段/冷却期攒下来的候选会在十小时后照样发出去，
 * 体感是"它突然说一件早就过去了的事"。素材层有 36h `isStale`，队列层原本没有。
 */
import test from 'node:test'
import { DEFAULT_POLICY, ProactiveQueue } from '../../src/core/proactive/index.ts'
import { DEFAULT_CANDIDATE_TTL_MINUTES } from '../../src/core/proactive/queue.ts'
import type { ProactiveCandidate } from '../../src/core/proactive/index.ts'
import { assertTrueWithEvidence, assertWithEvidence } from '../life-consistency/acceptance-helpers.ts'
import { localMinute } from './helpers.ts'

const T0 = Date.parse('2026-11-03T22:30:00+08:00') // 入睡前后，正好进安静时段
const HOUR = 3_600_000

function candidate(overrides: Partial<ProactiveCandidate> = {}): ProactiveCandidate {
  return {
    intentKey: 'share:contact-a:mat-1',
    contactId: 'contact-a',
    conversationId: 'conv-a',
    platform: 'qq-napcat',
    materialIds: ['mat-1'],
    importance: 0.8,
    relevance: 0.7,
    createdAtMs: T0,
    dedupeKey: 'contact-a|blk-mon-lab',
    ...overrides,
  }
}

function tick(queue: ProactiveQueue, atMs: number, quietHours: boolean) {
  return queue.tick({
    nowMs: atMs,
    localMinuteOfDay: localMinute(quietHours ? '23:00' : '14:00'),
    dayKey: new Date(atMs).toISOString().slice(0, 10),
    quietHours,
  })
}

test('跨安静时段 12 小时：过期项计入 expired，不进入投递，也不留在队列里', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), T0)

  // 安静时段里先被 hold 一次（此时还没过期）
  const held = tick(queue, T0 + 60_000, true)
  assertTrueWithEvidence(held.ok, { what: '首次 tick', group: '组8 §08.22', evidence: () => '' })
  if (!held.ok) return
  assertWithEvidence(held.value.held.length, 1, {
    what: '安静时段应先 hold',
    group: '组8 §08.22',
    evidence: () => JSON.stringify(held.value.held),
  })

  // 12 小时后：超过默认存活上限，必须被清掉
  const later = tick(queue, T0 + 12 * HOUR, false)
  assertTrueWithEvidence(later.ok, { what: '12 小时后 tick', group: 'P0-2', evidence: () => '' })
  if (!later.ok) return

  assertWithEvidence(later.value.deliveries.length, 0, {
    what: '过期机会不得投递（哪怕安静时段已结束）',
    group: 'P0-2',
    evidence: () =>
      `expired=${JSON.stringify(later.value.expired)}；TTL=${DEFAULT_CANDIDATE_TTL_MINUTES} 分钟；` +
      `候选入队于 ${new Date(T0).toISOString()}`,
  })
  assertWithEvidence(later.value.expired.length, 1, {
    what: '过期项必须单独计入 expired（不是静默消失，也不是混进 dropped）',
    group: 'P0-2',
    evidence: () => `deliveries=${later.value.deliveries.length} held=${later.value.held.length} dropped=${later.value.dropped.length}`,
  })
  assertTrueWithEvidence((later.value.expired[0]?.reason ?? '').includes('过期'), {
    what: 'expired 的原因必须写明是过期',
    group: 'P0-2',
    evidence: () => later.value.expired[0]?.reason ?? '(空)',
  })
  assertWithEvidence(queue.size, 0, {
    what: '过期项必须从队列移除（否则会一直变旧）',
    group: 'P0-2',
    evidence: () => `pending=${queue.size}；oldestExpiry=${queue.oldestExpiryMs() ?? 'none'}`,
  })
})

test('未过期不误删：安静时段结束后仍能正常投递', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), T0)
  tick(queue, T0 + 60_000, true)
  const morning = tick(queue, T0 + 2 * HOUR, false)
  assertTrueWithEvidence(morning.ok, { what: '两小时后 tick', group: 'P0-2', evidence: () => '' })
  if (!morning.ok) return
  assertWithEvidence(morning.value.expired.length, 0, {
    what: '两小时不该过期',
    group: 'P0-2',
    evidence: () => `TTL=${DEFAULT_CANDIDATE_TTL_MINUTES} 分钟，已过 120 分钟`,
  })
  assertWithEvidence(morning.value.deliveries.length, 1, {
    what: '未过期且不再安静时段的候选应当放行',
    group: 'P0-2',
    evidence: () => JSON.stringify({ held: morning.value.held, dropped: morning.value.dropped }),
  })
})

test('显式 expiresAtMs 覆盖默认 TTL（紧急候选可以更短命）', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate({ expiresAtMs: T0 + 10 * 60_000 }), T0)
  const later = tick(queue, T0 + 30 * 60_000, false)
  assertTrueWithEvidence(later.ok, { what: 'tick', group: 'P0-2', evidence: () => '' })
  if (!later.ok) return
  assertWithEvidence(later.value.expired.length, 1, {
    what: '显式过期时间应生效（10 分钟后即过期）',
    group: 'P0-2',
    evidence: () => `expiresAt=${new Date(T0 + 10 * 60_000).toISOString()}，检查时刻 ${new Date(T0 + 30 * 60_000).toISOString()}`,
  })
})

test('过期不计入投递统计，也不占用去重键', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), T0, 5)
  const later = tick(queue, T0 + HOUR, false)
  assertTrueWithEvidence(later.ok, { what: 'tick', group: 'P0-2', evidence: () => '' })
  if (!later.ok) return
  assertWithEvidence(queue.stats().globalUsed, 0, {
    what: '过期项不该计入投递统计',
    group: '组8 §08.22',
    evidence: () => `expired=${later.value.expired.length}`,
  })
  assertWithEvidence(queue.hasSaid('contact-a|blk-mon-lab'), false, {
    what: '过期项不该写去重键（否则同一件事以后永远说不了）',
    group: '组8 §08.22',
    evidence: () => `said=${queue.stats().said}`,
  })
})

test('边界：过期时刻恰好等于当前时刻即算过期（窗口左闭右开）', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate({ expiresAtMs: T0 + HOUR }), T0)
  const exact = tick(queue, T0 + HOUR, false)
  assertTrueWithEvidence(exact.ok, { what: 'tick', group: 'P0-2', evidence: () => '' })
  if (!exact.ok) return
  assertWithEvidence(exact.value.expired.length, 1, {
    what: '到期那一刻关窗（不投递）',
    group: 'P0-2',
    evidence: () => `now=${new Date(T0 + HOUR).toISOString()} expiresAt=同值；若这里投递了，说明判定用了 > 而不是 >=`,
  })
})

test('重启后过期时刻仍然有效（快照带走了 expiresAtMs）', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(candidate(), T0, 60)
  const snapshot = queue.snapshot()
  const revived = new ProactiveQueue(DEFAULT_POLICY)
  revived.restore(snapshot)
  assertWithEvidence(revived.oldestExpiryMs(), T0 + 60 * 60_000, {
    what: '恢复后过期时刻必须原样',
    group: 'P0-2',
    evidence: () => JSON.stringify(snapshot.pending.map((entry) => entry.expiresAtMs)),
  })
  const later = tick(revived, T0 + 2 * HOUR, false)
  assertTrueWithEvidence(later.ok, { what: 'tick', group: 'P0-2', evidence: () => '' })
  if (!later.ok) return
  assertWithEvidence(later.value.expired.length, 1, {
    what: '重启不会让过期机会复活',
    group: 'P0-2 §08.23',
    evidence: () => JSON.stringify(later.value.expired),
  })
})
