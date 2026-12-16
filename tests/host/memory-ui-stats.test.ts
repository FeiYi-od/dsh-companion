import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMemoryStats } from '../../client/api/memory.ts'
import { buildMemoryStatsTiles } from '../../client/components/memory-stats-model.ts'
import { buildMemoryListQuery } from '../../client/pages/memory-list/list-query.ts'

test('parseMemoryStats parses new health/freshness fields and degrades safely on legacy payloads', () => {
  const full = parseMemoryStats({
    byScope: { contact_private: 311 },
    byKind: { ephemeral_context: 216, user_fact: 60 },
    byStatus: { active: 95, candidate: 216 },
    pinned: 4,
    recallTotal: 6104,
    recent24hCreated: 17,
    recent7dCreated: 73,
    recent24hRecalled: 54,
    recalledDistinct: 220,
    lastCreatedAt: '2026-12-16T00:29:02.000Z',
    lastRecalledAt: '2026-12-16T00:29:03.000Z',
    anomalies: { disputed: 0, quarantined: 2, degraded: 0 },
  })
  assert.equal(full.recent24hCreated, 17)
  assert.equal(full.recent7dCreated, 73)
  assert.equal(full.recent24hRecalled, 54)
  assert.equal(full.recalledDistinct, 220)
  assert.equal(full.lastCreatedAt, '2026-12-16T00:29:02.000Z')
  assert.equal(full.lastRecalledAt, '2026-12-16T00:29:03.000Z')

  const legacy = parseMemoryStats({ byScope: {}, byKind: {}, byStatus: { active: 3 }, anomalies: {} })
  assert.equal(legacy.recent24hCreated, undefined)
  assert.equal(legacy.lastRecalledAt, undefined)
})

test('buildMemoryStatsTiles surfaces freshness & recall breakdown badges while keeping 5 stable tile IDs', () => {
  const mem = parseMemoryStats({
    byScope: { contact_private: 311 },
    byKind: {},
    byStatus: { active: 95, candidate: 216 },
    pinned: 3,
    recallTotal: 6104,
    recent24hCreated: 17,
    recent7dCreated: 73,
    recent24hRecalled: 54,
    recalledDistinct: 220,
    anomalies: { disputed: 0, quarantined: 0, degraded: 0 },
  })
  const tiles = buildMemoryStatsTiles(mem, {
    totalDocs: 82,
    byCategory: { video: 46, browse: 25 },
    recallTotal: 162,
    upgradeableCount: 0,
    enabledCount: 82,
  })
  assert.deepEqual(tiles.map((t) => t.id), ['total', 'active', 'knowledge', 'recall', 'upgradeable'])
  assert.equal(tiles[0]?.value, '311 条')
  assert.ok(tiles[0]?.badges?.some((b) => b.label === '近24h' && b.count === 17))
  assert.ok(tiles[1]?.badges?.some((b) => b.label === '待审核' && b.count === 216))
  assert.equal(tiles[3]?.value, '6266 次')
  assert.ok(tiles[3]?.badges?.some((b) => b.label === '记忆' && b.count === 6104))
  assert.ok(tiles[3]?.badges?.some((b) => b.label === '近24h想起' && b.count === 54))
})

test('buildMemoryListQuery expands all/empty status to non-deleted visible statuses while keeping single-status and deleted compatibility', () => {
  assert.deepEqual(buildMemoryListQuery({ status: 'all' }), { status: ['active', 'candidate', 'disputed'] })
  assert.deepEqual(buildMemoryListQuery({ status: '' }), { status: ['active', 'candidate', 'disputed'] })
  assert.deepEqual(buildMemoryListQuery({ status: 'active' }), { status: ['active'] })
  assert.deepEqual(buildMemoryListQuery({ status: 'deleted' }), { status: ['deleted'], includeDeleted: true })
})
