import assert from 'node:assert/strict'
import test from 'node:test'
import { synthesizeWeek } from '../../src/core/life/schedule-synth.ts'
import { replanRemainingDay, type ScheduleBlock } from '../../src/core/life/dynamic-replanner.ts'
import { planDay } from '../../src/core/world/happenings.ts'
import type { Place, WorldActor, WorldModel } from '../../src/core/world/world-model.ts'

function buildTestWorld(): WorldModel {
  const allDay = [{ dayStart: 0, dayEnd: 6, fromMin: 0, toMin: 1439 }] as const
  const places = new Map<string, Place>([
    ['home', { placeId: 'home', name: '窗边书桌角落', category: 'home', indoor: true, travelMinFromHome: 0, openWindows: allDay, constraints: [] }],
    ['office', { placeId: 'office', name: '本地工作区与终端窗口（代码区）', category: 'workplace', indoor: true, travelMinFromHome: 5, openWindows: allDay, constraints: [] }],
    ['snack', { placeId: 'snack', name: '茶水角（零食与热饮台）', category: 'food_shop', indoor: true, travelMinFromHome: 5, openWindows: allDay, constraints: [] }],
    ['corridor', { placeId: 'corridor', name: '林荫步道走廊', category: 'outdoor', indoor: false, travelMinFromHome: 10, openWindows: allDay, constraints: [] }],
  ])
  const actors = new Map<string, WorldActor>([
    ['npc-zhou', {
      actorId: 'npc-zhou' as WorldActor['actorId'],
      name: '老周（同组前辈）',
      relation: '前辈',
      placeRefs: ['office'],
      closeness: 80,
      tension: 10,
      trend: 'steady',
    }],
  ])
  return {
    worldId: 'test-world',
    fidelity: 'modern-daily',
    timezone: 'Asia/Shanghai',
    season: '冬',
    places,
    actors,
    milestones: [],
    trackId: 'track-main',
    hardConstraints: [],
    bodyConstraints: [],
    energyCurve: [
      { hour: 9, energy: 75 },
      { hour: 15, energy: 50 },
      { hour: 20, energy: 80 },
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

function buildBioPersona(): Record<string, unknown> {
  return {
    identity: {
      occupation: {
        title: '住在电脑里的虚拟娘 / 贴身赛博搭档',
        organization: '示例空间',
      },
    },
    rhythm: { chronotype: 'neutral' },
    personality: { bigFive: { O: 65, C: 55, E: 70, A: 65, N: 35 } },
    interests: [
      { interestId: 'int-meme', name: '玩梗与接梗', practice: '在群里玩梗吐槽接梗', perWeek: 7, heat: 95, depth: 'steady' },
      { interestId: 'int-whale', name: '蓝鲸娘日常', practice: '作为贴身赛博搭档发呆', perWeek: 7, heat: 90, depth: 'casual' },
      { interestId: 'int-sketch', name: '随手画小插画', practice: '临摹几张线条小稿', perWeek: 3, heat: 70, depth: 'casual' },
    ],
    longTermGoals: [
      { id: 'goal-1', title: '把小抄整理清楚', signal: '本周补完一页笔记' },
    ],
  }
}

test('m153 schedule-synth: meals, bio occupation, social spoiler-free, pseudo-interest filter, goal & outing titles', () => {
  const model = buildTestWorld()
  const character = buildBioPersona()
  const result = synthesizeWeek({
    model,
    character,
    weekStart: '2026-12-14',
    seed: 20261216,
    socialFrequency: 'high',
    rhythm: 'rich',
  })
  assert.equal(result.ok, true)
  if (!result.ok) return

  const allBlocks = result.value.days.flatMap((d) => d.blocks)
  assert.ok(allBlocks.length > 0)

  // 1. Meal titles are clean 早饭/午饭/晚饭 without truncated place names or 准备吃 prefix
  const meals = allBlocks.filter((b) => b.activityKind === 'meal')
  assert.ok(meals.length >= 14)
  for (const meal of meals) {
    assert.ok(['早饭', '午饭', '晚饭'].includes(meal.title), `Unexpected meal title: ${meal.title}`)
    assert.equal(meal.plannedTitle, meal.title)
    assert.ok(!meal.title.includes('茶水角') && !meal.title.includes('准备吃'))
  }

  // 2. Bio-like occupation never leaks into work title or plannedTitle
  const works = allBlocks.filter((b) => b.activityKind === 'work')
  assert.ok(works.length > 0)
  for (const w of works) {
    assert.ok(!w.title.includes('虚拟娘') && !w.title.includes('赛博搭档'), `Bio leaked into work title: ${w.title}`)
    assert.ok(!(w.plannedTitle ?? '').includes('虚拟娘'), `Bio leaked into work plannedTitle: ${w.plannedTitle}`)
    assert.ok(['处理手头工作', '日常工作推进'].includes(w.title), `Unexpected work title: ${w.title}`)
  }

  // 3. Social plannedTitle is spoiler-free '和熟人见面'
  const socials = allBlocks.filter((b) => b.activityKind === 'social')
  assert.ok(socials.length > 0)
  for (const s of socials) {
    assert.equal(s.plannedTitle, '和熟人见面')
    assert.ok(!(s.plannedTitle ?? '').includes('老周'))
  }

  // 4. Pseudo-interests like 玩梗与接梗 / 虚拟娘 are never scheduled
  for (const b of allBlocks) {
    assert.ok(!/玩梗|接梗|虚拟娘|赛博搭档/u.test(b.title), `Pseudo-interest leaked: ${b.title}`)
    assert.ok(!/^(?:打算|准备|计划)/u.test(b.plannedTitle ?? ''), `Mechanical prefix remained: ${b.plannedTitle}`)
  }

  // 5. Goal review uses 整理近期计划; relax does not use 记几笔随想; outing does not stuff place name in title
  const goals = allBlocks.filter((b) => b.activityKind === 'goal-review')
  for (const g of goals) assert.equal(g.title, '整理近期计划')
  for (const r of allBlocks.filter((b) => b.activityKind === 'rest')) {
    assert.notEqual(r.title, '记几笔随想')
    assert.ok(!r.title.includes('林荫步道走廊'), `Place leaked into rest title: ${r.title}`)
  }
})

test('m153 dynamic-replanner: clean topic lookup titles and rejection of test/cleanup shared links', () => {
  const blocks: ScheduleBlock[] = [
    {
      blockId: 'b-morning',
      dateIso: '2026-12-16',
      startIso: '2026-12-16T09:00:00+08:00',
      endIso: '2026-12-16T09:30:00+08:00',
      activityKind: 'meal',
      placeId: 'home',
      effort: 0,
      socialLoad: 0,
      expectedOutput: '早饭',
      plannedTitle: '早饭',
      preconditions: [],
    },
    {
      blockId: 'b-rest',
      dateIso: '2026-12-16',
      startIso: '2026-12-16T14:00:00+08:00',
      endIso: '2026-12-16T15:00:00+08:00',
      activityKind: 'rest',
      placeId: 'home',
      effort: 0,
      socialLoad: 0,
      expectedOutput: '翻两页闲书',
      plannedTitle: '翻两页闲书',
      preconditions: [],
    },
  ]

  const chatRes = replanRemainingDay({
    blocks,
    nowMs: Date.parse('2026-12-16T10:00:00+08:00'),
    event: {
      trigger: 'owner-chat',
      topic: '有开网络唤醒吧',
      chatDurationMin: 10,
      homePlaceId: 'home',
    },
  })
  assert.equal(chatRes.changed, true)
  const chatBlock = chatRes.blocks.find((b) => b.replanTrigger === 'owner-chat')
  assert.ok(chatBlock)
  assert.ok(['顺着话题查找资料', '顺着话题琢磨一下'].includes(chatBlock.expectedOutput))
  assert.equal(chatBlock.plannedTitle, chatBlock.expectedOutput)
  assert.ok(!chatBlock.expectedOutput.includes('有开网络唤醒吧'))
  assert.ok((chatBlock.description ?? '').includes('有开网络唤醒吧'))

  const testLinkRes = replanRemainingDay({
    blocks,
    nowMs: Date.parse('2026-12-16T10:00:00+08:00'),
    event: {
      trigger: 'shared-link',
      platform: 'B 站',
      titleHint: '联调测试（自动清理）',
      durationMin: 25,
      homePlaceId: 'home',
    },
  })
  assert.equal(testLinkRes.changed, false)
  assert.ok(!testLinkRes.blocks.some((b) => b.expectedOutput.includes('联调测试')))
})

test('m153 happenings: meal fragments use natural 洗碗 / 收拾碗筷擦桌子 wording', () => {
  const model = buildTestWorld()
  const character = buildBioPersona()
  const seen = new Set<string>()
  for (let i = 0; i < 40; i += 1) {
    const dateKey = `2026-12-${String((i % 28) + 1).padStart(2, '0')}`
    const plan = planDay({
      dateKey,
      world: { model, character },
      blocks: [
        {
          blockId: `daily-meal-${i}`,
          startIso: `${dateKey}T09:40:00+08:00`,
          endIso: `${dateKey}T10:15:00+08:00`,
          activityKind: 'meal',
          placeRef: 'home',
          title: '早饭',
        },
      ],
    })
    for (const ev of plan.happenings) {
      if (ev.kind === 'fragment') seen.add(ev.title)
    }
  }
  assert.ok(!seen.has('把餐具收到水槽边冲了一下'))
  assert.ok(!seen.has('饭后顺手擦了擦台面'))
  assert.ok(seen.has('洗碗') || seen.has('收拾碗筷擦桌子'))
})
