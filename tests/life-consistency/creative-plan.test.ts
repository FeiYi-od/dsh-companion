import assert from 'node:assert/strict'
import test from 'node:test'
import { creativeBlockId, creativeProjectForBlock, parseCreativePlan } from '../../src/core/life/creative-plan.ts'
import { LifeEngine } from '../../src/core/life/engine.ts'
import { buildRotatingWeek } from '../../src/core/life/rotating-schedule.ts'
import { parseWeekSchedule } from '../../src/core/life/schedule.ts'
import { travelMinutesFrom } from '../../src/core/world/spatial.ts'
import { readFileSync } from 'node:fs'
const TZ='+08:00'
function unwrap(r: any, label: string) { if (!r.ok) throw Error(label); return r.value }
function loadPersona() {
 const load = (file: string) => JSON.parse(readFileSync(new URL('../../persona/packs/whale-default/'+file+'.json', import.meta.url), 'utf8'))
 return { character:load('character'),worldbook:load('worldbook'),manifest:load('manifest'),weekSchedule:load('week-schedule') }
}

const project = {
  projectId: 'old-river-notes',
  title: '渡口边的信',
  format: '短篇小说',
  purpose: '写长堤周围的人如何面对变化',
  outline: ['谁把没有寄出的信放回抽屉', '旧渡口的门重新开了'],
  sessionsPerWeek: 2,
  sessionMinutes: 30,
}

const plan = unwrap(parseCreativePlan({ projects: [project] }), 'creative plan')
const persona = loadPersona()
const template = unwrap(parseWeekSchedule(persona.weekSchedule, TZ), 'template')
const date = '2026-11-27'
const { model } = unwrap(LifeEngine.create({
  botIdentityId: 'creative-fixture', character: persona.character, worldbook: persona.worldbook,
  timezoneOffset: TZ, nowIso: date + 'T17:00:00+08:00',
}), 'life engine')
const weekInput = {
  model, template, date, offset: TZ, offsetMinutes: 480,
  character: persona.character as Record<string, unknown>, scheduleStudy: true, scheduleBilibiliBrowsing: true,
  leisureWeights: { bilibili: 2, news: 3, offline: 2 },
}

test('creative plan validates identity, outline and the weekly count and session duration', () => {
  assert.deepEqual(plan.projects, [project])
  assert.equal(parseCreativePlan({ projects: [] }).ok, true)
  assert.equal(parseCreativePlan({ projects: [{ ...project, outline: [] }] }).ok, true)
  assert.equal(parseCreativePlan({ projects: [{ ...project, projectId: '../unsafe' }] }).ok, false)
  assert.equal(parseCreativePlan({ projects: [project, { ...project, projectId: project.projectId.toUpperCase() }] }).ok, false)
  assert.equal(parseCreativePlan({ projects: [{ ...project, outline: ['good', null] }] }).ok, false)
  assert.equal(parseCreativePlan({ projects: [{ ...project, sessionMinutes: 46 }] }).ok, false)
  assert.equal(parseCreativePlan({ projects: [{ ...project, sessionsPerWeek: 2.5 }] }).ok, false)
})

test('creative sessions across a week are stable, travel-safe, and carry chronological intentions', () => {
  const ordinary = buildRotatingWeek(weekInput)
  assert.ok(ordinary)
  assert.deepEqual(buildRotatingWeek({ ...weekInput, creativePlan: { projects: [] } }), ordinary)

  const input = { ...weekInput, creativePlan: plan }
  const scheduled = buildRotatingWeek(input)
  assert.ok(scheduled)
  assert.deepEqual(buildRotatingWeek({ ...input, date: '2026-11-23' }), scheduled)
  const fixed = (kind: string) => /^(sleep|meal|work|class|lesson|study|practice)$/u.test(kind)
  assert.deepEqual(scheduled.blocks.filter((block) => fixed(block.activityKind)), ordinary.blocks.filter((block) => fixed(block.activityKind)))

  const sessions = scheduled.blocks.filter((block) => block.activityKind === 'creative')
  assert.equal(sessions.length, 2)
  assert.equal(new Set(sessions.map((block) => block.dateIso)).size, 2)
  assert.match(sessions[0]?.description ?? '', /对照提纲/)
  assert.match(sessions[1]?.description ?? '', /修顺衔接/)
  for (const block of sessions) {
    assert.equal(block.blockId, creativeBlockId(project.projectId, block.dateIso))
    assert.deepEqual(creativeProjectForBlock(plan, block), project)
    assert.equal(creativeProjectForBlock(plan, { ...block, activityKind: 'work' }), undefined)
    assert.equal(block.placeId, model.homePlaceId)
    assert.equal(block.expectedOutput, project.title)
    assert.ok(block.description?.includes(project.purpose))
    const start = Date.parse(block.startIso)
    const end = Date.parse(block.endIso)
    assert.equal(end - start, 30 * 60_000)
    for (const other of scheduled.blocks) {
      if (other === block) continue
      const fromOther = travelMinutesFrom(model, other.placeId, block.placeId) * 60_000
      const toOther = travelMinutesFrom(model, block.placeId, other.placeId) * 60_000
      assert.ok(Date.parse(other.endIso) + fromOther <= start || end + toOther <= Date.parse(other.startIso),
        `${block.blockId} must leave room around ${other.blockId}`)
    }
  }
})

test('multiple projects share one available creative session per day and respect schedule cutover', () => {
  const cutover = Date.parse('2026-11-25T17:30:00+08:00')
  const other = { ...project, projectId: 'neighborhood-essays', title: '巷口札记', sessionMinutes: 20, sessionsPerWeek: 7 }
  const creativePlan = { projects: [{ ...project, sessionsPerWeek: 7 }, other] }
  const result = buildRotatingWeek({ ...weekInput, creativePlan, generatedFromMs: cutover })
  assert.ok(result)
  const sessions = result.blocks.filter((block) => block.activityKind === 'creative')
  assert.ok(sessions.length >= 2)
  assert.ok(sessions.every((block) => Date.parse(block.startIso) >= cutover))
  assert.equal(new Set(sessions.map((block) => block.dateIso)).size, sessions.length)
  assert.deepEqual(new Set(sessions.map((block) => creativeProjectForBlock(creativePlan, block)?.projectId)),
    new Set([project.projectId, other.projectId]))
})
