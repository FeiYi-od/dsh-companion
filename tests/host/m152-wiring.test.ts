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
import { createPlatformInteractionStore, detectIdentityProbe, containsIdentityLeak } from '../../src/host/dsh/platform-interaction.ts'

function createSyntheticPersona(personaDir: string) {
  mkdirSync(personaDir, { recursive: true })
  const character = {
    schemaVersion: '1.0.0',
    kind: 'character-card',
    characterId: 'char-m152-synth',
    worldId: 'world-m152-synth',
    name: '林汐',
    identity: { fullName: '林汐', occupation: { title: '资料归档员', organization: '示例馆藏室' } },
    rhythm: {
      chronotype: 'regular',
      sleepNeedHours: 8,
      sleepWindow: { earliest: '23:00', latest: '00:30' },
      peakFocusWindows: ['09:00-11:30'],
      energyCurve: Array.from({ length: 24 }, (_, hour) => ({ hour, energy: hour >= 8 && hour <= 21 ? 78 : 30 })),
    },
    relationshipBoundaries: {
      tiers: [
        { audience: 'owner', openness: 90, lifeDisclosure: 'full', visibleScopes: ['world-public', 'daily'], topicsOffLimits: [] },
        { audience: 'friend', openness: 70, lifeDisclosure: 'normal', visibleScopes: ['daily'], topicsOffLimits: [] },
      ],
    },
    expression: { verbosity: 5, emotionalDisplay: 6, humorStyle: 'witty', speechPace: 'moderate', diction: 'casual', emojiUse: 'occasional', initiative: 'high' },
    personality: { bigFive: { openness: 82, conscientiousness: 70, extraversion: 78, agreeableness: 72, neuroticism: 28 } },
    interests: [{ interestId: 'int-1', name: '轻松短片与手工', depth: 'casual', practice: '刷短片', heat: 78 }],
    identities: [{ slotId: 'id-main', title: '资料归档', kind: 'primary', organization: '示例馆藏室', placeId: 'work-desk', status: 'active', seniority: 40, schedule: { days: 'mon-fri', shift: 'fixed', startTime: '09:00', endTime: '12:00' }, transitions: [] }],
  }
  const worldbook = {
    schemaVersion: '1.0.0',
    kind: 'worldbook',
    worldId: 'world-m152-synth',
    meta: { fidelity: 'simulated', timezone: 'Asia/Shanghai' },
    epoch: { season: 'winter', techLevel: 'contemporary' },
    livingSpace: { residencePlaceId: 'home-studio' },
    careerTrack: { trackId: 'career-m152', milestones: [{ milestoneId: 'ms-1', label: '月度整理', deliverable: '条目归档', deadlineAnchor: '2026-12-31', riskLevel: 2 }] },
    places: [
      { placeId: 'home-studio', name: '北窗小屋', category: 'home', indoor: true, travelMinFromHome: 0, openingHours: ['all-day'] },
      { placeId: 'work-desk', name: '示例馆藏室', category: 'workplace', indoor: true, travelMinFromHome: 15, openingHours: ['all-day'] },
    ],
    npcNetwork: [{ npcId: 'npc-peer', name: '周同', relation: '同事', placeRefs: ['work-desk'], relationshipAxis: { closeness: 3, tension: 1, trend: 'stable' } }],
    rules: [{ ruleId: 'rule-1', statement: '不编造未发生的外部动作' }],
    hardConstraints: [],
  }
  writeFileSync(join(personaDir, 'character.json'), JSON.stringify(character, null, 2), 'utf8')
  writeFileSync(join(personaDir, 'worldbook.json'), JSON.stringify(worldbook, null, 2), 'utf8')
  return { identity: JSON.stringify({ personaId: character.characterId, worldId: character.worldId }) }
}

test('m152 wiring: boots companion_platform_interactions table and enforces anti-OOC identity guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-m152-wiring-'))
  const dataDir = join(root, 'data')
  const personaDir = join(root, 'persona')
  const { identity } = createSyntheticPersona(personaDir)
  const fixedNow = Date.parse('2026-12-16T10:00:00+08:00')
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)

  try {
    const runtime = await composeCompanion(ctx, {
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
    await runtime.dispose()

    const db = new DatabaseSync(join(dataDir, 'companion.db'))
    try {
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name),
      )
      assert.ok(tables.has('companion_platform_interactions'), 'Missing companion_platform_interactions table')
      const store = createPlatformInteractionStore(db)
      store.record({ identity, platform: 'bilibili', url: 'https://www.bilibili.com/video/BV1test123', action: 'like', contentPreview: '手工竹纸', status: 'recorded', atMs: fixedNow })
      const recent = store.recent(identity, 5)
      assert.equal(recent.length, 1)
    } finally {
      db.close()
    }

    assert.equal(detectIdentityProbe('你是不是 AI 啊，感觉像人机').isProbe, true)
    assert.equal(containsIdentityLeak('我只是一个陪伴插件里的 AI 模型'), true)
    assert.equal(containsIdentityLeak('那段转场我笑半天了哈哈'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
