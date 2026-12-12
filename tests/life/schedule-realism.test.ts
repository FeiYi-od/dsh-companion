import assert from 'node:assert/strict'
import test from 'node:test'
import { parsePracticeFrequency, synthesizeWeek } from '../../src/core/life/schedule-synth.ts'
import { planDay } from '../../src/core/world/happenings.ts'
import type { Place, WorldActor, WorldModel } from '../../src/core/world/world-model.ts'

function buildSyntheticWorld(): WorldModel {
  const allDay = [{ dayStart: 0, dayEnd: 6, fromMin: 0, toMin: 1439 }] as const
  const places = new Map<string, Place>([
    ['home', { placeId: 'home', name: '公寓', category: 'home', indoor: true, travelMinFromHome: 0, openWindows: allDay, constraints: ['晚上十点后保持安静'] }],
    ['office', { placeId: 'office', name: '工作室', category: 'workplace', indoor: true, travelMinFromHome: 15, openWindows: allDay, constraints: [] }],
    ['cafe', { placeId: 'cafe', name: '街角咖啡馆', category: 'food_shop', indoor: true, travelMinFromHome: 10, openWindows: allDay, constraints: [] }],
    ['park', { placeId: 'park', name: '河畔公园', category: 'outdoor', indoor: false, travelMinFromHome: 12, openWindows: allDay, constraints: [] }],
  ])
  const actors = new Map<string, WorldActor>([
    ['npc:lin', { actorId: 'npc:lin' as WorldActor['actorId'], name: '阿林', relation: '同事', placeRefs: ['office', 'cafe'], closeness: 75, tension: 10, trend: 'rising' }],
    ['npc:zhou', { actorId: 'npc:zhou' as WorldActor['actorId'], name: '小周', relation: '朋友', placeRefs: ['cafe', 'park'], closeness: 80, tension: 5, trend: 'steady' }],
  ])
  return {
    worldId: 'test-city',
    fidelity: 'modern-daily',
    timezone: 'Asia/Shanghai',
    season: '春',
    places,
    actors,
    milestones: [],
    trackId: 'track-main',
    hardConstraints: [],
    bodyConstraints: [
      { constraintId: 'bc-cont', description: '连续专注不超过 90 分钟', kind: 'continuous-minutes', value: 90, unit: 'min', appliesTo: ['fine-work', 'practice-drill'] },
    ],
    energyCurve: [
      { hour: 8, energy: 70 },
      { hour: 10, energy: 85 },
      { hour: 14, energy: 30 },
      { hour: 20, energy: 75 },
    ],
    sleepNeedHours: 7.5,
    sleepWindow: { earliest: '23:30', latest: '01:00' },
    peakFocusWindows: ['19:00-21:00'],
    homePlaceId: 'home',
    tiers: new Map(),
    rules: new Map(),
    missingFeeds: [],
  }
}

function buildSyntheticCharacter(chronotype: string): Record<string, unknown> {
  return {
    characterId: 'char-synth-1',
    identity: {
      occupation: { title: '全栈开发', organization: '示例团队' },
    },
    rhythm: { chronotype },
    personality: {
      bigFive: { openness: 75, conscientiousness: 60, extraversion: 75, agreeableness: 70, neuroticism: 35 },
    },
    interests: [
      { interestId: 'int-code', name: '写小工具', depth: 'serious', practice: '每天写一点代码', heat: 85 },
      { interestId: 'int-photo', name: '街拍练习', depth: 'steady', practice: '每周三次出门拍照', heat: 70 },
      { interestId: 'int-read', name: '科幻阅读', depth: 'casual', practice: '每周两次读几章', heat: 65 },
    ],
    longTermGoals: [
      { goalId: 'goal-1', goal: '完成个人工具库', progressSignal: '每周提交两个可用模块' },
    ],
  }
}

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

function durationOf(start: string, end: string): number {
  const s = minutesOf(start)
  const e = minutesOf(end)
  return e >= s ? e - s : 1440 - s + e
}

test('周五起算的轮转周按真实星期安排工作、周末休息和固定兴趣', () => {
  const result = synthesizeWeek({
    model: buildSyntheticWorld(), weekStart: '2026-12-04', seed: 42,
    character: { ...buildSyntheticCharacter('early'), interests: [
      { interestId: 'int-drawing', name: '素描', practice: '每周日练习素描' },
    ] },
  })
  assert.ok(result.ok)
  const { days, provenance } = result.value
  assert.deepEqual(days.map((day) => day.weekday), ['fri', 'sat', 'sun', 'mon', 'tue', 'wed', 'thu'])
  assert.deepEqual(days.filter((day) => day.blocks.some((block) => block.activityKind === 'work'))
    .map((day) => day.weekday), ['fri', 'mon', 'tue', 'wed', 'thu'])
  assert.deepEqual(days.filter((day) => day.blocks.some((block) => provenance[block.blockId]?.source === 'interest'))
    .map((day) => day.dateIso), ['2026-12-06'])
})

