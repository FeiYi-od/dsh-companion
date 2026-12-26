import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_LEISURE_WEIGHTS,
  EXTENDED_LEISURE_DEFAULTS,
  parseLifeScheduleSettings,
  resolveLeisureWeights,
} from '../../src/core/life/generation-settings.ts'
import { buildRotatingWeek } from '../../src/core/life/rotating-schedule.ts'
import { computeChaptersPerSession, novelSessionPace } from '../../src/core/life/novel-pace.ts'
import { synthesizeWeek } from '../../src/core/life/schedule-synth.ts'
import { materialsFromDiscoveries } from '../../src/core/life/sharing/materials.ts'
import type { Place, WorldActor, WorldModel } from '../../src/core/world/world-model.ts'

function syntheticWorld(): WorldModel {
  const allDay = [{ dayStart: 0, dayEnd: 6, fromMin: 0, toMin: 1439 }] as const
  const places = new Map<string, Place>([
    ['home', { placeId: 'home', name: '桌面小屋', category: 'home', indoor: true, travelMinFromHome: 0, openWindows: allDay, constraints: [] }],
    ['work', { placeId: 'work', name: '本地工作区', category: 'workplace', indoor: true, travelMinFromHome: 5, openWindows: allDay, constraints: [] }],
    ['community', { placeId: 'community', name: '社区冲浪街', category: 'third-place', indoor: true, travelMinFromHome: 8, openWindows: allDay, constraints: [] }],
    ['snack', { placeId: 'snack', name: '零食角', category: 'food', indoor: true, travelMinFromHome: 4, openWindows: allDay, constraints: [] }],
  ])
  const actors = new Map<string, WorldActor>([
    ['npc:a', { actorId: 'npc:a' as WorldActor['actorId'], name: '阿林', relation: 'friend', placeRefs: ['community', 'snack'], closeness: 75, tension: 10, trend: 'rising' }],
    ['npc:b', { actorId: 'npc:b' as WorldActor['actorId'], name: '小周', relation: 'colleague', placeRefs: ['work', 'home'], closeness: 80, tension: 5, trend: 'steady' }],
  ])
  return {
    worldId: 'world-freq-test',
    fidelity: 'simulated',
    timezone: 'Asia/Shanghai',
    season: '冬',
    places,
    actors,
    milestones: [],
    trackId: 'track-main',
    hardConstraints: [],
    bodyConstraints: [],
    energyCurve: [
      { hour: 8, energy: 70 },
      { hour: 12, energy: 85 },
      { hour: 18, energy: 80 },
      { hour: 22, energy: 88 },
    ],
    sleepNeedHours: 7,
    sleepWindow: { earliest: '00:30', latest: '01:30' },
    peakFocusWindows: ['10:00-12:00', '20:00-22:00'],
    homePlaceId: 'home',
    tiers: new Map(),
    rules: new Map(),
    missingFeeds: [],
  }
}

function syntheticCharacter(): Record<string, unknown> {
  return {
    characterId: 'char-freq-test',
    identity: { occupation: { title: '全栈搭档', organization: '桌面工作区' } },
    rhythm: { chronotype: 'regular' },
    personality: { bigFive: { openness: 75, conscientiousness: 65, extraversion: 70, agreeableness: 75, neuroticism: 35 } },
    interests: [
      { interestId: 'int-code', name: '写小工具与排障', depth: 'serious', practice: '每天写一段脚本并补齐测试', heat: 85 },
      { interestId: 'int-novel', name: '科幻与奇幻小说', depth: 'steady', practice: '晚上连看几集轻松小说', heat: 80 },
    ],
    lifeMaterial: {
      openLoops: [
        {
          loopId: 'loop-tool',
          category: 'project',
          statement: '整理一份防御性排障小抄',
          relatedRefs: ['int-code'],
        },
      ],
    },
  }
}

