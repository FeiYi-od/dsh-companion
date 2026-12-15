import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import type { BrowsePlatformKey } from '../../src/core/life/generation-settings.ts'
import { PANEL_ROUTES } from '../../src/host/dsh/client-routes.ts'
import { createPlatformInterestFocusStore } from '../../src/host/dsh/platform-interest-focus.ts'
import { composeCompanion } from '../../src/index.ts'

function createPanelHost() {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  type Handle = (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let handler: Handle | undefined
  ctx.provide('webServer', {
    register(route: { handler: Handle }) {
      handler = route.handler
      return () => { handler = undefined }
    },
  })
  ctx.provide('connection', { requestRejection: () => undefined })

  async function request<T>(path: string, body?: unknown): Promise<{ status: number; body: { data?: T; error?: { code: string; message: string } } }> {
    assert.ok(handler)
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      url: path,
      method: body === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', cookie: 'dsh_panel_csrf=csrf-m136', 'x-dsh-csrf': 'csrf-m136' },
    })
    let raw = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(payload: string) { raw = payload },
    }
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    return { status: res.statusCode, body: JSON.parse(raw) as { data?: T; error?: { code: string; message: string } } }
  }

  return { ctx, request }
}

function createSyntheticPersona(personaDir: string) {
  mkdirSync(personaDir, { recursive: true })
  const character = {
    schemaVersion: '1.0.0',
    kind: 'character-card',
    characterId: 'char-m136-synth',
    worldId: 'world-m136-synth',
    name: '苏知',
    identity: {
      fullName: '苏知',
      occupation: { title: '数字资料整理员', organization: '示例社区馆' },
    },
    rhythm: {
      chronotype: 'regular',
      sleepNeedHours: 8,
      sleepWindow: { earliest: '23:00', latest: '00:30' },
      peakFocusWindows: ['09:00-11:30'],
      energyCurve: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        energy: hour >= 8 && hour <= 21 ? 76 : 30,
      })),
    },
    relationshipBoundaries: {
      tiers: [
        { audience: 'friend', openness: 70, lifeDisclosure: 'normal', visibleScopes: ['daily'], topicsOffLimits: [] },
      ],
    },
    expression: {
      verbosity: 5,
      emotionalDisplay: 5,
      humorStyle: 'warm',
      speechPace: 'moderate',
      diction: 'mixed',
      emojiUse: 'occasional',
      initiative: 'situational',
    },
    personality: {
      bigFive: { openness: 72, conscientiousness: 70, extraversion: 60, agreeableness: 72, neuroticism: 30 },
    },
    interests: [
      { interestId: 'int-media', name: '短视频剪辑与轻喜剧', depth: 'casual', practice: '晚上偶尔刷会儿轻松短片', heat: 70 },
      { interestId: 'int-game', name: '独立游戏资讯', depth: 'casual', practice: '关注社区更新与评测', heat: 65 },
    ],
    identities: [
      {
        slotId: 'id-main',
        title: '日常资料整理',
        kind: 'primary',
        organization: '示例社区馆',
        placeId: 'work-desk',
        status: 'active',
        seniority: 40,
        schedule: { days: 'mon-fri', shift: 'fixed', startTime: '09:00', endTime: '12:00' },
        transitions: [],
      },
    ],
  }

  const worldbook = {
    schemaVersion: '1.0.0',
    kind: 'worldbook',
    worldId: 'world-m136-synth',
    meta: { fidelity: 'simulated', timezone: 'Asia/Shanghai' },
    epoch: { season: 'winter', techLevel: 'contemporary' },
    livingSpace: { residencePlaceId: 'home-studio' },
    careerTrack: {
      trackId: 'career-synth',
      milestones: [
        { milestoneId: 'ms-1', label: '整理月度索引', deliverable: '完成公开资料索引', deadlineAnchor: '2026-12-31', riskLevel: 2 },
      ],
    },
    places: [
      { placeId: 'home-studio', name: '北窗小屋', category: 'home', indoor: true, travelMinFromHome: 0, openingHours: ['all-day'] },
      { placeId: 'work-desk', name: '社区资料室', category: 'workplace', indoor: true, travelMinFromHome: 15, openingHours: ['all-day'] },
      { placeId: 'park-walk', name: '河岸步道', category: 'outdoor', indoor: false, travelMinFromHome: 10, openingHours: ['all-day'] },
    ],
    npcNetwork: [
      {
        npcId: 'npc-colleague',
        name: '林工',
        relation: '同事',
        placeRefs: ['work-desk'],
        relationshipAxis: { closeness: 3, tension: 1, trend: 'stable' },
      },
    ],
    rules: [
      { ruleId: 'rule-1', statement: '不编造未发生的外部动作' },
    ],
    hardConstraints: [],
  }

  writeFileSync(join(personaDir, 'character.json'), JSON.stringify(character, null, 2), 'utf8')
  writeFileSync(join(personaDir, 'worldbook.json'), JSON.stringify(worldbook, null, 2), 'utf8')
  return { identity: JSON.stringify({ personaId: character.characterId, worldId: character.worldId }) }
}