test('兴趣频率区分每周次数和固定星期', () => {
  for (const practice of ['每周三次出门拍照', '每周三个晚上练习', '每周 3 次练习']) {
    assert.deepEqual(parsePracticeFrequency(practice, 'casual'), { from: 'text', perWeek: 3 })
  }
  assert.deepEqual(parsePracticeFrequency('每周三晚上练习', 'casual'), { from: 'text', perWeek: 1, fixedWeekday: 'wed' })
})

test('schedule-synth realism: night-owl shift, weekend sleep-in, no marathon chores, effort=0 on recovery blocks', () => {
  const model = buildSyntheticWorld()
  const earlyRes = synthesizeWeek({ model, character: buildSyntheticCharacter('early'), weekStart: '2026-12-07', seed: 202612 })
  const owlRes = synthesizeWeek({ model, character: buildSyntheticCharacter('night-owl'), weekStart: '2026-12-07', seed: 202612 })
  assert.equal(earlyRes.ok, true)
  assert.equal(owlRes.ok, true)
  if (!earlyRes.ok || !owlRes.ok) return

  // 1. night-owl wakes noticeably later than early chronotype
  const earlyMonSleep = earlyRes.value.days[0]!.blocks.find((b) => b.activityKind === 'sleep')!
  const owlMonSleep = owlRes.value.days[0]!.blocks.find((b) => b.activityKind === 'sleep')!
  assert.ok(minutesOf(owlMonSleep.end) > minutesOf(earlyMonSleep.end) + 45, 'night-owl should wake much later than early')

  // 2. Weekend sleeps in later than weekday
  const monWake = minutesOf(earlyRes.value.days[0]!.blocks.find((b) => b.activityKind === 'sleep')!.end)
  const satWake = minutesOf(earlyRes.value.days[5]!.blocks.find((b) => b.activityKind === 'sleep')!.end)
  assert.ok(satWake > monWake + 20, `expected weekend wake (${satWake}) > weekday wake (${monWake}) + 20`)

  // 3. No chore stretched over 45 minutes & all sleep/meal/rest blocks have effort === 0
  const chorePattern = /收拾餐具|整理衣物|清点日用品|整理手边物件|给明天做准备/u
  for (const day of earlyRes.value.days) {
    for (const block of day.blocks) {
      if (chorePattern.test(block.title)) {
        const dur = durationOf(block.start, block.end)
        assert.ok(dur <= 45, `chore "${block.title}" on ${day.dateIso} took ${dur}m (must be <= 45m)`)
      }
      if (block.activityKind === 'sleep' || block.activityKind === 'meal' || block.activityKind === 'rest') {
        assert.equal(block.effort, 0, `${block.activityKind} block "${block.title}" should have effort=0`)
      }
    }
  }

  // 4. Consecutive workdays do not copy-paste identical meal timestamps
  const lunchTimes = new Set(
    earlyRes.value.days.slice(0, 5).map((d) => d.blocks.find((b) => b.activityKind === 'meal' && b.title.includes('午饭'))?.start),
  )
  assert.ok(lunchTimes.size >= 2, 'consecutive weekdays should have natural meal-time variation')

  // 5. Home-office / weekend NPC social works even without a dedicated workplace
  const homeOnlyPlaces = new Map(model.places)
  homeOnlyPlaces.delete('office')
  const homeOnlyModel: WorldModel = { ...model, places: homeOnlyPlaces }
  const homeRes = synthesizeWeek({ model: homeOnlyModel, character: buildSyntheticCharacter('regular'), weekStart: '2026-12-07', seed: 42 })
  assert.equal(homeRes.ok, true)
  if (homeRes.ok) {
    const socialCount = homeRes.value.days.flatMap((d) => d.blocks).filter((b) => b.activityKind === 'social').length
    assert.ok(socialCount >= 1, 'home-office persona should still get NPC social blocks')
  }
})

test('happenings realism: daily fragments are deduplicated and contextual (no 7x identical fallback)', () => {
  const model = buildSyntheticWorld()
  const synth = synthesizeWeek({ model, character: buildSyntheticCharacter('regular'), weekStart: '2026-12-07', seed: 99 })
  assert.equal(synth.ok, true)
  if (!synth.ok) return

  const day = synth.value.days[0]!
  const planned = day.blocks.map((b) => ({
    blockId: b.blockId,
    startIso: `${day.dateIso}T${b.start}:00+08:00`,
    endIso: `${day.dateIso}T${b.end}:00+08:00`,
    activityKind: b.activityKind,
    placeRef: b.placeId,
    title: b.title,
  }))
  const plan = planDay({
    dateKey: day.dateIso,
    blocks: planned,
    world: { model, character: buildSyntheticCharacter('regular'), offsetMinutes: 480 },
  })
  const frags = plan.happenings.filter((h) => h.kind === 'fragment')
  assert.ok(frags.length >= 3, `expected >= 3 fragments, got ${frags.length}`)
  const uniqueTitles = new Set(frags.map((h) => h.title))
  assert.equal(uniqueTitles.size, frags.length, `expected all daily fragment titles to be distinct, got ${JSON.stringify(frags.map((h) => h.title))}`)
})