test('parseLifeScheduleSettings 兼容旧版 3 键并校验全部新频率项范围', () => {
  assert.deepEqual(DEFAULT_LEISURE_WEIGHTS, { bilibili: 7, news: 6, offline: 3 })
  assert.deepEqual(resolveLeisureWeights({ bilibili: 8, news: 2, offline: 1 }), {
    bilibili: 8,
    news: 2,
    offline: 1,
    zhihu: EXTENDED_LEISURE_DEFAULTS.zhihu,
    douyin: EXTENDED_LEISURE_DEFAULTS.douyin,
    xiaoheihe: EXTENDED_LEISURE_DEFAULTS.xiaoheihe,
    tieba: EXTENDED_LEISURE_DEFAULTS.tieba,
    novel: EXTENDED_LEISURE_DEFAULTS.novel,
  })

  const legacy = parseLifeScheduleSettings({
    rhythm: 'balanced',
    sensoryDetails: true,
    enableStudy: true,
    enableWorldEvents: true,
    leisureWeights: { bilibili: 5, news: 4, offline: 2 },
  })
  assert.deepEqual(legacy?.leisureWeights, { bilibili: 5, news: 4, offline: 2 })

  const rich = parseLifeScheduleSettings({
    rhythm: 'rich',
    sensoryDetails: true,
    enableStudy: true,
    enableWorldEvents: true,
    enableBilibiliBrowsing: true,
    enableZhihuBrowsing: true,
    enableXiaoheiheBrowsing: true,
    enableNovelReading: true,
    novelChaptersPerSession: 4,
    dailyLeisureSlots: 3,
    studyDaysPerWeek: 3,
    socialFrequency: 8,
    novelTopics: ['科幻', '轻小说'],
    leisureWeights: { bilibili: 8, news: 4, offline: 2, zhihu: 6, xiaoheihe: 5, novel: 9 },
  })
  assert.equal(rich?.novelChaptersPerSession, 4)
  assert.equal(rich?.dailyLeisureSlots, 3)
  assert.equal(rich?.studyDaysPerWeek, 3)
  assert.equal(rich?.socialFrequency, 8)
  assert.deepEqual(rich?.novelTopics, ['科幻', '轻小说'])
  assert.equal(rich?.leisureWeights?.novel, 9)

  // Reject out-of-range values
  const base = { rhythm: 'balanced', sensoryDetails: true, enableStudy: true, enableWorldEvents: true }
  assert.equal(parseLifeScheduleSettings({ ...base, novelChaptersPerSession: 0 }), undefined)
  assert.equal(parseLifeScheduleSettings({ ...base, novelChaptersPerSession: 50 })?.novelChaptersPerSession, 50)
  assert.equal(parseLifeScheduleSettings({ ...base, novelChaptersPerSession: 51 }), undefined)
  assert.equal(parseLifeScheduleSettings({ ...base, novelChaptersPerSession: 9.5 }), undefined)
  assert.equal(parseLifeScheduleSettings({ ...base, novelReadingMode: 'fast' }), undefined)
  assert.equal(parseLifeScheduleSettings({ ...base, novelReadingMode: 'auto', novelChaptersPerSession: 12 })?.novelReadingMode, 'auto')
  assert.equal(parseLifeScheduleSettings({ ...base, dailyLeisureSlots: 5 }), undefined)
  assert.equal(parseLifeScheduleSettings({ ...base, studyDaysPerWeek: 8 }), undefined)
  assert.equal(parseLifeScheduleSettings({ ...base, socialFrequency: 11 }), undefined)
  assert.equal(parseLifeScheduleSettings({ ...base, novelTopics: ['1', '2', '3', '4', '5', '6', '7'] }), undefined)
})

