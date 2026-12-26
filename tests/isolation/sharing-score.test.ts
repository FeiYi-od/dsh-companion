import assert from 'node:assert/strict'
import test from 'node:test'
import type { ProactiveGate } from '../../src/contracts/life-events.ts'
import { DEFAULT_POLICY, ProactiveQueue, decideDelivery, type ProactiveCandidate } from '../../src/core/proactive/index.ts'
import { adaptiveSharingDesire, scoreProactiveCandidate } from '../../src/core/proactive/policy.ts'
import { contentShareValue, personaSharingDesire, shouldSendSituationalGreeting } from '../../src/core/proactive/sharing-score.ts'

const atMs = Date.parse('2026-12-07T20:00:00+08:00')
const dayKey = '2026-12-07'
const base = {
  intentKey: 'share:owner:news', dedupeKey: 'share:news', conversationId: 'qq:private:123456',
  contactId: 'owner', platform: 'qq', materialIds: ['news'], importance: 0.65, relevance: 0.68,
  createdAtMs: atMs, sharingDesire: 0.58, shareValue: 0.98,
} satisfies ProactiveCandidate

test('persona desire reflects structured traits, Chinese descriptions, expression and owner closeness', () => {
  assert.equal(personaSharingDesire(undefined), 0.58)
  assert.equal(personaSharingDesire({ temperament: { traits: 1 }, expression: { verbosity: 'unknown' } }), 0.58)
  const outgoing = personaSharingDesire({
    temperament: { traits: [{ trait: 'extraversion', level: 5, observableBehavior: '爱分享，好奇又热情' },
      { trait: 'openness', level: 5 }, { trait: 'agreeableness', level: 5 }] },
    expression: { verbosity: 5, emotionalDisplay: 5 },
    relationshipBoundaries: { tiers: [{ audience: 'owner', openness: 5 }] },
  })
  const reserved = personaSharingDesire({
    temperament: { traits: [{ trait: 'extraversion', level: 1, observableBehavior: '话不多，内向且克制' }] },
    expression: { verbosity: 1, emotionalDisplay: 1 },
    relationshipBoundaries: { tiers: [{ audience: 'owner', openness: 1 }] },
  })
  assert.equal(outgoing, 0.90)
  assert.ok(reserved >= 0.20 && reserved < 0.35)
  assert.ok(personaSharingDesire({ temperament: { traits: ['爱分享', '热情'] } }) >
    personaSharingDesire({ temperament: { traits: ['话不多', '很安静'] } }))
  assert.ok(personaSharingDesire({ personality: { bigFive: { extraversion: 85 } } }) >
    personaSharingDesire({ personality: { bigFive: { extraversion: 15 } } }))
})

test('evaluating content rewards specific facts, multiple details and novelty', () => {
  const summary = '研究人员首次发现两类微生物在深海热液口利用硫化物获取能量。连续测量12个月，观察到温度变化与群落分布有关。两处对照实验复现了同样的结果。'
  const discovery = { kind: 'news', title: '研究发现深海热液口为何能形成独特群落', summary, importance: 0.8, novelty: 0.95 } as const
  const rich = contentShareValue(discovery)
  const routine = contentShareValue({ kind: 'life', title: '午饭', summary: '吃完了' })
  assert.ok(rich > 0.9 && rich <= 0.98)
  assert.ok(routine >= 0.10 && routine <= 0.35)
  assert.ok(rich > contentShareValue({ ...discovery, summary: '' }))
  assert.ok(contentShareValue({ ...discovery, summary: '', novelty: 0.9 }) >
    contentShareValue({ ...discovery, summary: '', novelty: 0.1 }))
})

test('willingness is bounded and depends on confirmed feedback, traits, energy and mood', () => {
  const feedback = { warmth: 0.5, silent: 0, moodDelta: 0, busy: false, interests: [], state: '', reason: '', prompt: '', pending: 0 }
  const persona = { mood: 0, energy: 50, extraversion: 0.5, openness: 0.5 }
  const neutral = adaptiveSharingDesire(feedback, persona)
  assert.equal(adaptiveSharingDesire(), neutral)
  for (const change of [{ warmth: 0.2 }, { silent: 2 }, { moodDelta: -1 }, { pending: 1 }]) {
    assert.ok(adaptiveSharingDesire({ ...feedback, ...change }, persona) < neutral)
  }
  for (const change of [{ mood: 1 }, { energy: 80 }, { extraversion: 1 }, { openness: 1 }]) {
    assert.ok(adaptiveSharingDesire(feedback, { ...persona, ...change }) > neutral)
  }
  assert.equal(adaptiveSharingDesire({ ...feedback, warmth: 1 },
    { mood: 2, energy: 100, extraversion: 1, openness: 1 }), 100)
  assert.equal(adaptiveSharingDesire({ ...feedback, warmth: 0, silent: 9 },
    { mood: -2, energy: 0, extraversion: 0, openness: 0 }), 0)
  assert.equal(adaptiveSharingDesire({ ...feedback, warmth: NaN }, { ...persona, energy: NaN }), neutral)
})

