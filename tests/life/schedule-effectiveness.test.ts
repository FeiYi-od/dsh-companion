import assert from 'node:assert/strict'
import test from 'node:test'
import { applyMeal, initialBody } from '../../src/core/life/body.ts'
import { runDay } from '../../src/core/life/day-runner.ts'
import { LifeEngine } from '../../src/core/life/engine.ts'
import { parseWeekSchedule } from '../../src/core/life/schedule.ts'
import { materialsFromFacts } from '../../src/core/life/sharing/materials.ts'

const TZ = '+08:00'
const DAY = '2026-11-02'

function unwrap<T>(res: { ok: true; value: T } | { ok: false; code?: string; message?: string }, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${res.code ?? ''} ${res.message ?? ''}`)
  return res.value
}

function demoPersona() {
  const character = {
    schemaVersion: 2,
    characterId: 'char-demo',
    worldId: 'world-demo',
    name: '林小雨',
    identity: {
      fullName: '林小雨',
      occupation: { title: '植物标本整理员', organization: '示例植物馆' },
    },
    rhythm: {
      chronotype: 'regular',
      sleepNeedHours: 8,
      sleepWindow: { earliest: '23:00', latest: '00:30' },
      peakFocusWindows: ['09:00-11:30'],
      energyCurve: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        energy: hour >= 8 && hour <= 21 ? 78 : 30,
      })),
    },
    relationshipBoundaries: {
      tiers: [{ audience: 'friend', openness: 70, lifeDisclosure: 'normal', visibleScopes: ['daily'], topicsOffLimits: [] }],
    },
    expression: {
      verbosity: 5,
      emotionalDisplay: 4,
      humorStyle: 'dry',
      speechPace: 'moderate',
      diction: 'mixed',
      emojiUse: 'occasional',
      initiative: 'situational',
    },
    personality: {
      bigFive: { openness: 55, conscientiousness: 75, extraversion: 45, agreeableness: 65, neuroticism: 30 },
    },
  }
  const worldbook = {
    schemaVersion: 2,
    worldId: 'world-demo',
    meta: { fidelity: 'realistic', timezone: TZ },
    epoch: { season: 'autumn' },
    livingSpace: { residencePlaceId: 'home-apt' },
    careerTrack: {
      trackId: 'career-demo',
      milestones: [
        { milestoneId: 'ms-1', label: '季度整理', deliverable: '完成标本目录', deadlineAnchor: '2026-12-30', riskLevel: 2 },
      ],
    },
    places: [
      { placeId: 'home-apt', name: '公寓住处', category: 'home', indoor: true, travelMinFromHome: 0, openingHours: ['all-day'] },
      { placeId: 'studio-room', name: '标本整理室', category: 'workplace', indoor: true, travelMinFromHome: 15, openingHours: ['all-day'] },
    ],
    npcNetwork: [
      {
        npcId: 'npc-demo',
        name: '周同事',
        relation: '同事',
        placeRefs: ['studio-room'],
        relationshipAxis: { closeness: 70, tension: 10, trend: 'stable' },
      },
    ],
    rules: [{ ruleId: 'rule-1', statement: '不编造未发生的外部动作' }],
    hardConstraints: [],
  }
  return { character, worldbook }
}

function makeCustomEngine(blocks: readonly Record<string, unknown>[], nowIso = `${DAY}T00:00:00${TZ}`): LifeEngine {
  const persona = demoPersona()
  const weekSchedule = {
    schemaVersion: '1.0.0',
    kind: 'week-schedule',
    worldId: 'world-demo',
    characterId: 'char-demo',
    weekStart: DAY,
    weekLabel: 'schedule-effectiveness-test',
    days: [
      {
        date: DAY,
        weekday: 'mon',
        dayType: 'workday',
        energyBudget: 78,
        blocks,
      },
    ],
  }
  return unwrap(
    LifeEngine.create({
      botIdentityId: 'bot-effectiveness-test',
      character: persona.character,
      worldbook: persona.worldbook,
      weekSchedule,
      nowIso,
      timezoneOffset: TZ,
    }),
    'LifeEngine.create'
  )
}

test('body physics: sleeping 450m increases energy and reduces sleepDebt, fatigue, and stress', () => {
  const engine = makeCustomEngine(
    [
      {
        blockId: 'blk-sleep-450',
        start: '00:00',
        end: '07:30',
        activityKind: 'sleep',
        placeRef: 'home-apt',
        effort: 1,
        socialLoad: 0,
        preconditions: [],
        expectedOutput: '睡个整觉',
        failMode: 'none',
      },
    ],
    `${DAY}T00:00:00${TZ}`
  )

  const snapshot = engine.snapshot()
  engine.restoreSnapshot({
    ...snapshot,
    body: {
      ...snapshot.body,
      energy: 25,
      sleepDebtMin: 240,
      fatigue: 65,
      stress: 55,
      atMs: snapshot.nowMs,
    },
  })

  const before = engine.body
  const record = unwrap(engine.runScheduledBlock('blk-sleep-450'), 'sleep block')
  const after = engine.body

  assert.equal(record.state, 'completed')
  assert.ok(after.energy > before.energy, `expected energy > ${before.energy}, got ${after.energy}`)
  assert.ok(after.sleepDebtMin < before.sleepDebtMin, `expected sleepDebtMin < ${before.sleepDebtMin}, got ${after.sleepDebtMin}`)
  assert.ok(after.fatigue < before.fatigue, `expected fatigue < ${before.fatigue}, got ${after.fatigue}`)
  assert.ok(after.stress < before.stress, `expected stress < ${before.stress}, got ${after.stress}`)
})

test('body physics: eating a 40m meal drops hunger from 100 to <= 45 and gives modest recovery', () => {
  const base = initialBody(makeCustomEngine([]).model, Date.parse(`${DAY}T12:00:00${TZ}`), 480)
  const hungry = { ...base, energy: 50, hunger: 100, fatigue: 40, stress: 40, mood: 0 }
  const fed = applyMeal(hungry, { minutes: 40, atMs: hungry.atMs + 40 * 60_000 })

  assert.ok(fed.hunger <= 45, `expected hunger <= 45, got ${fed.hunger}`)
  assert.ok(fed.energy >= hungry.energy + 4 && fed.energy <= hungry.energy + 8)
  assert.ok(fed.fatigue < hungry.fatigue)
  assert.ok(fed.stress < hungry.stress)
  assert.ok(fed.mood > hungry.mood && fed.mood <= 1)

  const engine = makeCustomEngine(
    [
      {
        blockId: 'blk-meal-40',
        start: '12:00',
        end: '12:40',
        activityKind: 'meal',
        placeRef: 'home-apt',
        effort: 1,
        socialLoad: 0,
        preconditions: [],
        expectedOutput: '午饭',
        failMode: 'none',
      },
    ],
    `${DAY}T12:00:00${TZ}`
  )
  const snap = engine.snapshot()
  engine.restoreSnapshot({
    ...snap,
    body: { ...snap.body, hunger: 100, energy: 55, fatigue: 45, stress: 40 },
  })

  const record = unwrap(engine.runScheduledBlock('blk-meal-40'), 'meal block')
  assert.equal(record.state, 'completed')
  assert.ok(engine.body.hunger <= 45, `expected engine hunger <= 45 after 40m meal, got ${engine.body.hunger}`)
})

test('body physics: resting with effort <= 1 reduces fatigue and stress', () => {
  const engine = makeCustomEngine(
    [
      {
        blockId: 'blk-rest-60',
        start: '15:00',
        end: '16:00',
        activityKind: 'rest',
        placeRef: 'home-apt',
        effort: 0,
        socialLoad: 0,
        preconditions: [],
        expectedOutput: '午后歇一会儿',
        failMode: 'none',
      },
    ],
    `${DAY}T15:00:00${TZ}`
  )
  const snap = engine.snapshot()
  engine.restoreSnapshot({
    ...snap,
    body: { ...snap.body, fatigue: 60, stress: 50, energy: 55 },
  })
  const before = engine.body

  const record = unwrap(engine.runScheduledBlock('blk-rest-60'), 'rest block')
  const after = engine.body

  assert.equal(record.state, 'completed')
  assert.ok(after.fatigue < before.fatigue, `expected fatigue < ${before.fatigue}, got ${after.fatigue}`)
  assert.ok(after.stress < before.stress, `expected stress < ${before.stress}, got ${after.stress}`)
  assert.ok(after.energy > before.energy, `expected energy > ${before.energy}, got ${after.energy}`)
})

test('live ongoing block: mid-block tick updates stateView() activity & location idempotently without double-charging on completion', () => {
  const blockDef = {
    blockId: 'blk-work-live',
    start: '09:00',
    end: '10:30',
    activityKind: 'fine-work',
    placeRef: 'studio-room',
    effort: 3,
    socialLoad: 0,
    preconditions: [],
    expectedOutput: '整理标本标签 3 份',
    failMode: 'none',
  }

  const refEngine = makeCustomEngine([blockDef], `${DAY}T09:00:00${TZ}`)
  const refSummary = runDay(refEngine, DAY, { untilIso: `${DAY}T10:30:00${TZ}` })
  assert.equal(refSummary.ran.length, 1)

  const liveEngine = makeCustomEngine([blockDef], `${DAY}T09:00:00${TZ}`)
  const tick1 = runDay(liveEngine, DAY, { untilIso: `${DAY}T09:20:00${TZ}` })
  assert.equal(tick1.ran.length, 0, 'ongoing block must not be marked completed early')
  assert.equal(liveEngine.activity('blk-work-live')?.state, 'in-progress')

  const view1 = liveEngine.stateView()
  assert.equal(view1.activityState, 'in-progress')
  assert.equal(view1.activityTitle, '整理标本标签 3 份')
  assert.equal(view1.activityKind, 'fine-work')
  assert.equal(view1.locationPlaceId, 'studio-room')
  assert.equal(view1.activityTitle.includes('effort:'), false)

  const stateFactsAfterTick1 = liveEngine.ledger.all.filter((f) => f.key === 'activity.blk-work-live.state').length
  const locationFactsAfterTick1 = liveEngine.ledger.all.filter((f) => f.key === 'location.current').length
  const energyAfterTick1 = liveEngine.body.energy

  const tick2 = runDay(liveEngine, DAY, { untilIso: `${DAY}T09:50:00${TZ}` })
  assert.equal(tick2.ran.length, 0)
  assert.equal(liveEngine.activity('blk-work-live')?.state, 'in-progress')
  assert.equal(liveEngine.ledger.all.filter((f) => f.key === 'activity.blk-work-live.state').length, stateFactsAfterTick1)
  assert.equal(liveEngine.ledger.all.filter((f) => f.key === 'location.current').length, locationFactsAfterTick1)
  assert.ok(Math.abs(liveEngine.body.energy - energyAfterTick1) < 3, 'repeated mid-block tick should not charge block effort')

  const tick3 = runDay(liveEngine, DAY, { untilIso: `${DAY}T10:30:00${TZ}` })
  assert.equal(tick3.ran.length, 1)
  const completed = liveEngine.activity('blk-work-live')
  assert.ok(completed && (completed.state === 'completed' || completed.state === 'failed'))
  assert.equal(completed.actual?.elapsedMin, 90)
  assert.equal(liveEngine.ledger.all.filter((f) => f.key === 'location.current').length, locationFactsAfterTick1)
  assert.ok(Math.abs(liveEngine.stateView().energy - refEngine.stateView().energy) <= 4)
})

test('clean titles & partial outcomes: title never leaks effort:, partial never outputs none, legacy effort: snapshots still work', () => {
  const persona = demoPersona()
  const blocks: Record<string, unknown>[] = []
  for (let i = 0; i < 12; i += 1) {
    const startH = String(9 + i).padStart(2, '0')
    const endH = String(10 + i).padStart(2, '0')
    blocks.push({
      blockId: `blk-probe-${i}`,
      start: `${startH}:00`,
      end: `${endH}:00`,
      activityKind: 'fine-work',
      placeRef: 'studio-room',
      effort: 5,
      socialLoad: 2,
      preconditions: [],
      expectedOutput: `精细整理-${i}`,
      failMode: 'none',
    })
  }
  const engine = makeCustomEngine(blocks, `${DAY}T09:00:00${TZ}`)
  const snap = engine.snapshot()
  engine.restoreSnapshot({ ...snap, body: { ...snap.body, energy: 28 } })

  for (let i = 0; i < 12; i += 1) {
    const res = unwrap(engine.runScheduledBlock(`blk-probe-${i}`), `probe-${i}`)
    assert.equal(res.plan.title.includes('effort:'), false, `title leaked effort: ${res.plan.title}`)
    assert.equal(res.plan.title.includes('social:'), false, `title leaked social: ${res.plan.title}`)
    if (res.outcome?.summary) {
      assert.equal(res.outcome.summary.includes('none'), false, `outcome leaked none: ${res.outcome.summary}`)
    }
    if (res.outcome?.reason) {
      assert.equal(res.outcome.reason.includes('none'), false, `reason leaked none: ${res.outcome.reason}`)
    }
  }

  const parsed = parseWeekSchedule(
    {
      schemaVersion: '1.0.0',
      kind: 'week-schedule',
      worldId: 'world-demo',
      characterId: 'char-demo',
      weekStart: DAY,
      weekLabel: 'legacy-check',
      days: [
        {
          date: DAY,
          weekday: 'mon',
          dayType: 'workday',
          energyBudget: 70,
          blocks: [],
        },
      ],
    },
    TZ
  )
  assert.ok(parsed.ok)

  const legacyEngine = unwrap(
    LifeEngine.create({
      botIdentityId: 'bot-legacy',
      character: persona.character,
      worldbook: persona.worldbook,
      nowIso: `${DAY}T10:00:00${TZ}`,
      timezoneOffset: TZ,
    }),
    'legacy engine'
  )
  const planned = unwrap(
    legacyEngine.planActivity({
      activityId: 'legacy-act',
      title: '旧版记录（effort:5 social:2）',
      kind: 'fine-work',
      placeId: 'home-apt',
      plannedStartIso: `${DAY}T10:00:00${TZ}`,
      plannedDurationMin: 60,
      effort: 5,
      socialLoad: 2,
      allowSplit: true,
    }),
    'legacy plan'
  )
  unwrap(legacyEngine.startActivity('legacy-act'), 'legacy start')
  const revived = unwrap(
    LifeEngine.revive(
      {
        botIdentityId: 'bot-legacy',
        character: persona.character,
        worldbook: persona.worldbook,
        nowIso: `${DAY}T10:00:00${TZ}`,
        timezoneOffset: TZ,
      },
      legacyEngine.snapshot()
    ),
    'revive'
  )
  const beforeLegacy = revived.body
  unwrap(revived.completeActivity(planned.record.activityId, { progressRatio: 1, summary: '完成' }), 'legacy complete')
  assert.ok(revived.body.fatigue - beforeLegacy.fatigue >= 29)
})

test('sharing materials: avoids monotonous 做完了 phrasing and surfaces body cues & happenings', () => {
  const nowIso = `${DAY}T16:00:00${TZ}`
  const nowMs = Date.parse(nowIso)
  const facts = [
    {
      factId: 'f-1' as never,
      botIdentityId: 'bot-1' as never,
      worldId: 'world-demo',
      kind: 'activity' as const,
      subject: 'bot' as const,
      key: 'activity.blk-1.state',
      value: 'completed',
      validFrom: nowIso,
      recordedAt: nowIso,
      revision: 1,
      source: { kind: 'simulated' as const, trust: 'authorized-persona' as const, locator: 'blk-1', at: nowIso },
      evidence: [],
      visibility: { scope: 'world-public' as const },
    },
    {
      factId: 'f-2' as never,
      botIdentityId: 'bot-1' as never,
      worldId: 'world-demo',
      kind: 'activity' as const,
      subject: 'bot' as const,
      key: 'activity.blk-1.outcome',
      value: { state: 'completed', summary: '整理标本标签 3 份', progressDelta: 1 },
      validFrom: nowIso,
      recordedAt: nowIso,
      revision: 2,
      source: { kind: 'simulated' as const, trust: 'authorized-persona' as const, locator: 'blk-1:outcome', at: nowIso },
      evidence: [],
      visibility: { scope: 'world-public' as const },
    },
    {
      factId: 'f-3' as never,
      botIdentityId: 'bot-1' as never,
      worldId: 'world-demo',
      kind: 'body-state' as const,
      subject: 'bot' as const,
      key: 'body.hunger',
      value: 82,
      validFrom: nowIso,
      recordedAt: nowIso,
      revision: 3,
      source: { kind: 'derived' as const, trust: 'authorized-persona' as const, locator: 'blk-1', at: nowIso },
      evidence: [],
      visibility: { scope: 'world-public' as const },
    },
    {
      factId: 'f-4' as never,
      botIdentityId: 'bot-1' as never,
      worldId: 'world-demo',
      kind: 'body-state' as const,
      subject: 'bot' as const,
      key: 'body.fatigue',
      value: 76,
      validFrom: nowIso,
      recordedAt: nowIso,
      revision: 4,
      source: { kind: 'derived' as const, trust: 'authorized-persona' as const, locator: 'blk-1', at: nowIso },
      evidence: [],
      visibility: { scope: 'world-public' as const },
    },
    {
      factId: 'f-5' as never,
      botIdentityId: 'bot-1' as never,
      worldId: 'world-demo',
      kind: 'activity' as const,
      subject: 'bot' as const,
      key: 'ambient.worth-telling',
      value: { title: '找到旧标签卡', detail: '翻到一张字迹工整的植物标本旧标签卡' },
      validFrom: nowIso,
      recordedAt: nowIso,
      revision: 5,
      source: { kind: 'simulated' as const, trust: 'authorized-persona' as const, locator: 'hap-1', at: nowIso },
      evidence: [],
      visibility: { scope: 'world-public' as const },
    },
  ]

  const materials = materialsFromFacts({ facts, nowMs })
  const actMaterial = materials.find((m) => m.materialId.startsWith('mat-blk-1'))
  assert.ok(actMaterial)
  assert.equal(actMaterial.content.includes('做完了'), false, `should not use monotonous 做完了: ${actMaterial.content}`)

  const feelings = materials.filter((m) => m.kind === 'feeling')
  assert.ok(feelings.some((m) => m.content.includes('饿')), 'expected hunger cue')
  assert.ok(feelings.some((m) => m.content.includes('沉')), 'expected fatigue cue')

  const surprises = materials.filter((m) => m.kind === 'surprise')
  assert.ok(surprises.some((m) => m.content.includes('旧标签卡')), 'expected worth-telling happening cue')
})