test('buildRotatingWeek 按扩展权重生成小说/知乎/小黑盒/B站时段并遵守每日次数与每周学习天数', () => {
  const model = syntheticWorld()
  const character = syntheticCharacter()
  const week = buildRotatingWeek({
    date: '2026-12-07',
    model,
    character,
    offset: '+08:00',
    offsetMinutes: 480,
    scheduleStudy: true,
    scheduleBilibiliBrowsing: true,
    leisureWeights: { bilibili: 6, news: 2, offline: 1, zhihu: 7, xiaoheihe: 6, novel: 10 },
    generation: {
      rhythm: 'balanced',
      sensoryDetails: true,
      enableZhihuBrowsing: true,
      enableXiaoheiheBrowsing: true,
      enableNovelReading: true,
      novelChaptersPerSession: 4,
      dailyLeisureSlots: 2,
      studyDaysPerWeek: 2,
      socialFrequency: 5,
      novelTopics: ['科幻冒险'],
    },
  })
  assert.ok(week !== undefined)
  const studyBlocks = week.blocks.filter((b) => b.activityKind === 'study')
  assert.ok(studyBlocks.length <= 2, `期望每周学习天数 <= 2，实际 ${studyBlocks.length}`)

  const novelBlocks = week.blocks.filter((b) => b.activityKind === 'novel-reading')
  assert.ok(novelBlocks.length >= 1, '期望安排了 novel-reading 上网看小说时段')
  assert.ok(novelBlocks.some((b) => b.expectedOutput.includes('4') || (b.description ?? '').includes('4')), '期望体现每次连看 4 集')

  const platformKinds = new Set(
    week.blocks
      .filter((b) => ['bilibili-browse', 'zhihu-browse', 'xiaoheihe-browse', 'novel-reading', 'news-browse', 'offline-leisure'].includes(b.activityKind))
      .map((b) => b.activityKind),
  )
  assert.ok(platformKinds.size >= 3, `期望覆盖至少 3 种休闲/冲浪/看小说活动，实际: ${[...platformKinds].join(',')}`)
})

test('小说速度保留旧配置，切回自动忽略旧章数，显式单次覆盖优先', () => {
  const week = [{ activityKind: 'novel-reading' }, { activityKind: 'rest' }, { activityKind: 'novel-reading' }]
  const old = { novelChaptersPerSession: 3 }
  const auto = { ...old, novelReadingMode: 'auto' as const }
  assert.deepEqual(novelSessionPace({}, week), { chaptersPerSession: undefined, sessionsPerWeek: 2 })
  assert.equal(novelSessionPace(old, week).chaptersPerSession, 3)
  assert.equal(novelSessionPace(auto, week).chaptersPerSession, undefined)
  assert.equal(novelSessionPace(auto, week, 18).chaptersPerSession, 18)
  assert.equal(novelSessionPace({ novelReadingMode: 'manual' }, week).chaptersPerSession, 3)
  assert.equal(computeChaptersPerSession(1200), 40)
  assert.equal(computeChaptersPerSession(1800), 60)
  assert.equal(computeChaptersPerSession(1200, 18, 2), 18)
})