test('today’s count and time since last delivery have no effect even for borderline material', () => {
  const tick = { nowMs: atMs, dayKey, localMinuteOfDay: 1200, quietHours: false }
  const ordinary = { ...base, shareValue: 0.52 }
  const { score, threshold } = scoreProactiveCandidate(ordinary, DEFAULT_POLICY.minScore)
  assert.ok(score >= threshold)
  assert.deepEqual(scoreProactiveCandidate(ordinary, 50, DEFAULT_POLICY.minScore), { score, threshold })
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  for (let i = 0; i < 50; i++) queue.markDelivered('share:owner:old' + i, 'old' + i, atMs, 'acked', dayKey)
  assert.equal(queue.sharedToday('owner', dayKey), 50)
  queue.enqueue(ordinary, atMs)
  const result = queue.tick(tick)
  assert.ok(result.ok)
  assert.equal(result.value.deliveries.length, 1)
  assert.equal(queue.sharedToday('owner', dayKey), 50)
})

test('active turns and the 20-minute chat window hold standalone pushes at the per-contact gate', () => {
  const baseGate = {
    botIdentityId: 'bot', conversationId: base.conversationId, budgetUsed: { perContact: 0, global: 0 },
    evaluatedAt: new Date(atMs).toISOString(), quietHours: false, muted: false,
  } as ProactiveGate
  const decide = (chat: Partial<ProactiveGate>) => decideDelivery({ ...baseGate, ...chat }, base, DEFAULT_POLICY, new Set(), 1200)
  assert.deepEqual(decide({ chatActive: true, minutesSinceLastChat: 45 }), { decision: 'hold', reason: '正在聊天中，暂不发独立主动推送' })
  assert.equal(decide({ minutesSinceLastChat: 19.99 }).decision, 'hold')
  assert.equal(decide({ minutesSinceLastChat: 20 }).decision, 'deliver')
  assert.equal(decideDelivery({ ...baseGate, minutesSinceLastChat: 10 }, base,
    { ...DEFAULT_POLICY, activeChatMinutes: 5 }, new Set(), 1200).decision, 'deliver')
})

test('situational greetings require the right time, a silence gap and persona willingness', () => {
  const wake = { kind: 'wake', localMinute: 9 * 60, sharingDesire: 0.69 } as const
  assert.equal(shouldSendSituationalGreeting(wake), true)
  assert.equal(shouldSendSituationalGreeting({ ...wake, minutesSinceLastChat: 165, lastChatLocalMinute: 375 }), false)
  assert.equal(shouldSendSituationalGreeting({ ...wake, sharingDesire: 0.25 }), false)
  assert.equal(shouldSendSituationalGreeting({ ...wake, localMinute: 11 * 60 }), false)

  const meal = { kind: 'meal', localMinute: 12 * 60 + 30, sharingDesire: 0.75 } as const
  assert.equal(shouldSendSituationalGreeting({ ...meal, minutesSinceLastChat: 65 }), false)
  assert.equal(shouldSendSituationalGreeting({ ...meal, minutesSinceLastChat: 175 }), true)
  assert.equal(shouldSendSituationalGreeting({ ...meal, localMinute: 15 * 60 }), false)

  const night = { kind: 'night', localMinute: 22 * 60 + 15, sharingDesire: 0.80 } as const
  assert.equal(shouldSendSituationalGreeting(night), true)
  assert.equal(shouldSendSituationalGreeting({ ...night, minutesSinceLastChat: 95, lastChatLocalMinute: 20 * 60 + 40 }), false)
})

test('in-chat discovery dedupe survives snapshots without double-counting later mentions', () => {
  const queue = new ProactiveQueue(DEFAULT_POLICY)
  queue.enqueue(base, atMs)
  assert.equal(queue.markSharedInChat('owner', [base.dedupeKey], atMs, dayKey), true)
  assert.equal(queue.markSharedInChat('owner', [base.dedupeKey], atMs, dayKey), false)
  const restored = new ProactiveQueue(DEFAULT_POLICY)
  restored.restore(queue.snapshot())
  assert.equal(restored.hasSaid(base.dedupeKey), true)
  assert.equal(restored.size, 0)
  assert.equal(restored.sharedToday('owner', dayKey), 0)
  assert.equal(restored.sharedToday('owner', '2026-12-08'), 0)
})
