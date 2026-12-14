import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { PANEL_ROUTES } from '../../src/host/dsh/client-routes.ts'
import { createReplannedScheduleStore } from '../../src/host/dsh/owner-schedule-override.ts'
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
      headers: { host: 'localhost', cookie: 'dsh_panel_csrf=csrf-m141', 'x-dsh-csrf': 'csrf-m141' },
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
    characterId: 'char-m141-synth',
    worldId: 'world-m141-synth',
    name: '林汐',
    identity: {
      fullName: '林汐',
      occupation: { title: '资料归档员', organization: '示例馆藏室' },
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
      tiers: [
        { audience: 'owner', openness: 90, lifeDisclosure: 'full', visibleScopes: ['world-public', 'daily'], topicsOffLimits: [] },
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
      { interestId: 'int-video', name: '轻松短片与剪辑', depth: 'casual', practice: '偶尔刷会儿轻松短片', heat: 70 },
    ],
    identities: [
      {
        slotId: 'id-main',
        title: '日常资料归档',
        kind: 'primary',
        organization: '示例馆藏室',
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
    worldId: 'world-m141-synth',
    meta: { fidelity: 'simulated', timezone: 'Asia/Shanghai' },
    epoch: { season: 'winter', techLevel: 'contemporary' },
    livingSpace: { residencePlaceId: 'home-studio' },
    careerTrack: {
      trackId: 'career-m141',
      milestones: [
        { milestoneId: 'ms-1', label: '整理月度条目', deliverable: '完成公开条目整理', deadlineAnchor: '2026-12-31', riskLevel: 2 },
      ],
    },
    places: [
      { placeId: 'home-studio', name: '北窗小屋', category: 'home', indoor: true, travelMinFromHome: 0, openingHours: ['all-day'] },
      { placeId: 'work-desk', name: '示例馆藏室', category: 'workplace', indoor: true, travelMinFromHome: 15, openingHours: ['all-day'] },
    ],
    npcNetwork: [
      {
        npcId: 'npc-peer',
        name: '周同',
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
  readonly title?: string
  readonly plannedTitle?: string
  readonly phase?: string
  readonly status?: string
  readonly replanTrigger?: string
  readonly replanReason?: string
  readonly replacedTitle?: string
  readonly startIso?: string
  readonly endIso?: string
}

interface CalendarResponseDto {
  readonly blocks: readonly CalendarBlockDto[]
  readonly activities: readonly CalendarBlockDto[]
  readonly now?: {
    readonly activity?: string | null
    readonly activityState?: string | null
    readonly replanReason?: string
    readonly replanTrigger?: string
    readonly replacedTitle?: string
  }
}

const noopBrowse = async () => []

test('0.1.0-m141 主人发送「去刷抖音」立即覆盖当前日程并支持重启持久化', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-m141-owner-override-'))
  const dataDir = join(rootDir, 'data')
  const personaDir = join(rootDir, 'persona')
  mkdirSync(dataDir, { recursive: true })
  const { identity } = createSyntheticPersona(personaDir)

  const date = '2026-12-14'
  let clock = Date.parse(`${date}T09:30:00+08:00`)
  const ingressToken = Symbol('m141-test-ingress')

  const makeOptions = () => ({
    dataDir,
    personaDir,
    ownerUin: '110088',
    now: () => clock,
    nowIso: new Date(clock).toISOString(),
    timezoneOffset: '+08:00',
    trustedIngressToken: ingressToken,
    connectedBrowsePlatforms: () => ['douyin'] as const,
    browseBilibili: noopBrowse,
    browseNews: noopBrowse,
    browseZhihu: noopBrowse,
    browseDouyin: noopBrowse,
    browseXiaoheihe: noopBrowse,
    browseTieba: noopBrowse,
    browseStudy: noopBrowse,
    enableOutbound: false,
  })

  let originalTitle = ''

  // Runtime 1: 正在进行 09:00-12:00 活动 -> 10:00 主人发消息 "去刷抖音"
  const host1 = createPanelHost()
  const run1 = await composeCompanion(host1.ctx, makeOptions())
  try {
    run1.proactiveTick({ nowMs: clock })
    const beforeCal = await host1.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
    assert.equal(beforeCal.status, 200)
    const activeBefore = (beforeCal.body.data?.blocks ?? []).find((b) => b.phase === 'in-progress')
    assert.ok(activeBefore, 'expected an in-progress block at 09:30')
    originalTitle = activeBefore.plannedTitle ?? activeBefore.title ?? ''
    assert.ok(originalTitle.length > 0)

    clock = Date.parse(`${date}T10:00:00+08:00`)
    const entered = await run1.enterTurn({
      conversation: 'snowluma:private:110088',
      platform: 'qq-snowluma',
      endpointId: 'ep-test',
      kind: 'private',
      senderId: '110088',
      senderName: '主人',
      text: '去刷抖音',
      receivedAt: clock,
      verifiedPlatform: { token: ingressToken },
    })
    assert.ok(entered.ok || entered.error.code === 'NOT_FOUND')

    const afterCal = await host1.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
    assert.equal(afterCal.status, 200)
    const douyinBlock = (afterCal.body.data?.blocks ?? []).find((b) => b.kind === 'douyin-browse')
    assert.ok(douyinBlock, 'expected immediate douyin-browse block on life/calendar')
    assert.equal(douyinBlock.title, '刷一会儿抖音')
    assert.equal(douyinBlock.phase, 'in-progress')
    assert.equal(douyinBlock.replanTrigger, 'owner-chat')
    assert.equal(douyinBlock.replacedTitle, originalTitle)
    assert.ok(douyinBlock.replanReason && douyinBlock.replanReason.includes('原计划'))
    assert.equal(afterCal.body.data?.now?.activity, '刷一会儿抖音')
    assert.equal(afterCal.body.data?.now?.replanTrigger, 'owner-chat')
    assert.equal(afterCal.body.data?.now?.replacedTitle, originalTitle)

    // 持久化表已写入 companion_replanned_schedule
    const dbCheck = new DatabaseSync(run1.dbPath)
    try {
      const stored = createReplannedScheduleStore(dbCheck).read(identity, date)
      assert.ok(stored && stored.some((b) => b.activityKind === 'douyin-browse'))
    } finally {
      dbCheck.close()
    }
  } finally {
    run1.dispose()
    await host1.ctx.stop?.()
  }

  // Runtime 2: 重启后在同 dataDir 恢复，仍应直接返回持久化的「刷一会儿抖音」改期日程
  clock = Date.parse(`${date}T10:05:00+08:00`)
  const host2 = createPanelHost()
  const run2 = await composeCompanion(host2.ctx, makeOptions())
  try {
    const restartedCal = await host2.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
    assert.equal(restartedCal.status, 200)
    const douyinAfterRestart = (restartedCal.body.data?.blocks ?? []).find((b) => b.kind === 'douyin-browse')
    assert.ok(douyinAfterRestart, 'expected persisted douyin-browse block after restart')
    assert.equal(douyinAfterRestart.title, '刷一会儿抖音')
    assert.equal(douyinAfterRestart.phase, 'in-progress')
    assert.equal(douyinAfterRestart.replanTrigger, 'owner-chat')
    assert.equal(douyinAfterRestart.replacedTitle, originalTitle)
    assert.equal(restartedCal.body.data?.now?.activity, '刷一会儿抖音')
  } finally {
    run2.dispose()
    await host2.ctx.stop?.()
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('0.1.0-m141 白天突发世界事件（incident）立即触发 disruption 覆盖并在日程暴露 replacedTitle', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-m141-incident-override-'))
  const dataDir = join(rootDir, 'data')
  const personaDir = join(rootDir, 'persona')
  mkdirSync(dataDir, { recursive: true })
  const { identity } = createSyntheticPersona(personaDir)

  const date = '2026-12-14'
  let clock = Date.parse(`${date}T10:00:00+08:00`)
  const host = createPanelHost()
  const run = await composeCompanion(host.ctx, {
    dataDir,
    personaDir,
    ownerUin: '110088',
    now: () => clock,
    nowIso: new Date(clock).toISOString(),
    timezoneOffset: '+08:00',
    browseBilibili: noopBrowse,
    browseNews: noopBrowse,
    browseZhihu: noopBrowse,
    browseDouyin: noopBrowse,
    browseXiaoheihe: noopBrowse,
    browseTieba: noopBrowse,
    browseStudy: noopBrowse,
    enableOutbound: false,
  })

  try {
    run.proactiveTick({ nowMs: clock })
    const beforeCal = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
    assert.equal(beforeCal.status, 200)
    const activeBefore = (beforeCal.body.data?.blocks ?? []).find((b) => b.phase === 'in-progress')
    assert.ok(activeBefore, 'expected an active block at 10:00')
    const originalTitle = activeBefore.plannedTitle ?? activeBefore.title ?? ''

    clock = Date.parse(`${date}T10:15:00+08:00`)
    const db = new DatabaseSync(run.dbPath)
    try {
      const incident = {
        happeningId: 'inc-m141-sudden-1',
        kind: 'incident',
        atIso: new Date(clock - 60_000).toISOString(),
        minutes: 20,
        title: '窗外突然刮风得先把窗户关好',
        causeRefs: [activeBefore.blockId],
        effects: [{ target: 'mood', delta: -1, detail: '起身去把窗扣紧顺便喘口气' }],
        shareable: false,
      }
      db.prepare(`
        INSERT INTO companion_world_day (identity, day, plan, settled)
        VALUES (?, ?, ?, '[]')
        ON CONFLICT(identity, day) DO UPDATE SET plan = excluded.plan
      `).run(identity, date, JSON.stringify([incident]))
    } finally {
      db.close()
    }

    run.proactiveTick({ nowMs: clock })

    const afterCal = await host.request<CalendarResponseDto>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
    assert.equal(afterCal.status, 200)
    const disruptionBlock = (afterCal.body.data?.blocks ?? []).find(
      (b) => b.replanTrigger === 'disruption' && b.phase === 'in-progress',
    )
    assert.ok(disruptionBlock, 'expected immediate disruption override block on life/calendar')
    assert.equal(disruptionBlock.title, '窗外突然刮风得先把窗户关好')
    assert.equal(disruptionBlock.phase, 'in-progress')
    assert.equal(disruptionBlock.replacedTitle, originalTitle)
    assert.ok(disruptionBlock.replanReason && disruptionBlock.replanReason.includes('原计划'))
    assert.equal(afterCal.body.data?.now?.activity, '窗外突然刮风得先把窗户关好')
    assert.equal(afterCal.body.data?.now?.replanTrigger, 'disruption')
    assert.equal(afterCal.body.data?.now?.replacedTitle, originalTitle)
  } finally {
    run.dispose()
    await host.ctx.stop?.()
    rmSync(rootDir, { recursive: true, force: true })
  }
})
