/**
 * 面板查询服务真测试（`MemoryQueryService`）
 *
 * 覆盖：
 *   1. `list`：三视图共享筛选、作用域只收窄、`includeDeleted` 仅管理员、游标分页；
 *   2. `get`：证据 / 修订 / 冲突 / **结构化 `lastRecall`**（不是裸字符串）；
 *   3. `timeline`：按天分桶 + 现实/模拟区分；
 *   4. `graph`：节点带 degree/visibility，边带 scope；
 *   5. `stats`：三组计数 + 异常数；
 *   6. `mutate`：correct / delete / pin 经服务层写回，`CONFLICT_REVISION` 不自动重写；
 *   7. `diagnostics`：`recallPreview` 带完整归因（含 `dropped`）；
 *   8. `changes`：游标语义 + 幽灵记忆防护 + 游标过期返 `INVALID_ARGUMENT`；
 *   9. `egressReceipts`：未接入通道层时返 `UNSUPPORTED_CAPABILITY`（不建临时表凑数）；
 *  10. **§12.2.6 生效校验**：删除前后各跑一次 `diagnostics().recallPreview`，证明"真的不注入了"。
 *
 * 运行：
 *   $env:ELECTRON_RUN_AS_NODE = "1"
 *   & "<DSH>\DeepSeek Harness.exe" --expose-internals tests/memory/query-service.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

import { openMemoryDatabase } from '../../src/infrastructure/storage/db.ts'
import { runMigrations } from '../../src/infrastructure/migrations/runner.ts'
import { toSearchSeg } from '../../src/infrastructure/storage/splitter.ts'
import { createMemoryQueryService } from '../../src/core/memory/query-service.ts'
import { createPlatformSessionMap } from '../../src/core/turn/platform-session-map.ts'
import { handlePanelRequest, PANEL_ROUTES } from '../../src/host/dsh/client-routes.ts'
import { trimChangeLog } from '../../src/core/memory/change-log.ts'
import type { MemoryCachePort } from '../../src/core/memory/lifecycle.ts'
import type { AudienceContext, MemoryScope } from '../../src/contracts/identity.ts'
import type { MemoryId } from '../../src/contracts/common.ts'

const results: { name: string; ok: boolean; detail?: string }[] = []
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
}

const NOW = Date.UTC(2026, 10, 6, 2, 0, 0)
const OWNER: AudienceContext = {
  sessionId: 's-owner',
  personaId: 'default',
  worldId: 'default',
  platform: 'panel',
  contactId: 'ct_a',
  role: 'owner',
}
const ADMIN: AudienceContext = {
  sessionId: 's-admin',
  personaId: 'default',
  worldId: 'default',
  platform: 'panel',
  role: 'panel_admin',
}

interface Fixture {
  readonly dir: string
  readonly db: () => DatabaseSync
  dispose(): void
}

async function setup(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-qs-'))
  const dbPath = join(dir, 'mem.db')
  await runMigrations({ dbPath, backupDir: join(dir, 'backup') })
  const db = openMemoryDatabase({ path: dbPath })
  return {
    dir,
    db: () => db,
    dispose() {
      try {
        db.close()
      } catch {
        // 忽略重复关闭。
      }
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 清理失败不得覆盖断言。
      }
    },
  }
}

function seed(
  db: DatabaseSync,
  input: {
    readonly uid: string
    readonly scope?: MemoryScope
    readonly ownerId?: string | null
    readonly kind?: string
    readonly content: string
    readonly sourceKind?: string
    readonly occurredAt?: number
    readonly importance?: number
    readonly conflictGroup?: string | null
    readonly pinned?: number
    readonly recallCount?: number
    readonly lastRecalledAt?: number | null
  },
): number {
  const info = db
    .prepare(
      `insert into memory
         (mem_uid, scope, scope_owner_id, kind, content, search_seg, occurred_at, recorded_at,
          source_kind, confidence, importance, status, conflict_group, idem_key, created_at, updated_at,
          recall_count, last_recalled_at, pinned)
       values (?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?,?,?)`,
    )
    .run(
      input.uid,
      input.scope ?? 'contact_private',
      input.ownerId === undefined ? 'ct_a' : input.ownerId,
      input.kind ?? 'preference',
      input.content,
      toSearchSeg(input.content),
      input.occurredAt ?? NOW,
      NOW,
      input.sourceKind ?? 'user_message',
      0.9,
      input.importance ?? 3,
      input.conflictGroup ?? null,
      `idem_${input.uid}`,
      NOW,
      NOW,
      input.recallCount ?? 0,
      input.lastRecalledAt ?? null,
      input.pinned ?? 0,
    )
  return Number(info.lastInsertRowid)
}

function recordingCache(): MemoryCachePort & { readonly calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    invalidate(names) {
      calls.push([...names])
      return names
    },
  }
}

// ═══════════════ 1. list：筛选、收窄、分页 ═══════════════
await test('list：三视图共享筛选、作用域只收窄、游标分页', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'm_a', content: '说自己喜欢草莓蛋糕' })
    seed(db, { uid: 'm_b', scope: 'world-public', ownerId: null, kind: 'world_fact', content: '世界公共事实一条' })
    seed(db, { uid: 'm_c', scope: 'contact_private', ownerId: 'ct_other', content: '别人的私密内容' })
    seed(db, { uid: 'm_d', scope: 'group_public', ownerId: 'g_1', kind: 'shared_experience', content: '群里一起聊过' })

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['world-public', 'contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })

    const page = await service.list({}, { limit: 50 })
    assert.ok(page.ok)
    const ids = page.value.items.map((i) => String(i.memoryId)).sort()
    assert.deepEqual(ids, ['m_a', 'm_b'], `只应看到自己的私密与世界公共，实际：${ids.join(',')}`)

    // 收窄：只留 world-public
    const narrowed = await service.list({ scopes: ['world-public'] }, { limit: 50 })
    assert.ok(narrowed.ok)
    assert.deepEqual(narrowed.value.items.map((i) => String(i.memoryId)), ['m_b'])

    // 放宽：面板要求 group_public，但受众没有 → 交集为空 → 空集（不是放开全库）
    const widened = await service.list({ scopes: ['group_public'] }, { limit: 50 })
    assert.ok(widened.ok)
    assert.equal(widened.value.items.length, 0, '面板不能靠传 scope 放大可见范围')

    // 分页：limit=1 走游标
    const first = await service.list({}, { limit: 1 })
    assert.ok(first.ok)
    assert.equal(first.value.items.length, 1)
    assert.ok(first.value.nextCursor !== undefined)
    const second = await service.list({}, { limit: 1, cursor: first.value.nextCursor })
    assert.ok(second.ok)
    assert.notEqual(String(second.value.items[0]?.memoryId), String(first.value.items[0]?.memoryId))
    // 非法游标
    const bad = await service.list({}, { limit: 1, cursor: 'not-a-cursor' })
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.equal(bad.error.code, 'INVALID_ARGUMENT')
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 2. get：结构化 lastRecall ═══════════════
await test('get：证据/修订/冲突/结构化 lastRecall 都拿得到', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    const id = seed(db, {
      uid: 'm_get',
      content: '她说喜欢芋泥波波奶茶',
      conflictGroup: 'cg_1',
      importance: 5,
    })
    seed(db, { uid: 'm_conflict', content: '她又说其实喜欢红茶', conflictGroup: 'cg_1' })
    db.prepare(
      `insert into memory_evidence (memory_id, ev_kind, ref_id, quote, trust_level, captured_at, message_id)
       values (?, 'raw-message', 'msg_1', '她说喜欢芋泥波波奶茶', 'user-request', ?, 'msg_1')`,
    ).run(id, NOW)
    db.prepare(
      `insert into memory_recall_log
         (memory_id, session_id, query, score, rel, imp, decay, boost, coverage, rank_norm, bm25,
          age_days, half_life_days, path, matched_seg, rank, injected, notes, created_at)
       values (?, 's1', '奶茶', 0.42, 0.61, 0.78, 0.9, 0.1, 0.5, 0.33, -1.2, 3, 30,
               'keyword-fts', '奶茶', 1, 1, 'same-day-context', ?)`,
    ).run(id, NOW)

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })
    const detail = await service.get('m_get' as MemoryId)
    assert.ok(detail.ok, detail.ok ? '' : detail.error.message)
    const value = detail.value
    assert.equal(value.contentFull, '她说喜欢芋泥波波奶茶')
    assert.ok(value.evidence.length >= 1)
    assert.equal(value.evidence[0]?.trustLevel, 'user-request')
    assert.deepEqual(value.conflictsWith.map(String), ['m_conflict'])
    assert.equal(value.conflictCount, 1)

    // lastRecall 必须是结构化对象，不是字符串
    assert.ok(value.lastRecall !== undefined, 'lastRecall 必须存在')
    const lr = value.lastRecall
    assert.equal(typeof lr, 'object')
    assert.equal(lr.path, 'keyword-fts')
    assert.deepEqual(lr.matchedTerms, ['奶茶'])
    assert.equal(lr.factors.score, 0.42)
    assert.equal(lr.factors.relevance, 0.61)
    assert.equal(lr.factors.coverage, 0.5)
    assert.equal(lr.factors.rankNorm, 0.33)
    assert.equal(lr.factors.bm25, -1.2)
    assert.equal(lr.factors.halfLifeDays, 30)
    assert.deepEqual(lr.notes, ['same-day-context'])
    assert.equal(lr.injected, true)
    assert.ok(typeof lr.at === 'string' && lr.at.includes('T'))

    // 不可见的记忆 → NOT_FOUND（不泄露存在性）
    const hidden = await service.get('m_c' as MemoryId)
    assert.equal(hidden.ok, false)
    if (!hidden.ok) assert.equal(hidden.error.code, 'NOT_FOUND')
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 3. timeline / 4. graph / 5. stats ═══════════════
await test('星图来源区分确认、推断和未知，排除历史软删除', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    const service = createMemoryQueryService({ getDb: fx.db, identityIds: () => ({ personaId: 'default', worldId: 'default' }) })
    for (const uid of ['verified', 'inferred', 'ambiguous', 'unknown', 'hidden']) {
      seed(db, { uid, content: uid, ownerId: uid === 'unknown' ? 'p-unbound' : 'p-linked' })
    }
    db.prepare("update memory set session_id = 'only-bili' where mem_uid = 'verified'").run()
    db.prepare("update memory set session_id = 'multiple' where mem_uid = 'ambiguous'").run()
    db.prepare("update memory set deleted_at = ? where mem_uid = 'hidden'").run(NOW)
    db.prepare("insert into companion_person (person_id, created_at, updated_at) values ('p-linked', ?, ?)").run(NOW, NOW)
    const addAccount = db.prepare(`insert into companion_person_link
      (platform, platform_uid, person_id, created_at, updated_at) values (?, ?, 'p-linked', ?, ?)`)
    addAccount.run('bilibili', '10001', NOW, NOW)
    addAccount.run('qq', '10002', NOW, NOW)

    // 老库尚未装配通道映射时，面板仍能显示推断来源。
    const legacy = await service.graphOverview!({}, { limit: 20 })
    assert.ok(legacy.ok)
    assert.equal(legacy.value.nodes.find((node) => node.id === 'verified')?.sourcePrecision, 'inferred')

    const sessions = createPlatformSessionMap(db, { now: () => NOW })
    sessions.bind('bilibili:dm:10001', 'only-bili')
    sessions.bind('bilibili:dm:10001-alias', 'multiple')
    sessions.bind('snowluma:private:10002', 'multiple')
    const result = await service.graphOverview!({}, { limit: 20 })
    assert.ok(result.ok)
    assert.deepEqual(result.value.nodes.map(({ id, platform, sourcePrecision, target }) => [id, platform, sourcePrecision, target]), [
      ['verified', 'bilibili', 'verified', '私聊 10001'],
      ['inferred', 'bilibili / qq', 'inferred', undefined],
      ['ambiguous', 'bilibili / qq-snowluma', 'inferred', undefined],
      ['unknown', undefined, undefined, undefined],
    ])
  } finally {
    fx.dispose()
  }
})

await test('全量星图逐页聚合当前人设与世界，仅可信管理会话可读', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'overview_owner_a', content: '联系人 A', ownerId: 'contact_a' })
    seed(db, { uid: 'overview_owner_b', content: '联系人 B', ownerId: 'contact_b' })
    seed(db, { uid: 'overview_group', content: '群聊记忆', scope: 'group_public', ownerId: 'group_a' })
    seed(db, { uid: 'overview_public', content: '公共记忆', scope: 'world-public', ownerId: null })
    seed(db, { uid: 'overview_platform', content: '平台交互', scope: 'platform_interaction', ownerId: 'platform_a' })
    seed(db, { uid: 'overview_other_world', content: '另一个世界' })
    seed(db, { uid: 'overview_other_persona', content: '另一个人设' })
    seed(db, { uid: 'overview_deleted', content: '删除的记忆' })
    db.prepare("update memory set status = 'candidate' where mem_uid = 'overview_owner_b'").run()
    db.prepare("update memory set status = 'archived', archived = 1 where mem_uid = 'overview_platform'").run()
    db.prepare("update memory set world_id = 'world_b' where mem_uid = 'overview_other_world'").run()
    db.prepare("update memory set persona_id = 'persona_b' where mem_uid = 'overview_other_persona'").run()
    db.prepare("update memory set status = 'deleted' where mem_uid = 'overview_deleted'").run()

    const addLink = db.prepare(
      `insert into memory_link (src_type, src_id, dst_type, dst_id, relation, scope, source, confidence, created_at)
       values ('memory', ?, ?, ?, 'related', 'contact_private', 'derived', 0.8, ?)`,
    )
    addLink.run('overview_owner_a', 'memory', 'overview_owner_b', NOW)
    addLink.run('overview_owner_a', 'place', 'isolated-exhibit', NOW)
    addLink.run('overview_owner_a', 'memory', 'overview_other_world', NOW)
    addLink.run('overview_owner_a', 'memory', 'overview_other_persona', NOW)
    addLink.run('overview_owner_a', 'memory', 'overview_deleted', NOW)
    for (let i = 0; i < 15; i++) addLink.run('overview_owner_a', 'place', `isolated-exhibit-${i}`, NOW)

    let worldId = 'default'
    const service = createMemoryQueryService({ getDb: fx.db, identityIds: () => ({ personaId: 'default', worldId }) })
    let currentViewer:string|undefined = 'contact_a'
    const visible = createMemoryQueryService({getDb:fx.db,identityIds:()=>({personaId:'default',worldId}),
      panelViewer:()=>currentViewer?{kind:'contact',id:currentViewer}:undefined})
    db.prepare("update memory set archived = 1 where mem_uid = 'overview_owner_a'").run()
    assert.ok((await visible.get('overview_owner_a' as MemoryId)).ok)
    assert.equal((await visible.get('overview_owner_b' as MemoryId)).ok,false)
    const first = await visible.graphOverview!({}, {limit:1},'visible')
    assert.ok(first.ok && first.value.nextCursor)
    const contacts = await visible.graphOverview!({}, {limit:100},'visible')
    assert.ok(contacts.ok)
    assert.equal(contacts.value.nodes.find(n=>n.id==='overview_owner_a')?.archived,true)
    db.prepare("update memory set archived = 0 where mem_uid = 'overview_owner_a'").run()
    const idsVisible=contacts.value.nodes.map(n=>n.id)
    assert.ok(idsVisible.includes('overview_owner_a') && idsVisible.includes('overview_public'))
    assert.ok(!idsVisible.includes('overview_owner_b') && !idsVisible.includes('overview_group'))
    assert.ok(!contacts.value.edges.some(e=>e.to==='overview_owner_b'))
    currentViewer='contact_b'
    assert.equal((await visible.graphOverview!({}, {limit:1,cursor:first.value.nextCursor},'visible')).ok,false)
    currentViewer=undefined
    const pub=await visible.graphOverview!({}, {limit:100},'visible')
    assert.ok(pub.ok && pub.value.nodes.every(n=>!n.id.startsWith('overview_owner')))
    const graphOverview = service.graphOverview!
    const ids: string[] = []
    const edgeTargets: string[] = []
    let cursor: string | undefined
    let firstCursor: string | undefined
    let edgesOnly = false
    for (let iteration = 0; iteration < 10; iteration++) {
      const result = await graphOverview({ personaId: '*', worldId: 'world_b', includeDeleted: true }, {
        limit: 1,
        ...(cursor === undefined ? {} : { cursor }),
      })
      assert.ok(result.ok)
      const memoryNodes = result.value.nodes.filter((node) => node.kind === 'memory')
      ids.push(...memoryNodes.map(({ id }) => id))
      edgeTargets.push(...result.value.edges.map(({ to }) => to))
      edgesOnly ||= memoryNodes.length === 0 && result.value.edges.length > 0
      cursor = result.value.nextCursor
      firstCursor ??= cursor
      if (cursor === undefined) break
    }
    assert.equal(cursor, undefined)
    assert.deepEqual(ids, ['overview_owner_a', 'overview_owner_b', 'overview_group', 'overview_public', 'overview_platform'])
    assert.equal(edgeTargets.length, 17)
    assert.equal(new Set(edgeTargets).size, 17)
    assert.deepEqual(edgeTargets.filter((target) => target.startsWith('overview_')), ['overview_owner_b'])
    assert.ok(edgeTargets.includes('place:isolated-exhibit'))
    assert.ok(edgesOnly)

    const candidate = await graphOverview({ status: ['candidate'] }, { limit: 100 })
    assert.ok(candidate.ok)
    assert.deepEqual(candidate.value.nodes.map(({ id }) => id), ['overview_owner_b'])
    assert.deepEqual(candidate.value.edges, [])
    const deleted = await graphOverview({ status: ['deleted'], includeDeleted: true }, { limit: 100 })
    assert.deepEqual(deleted, { ok: true, value: { nodes: [], edges: [] } })
    worldId = 'world_b'
    assert.ok(firstCursor)
    const switched = await graphOverview({}, { limit: 1, cursor: firstCursor })
    assert.ok(!switched.ok)
    assert.equal(switched.error.code, 'INVALID_ARGUMENT')
    worldId = 'default'

    const request = {
      channel: 'http' as const, method: 'GET', path: PANEL_ROUTES.memoryGraph,
      headers: {}, query: { all: '1' }, sessionId: 'owner',
    }
    const deps = {
      auth: {
        allowedOrigins: [],
        roleOfSession: (session: string) => session === 'guest' ? 'guest' as const : 'owner' as const,
        isExplicitOwnerSession: (session: string) => session === 'owner',
      },
      api: { memory: service },
    }
    assert.equal((await handlePanelRequest({ ...request, sessionSource: 'auth-cookie-degraded' }, deps)).status, 403)
    assert.equal((await handlePanelRequest({ ...request, sessionId: 'guest', sessionSource: 'host-verified' }, deps)).status, 403)
    assert.equal((await handlePanelRequest({ ...request, sessionId: undefined }, deps)).status, 401)
    assert.equal((await handlePanelRequest({ ...request, sessionSource: 'session-cookie' }, deps)).status, 200)
    const ownerGraph = await handlePanelRequest({ ...request, sessionSource: 'host-verified' }, deps)
    assert.equal(ownerGraph.status, 200)
    assert.ok(JSON.stringify(ownerGraph.body).includes('overview_owner_b'))
    const rootGraph = await handlePanelRequest({
      ...request, sessionSource: 'host-verified', query: { all: '1', rootUid: 'overview_other_persona' },
    }, deps)
    assert.equal(rootGraph.status, 400)
    const regularGraph = await handlePanelRequest({
      ...request, sessionSource: 'host-verified', query: {},
    }, deps)
    assert.equal(regularGraph.status, 200)
    assert.ok(!JSON.stringify(regularGraph.body).includes('overview_owner_a'))
    assert.ok(JSON.stringify(regularGraph.body).includes('overview_public'))
  } finally {
    fx.dispose()
  }
})

await test('timeline：按天分桶且区分现实/模拟；graph 带 degree/visibility；stats 计数', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 't_real', content: '用户亲口说的日常', sourceKind: 'user_message', occurredAt: NOW })
    seed(db, {
      uid: 't_sim',
      content: '生活账本里的模拟经历',
      sourceKind: 'life_ledger',
      kind: 'life_event',
      occurredAt: NOW - 86_400_000,
    })
    const idReal = seed(db, { uid: 't_real2', content: '另一条现实记录', occurredAt: NOW })
    db.prepare(
      `insert into memory_link (src_type, src_id, dst_type, dst_id, relation, scope, source, confidence, created_at)
       values ('memory', 't_real2', 'place', 'place_home', 'located_at', 'contact_private', 'extraction', 0.8, ?)`,
    ).run(NOW)

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })

    const timeline = await service.timeline({}, { limit: 10 })
    assert.ok(timeline.ok)
    assert.equal(timeline.value.items.length, 2, '两条记忆分属两天 → 两个桶')
    const origins = timeline.value.items.flatMap((bucket) => bucket.items.map((i) => i.origin))
    assert.ok(origins.includes('real') && origins.includes('simulated'), `应区分现实/模拟，实际：${origins.join(',')}`)

    const graph = await service.graph({}, { rootUid: 't_real2', depth: 1, nodeLimit: 20 })
    assert.ok(graph.ok)
    assert.ok(graph.value.nodes.length >= 2, '应有记忆节点 + 地点节点')
    const place = graph.value.nodes.find((n) => n.id === 'place_home')
    assert.ok(place !== undefined)
    assert.equal(place.kind, 'place')
    assert.ok(place.visibility !== undefined, '节点必须带可见范围')
    const memNode = graph.value.nodes.find((n) => n.id === 't_real2')
    assert.ok(memNode !== undefined)
    assert.equal(memNode.kind, 'memory')
    assert.ok(graph.value.edges.length >= 1)
    assert.equal(graph.value.edges[0]?.scope, 'contact_private')
    void idReal

    const stats = await service.stats()
    assert.ok(stats.ok)
    assert.ok(Object.keys(stats.value.byScope).length >= 1)
    assert.ok(Object.keys(stats.value.byKind).length >= 1)
    assert.ok(stats.value.byStatus['active'] !== undefined)
    assert.equal(stats.value.anomalies.disputed, 0)
  } finally {
    fx.dispose()
  }
})

await test('recalled_desc：按召回次数/最近召回/ID 稳定分页；stats 给出 pinned 与 recallTotal', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'r_b', content: '召回最多且最近', recallCount: 5, lastRecalledAt: NOW, pinned: 1 })
    seed(db, { uid: 'r_a', content: '召回最多、稍早一点', recallCount: 5, lastRecalledAt: NOW - 1_000, pinned: 1 })
    seed(db, { uid: 'r_c', content: '召回最多但从未记时间', recallCount: 5, lastRecalledAt: null })
    seed(db, { uid: 'r_d', content: '召回两次，先落库', recallCount: 2, lastRecalledAt: NOW })
    seed(db, { uid: 'r_e', content: '召回两次，后落库', recallCount: 2, lastRecalledAt: NOW })
    seed(db, { uid: 'r_f', content: '从未召回', recallCount: 0, lastRecalledAt: null })
    seed(db, { uid: 'r_deleted', content: '已删除但计数很高', recallCount: 100, lastRecalledAt: NOW, pinned: 1 })
    db.prepare("update memory set deleted_at = ? where mem_uid = 'r_deleted'").run(NOW)

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })

    const ids: string[] = []
    let cursor: string | undefined
    for (let iteration = 0; iteration < 10; iteration++) {
      const page = await service.list({ sort: 'recalled_desc' }, {
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      })
      assert.ok(page.ok, page.ok ? '' : page.error.message)
      ids.push(...page.value.items.map((item) => String(item.memoryId)))
      cursor = page.value.nextCursor
      if (cursor === undefined) break
    }
    /*
     * 期望顺序 = `recall_count desc, coalesce(last_recalled_at, -1) desc, id asc`：
     * 召回 5 次的 r_b (NOW) → r_a (NOW-1000) → r_c（从未召回，用整数哨兵 -1 排在同组最末）
     * → 召回 2 次的 r_d、r_e（时间打平，按 id 升序）→ 从未召回的 r_f。
     *
     * 早期实现用 `coalesce(last_recalled_at, '')` 当哨兵，SQLite 的
     * 「NULL < INTEGER < … < TEXT」类型排序把空串排到整数**之后**，于是 r_c 被排到最前；
     * 那个哨兵还有个更难发现的副作用：keyset 里 `last_recalled_at = ''` 永不成立，
     * 翻页卡在边界行上。改用 -1 之后两边一致。
     */
    assert.deepEqual(ids, ['r_b', 'r_a', 'r_c', 'r_d', 'r_e', 'r_f'], '排序与 keyset 翻页不得重复或跳过')
    assert.equal(new Set(ids).size, ids.length)

    const stats = await service.stats()
    assert.ok(stats.ok)
    // 已删除的 r_deleted（pinned=1、recall_count=100）不得计入。
    assert.equal(stats.value.pinned, 2)
    assert.equal(stats.value.recallTotal, 19)
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 6. mutate：写回 + 乐观锁 ═══════════════
await test('mutate：correct/delete 经服务层写回，修订号不匹配返 CONFLICT_REVISION', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'm_mut', content: '旧的写法：喜欢草莓' })
    const before = db.prepare(`select revision from memory where mem_uid='m_mut'`).get() as { revision: number }

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }), cache: recordingCache() })

    // 过期修订号 → CONFLICT_REVISION，且数据不变
    const stale = await service.mutate(
      { action: 'correct', memoryId: 'm_mut' as MemoryId, content: '乱改', reason: 'x', expectedRevision: before.revision - 1 },
      OWNER,
    )
    assert.equal(stale.ok, false)
    if (!stale.ok) assert.equal(stale.error.code, 'CONFLICT_REVISION')
    assert.equal(
      (db.prepare(`select content from memory where mem_uid='m_mut'`).get() as { content: string }).content,
      '旧的写法：喜欢草莓',
    )

    // 正确修订号 → 成功，且索引同步（新词可检索、旧词不可）
    const corrected = await service.mutate(
      { action: 'correct', memoryId: 'm_mut' as MemoryId, content: '其实喜欢红茶', reason: '用户纠正', expectedRevision: before.revision },
      OWNER,
    )
    assert.ok(corrected.ok, corrected.ok ? '' : corrected.error.message)
    assert.equal(corrected.value.revision, before.revision + 1)
    const hit = (q: string): number =>
      Number(
        (
          db
            .prepare(
              `select count(*) as c from memory_fts f join memory m on m.id = f.rowid
               where memory_fts match ? and m.mem_uid='m_mut'`,
            )
            .get(toSearchSeg(q).split(' ').filter((g) => Array.from(g).length >= 2).map((g) => `"${g}"`).join(' OR ')) as {
            c: number
          }
        ).c,
      )
    assert.equal(hit('红茶'), 1, '纠正后新词必须能检索')
    assert.equal(hit('草莓'), 0, '纠正后旧词必须检索不到')

    // 删除：必须带修订号，删完 detail 变 NOT_FOUND（不再出现在面板）
    const del = await service.mutate(
      { action: 'delete', memoryId: 'm_mut' as MemoryId, reason: '用户要求删除', expectedRevision: corrected.value.revision },
      OWNER,
    )
    assert.ok(del.ok, del.ok ? '' : del.error.message)
    const gone = await service.get('m_mut' as MemoryId)
    assert.equal(gone.ok, false)
    if (!gone.ok) assert.equal(gone.error.code, 'NOT_FOUND')
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 7 + 10. diagnostics / recallPreview / 生效校验 ═══════════════
await test('diagnostics：recallPreview 带归因；删除前后对比证明"真的不注入了"（§12.2.6）', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'rp_target', content: '周末去海边散步遇到下雨', importance: 4 })
    seed(db, { uid: 'rp_other', content: '海边那家店很好吃', kind: 'shared_experience' })

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })

    // 前置：先跑一次召回并落日志，让 lastRecall 有真值
    const before = await service.diagnostics({ text: '海边' })
    assert.ok(before.ok, before.ok ? '' : before.error.message)
    const preview = before.value.recallPreview
    assert.ok(preview !== undefined, 'diagnostics 必须返回 recallPreview')
    assert.equal(preview.query, '海边')
    assert.ok(preview.visibleScopes.includes('contact_private'))
    assert.ok(preview.candidates.length >= 1)
    const injectedBefore = preview.injected.map((i) => String(i.memoryId))
    assert.ok(injectedBefore.includes('rp_target'), `删除前应注入目标，实际：${injectedBefore.join(',')}`)
    assert.ok(preview.usedChars > 0)
    // 每条候选都带完整打分明细
    for (const candidate of preview.candidates) {
      assert.ok(typeof candidate.factors.score === 'number')
      assert.ok(typeof candidate.factors.relevance === 'number')
      assert.ok(typeof candidate.path === 'string')
    }

    // 执行删除，再用同参复验
    const row = db.prepare(`select revision from memory where mem_uid='rp_target'`).get() as { revision: number }
    const del = await service.mutate(
      { action: 'delete', memoryId: 'rp_target' as MemoryId, reason: '生效校验', expectedRevision: row.revision },
      OWNER,
    )
    assert.ok(del.ok, del.ok ? '' : del.error.message)

    const after = await service.diagnostics({ text: '海边' })
    assert.ok(after.ok)
    const injectedAfter = after.value.recallPreview?.injected.map((i) => String(i.memoryId)) ?? []
    assert.ok(!injectedAfter.includes('rp_target'), '删除后不得再被注入 —— 这才是"已生效"')
    const stillCandidate = after.value.recallPreview?.candidates.some((c) => String(c.memoryId) === 'rp_target') ?? false
    assert.equal(stillCandidate, false, '已删记忆不应再出现在候选里')

    // 索引健康与污染候选字段必须在
    assert.ok(after.value.indexHealth.fts.length > 0)
    assert.ok(Array.isArray(after.value.quarantinedCandidates))
    assert.equal(after.value.providers[0]?.authority, 'authoritative')
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 8. changes：游标 + 幽灵防护 + 过期 ═══════════════
await test('changes：逐条可见、删除归入 deletes、游标过期返 INVALID_ARGUMENT', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'c_a', content: '增量一' })
    seed(db, { uid: 'c_b', content: '增量二' })

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })

    const first = await service.changes('0')
    assert.ok(first.ok, first.ok ? '' : first.error.message)
    assert.ok(first.value.upserts.length >= 2)
    assert.equal(first.value.deletes.length, 0)
    assert.equal(first.value.resyncRequired, false)
    const cursor = first.value.cursor

    // 后台改一条、删一条
    const rowB = db.prepare(`select revision from memory where mem_uid='c_b'`).get() as { revision: number }
    db.prepare(`update memory set content=?, search_seg=?, revision=revision+1, updated_at=? where mem_uid='c_b'`)
      .run('增量二改过', toSearchSeg('增量二改过'), NOW + 1)
    const rowA = db.prepare(`select revision from memory where mem_uid='c_a'`).get() as { revision: number }
    const del = await service.mutate(
      { action: 'delete', memoryId: 'c_a' as MemoryId, reason: '增量删除', expectedRevision: rowA.revision },
      OWNER,
    )
    assert.ok(del.ok)

    const second = await service.changes(cursor)
    assert.ok(second.ok, second.ok ? '' : second.error.message)
    assert.ok(second.value.deletes.map(String).includes('c_a'), '删除必须出现在 deletes 里')
    assert.ok(
      !second.value.upserts.some((u) => String(u.memoryId) === 'c_a'),
      '已删记忆绝不能出现在 upserts 里（幽灵记忆）',
    )
    void rowB

    // 游标过期：**必须走 trimChangeLog 落水位**（直接 delete 表不会写水位，等于伪造场景）
    trimChangeLog(db, 999)
    const stale = await service.changes('1')
    assert.equal(stale.ok, false, '过期游标必须被拒，不得静默从头开始')
    if (!stale.ok) assert.equal(stale.error.code, 'INVALID_ARGUMENT')
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 9. egressReceipts：不建临时表 ═══════════════
await test('egressReceipts：未接入通道层时返 UNSUPPORTED_CAPABILITY', async () => {
  const fx = await setup()
  try {
    const service = createMemoryQueryService({ getDb: fx.db })
    const result = await service.egressReceipts({}, { limit: 10 })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.error.code, 'UNSUPPORTED_CAPABILITY')
      assert.equal(result.error.detail?.['capability'], 'egressReceipts')
    }
    // 记忆库里不应该有回执表（不建临时表凑数）
    const tables = fx
      .db()
      .prepare(`select name from sqlite_master where type='table' and name like '%receipt%'`)
      .all() as { name: string }[]
    assert.deepEqual(tables, [], '不得为出站回执建表')
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 11. 管理员可见性 ═══════════════
await test('includeDeleted：非管理员被忽略，管理员可看已删', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'd_admin', content: '会被删掉的记忆' })
    const row = db.prepare(`select revision from memory where mem_uid='d_admin'`).get() as { revision: number }

    const ownerService = createMemoryQueryService({ getDb: fx.db })
    const adminService = createMemoryQueryService({
      getDb: fx.db,
      resolveScopes: (audience) =>
        audience.role === 'panel_admin'
          ? { scopes: ['contact_private', 'world-public'] as MemoryScope[], contactId: 'ct_a' }
          : { scopes: ['contact_private'] as MemoryScope[], contactId: 'ct_a' },
    })

    const del = await adminService.mutate(
      { action: 'delete', memoryId: 'd_admin' as MemoryId, reason: '可见性测试', expectedRevision: row.revision },
      ADMIN,
    )
    assert.ok(del.ok, del.ok ? '' : del.error.message)

    // 默认（不含已删）→ 看不到
    const plain = await ownerService.list({}, { limit: 10 })
    assert.ok(plain.ok)
    assert.equal(plain.value.items.some((i) => String(i.memoryId) === 'd_admin'), false)

    // 明确 includeDeleted 且要求 status 含 deleted → 能看到
    const withDeleted = await adminService.list({ includeDeleted: true, status: ['deleted'] }, { limit: 10 })
    assert.ok(withDeleted.ok)
    assert.equal(withDeleted.value.items.some((i) => String(i.memoryId) === 'd_admin'), true)
  } finally {
    fx.dispose()
  }
})