interface CalendarBlockDto {
  readonly blockId: string
  readonly kind: string
  readonly dateKey?: string
  readonly dateIso?: string
  readonly title?: string
  readonly plannedTitle?: string
  readonly description?: string
  readonly startIso?: string
  readonly endIso?: string
}

interface CalendarResponseDto {
  readonly blocks: readonly CalendarBlockDto[]
  readonly activities: readonly CalendarBlockDto[]
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for async browse completion')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('0.1.0-m136 动态平台调度、抖音/贴吧装配、兴趣聚焦与自动退场闭环', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-m136-platform-'))
  const dataDir = join(rootDir, 'data')
  const personaDir = join(rootDir, 'persona')
  mkdirSync(dataDir, { recursive: true })
  const { identity } = createSyntheticPersona(personaDir)

  const baseDate = '2026-12-14'
  let clock = Date.parse(`${baseDate}T08:00:00+08:00`)
  let connected: readonly BrowsePlatformKey[] = ['bilibili', 'zhihu', 'douyin']
  const douyinTopicCalls: (readonly string[])[] = []

  const host = createPanelHost()
  const run = await composeCompanion(host.ctx, {
    dataDir,
    personaDir,
    ownerUin: '110088',
    now: () => clock,
    nowIso: new Date(clock).toISOString(),
    timezoneOffset: '+08:00',
    connectedBrowsePlatforms: () => connected,
    browseBilibili: async () => [],
    browseNews: async () => [],
    browseZhihu: async () => [],
    browseDouyin: async (input) => {
      douyinTopicCalls.push(input.topics)
      return [
        {
          title: '《海风便利店》第 1 集名场面剪辑',
          url: `https://www.douyin.com/video/740000000000000000${String(douyinTopicCalls.length)}`,
          summary: '海风便利店短剧开篇剧情轻松有趣',
          source: 'douyin-stub',
        },
      ]
    },
    browseXiaoheihe: async () => [],
    browseTieba: async () => [],
    browseStudy: async () => [],
    enableOutbound: false,
  })

  try {
    // 关闭公开浏览时，只安排已连接平台。权重仍兼容旧的 3 键格式。
    const saveRes = await host.request(PANEL_ROUTES.saveLifeScheduleSettings, {
      rhythm: 'balanced',
      sensoryDetails: true,
      enableStudy: true,
      enableWorldEvents: true,
      leisureWeights: { bilibili: 9, news: 6, offline: 3 },
      allowPublicBrowsing: false,
    })
    assert.equal(saveRes.status, 200)

    const week1 = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=week&date=2026-12-21`)
    assert.equal(week1.status, 200)
    const week1Kinds = (week1.body.data?.blocks ?? []).map((b) => b.kind)
    assert.ok(
      week1Kinds.some((k) => k === 'bilibili-browse' || k === 'zhihu-browse' || k === 'douyin-browse'),
      `expected connected browse platforms in week1, got ${week1Kinds.join(',')}`,
    )
    assert.ok(week1Kinds.includes('zhihu-browse'), `expected zhihu-browse in week1, got ${week1Kinds.join(',')}`)
    assert.ok(week1Kinds.includes('douyin-browse'), `expected douyin-browse in week1, got ${week1Kinds.join(',')}`)
    assert.equal(week1Kinds.includes('xiaoheihe-browse'), false)
    assert.equal(week1Kinds.includes('tieba-browse'), false)

    // 2) 动态接入 xiaoheihe 和 tieba 后，无需改用户设置即自动进入随机娱乐池
    connected = ['bilibili', 'zhihu', 'douyin', 'xiaoheihe', 'tieba']
    const expandedKinds = new Set<string>()
    for (const date of ['2026-12-21', '2026-12-28']) {
      const cal = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=week&date=${date}`)
      assert.equal(cal.status, 200)
      for (const blk of cal.body.data?.blocks ?? []) expandedKinds.add(blk.kind)
    }
    assert.ok(expandedKinds.has('xiaoheihe-browse'), `expected xiaoheihe-browse after connecting, got ${[...expandedKinds].join(',')}`)
    assert.ok(expandedKinds.has('tieba-browse'), `expected tieba-browse after connecting, got ${[...expandedKinds].join(',')}`)

    // 3) 主人提到抖音短剧《海风便利店》 -> 未来日程带聚焦主题与更长时长，看满 3 次后自动完成并退场
    clock = Date.parse('2026-12-28T08:00:00+08:00')
    const db = new DatabaseSync(run.dbPath)
    try {
      const focusStore = createPlatformInterestFocusStore(db)
      const recorded = focusStore.recordFromOwnerText(identity, '之前刷到抖音那部《海风便利店》短剧很好看', clock)
      assert.equal(recorded.length, 1)
      assert.equal(recorded[0]?.platform, 'douyin')
      assert.equal(recorded[0]?.topic, '海风便利店')
      assert.equal(recorded[0]?.targetRuns, 3)
      const affinityBefore = focusStore.computeAffinity({ identity, nowMs: clock })
      assert.ok((affinityBefore.douyin?.boost ?? 0) >= 5)
      assert.equal(affinityBefore.douyin?.focusTopic, '海风便利店')
    } finally {
      db.close()
    }

    const focusedWeek = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=week&date=2026-12-28`)
    assert.equal(focusedWeek.status, 200)
    const focusedDouyinBlocks = (focusedWeek.body.data?.blocks ?? []).filter((b) => b.kind === 'douyin-browse')
    assert.ok(
      focusedDouyinBlocks.length >= 3,
      `expected >=3 douyin-browse blocks across focused week, got ${focusedDouyinBlocks.length}`,
    )
    for (const blk of focusedDouyinBlocks) {
      assert.match(blk.description ?? '', /海风便利店/u)
      const durationMin = Math.round((Date.parse(blk.endIso ?? '') - Date.parse(blk.startIso ?? '')) / 60_000)
      assert.ok(durationMin >= 25, `expected focused douyin block duration >= 25 min, got ${durationMin}`)
    }

    // 按日程逐一推进时钟完成 3 次抖音浏览
    let lastDayCal: CalendarResponseDto | undefined
    for (let i = 0; i < 3; i += 1) {
      const plannedSlot = focusedDouyinBlocks[i]!
      const dayKey = plannedSlot.dateKey ?? plannedSlot.dateIso ?? plannedSlot.startIso!.slice(0, 10)
      clock = Date.parse(`${dayKey}T08:00:00+08:00`)
      run.proactiveTick({ nowMs: clock })
      const morningDay = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${dayKey}`)
      assert.equal(morningDay.status, 200)
      const actualSlot = (morningDay.body.data?.blocks ?? []).find((b) => b.kind === 'douyin-browse') ?? plannedSlot
      const startMs = Date.parse(actualSlot.startIso ?? '')
      const endMs = Date.parse(actualSlot.endIso ?? '')
      clock = Math.floor((startMs + endMs) / 2)
      run.proactiveTick({ nowMs: clock })
      await waitFor(() => douyinTopicCalls.length >= i + 1)
      await waitFor(() => {
        const checkDb = new DatabaseSync(run.dbPath)
        try {
          const row = checkDb.prepare(
            `SELECT COUNT(*) AS cnt FROM companion_douyin_browse WHERE identity = ? AND videos IS NOT NULL`,
          ).get(identity) as { cnt?: number } | undefined
          return Number(row?.cnt ?? 0) >= i + 1
        } finally {
          checkDb.close()
        }
      })
      assert.equal(douyinTopicCalls[i]?.[0], '海风便利店')
      if (i === 0) {
        const dayRes = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${dayKey}`)
        assert.equal(dayRes.status, 200)
        lastDayCal = dayRes.body.data
      }
    }
    await waitFor(() => {
      const checkDb = new DatabaseSync(run.dbPath)
      try {
        return createPlatformInterestFocusStore(checkDb).listActive(identity, clock).length === 0
      } finally {
        checkDb.close()
      }
    })

    // 至少在日程页活动记录里能看到 douyin-browse-result 回执
    assert.ok(
      lastDayCal?.activities.some((a) => a.kind === 'douyin-browse-result'),
      'expected douyin-browse-result activity after completed douyin browse run',
    )

    // 确认 3 次完成后 focus 自动结案、affinity boost 归零
    const dbAfter = new DatabaseSync(run.dbPath)
    try {
      const focusStore = createPlatformInterestFocusStore(dbAfter)
      assert.deepEqual(focusStore.listActive(identity, clock), [])
      const affinityAfter = focusStore.computeAffinity({ identity, nowMs: clock })
      assert.equal(affinityAfter.douyin, undefined)
    } finally {
      dbAfter.close()
    }

    // 后续新一周日程中的抖音块不再带《海风便利店》聚焦主题
    const futureWeek = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=week&date=2027-01-04`)
    assert.equal(futureWeek.status, 200)
    const futureDouyin = (futureWeek.body.data?.blocks ?? []).filter((b) => b.kind === 'douyin-browse')
    for (const blk of futureDouyin) {
      assert.doesNotMatch(blk.description ?? '', /海风便利店/u)
    }
  } finally {
    run.dispose()
    await host.ctx.stop?.()
    rmSync(rootDir, { recursive: true, force: true })
  }
})
