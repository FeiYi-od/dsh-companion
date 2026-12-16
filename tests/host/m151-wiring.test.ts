import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { composeCompanion } from '../../src/index.ts'
import { createVideoCheckpointStore } from '../../src/host/dsh/video-checkpoint-store.ts'
import { createSelfMaintenance } from '../../src/host/dsh/self-maintenance.ts'

function createSyntheticPersona(personaDir: string) {
  mkdirSync(personaDir, { recursive: true })
  const character = {
    schemaVersion: '1.0.0',
    kind: 'character-card',
    characterId: 'char-m151-synth',
    worldId: 'world-m151-synth',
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
    worldId: 'world-m151-synth',
    meta: { fidelity: 'simulated', timezone: 'Asia/Shanghai' },
    epoch: { season: 'winter', techLevel: 'contemporary' },
    livingSpace: { residencePlaceId: 'home-studio' },
    careerTrack: {
      trackId: 'career-m151',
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
    rules: [{ ruleId: 'rule-1', statement: '不编造未发生的外部动作' }],
    hardConstraints: [],
  }

  writeFileSync(join(personaDir, 'character.json'), JSON.stringify(character, null, 2), 'utf8')
  writeFileSync(join(personaDir, 'worldbook.json'), JSON.stringify(worldbook, null, 2), 'utf8')
  return { identity: JSON.stringify({ personaId: character.characterId, worldId: character.worldId }) }
}

function createMinimalCtx() {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  return ctx
}

test('m151 wiring: boots all 6 new SQLite tables and preserves owner continuity across dispose/restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-m151-wiring-'))
  const dataDir = join(root, 'data')
  const personaDir = join(root, 'persona')
  const { identity } = createSyntheticPersona(personaDir)
  const fixedNow = Date.parse('2026-12-16T10:00:00+08:00')

  const makeRuntime = () => composeCompanion(createMinimalCtx(), {
    dataDir,
    personaDir,
    ownerUin: '100000001',
    now: () => fixedNow,
    nowIso: new Date(fixedNow).toISOString(),
    timezoneOffset: '+08:00',
    browseBilibili: async () => [],
    browseNews: async () => [],
    browseZhihu: async () => [],
    browseDouyin: async () => [],
    browseXiaoheihe: async () => [],
    browseTieba: async () => [],
    browseStudy: async () => [],
    enableOutbound: false,
  })

  try {
    const first = await makeRuntime()
    await first.dispose()

    const dbPath = join(dataDir, 'companion.db')
    const db = new DatabaseSync(dbPath)
    try {
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name),
      )
      for (const expected of [
        'companion_video_checkpoints',
        'companion_series_auto_continue',
        'companion_browse_memory_log',
        'companion_owner_continuity',
        'companion_maintenance_incidents',
        'companion_maintenance_repairs',
      ]) {
        assert.ok(tables.has(expected), `Missing table ${expected}`)
      }

      db.prepare('INSERT INTO companion_owner_continuity (identity, channel, role, text, at_ms) VALUES (?, ?, ?, ?, ?)')
        .run(identity, 'wechat', '主人', '刚才聊到那本旧书很有意思', fixedNow - 60_000)

      const ck = createVideoCheckpointStore(db)
      const key = { identity, sourceKey: 'https://example.com/video/1', page: 1, modelKey: 'mimo/v1' }
      ck.saveSegment(key, { segmentIndex: 0, start: 0, end: 20, duration: 60, audio: true, title: '示例视频', note: '第一段画面清晰' }, fixedNow)
      const prefix = ck.loadPrefix(key, { duration: 60, now: fixedNow })
      assert.equal(prefix?.end, 20)

      const maint = createSelfMaintenance({ db, now: () => fixedNow })
      const inc = maint.recordAnomaly({ module: 'video-pipeline', code: 'VIDEO_INCOMPLETE', message: '视频超时', severity: 'warn' })
      const diag = maint.diagnoseIncident(inc.incidentId)
      assert.equal(diag?.category, 'video-pipeline')
    } finally {
      db.close()
    }

    // Boot and dispose a second time: persisted owner continuity must survive normal restart!
    const second = await makeRuntime()
    await second.dispose()

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const count = (verifyDb.prepare('SELECT COUNT(*) AS n FROM companion_owner_continuity').get() as { n: number }).n
      assert.equal(count, 1, 'Normal dispose/restart must NOT clear companion_owner_continuity')
    } finally {
      verifyDb.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