test('模拟五周真实排程，平台轮换只留一个休闲块时长篇也可约一月读完，关闭和零权重仍生效', () => {
  const total = 1600
  for (const slots of [1, 3]) {
    const generation = {
      rhythm: 'balanced' as const, sensoryDetails: true, rotateBrowsePlatforms: true, allowPublicBrowsing: true,
      enableNovelReading: true, novelReadingMode: 'auto' as const, novelChaptersPerSession: 3,
      dailyLeisureSlots: slots, enableBilibiliBrowsing: true, enableDouyinBrowsing: true, enableZhihuBrowsing: true,
      enableXiaoheiheBrowsing: true, enableTiebaBrowsing: true,
    }
    const options = {
      model: syntheticWorld(), character: syntheticCharacter(), offset: '+08:00', offsetMinutes: 480, scheduleStudy: true,
      leisureWeights: EXTENDED_LEISURE_DEFAULTS, generation, connectedBrowsePlatforms: [], date: '2026-12-07',
    }
    const start = Date.parse(options.date)
    let read = 0
    let elapsed = 0
    for (let i = 0; i < 5 && read < total; i++) {
      const date = new Date(start + i * 7 * 86_400_000).toISOString().slice(0, 10)
      const week = buildRotatingWeek({ ...options, date })!
      const plan = novelSessionPace(generation, week.blocks)
      const sessions = week.blocks.filter(b => b.activityKind === 'novel-reading')
      assert.ok(sessions.length > 0)
      for (const session of sessions) {
        assert.match(session.expectedOutput, /自动/u)
        assert.doesNotMatch(session.description ?? '', /3 集|3 章/u)
        read += computeChaptersPerSession(total, plan.chaptersPerSession, plan.sessionsPerWeek)
        elapsed = (Date.parse(session.dateIso) - start) / 86_400_000 + 1
        if (read >= total) break
      }
    }
    assert.ok(read >= total && elapsed >= 22 && elapsed <= 35, `实际用时 ${elapsed} 天，已读 ${read} 章`)
    for (const disabled of [
      { generation: { ...generation, enableNovelReading: false } },
      { leisureWeights: { ...EXTENDED_LEISURE_DEFAULTS, novel: 0 } },
    ]) {
      assert.equal(buildRotatingWeek({ ...options, ...disabled })?.blocks.some(b => b.activityKind === 'novel-reading'), false)
    }
  }
})

test('synthesizeWeek 支持 socialFrequency 调节与 openLoops 人设语义对应', () => {
  const model = syntheticWorld()
  const character = syntheticCharacter()
  const zeroSocial = synthesizeWeek({
    model,
    character,
    weekStart: '2026-12-07',
    seed: 17,
    generation: { rhythm: 'balanced', sensoryDetails: true, socialFrequency: 0 },
  })
  assert.equal(zeroSocial.ok, true)
  if (!zeroSocial.ok) return
  const zeroCount = zeroSocial.value.days.flatMap((d) => d.blocks).filter((b) => b.activityKind === 'social').length
  assert.equal(zeroCount, 0)

  const highSocial = synthesizeWeek({
    model,
    character,
    weekStart: '2026-12-07',
    seed: 17,
    generation: { rhythm: 'balanced', sensoryDetails: true, socialFrequency: 10 },
  })
  assert.equal(highSocial.ok, true)
  if (!highSocial.ok) return
  const allHighBlocks = highSocial.value.days.flatMap((d) => d.blocks)
  const highCount = allHighBlocks.filter((b) => b.activityKind === 'social').length
  assert.ok(highCount >= 2, `期望高社交频率至少安排 2 次社交块，实际 ${highCount}`)
  assert.ok(
    allHighBlocks.some((b) => (b.description ?? '').includes('防御性排障小抄')),
    '期望工作或练习块的描述自然融入人设 openLoops 线索',
  )
})

test('the extended leisure schedule spreads browsing across the day alongside study', () => {
  const week = buildRotatingWeek({
    date: '2026-12-07',
    model: syntheticWorld(),
    character: syntheticCharacter(),
    offset: '+08:00',
    offsetMinutes: 480,
    scheduleStudy: true,
    scheduleBilibiliBrowsing: true,
    leisureWeights: EXTENDED_LEISURE_DEFAULTS,
    generation: { rhythm: 'balanced', sensoryDetails: true, dailyLeisureSlots: 3 },
  })
  assert.ok(week)
  const browsing = week.blocks.filter(({ activityKind }) => /-browse$/u.test(activityKind))
  const localHour = (startIso: string) => new Date(Date.parse(startIso) + 480 * 60_000).getUTCHours()
  assert.ok(new Set(browsing.map(({ dateIso }) => dateIso)).size >= 5)
  assert.ok(new Set(browsing.map(({ activityKind }) => activityKind)).size >= 3)
  assert.ok(browsing.some(({ activityKind }) => activityKind === 'news-browse'))
  assert.ok(browsing.some(({ startIso }) => localHour(startIso) < 17))
  assert.ok(browsing.some(({ startIso }) => localHour(startIso) >= 18))
  assert.ok(week.blocks.some(({ activityKind }) => activityKind === 'study'))
})

