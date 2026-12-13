import assert from 'node:assert/strict'
import test from 'node:test'
import {
  calendarBlocksFrom,
  LifeEngine,
  realizeBlockOutcome,
  replanRemainingDay,
  runDay,
  synthesizeWeek,
  type ScheduleBlock,
} from '../../src/core/life/index.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Place, WorldActor, WorldModel } from '../../src/core/world/world-model.ts'
import { createFixturePersona } from '../host/synthetic-persona.ts'

const TZ = '+08:00'
function unwrap<T>(res: { ok: true; value: T } | { ok: false; error: unknown }, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${JSON.stringify(res.error)}`)
  return res.value
}
function loadPersona() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-replan-persona-'))
  try {
    createFixturePersona(dir)
    return {
      character: JSON.parse(readFileSync(join(dir, 'character.json'), 'utf8')),
      worldbook: JSON.parse(readFileSync(join(dir, 'worldbook.json'), 'utf8')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const DAY = '2026-11-02'

function buildSampleDayBlocks(): ScheduleBlock[] {
  return [
    {
      blockId: 'blk-sleep-am',
      dateIso: DAY,
      startIso: `${DAY}T00:00:00${TZ}`,
      endIso: `${DAY}T07:30:00${TZ}`,
      activityKind: 'sleep',
      placeId: 'home',
      effort: 0,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '睡觉',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-breakfast',
      dateIso: DAY,
      startIso: `${DAY}T08:00:00${TZ}`,
      endIso: `${DAY}T08:35:00${TZ}`,
      activityKind: 'meal',
      placeId: 'home',
      effort: 0,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '早饭',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-work-am',
      dateIso: DAY,
      startIso: `${DAY}T09:00:00${TZ}`,
      endIso: `${DAY}T11:30:00${TZ}`,
      activityKind: 'work',
      placeId: 'office',
      effort: 3,
      socialLoad: 1,
      preconditions: [],
      expectedOutput: '处理手头文档校对',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-work-pm',
      dateIso: DAY,
      startIso: `${DAY}T13:30:00${TZ}`,
      endIso: `${DAY}T15:00:00${TZ}`,
      activityKind: 'work',
      placeId: 'office',
      effort: 3,
      socialLoad: 1,
      preconditions: [],
      expectedOutput: '推进阶段工作清单',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-park-walk',
      dateIso: DAY,
      startIso: `${DAY}T15:30:00${TZ}`,
      endIso: `${DAY}T16:30:00${TZ}`,
      activityKind: 'rest',
      placeId: 'park',
      effort: 0,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '去河畔公园散步',
      description: '去河畔公园散步透透气',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-practice',
      dateIso: DAY,
      startIso: `${DAY}T17:00:00${TZ}`,
      endIso: `${DAY}T18:00:00${TZ}`,
      activityKind: 'practice',
      placeId: 'home',
      effort: 2,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '古籍修补练习',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-dinner',
      dateIso: DAY,
      startIso: `${DAY}T18:30:00${TZ}`,
      endIso: `${DAY}T19:15:00${TZ}`,
      activityKind: 'meal',
      placeId: 'home',
      effort: 0,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '晚饭',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-evening-rest',
      dateIso: DAY,
      startIso: `${DAY}T20:00:00${TZ}`,
      endIso: `${DAY}T21:00:00${TZ}`,
      activityKind: 'rest',
      placeId: 'home',
      effort: 0,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '泡杯热茶小憩',
      failMode: 'none',
      conflictIds: [],
    },
    {
      blockId: 'blk-sleep-pm',
      dateIso: DAY,
      startIso: `${DAY}T23:30:00${TZ}`,
      endIso: `${DAY}T23:59:00${TZ}`,
      activityKind: 'sleep',
      placeId: 'home',
      effort: 0,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '睡觉',
      failMode: 'none',
      conflictIds: [],
    },
  ]
}

function assertScheduleInvariants(
  before: readonly ScheduleBlock[],
  after: readonly ScheduleBlock[],
  nowMs: number,
): void {
  // 1) 严格按 startIso 有序且无未声明重叠
  for (let i = 0; i < after.length - 1; i += 1) {
    const cur = after[i]!
    const next = after[i + 1]!
    const curStart = Date.parse(cur.startIso)
    const curEnd = Date.parse(cur.endIso)
    const nextStart = Date.parse(next.startIso)
    assert.ok(curEnd > curStart, `块 ${cur.blockId} 结束时间必须晚于开始时间`)
    assert.ok(curStart <= nextStart, `块序列未按 startIso 排序：${cur.blockId} vs ${next.blockId}`)
    assert.ok(curEnd <= nextStart, `发现重叠：${cur.blockId}(${cur.endIso}) vs ${next.blockId}(${next.startIso})`)
  }

  // 2) 绝不改动任何已开始/已结束的历史块
  const historicalBefore = before.filter((b) => Date.parse(b.startIso) <= nowMs || Date.parse(b.endIso) <= nowMs)
  for (const oldBlock of historicalBefore) {
    const found = after.find((b) => b.blockId === oldBlock.blockId)
    assert.deepEqual(found, oldBlock, `历史块 ${oldBlock.blockId} 被篡改`)
  }

  // 3) 绝不侵犯任何 sleep 块
  const sleepBefore = before.filter((b) => b.activityKind === 'sleep')
  const sleepAfter = after.filter((b) => b.activityKind === 'sleep')
  assert.deepEqual(sleepAfter, sleepBefore, '睡眠块被篡改或增删')
}

function makeWorldModel(): WorldModel {
  const allDay = [{ dayStart: 0, dayEnd: 6, fromMin: 0, toMin: 1439 }] as const
  const places = new Map<string, Place>([
    ['home', { placeId: 'home', name: '青石小院', category: 'home', indoor: true, travelMinFromHome: 0, openWindows: allDay, constraints: [] }],
    ['office', { placeId: 'office', name: '博物馆修复室', category: 'workplace', indoor: true, travelMinFromHome: 12, openWindows: allDay, constraints: [] }],
    ['cafe', { placeId: 'cafe', name: '临水茶馆', category: 'food_shop', indoor: true, travelMinFromHome: 10, openWindows: allDay, constraints: [] }],
    ['park', { placeId: 'park', name: '河畔公园', category: 'outdoor', indoor: false, travelMinFromHome: 12, openWindows: allDay, constraints: [] }],
    ['bookshop', { placeId: 'bookshop', name: '旧书店', category: 'shop', indoor: true, travelMinFromHome: 15, openWindows: allDay, constraints: [] }],
  ])
  const actors = new Map<string, WorldActor>([
    ['npc:lin', { actorId: 'npc:lin' as WorldActor['actorId'], name: '阿林', relation: '同事', placeRefs: ['office', 'cafe'], closeness: 75, tension: 10, trend: 'rising' }],
  ])
  return {
    worldId: 'test-stage4',
    fidelity: 'modern-daily',
    timezone: 'Asia/Shanghai',
    season: '秋',
    places,
    actors,
    milestones: [],
    trackId: 'track-main',
    hardConstraints: [],
    bodyConstraints: [],
    energyCurve: [{ hour: 14, energy: 30 }],
    sleepNeedHours: 7.5,
    sleepWindow: { earliest: '23:30', latest: '07:30' },
    peakFocusWindows: ['09:00-11:30'],
    homePlaceId: 'home',
    tiers: new Map(),
    rules: new Map(),
    missingFeeds: [],
  }
}

function makeCharacter(): Record<string, unknown> {
  return {
    characterId: 'char-stage4',
    identity: { occupation: { title: '纸质修复师', organization: '博物馆' } },
    rhythm: { chronotype: 'regular' },
    personality: { bigFive: { openness: 82, conscientiousness: 60, extraversion: 65, agreeableness: 70, neuroticism: 40 } },
    interests: [
      { interestId: 'int-1', name: '古籍修补', depth: 'steady', practice: '每周三次练习装裱补纸', heat: 80 },
      { interestId: 'int-2', name: '老相机扫街', depth: 'steady', practice: '每周三次去外头拍照', heat: 75 },
      { interestId: 'int-3', name: '手冲咖啡', depth: 'casual', practice: '每周两次试新豆子', heat: 70 },
      { interestId: 'int-4', name: '手绘植物图鉴', depth: 'casual', practice: '每周两次画几笔水彩', heat: 65 },
      { interestId: 'int-5', name: '翻旧地方志', depth: 'casual', practice: '每周两次挑一段来看', heat: 60 },
    ],
  }
}

test('未来块保持 planned 不剧透细节，到点后推演出截然不同且零数值词的真实经历', () => {
  const model = makeWorldModel()
  const character = makeCharacter()
  const synth = synthesizeWeek({
    model,
    character,
    weekStart: DAY,
    seed: 202612,
    skeletonOnly: true,
  })
  assert.equal(synth.ok, true)
  if (!synth.ok) return

  const firstDay = synth.value.days[0]!
  for (const blk of firstDay.blocks) {
    assert.ok(blk.plannedTitle && /^(?:打算|准备)/u.test(blk.plannedTitle), `plannedTitle 应为自然打算: ${blk.plannedTitle}`)
    assert.equal((blk.description ?? '').includes('中途被打断'), false)
    assert.equal((blk.description ?? '').includes('只推进了一部分'), false)
  }

  const persona = loadPersona()
  const rawSchedule = {
    schemaVersion: '1.0.0',
    kind: 'week-schedule',
    worldId: 'world-test',
    characterId: 'char-test',
    weekStart: DAY,
    weekLabel: 'stage4-skeleton',
    days: [
      {
        date: DAY,
        weekday: 'mon',
        dayType: 'workday',
        energyBudget: 75,
        blocks: [
          {
            blockId: 'blk-morning',
            start: '09:00',
            end: '10:30',
            activityKind: 'fine-work',
            placeRef: 'work-room',
            effort: 2,
            socialLoad: 0,
            preconditions: [],
            expectedOutput: '打算整理修复台的工具箱',
            failMode: 'none',
          },
          {
            blockId: 'blk-afternoon',
            start: '15:00',
            end: '16:30',
            activityKind: 'rest',
            placeRef: 'home',
            effort: 0,
            socialLoad: 0,
            preconditions: [],
            expectedOutput: '准备去附近逛逛',
            failMode: 'none',
          },
        ],
      },
    ],
  }
  const engine = unwrap(
    LifeEngine.create({
      botIdentityId: 'bot-stage4',
      character: persona.character,
      worldbook: persona.worldbook,
      weekSchedule: rawSchedule,
      nowIso: `${DAY}T08:00:00${TZ}`,
      timezoneOffset: TZ,
    }),
    'LifeEngine.create',
  )

  // 早晨 08:00 视角：所有块都是 planned，绝不剧透 actualSummary
  const morningView = calendarBlocksFrom(engine, DAY)
  for (const b of morningView.blocks) {
    assert.equal(b.status, 'upcoming')
    assert.equal(b.phase, 'planned')
    assert.equal(b.actualSummary, undefined)
  }

  // 推进到 12:00：上午块结算生成 actualSummary，下午块依然保持 planned
  runDay(engine, DAY, { untilIso: `${DAY}T12:00:00${TZ}`, weather: '小雨', recentOwnerTopic: '老式铜活页' })
  const noonView = calendarBlocksFrom(engine, DAY)
  const am = noonView.blocks.find((b) => b.blockId === 'blk-morning')!
  const pm = noonView.blocks.find((b) => b.blockId === 'blk-afternoon')!
  assert.equal(am.phase, 'completed')
  assert.ok(typeof am.actualSummary === 'string' && am.actualSummary.length >= 12)
  assert.equal(/\d/.test(am.actualSummary), false, `实际经历不应包含数字指标: ${am.actualSummary}`)
  assert.equal(pm.phase, 'planned')
  assert.equal(pm.actualSummary, undefined)

  // 直接对比高精力晴天 / 低精力雨天 / 聊到话题 / 外链四种上下文的实时推演差异
  const probeBlock = {
    blockId: 'blk-probe',
    activityKind: 'practice',
    expectedOutput: '打算修补一页泛黄的线装纸',
    plannedTitle: '打算修补一页泛黄的线装纸',
    placeId: 'home',
    effort: 2,
  }
  const highSunny = realizeBlockOutcome({
    block: probeBlock,
    energy: 88,
    sleepDebtMin: 0,
    mood: 0.9,
    stress: 12,
    weather: '晴朗微风',
    placeName: '青石小院',
    random: () => 0.1,
  })
  const lowRainy = realizeBlockOutcome({
    block: probeBlock,
    energy: 24,
    sleepDebtMin: 240,
    mood: -0.2,
    stress: 45,
    weather: '窗外下着阴雨',
    placeName: '青石小院',
    random: () => 0.1,
  })
  const withChat = realizeBlockOutcome({
    block: probeBlock,
    energy: 65,
    sleepDebtMin: 20,
    mood: 0.3,
    stress: 20,
    recentOwnerTopic: '江南老茶馆的点心',
    placeName: '青石小院',
    random: () => 0.4,
  })
  const withLink = realizeBlockOutcome({
    block: { ...probeBlock, activityKind: 'watch-shared-link', expectedOutput: '前往 B站 看看 古法造纸纪录片' },
    energy: 78,
    sleepDebtMin: 10,
    mood: 0.7,
    stress: 15,
    pendingSharedLinkTitle: '古法造纸纪录片',
    random: () => 0.2,
  })

  const texts = [highSunny.summary, lowRainy.summary, withChat.summary, withLink.summary]
  assert.equal(new Set(texts).size, 4, '不同实时状态下推演的经历应截然不同')
  assert.ok(lowRainy.summary.includes('雨'), `雨天应体现在细节里: ${lowRainy.summary}`)
  assert.ok(withChat.summary.includes('江南老茶馆的点心'), `聊天话题应融入经历: ${withChat.summary}`)
  assert.ok(withLink.summary.includes('古法造纸纪录片'), `外链标题应融入经历: ${withLink.summary}`)
  for (const text of texts) {
    assert.equal(/\d/.test(text), false, `严禁输出任何数值词: ${text}`)
    assert.equal(/(?:energy|stress|sleepDebt|mood|effort|blockId|账本|热度|体力值|压力值)/i.test(text), false, `严禁输出系统术语: ${text}`)
  }
})

test('4 类突发重排（owner-chat / shared-link / disruption / whim）守住红线并正确标注中文原因', () => {
  const base = buildSampleDayBlocks()
  const nowMs = Date.parse(`${DAY}T14:15:00${TZ}`)

  // 1) owner-chat：聊到新话题
  const chatRes = replanRemainingDay({
    blocks: base,
    nowMs,
    event: { trigger: 'owner-chat', topic: '古琴减字谱', chatDurationMin: 25, homePlaceId: 'home' },
  })
  assert.equal(chatRes.changed, true)
  assert.equal(chatRes.replanTrigger, 'owner-chat')
  assert.match(chatRes.replanReason, /[\u4e00-\u9fa5]/u)
  assert.ok(chatRes.blocks.some((b) => b.expectedOutput.includes('古琴减字谱') && b.replanTrigger === 'owner-chat'))
  assertScheduleInvariants(base, chatRes.blocks, nowMs)

  // 2) shared-link：排入 watch-shared-link 并保留 queueId
  const linkRes = replanRemainingDay({
    blocks: base,
    nowMs,
    event: {
      trigger: 'shared-link',
      platform: 'B站',
      titleHint: '手工修复老挂钟',
      queueId: 'queue-link-99',
      durationMin: 25,
      homePlaceId: 'home',
    },
  })
  assert.equal(linkRes.changed, true)
  assert.equal(linkRes.replanTrigger, 'shared-link')
  assert.match(linkRes.replanReason, /[\u4e00-\u9fa5]/u)
  const linkBlock = linkRes.blocks.find((b) => b.activityKind === 'watch-shared-link')
  assert.ok(linkBlock, '应排入 watch-shared-link 块')
  assert.equal(linkBlock.expectedOutput, '前往 B站 看看 手工修复老挂钟')
  assert.equal(linkBlock.queueId, 'queue-link-99')
  assertScheduleInvariants(base, linkRes.blocks, nowMs)

  // 3a) disruption - 下雨把户外公园散步替换为室内活动
  const rainRes = replanRemainingDay({
    blocks: base,
    nowMs,
    event: {
      trigger: 'disruption',
      disruptionKind: 'rain',
      indoorPlaceId: 'cafe',
      indoorPlaceName: '临水茶馆',
      homePlaceId: 'home',
    },
    random: () => 0.1,
  })
  assert.equal(rainRes.changed, true)
  assert.equal(rainRes.replanTrigger, 'disruption')
  assert.match(rainRes.replanReason, /雨/u)
  const replacedPark = rainRes.blocks.find((b) => b.blockId === 'blk-park-walk')!
  assert.equal(replacedPark.placeId, 'cafe')
  assert.equal(replacedPark.replanTrigger, 'disruption')
  assertScheduleInvariants(base, rainRes.blocks, nowMs)

  // 3b) disruption - 精力骤降插入 25~40 分钟小睡
  const napRes = replanRemainingDay({
    blocks: base,
    nowMs,
    event: {
      trigger: 'disruption',
      disruptionKind: 'low-energy',
      energy: 22,
      homePlaceId: 'home',
    },
  })
  assert.equal(napRes.changed, true)
  const napBlock = napRes.blocks.find((b) => b.expectedOutput.includes('小睡'))
  assert.ok(napBlock, '应插入小睡块')
  const napMin = Math.round((Date.parse(napBlock.endIso) - Date.parse(napBlock.startIso)) / 60_000)
  assert.ok(napMin >= 25 && napMin <= 40, `小睡时长应在 25~40 分钟内，实际 ${napMin}`)
  assertScheduleInvariants(base, napRes.blocks, nowMs)

  // 3c) disruption - 器材卡壳/突发琐事推迟原计划
  const stuckRes = replanRemainingDay({
    blocks: base,
    nowMs,
    event: {
      trigger: 'disruption',
      disruptionKind: 'equipment-stuck',
      reason: '镊子卡住需要调一下松紧',
      homePlaceId: 'home',
    },
  })
  assert.equal(stuckRes.changed, true)
  assert.equal(stuckRes.replanTrigger, 'disruption')
  assertScheduleInvariants(base, stuckRes.blocks, nowMs)

  // 4) whim - 突发奇想 + 每日冷却上限防乱改
  const whimRes = replanRemainingDay({
    blocks: base,
    nowMs,
    recentReplansToday: 0,
    event: {
      trigger: 'whim',
      interests: [{ name: '手冲咖啡', placeId: 'home' }],
      homePlaceId: 'home',
    },
    random: () => 0.1,
  })
  assert.equal(whimRes.changed, true)
  assert.equal(whimRes.replanTrigger, 'whim')
  assert.match(whimRes.replanReason, /[\u4e00-\u9fa5]/u)
  assertScheduleInvariants(base, whimRes.blocks, nowMs)

  const cooledRes = replanRemainingDay({
    blocks: base,
    nowMs,
    recentReplansToday: 2,
    maxWhimsPerDay: 2,
    event: { trigger: 'whim', homePlaceId: 'home' },
  })
  assert.equal(cooledRes.changed, false)
  assert.deepEqual(cooledRes.blocks, base)
})

test('连续 5 天带 recentActivityTitles 合成日程显著去重且带时间微抖动', () => {
  const model = makeWorldModel()
  const character = makeCharacter()

  const recentTitles: string[] = []
  const dailyFlexLists: string[][] = []
  const practiceStarts = new Set<string>()

  for (let dayIdx = 0; dayIdx < 5; dayIdx += 1) {
    const dayDate = `2026-11-0${2 + dayIdx}`
    const synth = synthesizeWeek({
      model,
      character,
      weekStart: dayDate,
      seed: 1000 + dayIdx,
      recentActivityTitles: [...recentTitles],
      dynamicEntropy: 5000 + dayIdx * 7919,
      skeletonOnly: true,
    })
    assert.equal(synth.ok, true)
    if (!synth.ok) continue

    const day = synth.value.days[0]!
    const flexTitles = day.blocks
      .filter((b) => b.activityKind !== 'sleep' && b.activityKind !== 'meal' && b.activityKind !== 'work' && b.activityKind !== 'class')
      .map((b) => b.title)
    dailyFlexLists.push(flexTitles)

    for (const b of day.blocks) {
      if (b.activityKind === 'practice') practiceStarts.add(b.start)
    }

    // 累积最近 2~3 天的弹性/兴趣活动标题喂给下一天
    recentTitles.unshift(...flexTitles)
    if (recentTitles.length > 12) recentTitles.length = 12
  }

  const allFlexTitles = dailyFlexLists.flat()
  const distinctFlex = new Set(allFlexTitles)
  assert.ok(distinctFlex.size >= 4, `连续 5 天弹性/兴趣活动应显著去重，当前仅 ${distinctFlex.size} 种：${[...distinctFlex].join(', ')}`)
  assert.ok(practiceStarts.size >= 2, `微抖动应使多天同类块起始时间自然错开，实际仅 ${[...practiceStarts].join(', ')}`)
})