// ═══════════════ 11. 翻页/游标/merge 的回归 ═══════════════

await test('游标契约：排序不匹配、键数不对、非数字键一律 INVALID_ARGUMENT（不是崩成 500）', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    for (let i = 0; i < 6; i++) seed(db, { uid: `c_${String(i)}`, content: `游标样本 ${String(i)}`, occurredAt: NOW - i })
    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })
    const encode = (parts: readonly string[]): string => Buffer.from(parts.join('|'), 'utf8').toString('base64url')

    const mismatched = await service.list({ sort: 'updated_desc' }, { limit: 2, cursor: encode(['v1', 'occurred_desc', String(NOW), '1']) })
    assert.equal(mismatched.ok, false, '游标排序与请求排序不一致必须拒绝')
    if (!mismatched.ok) {
      assert.equal(mismatched.error.code, 'INVALID_ARGUMENT')
      assert.match(mismatched.error.message, /sort/)
    }

    const shortKeys = await service.list({ sort: 'occurred_desc' }, { limit: 2, cursor: encode(['v1', 'occurred_desc', String(NOW)]) })
    assert.equal(shortKeys.ok, false, '缺 id 决胜键的游标必须拒绝')
    if (!shortKeys.ok) assert.equal(shortKeys.error.code, 'INVALID_ARGUMENT')

    const notNumeric = await service.list({ sort: 'occurred_desc' }, { limit: 2, cursor: encode(['v1', 'occurred_desc', '2026-11-07', '1']) })
    assert.equal(notNumeric.ok, false, '日期串当毫秒时间戳必须拒绝，而不是静默空页')
    if (!notNumeric.ok) assert.equal(notNumeric.error.code, 'INVALID_ARGUMENT')

    // 合法游标照常翻页，且两页不重叠。
    const first = await service.list({ sort: 'occurred_desc' }, { limit: 3 })
    assert.ok(first.ok && first.value.nextCursor !== undefined)
    const second = await service.list({ sort: 'occurred_desc' }, { limit: 3, cursor: first.value.nextCursor })
    assert.ok(second.ok)
    const seen = new Set(first.value.items.map((i) => String(i.memoryId)))
    assert.equal(second.value.items.some((i) => seen.has(String(i.memoryId))), false, '第二页不得重复第一页')
    assert.equal(second.value.items.length, 3, '第二页不得漏行')
  } finally {
    fx.dispose()
  }
})