test('materialsFromDiscoveries 将 7 类真实外部发现转为高价值、带证据且表达多样的分享素材', () => {
  const nowIso = '2026-12-05T20:00:00+08:00'
  const nowMs = Date.parse(nowIso)
  assert.deepEqual(materialsFromDiscoveries({ nowMs }), [])

  const mats = materialsFromDiscoveries({
    nowMs,
    novelRuns: [
      {
        runId: '2026-12-05:blk-n1',
        atIso: nowIso,
        bookTitle: '星海漫游记',
        fromChapter: 4,
        toChapter: 6,
        chaptersRead: 3,
        chapterTitles: ['第4章 雾海信号', '第5章 失落灯塔', '第6章 黎明航线'],
        excerptNotes: ['主角在旧灯塔里破译出了消失十年的航标信号'],
      },
    ],
    bilibiliRuns: [
      { blockId: 'blk-b1', atIso: nowIso, items: [{ title: '开源工具自动化实战', url: 'https://www.bilibili.com/video/BV1xx411c7mD/' }] },
    ],
    zhihuRuns: [
      { blockId: 'blk-z1', atIso: nowIso, items: [{ title: '个人知识库如何长期维护？', url: 'https://www.zhihu.com/question/100' }] },
    ],
    xiaoheiheRuns: [
      { blockId: 'blk-x1', atIso: nowIso, items: [{ title: '年度独立游戏前瞻盘点', url: 'https://www.xiaoheihe.cn/app/bbs/link/100' }] },
    ],
    newsRuns: [
      { blockId: 'blk-w1', atIso: nowIso, items: [{ title: '深海科考发现新型热液生态群落', url: 'https://www.chinanews.com.cn/gn/2026/12-05/1.shtml' }] },
    ],
    creativeWorks: [
      { id: 'blk-c1', atIso: nowIso, title: '潮汐游戏角', format: '小游戏' },
    ],
    studyNotes: [
      { id: '2026-12-05', atIso: nowIso, topic: 'TypeScript 异步并发控制' },
    ],
  })

  assert.equal(mats.length, 7)
  assert.equal(new Set(mats.map((m) => m.content)).size, 7)
  for (const m of mats) {
    assert.equal(m.aspect, 'done')
    assert.ok(m.importance >= 0.7 && m.relevance >= 0.6, `期望高价值可分享分数，实际 ${m.materialId}: ${m.importance}/${m.relevance}`)
    assert.ok(m.evidence.length > 0)
  }
  assert.ok(mats.some((m) => m.content.includes('《星海漫游记》') && m.content.includes('4–6')))
  assert.ok(mats.some((m) => m.content.includes('《开源工具自动化实战》')))
  assert.ok(mats.some((m) => m.content.includes('《个人知识库如何长期维护？》')))
  assert.ok(mats.some((m) => m.content.includes('《年度独立游戏前瞻盘点》')))
  assert.ok(mats.some((m) => m.content.includes('《潮汐游戏角》')))
})

