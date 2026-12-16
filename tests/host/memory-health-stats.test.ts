import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openMemoryDatabase } from '../../src/infrastructure/storage/db.ts'
import { runMigrations } from '../../src/infrastructure/migrations/runner.ts'
import { toSearchSeg } from '../../src/infrastructure/storage/splitter.ts'
import { createMemoryQueryService } from '../../src/core/memory/query-service.ts'
import type { MemoryScope } from '../../src/contracts/identity.ts'
import type { MemorySummary } from '../../src/contracts/providers/memory-panel.ts'

/** 固定时钟：2026-12-16T10:00:00Z。 */
const NOW = Date.UTC(2026, 11, 16, 10, 0, 0)
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

interface SeedSpec {
  readonly uid: string
  readonly status: string
  readonly createdAt: number
  readonly recallCount: number
  readonly lastRecalledAt: number | null
}

/**
 * 播种 4 条归属于 p-owner 的 `contact_private` 记忆：
 * 1. active，2 小时前创建、1 小时前被召回（recall_count = 5）
 * 2. candidate，3 天前创建、12 小时前被召回（recall_count = 2）
 * 3. active，15 天前创建、从未被召回
 * 4. deleted，1 小时前创建（不应计入任何健康统计）
 */
const SEEDS: readonly SeedSpec[] = [
  { uid: 'mem_recent_active', status: 'active', createdAt: NOW - 2 * HOUR, recallCount: 5, lastRecalledAt: NOW - HOUR },
  { uid: 'mem_candidate_3d', status: 'candidate', createdAt: NOW - 3 * DAY, recallCount: 2, lastRecalledAt: NOW - 12 * HOUR },
  { uid: 'mem_old_active', status: 'active', createdAt: NOW - 15 * DAY, recallCount: 0, lastRecalledAt: null },
  { uid: 'mem_deleted', status: 'deleted', createdAt: NOW - HOUR, recallCount: 0, lastRecalledAt: null },
]

interface Harness {
  readonly service: ReturnType<typeof createMemoryQueryService>
  readonly dispose: () => void
}

async function setup(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-health-'))
  const dbPath = join(dir, 'memory.sqlite')
  await runMigrations({ dbPath, backupDir: join(dir, 'backup') })
  const db = openMemoryDatabase({ path: dbPath })

  const insert = db.prepare(
    `insert into memory (
       mem_uid, scope, scope_owner_id, kind, content, search_seg,
       occurred_at, recorded_at, source_kind, confidence, importance, status,
       conflict_group, idem_key, created_at, updated_at, recall_count, last_recalled_at, pinned
     ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  for (const seed of SEEDS) {
    const content = `健康统计测试记忆 ${seed.uid}`
    insert.run(
      seed.uid,
      'contact_private',
      'p-owner',
      'user_fact',
      content,
      toSearchSeg(content),
      seed.createdAt,
      seed.createdAt,
      'user',
      0.9,
      3,
      seed.status,
      null,
      `idem-${seed.uid}`,
      seed.createdAt,
      seed.createdAt,
      seed.recallCount,
      seed.lastRecalledAt,
      0,
    )
  }

  const service = createMemoryQueryService({
    getDb: () => db,
    resolveScopes: () => ({ scopes: ['contact_private'] as readonly MemoryScope[], contactId: 'p-owner' }),
    now: () => NOW,
    panelViewer: () => ({ kind: 'contact', id: 'p-owner' }),
  })

  return {
    service,
    dispose: () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('stats() 在 contact:p-owner 视角下返回新增与召回健康统计（含 candidate，排除 deleted）', async () => {
  const { service, dispose } = await setup()
  try {
    const res = await service.stats()
    assert.equal(res.ok, true, 'stats() 应成功')
    if (!res.ok) return
    const stats = res.value

    // 24h 内新增：只有 mem_recent_active；mem_deleted（1 小时前）必须被排除。
    assert.equal(stats.recent24hCreated, 1)
    // 7 天内新增：mem_recent_active + mem_candidate_3d（candidate 也算）。
    assert.equal(stats.recent7dCreated, 2)
    // 24h 内被召回：mem_recent_active（1h 前）+ mem_candidate_3d（12h 前）。
    assert.equal(stats.recent24hRecalled, 2)
    // 累计被召回过的不同记忆条数。
    assert.equal(stats.recalledDistinct, 2)
    // 累计召回次数：5 + 2。
    assert.equal(stats.recallTotal, 7)
    assert.equal(stats.pinned, 0)

    assert.equal(stats.lastCreatedAt, new Date(NOW - 2 * HOUR).toISOString())
    assert.equal(stats.lastRecalledAt, new Date(NOW - HOUR).toISOString())
  } finally {
    dispose()
  }
})

test('stats() 的 byStatus 反映 active 与 candidate 计数', async () => {
  const { service, dispose } = await setup()
  try {
    const res = await service.stats()
    assert.equal(res.ok, true, 'stats() 应成功')
    if (!res.ok) return
    const stats = res.value

    assert.equal(stats.byStatus.active, 2)
    assert.equal(stats.byStatus.candidate, 1)
    assert.equal(stats.byScope.contact_private, 4)
    assert.deepEqual(stats.anomalies, { disputed: 0, quarantined: 0, degraded: 0 })
  } finally {
    dispose()
  }
})

test('list() 的 MemorySummary 透传 recallCount / lastRecalledAt / updatedAt', async () => {
  const { service, dispose } = await setup()
  try {
    const res = await service.list({ status: ['active', 'candidate'] }, { limit: 10 })
    assert.equal(res.ok, true, 'list() 应成功')
    if (!res.ok) return

    const items: readonly MemorySummary[] = res.value.items
    assert.equal(items.length, 3, 'deleted 记忆不应出现在列表中')

    const byId = new Map(items.map((item) => [String(item.memoryId), item]))
    assert.equal(items.filter((item) => (item.recallCount ?? 0) > 0).length, 2)

    for (const item of items) {
      assert.equal(typeof item.recallCount, 'number')
      assert.equal(item.updatedAt, item.occurredAt)
    }

    const recent = byId.get('mem_recent_active')
    assert.ok(recent, '应能取到 24h 内被召回的 active 记忆')
    assert.equal(recent.recallCount, 5)
    assert.equal(recent.lastRecalledAt, new Date(NOW - HOUR).toISOString())
    assert.equal(recent.updatedAt, new Date(NOW - 2 * HOUR).toISOString())

    const candidate = byId.get('mem_candidate_3d')
    assert.ok(candidate, '应能取到 3 天前的 candidate 记忆')
    assert.equal(candidate.recallCount, 2)
    assert.equal(candidate.lastRecalledAt, new Date(NOW - 12 * HOUR).toISOString())

    const neverRecalled = byId.get('mem_old_active')
    assert.ok(neverRecalled, '应能取到从未被召回的 active 记忆')
    assert.equal(neverRecalled.recallCount, 0)
    assert.equal(neverRecalled.lastRecalledAt, undefined)
    assert.equal(neverRecalled.updatedAt, new Date(NOW - 15 * DAY).toISOString())
  } finally {
    dispose()
  }
})