await test('timeline：第二页接着往下走，且 hiddenPrivateCount 原样透传', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    // 6 个不同的天 → 6 个桶，limit=2 时至少能翻三页。
    for (let i = 0; i < 6; i++) {
      seed(db, { uid: `tl_${String(i)}`, content: `第 ${String(i)} 天的事`, occurredAt: NOW - i * 86_400_000 })
    }
    // 别人的私聊：可见性上"看不见"，但数量要如实报出来。
    seed(db, { uid: 'tl_other', content: '别人的私聊', ownerId: 'ct_other', occurredAt: NOW - 86_400_000 })

    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })

    const dayKeys: string[] = []
    let cursor: string | undefined
    for (let round = 0; round < 6; round += 1) {
      const page = await service.timeline({}, { limit: 2, ...(cursor === undefined ? {} : { cursor }) })
      assert.ok(page.ok, page.ok ? '' : page.error.message)
      dayKeys.push(...page.value.items.map((bucket) => bucket.dayKey))
      assert.equal(page.value.hiddenPrivateCount, 1, '隐藏的私聊只给数字，且每一页都要带上')
      cursor = page.value.nextCursor
      if (cursor === undefined) break
    }
    assert.equal(new Set(dayKeys).size, dayKeys.length, '时间线翻页不得重复桶')
    assert.equal(dayKeys.length, 6, `六个桶都要拿到，实际：${dayKeys.join(',')}`)

    // 没有隐藏私聊时不出现该字段（`>0 才出现` 的约定）。
    db.prepare("update memory set scope = 'world-public', scope_owner_id = null where mem_uid = 'tl_other'").run()
    const clean = await service.timeline({}, { limit: 2 })
    assert.ok(clean.ok)
    assert.equal(clean.value.hiddenPrivateCount, undefined)
  } finally {
    fx.dispose()
  }
})