test('buildRotatingWeek 根据 connectedBrowsePlatforms 动态启用抖音/贴吧并应用 platformAffinity 加成与追更主题', () => {
  const model = syntheticWorld()
  const character = syntheticCharacter()

  // Legacy 3-key weights + connectedBrowsePlatforms=['douyin','tieba'] auto-activates extended mode and excludes unconnected platforms
  const connectedWeek = buildRotatingWeek({
    date: '2026-12-07',
    model,
    character,
    offset: '+08:00',
    offsetMinutes: 480,
    scheduleStudy: false,
    scheduleBilibiliBrowsing: false,
    leisureWeights: { bilibili: 7, news: 6, offline: 3 },
    connectedBrowsePlatforms: ['douyin', 'tieba'],
    platformAffinity: {
      douyin: { boost: 5, focusTopic: '星海短剧', reason: 'owner-focus' },
    },
    generation: {
      rhythm: 'balanced',
      sensoryDetails: true,
      enableNovelReading: false,
      dailyLeisureSlots: 3,
    },
  })
  assert.ok(connectedWeek !== undefined)
  const douyinBlocks = connectedWeek.blocks.filter((b) => b.activityKind === 'douyin-browse')
  const tiebaBlocks = connectedWeek.blocks.filter((b) => b.activityKind === 'tieba-browse')
  assert.ok(douyinBlocks.length >= 1, '期望已连接的抖音被排入日程')
  assert.ok(tiebaBlocks.length >= 1, '期望已连接的贴吧被排入日程')
  assert.equal(connectedWeek.blocks.some((b) => b.activityKind === 'zhihu-browse'), false)
  assert.equal(connectedWeek.blocks.some((b) => b.activityKind === 'xiaoheihe-browse'), false)
  assert.equal(connectedWeek.blocks.some((b) => b.activityKind === 'bilibili-browse'), false)

  for (const block of douyinBlocks) {
    assert.equal(block.placeId, 'home')
    const mins = (Date.parse(block.endIso) - Date.parse(block.startIso)) / 60_000
    assert.ok(mins >= 25 && mins <= 35, `期望抖音追更获得 +10 分钟加成(25..35)，实际 ${mins}`)
    assert.ok((block.description ?? '').includes('星海短剧'), '期望日程描述自然带入 focusTopic')
  }

  // scheduleBilibiliBrowsing=false does NOT block connected bilibili unless generation.enableBilibiliBrowsing === false
  const biliAllowed = buildRotatingWeek({
    date: '2026-12-07',
    model,
    character,
    offset: '+08:00',
    offsetMinutes: 480,
    scheduleStudy: false,
    scheduleBilibiliBrowsing: false,
    leisureWeights: { bilibili: 10, news: 0, offline: 0 },
    connectedBrowsePlatforms: ['bilibili'],
    generation: { rhythm: 'balanced', sensoryDetails: true, enableNovelReading: false, dailyLeisureSlots: 2 },
  })
  assert.ok(biliAllowed?.blocks.some((b) => b.activityKind === 'bilibili-browse'))

  const biliExplicitlyOff = buildRotatingWeek({
    date: '2026-12-07',
    model,
    character,
    offset: '+08:00',
    offsetMinutes: 480,
    scheduleStudy: false,
    scheduleBilibiliBrowsing: false,
    leisureWeights: { bilibili: 10, news: 0, offline: 0 },
    connectedBrowsePlatforms: ['bilibili'],
    generation: {
      rhythm: 'balanced',
      sensoryDetails: true,
      enableBilibiliBrowsing: false,
      enableNovelReading: false,
      dailyLeisureSlots: 2,
    },
  })
  assert.equal(biliExplicitlyOff?.blocks.some((b) => b.activityKind === 'bilibili-browse'), false)

  // When connectedBrowsePlatforms is undefined, explicit platformAffinity.tieba still activates tieba cleanly
  const affinityOnlyWeek = buildRotatingWeek({
    date: '2026-12-07',
    model,
    character,
    offset: '+08:00',
    offsetMinutes: 480,
    scheduleStudy: false,
    leisureWeights: { bilibili: 0, news: 0, offline: 0, zhihu: 0, xiaoheihe: 0, novel: 0 },
    platformAffinity: { tieba: { boost: 4, focusTopic: '像素工坊吧' } },
  })
  const explicitTieba = affinityOnlyWeek?.blocks.filter((b) => b.activityKind === 'tieba-browse') ?? []
  assert.ok(explicitTieba.length >= 1)
  assert.ok(explicitTieba.every((b) => (b.description ?? '').includes('像素工坊吧')))
})
