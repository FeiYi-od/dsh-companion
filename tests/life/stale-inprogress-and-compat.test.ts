import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LifeEngine } from '../../src/core/life/engine.ts'
import { runDay } from '../../src/core/life/day-runner.ts'
import { createFixturePersona } from '../host/synthetic-persona.ts'

function unwrap<T>(res: { ok: true; value: T } | { ok: false; error: unknown }, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${JSON.stringify(res.error)}`)
  return res.value
}

function loadSyntheticPersona() {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-stale-persona-'))
  try {
    createFixturePersona(dir)
    return {
      character: JSON.parse(readFileSync(path.join(dir, 'character.json'), 'utf8')),
      worldbook: JSON.parse(readFileSync(path.join(dir, 'worldbook.json'), 'utf8')),
      weekSchedule: JSON.parse(readFileSync(path.join(dir, 'week-schedule.json'), 'utf8')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('m153 engine & day-runner: closes 3-day-old stuck test in-progress activity and unblocks stateView', () => {
  const persona = loadSyntheticPersona()
  const engine = unwrap(LifeEngine.create({
    botIdentityId: 'bot-sample-01',
    character: persona.character,
    worldbook: persona.worldbook,
    nowIso: '2026-12-16T10:30:00+08:00',
    timezoneOffset: '+08:00',
  }), 'LifeEngine.create')
  const baseSnap = engine.snapshot()

  const poisonedSnap = {
    ...baseSnap,
    activities: [
      {
        activityId: 'replan-link-2026-12-13-2',
        botIdentityId: 'active',
        state: 'in-progress' as const,
        plan: {
          title: '前往 B 站 看看 联调测试（自动清理）',
          description: '找一段不被打扰的时间，去 B 站 看看「联调测试（自动清理）」',
          locationKey: baseSnap.locationPlaceId,
          prerequisites: [],
          plannedStart: '2026-12-13T15:45:00.000Z',
          plannedDurationMin: 25,
        },
        actual: { startedAt: '2026-12-13T15:45:00.000Z', locationKey: baseSnap.locationPlaceId },
        revision: baseSnap.ledger.revision + 1,
        createdAt: '2026-12-13T15:45:00.000Z',
        updatedAt: '2026-12-13T15:45:00.000Z',
        visibility: { scope: 'world-public' as const },
      },
      {
        activityId: 'daily-real-today',
        botIdentityId: 'active',
        state: 'in-progress' as const,
        plan: {
          title: '日常工作推进',
          locationKey: baseSnap.locationPlaceId,
          prerequisites: [],
          plannedStart: '2026-12-16T10:00:00+08:00',
          plannedDurationMin: 90,
        },
        actual: { startedAt: '2026-12-16T10:00:00+08:00', locationKey: baseSnap.locationPlaceId },
        revision: baseSnap.ledger.revision + 2,
        createdAt: '2026-12-16T10:00:00+08:00',
        updatedAt: '2026-12-16T10:00:00+08:00',
        visibility: { scope: 'world-public' as const },
      },
    ],
  }

  const revived = unwrap(LifeEngine.revive({
    botIdentityId: 'bot-sample-01',
    worldbook: persona.worldbook,
    character: persona.character,
    nowIso: '2026-12-16T10:30:00+08:00',
    timezoneOffset: '+08:00',
  }, poisonedSnap), 'LifeEngine.revive')

  assert.equal(revived.stateView().activityTitle, '日常工作推进')

  const closed = revived.closeStaleActivities(Date.parse('2026-12-16T10:30:00+08:00'))
  assert.equal(closed, 1)
  assert.equal(revived.activity('replan-link-2026-12-13-2')?.state, 'cancelled')
  assert.equal(revived.activity('daily-real-today')?.state, 'in-progress')

  const regularEngine = unwrap(LifeEngine.create({
    botIdentityId: 'bot-sample-01',
    character: persona.character,
    worldbook: persona.worldbook,
    weekSchedule: persona.weekSchedule,
    nowIso: '2026-12-16T10:30:00+08:00',
    timezoneOffset: '+08:00',
  }), 'LifeEngine.create(reg)')
  const regSnap = regularEngine.snapshot()
  const regPoisoned = {
    ...regSnap,
    activities: [
      ...regSnap.activities,
      {
        activityId: 'old-normal-block',
        botIdentityId: 'active',
        state: 'in-progress' as const,
        plan: {
          title: '旧日程块',
          locationKey: regSnap.locationPlaceId,
          prerequisites: [],
          plannedStart: '2026-12-14T10:00:00+08:00',
          plannedDurationMin: 30,
        },
        actual: { startedAt: '2026-12-14T10:00:00+08:00', locationKey: regSnap.locationPlaceId },
        revision: regSnap.ledger.revision + 1,
        createdAt: '2026-12-14T10:00:00+08:00',
        updatedAt: '2026-12-14T10:00:00+08:00',
        visibility: { scope: 'world-public' as const },
      },
    ],
  }
  const revivedReg = unwrap(LifeEngine.revive({
    botIdentityId: 'bot-sample-01',
    worldbook: persona.worldbook,
    character: persona.character,
    weekSchedule: persona.weekSchedule,
    nowIso: '2026-12-16T10:30:00+08:00',
    timezoneOffset: '+08:00',
  }, regPoisoned), 'LifeEngine.revive(reg)')
  runDay(revivedReg, '2026-12-16', { untilMs: Date.parse('2026-12-16T10:30:00+08:00') })
  assert.equal(revivedReg.activity('old-normal-block')?.state, 'completed')
})

test('m153 package.json: engines.dsh and peerDependencies support both DSH 0.2.1-alpha.4 and 0.3.0-rc.2', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const pkg = JSON.parse(readFileSync(path.resolve(here, '../../package.json'), 'utf8')) as {
    version: string
    engines: { dsh: string; node: string }
    peerDependencies: Record<string, string>
  }
  assert.match(pkg.version, /^(?:0\.1\.0-m[1-9]\d*|[1-9]\d*\.\d+\.\d+)$/u)
  if (pkg.version.includes('-m')) assert.ok(Number(pkg.version.split('-m')[1]) >= 153)
  assert.equal(pkg.engines.dsh, '>=0.2.1-alpha.4 <0.4.0')
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '>=4.0.5 <5.0.0')
  assert.equal(pkg.peerDependencies['@deepseek-ai/schemastery'], '>=3.18.5 <4.0.0')
  for (const name of [
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-host-webserver',
    '@deepseek-ai/dsh-scope',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-tools',
  ]) {
    assert.equal(pkg.peerDependencies[name], '>=0.2.1-alpha.4 <0.4.0', `${name} range mismatch`)
  }
})