await test('mutate.merge：memoryIds 缺失/非数组/不足两条 → INVALID_ARGUMENT；越界的 id 不写库', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    const idA = seed(db, { uid: 'm_a', content: '合并源 A' })
    const idB = seed(db, { uid: 'm_b', content: '合并源 B' })
    // 别人的私聊：scope/visibility 校验必须覆盖**每一个** id，不能只看第一个。
    const idForeign = seed(db, { uid: 'm_foreign', content: '别人的记忆', ownerId: 'ct_other' })
    const service = createMemoryQueryService({ getDb: fx.db, resolveScopes: () => ({
      scopes: ['contact_private'] as MemoryScope[],
      contactId: 'ct_a',
    }) })
    const revisionOf = (memUid: string): number =>
      Number((db.prepare('select revision from memory where mem_uid = ?').get(memUid) as { revision: number }).revision)

    const missing = await service.mutate({ action: 'merge' } as never, ADMIN)
    assert.equal(missing.ok, false, '缺 memoryIds 必须是 4xx，不能抛 TypeError 崩成 500')
    if (!missing.ok) assert.equal(missing.error.code, 'INVALID_ARGUMENT')

    const notArray = await service.mutate({ action: 'merge', memoryIds: 'm_a' } as never, ADMIN)
    assert.equal(notArray.ok, false)
    if (!notArray.ok) assert.equal(notArray.error.code, 'INVALID_ARGUMENT')

    const single = await service.mutate(
      { action: 'merge', memoryIds: [`m_a:${String(idA)}` as MemoryId], targetUid: 'm_a' } as never,
      ADMIN,
    )
    assert.equal(single.ok, false, '不足两条无从合并')
    if (!single.ok) assert.equal(single.error.code, 'INVALID_ARGUMENT')

    // A 与 B 合法，但混进别人的 id → 整单拒绝，且不得改动任何一行。
    const before = db.prepare('select mem_uid, content from memory order by mem_uid').all()
    const mixed = await service.mutate(
      {
        action: 'merge',
        memoryIds: [`m_a:${String(idA)}` as MemoryId, `m_foreign:${String(idForeign)}` as MemoryId],
        targetUid: 'm_a',
      } as never,
      ADMIN,
    )
    assert.equal(mixed.ok, false, '不可见的 id 混进来必须整体拒绝')
    assert.notEqual(mixed.error.code, 'INVALID_ARGUMENT', '这是权限问题而不是参数问题')
    const after = db.prepare('select mem_uid, content from memory order by mem_uid').all()
    assert.deepEqual(after, before, '被拒绝的合并不得留下半截写入')
  } finally {
    fx.dispose()
  }
})

await test('viewers：同一个人多条私聊/跨类型记忆严格去重，排除已删除与占位 ID，且返回计数与排序', async () => {
  const fx = await setup()
  try {
    const db = fx.db()
    seed(db, { uid: 'v_1', content: '主人偏好 1', scope: 'contact_private', ownerId: 'p-owner', kind: 'preference' })
    seed(db, { uid: 'v_2', content: '主人事件 2', scope: 'contact_private', ownerId: 'p-owner', kind: 'life_event' })
    seed(db, { uid: 'v_3', content: '主人事实 3', scope: 'contact_private', ownerId: 'p-owner', kind: 'user_fact' })
    seed(db, { uid: 'v_4', content: '主人平台互动 4', scope: 'platform_interaction', ownerId: 'p-owner', kind: 'life_event' })
    seed(db, { uid: 'v_5', content: '群聊消息 1', scope: 'group_public', ownerId: 'grp-100', kind: 'life_event' })
    seed(db, { uid: 'v_6', content: '群聊消息 2', scope: 'group_public', ownerId: 'grp-100', kind: 'user_fact' })
    seed(db, { uid: 'v_7', content: '占位异常行', scope: 'contact_private', ownerId: 'p-0', kind: 'user_fact' })
    const deletedId = seed(db, { uid: 'v_8', content: '已删测试联系人', scope: 'contact_private', ownerId: 'p-999000111', kind: 'user_fact' })
    db.prepare('update memory set deleted_at = ? where id = ?').run(NOW, deletedId)
    seed(db, { uid: 'v_9', content: '朋友私聊', scope: 'contact_private', ownerId: 'p-friend-1', kind: 'user_fact' })
    const service = createMemoryQueryService({
      getDb: fx.db,
      identityIds: () => ({ personaId: 'default', worldId: 'default' }),
      labelFor: (ownerId) => ownerId === 'grp-100' ? '测试小群' : ownerId === 'p-friend-1' ? '小舟' : undefined,
      relationTierFor: (ownerId) => ownerId === 'p-friend-1' ? 'friend' : undefined,
    })
    const res = await service.viewers!()
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.value.items.length, 3, '同一 contact 与 group 必须严格去重且排除已删/占位 ID')
      assert.equal(res.value.items[0]?.id, 'p-owner', '主人必须排在第一位')
      assert.equal(res.value.items[0]?.relationTier, 'owner')
      assert.equal(res.value.items[0]?.label, '主人')
      assert.equal(res.value.items[0]?.count, 4)
      assert.equal(res.value.items[1]?.id, 'p-friend-1', '朋友应排在群聊之前')
      assert.equal(res.value.items[1]?.relationTier, 'friend')
      assert.equal(res.value.items[1]?.label, '小舟')
      assert.equal(res.value.items[2]?.id, 'grp-100')
      assert.equal(res.value.items[2]?.label, '测试小群')
      assert.equal(res.value.items[2]?.count, 2)
    }
  } finally {
    fx.dispose()
  }
})

// ─────────────────────────── 汇总 ───────────────────────────
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail === undefined ? '' : `\n        ${r.detail}`}`)
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${String(results.length - failed.length)}/${String(results.length)} passed`)
if (failed.length > 0) process.exitCode = 1
