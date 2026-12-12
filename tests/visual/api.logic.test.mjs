/**
 * 面板数据层纯逻辑单测（不需要宿主、不需要浏览器）
 *
 * 覆盖两处最容易出错、又最难在界面上验证的东西：
 *   1. `decideSync()` —— 增量同步三选一（resync / pull-more / apply-incremental）；
 *   2. 乐观锁票 —— `newMutationTicket()` 的键唯一性与 `expectedRevision` 透传。
 *
 * 跑法：node --experimental-strip-types --test tests/visual/api.logic.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { decideSync, newMutationTicket } from '../../client/api/transport.ts'
import { routeUrl } from '../../client/api/routes.ts'
import { readAllMemoryGraph } from '../../client/api/memory.ts'

test('memoryGraph：允许显式查询候选状态并保留图谱参数', () => {
  const url = new URL(routeUrl('graph', { status: 'candidate', depth: 1, nodeLimit: 40 }), 'https://fixture.test')
  assert.equal(url.pathname, '/dsh-companion/memory/graph')
  assert.equal(url.searchParams.get('status'), 'candidate')
  assert.equal(url.searchParams.get('depth'), '1')
  assert.equal(url.searchParams.get('nodeLimit'), '40')
})

test('memoryGraph：全量模式连续读取各页并计算跨页关系', async () => {
  const nodes = Array.from({ length: 204 }, (_, index) => ({
    id: `memory-${index}`,
    kind: 'memory',
    label: `记忆 ${index}`,
  }))
  const edge = { from: nodes[0].id, to: nodes[203].id, relation: 'about', scope: 'contact_private' }
  const lookups = []
  const graph = async (query, page) => {
    lookups.push([query, page])
    return page.cursor === undefined
      ? { nodes: nodes.slice(0, 200), edges: [edge], nextCursor: 'page-2' }
      : { nodes: nodes.slice(199), edges: [edge] }
  }
  const query = { status: ['candidate'] }
  const result = await readAllMemoryGraph({ graph }, query)
  assert.deepEqual(lookups, [
    [query, { all: true, limit: 200 }],
    [query, { all: true, limit: 200, cursor: 'page-2' }],
  ])
  assert.equal(result.nodes.length, 204)
  assert.deepEqual(result.edges, [edge])
  assert.equal(result.nodes[0].degree, 1)
  assert.equal(result.nodes[20].degree, 0)
  assert.equal(result.nodes[203].degree, 1)
  const url = new URL(routeUrl('graph', { all: 1, limit: 200, cursor: 'page-2' }), 'https://fixture.test')
  assert.equal(url.searchParams.get('all'), '1')
  assert.equal(url.searchParams.get('limit'), '200')
  assert.equal(url.searchParams.get('cursor'), 'page-2')
})

test('decideSync：服务端要求重同步 → 全量重拉', () => {
  const decision = decideSync({ cursor: 12 }, { resyncRequired: true, cursor: 99 })
  assert.equal(decision.action, 'resync')
  assert.match(decision.reason, /全量重拉/)
})

test('decideSync：游标掉出保留窗口 → 全量重拉', () => {
  const decision = decideSync({ cursor: 3 }, { cursor: 3, minRetainedSeq: 40 })
  assert.equal(decision.action, 'resync')
  assert.match(decision.reason, /保留窗口/)
})

test('decideSync：游标仍在窗口内 + hasMore → 续拉一页', () => {
  const decision = decideSync({ cursor: 50 }, { cursor: 60, minRetainedSeq: 40, hasMore: true })
  assert.equal(decision.action, 'pull-more')
})

test('decideSync：常规增量 → 就地应用', () => {
  const decision = decideSync({ cursor: 50 }, { cursor: 60, minRetainedSeq: 40, hasMore: false })
  assert.equal(decision.action, 'apply-incremental')
})

test('decideSync：首次同步（无前序游标）不被误判为 resync', () => {
  const decision = decideSync(undefined, { cursor: 5, minRetainedSeq: 40 })
  assert.equal(decision.action, 'apply-incremental')
})

test('decideSync：resyncRequired 优先级高于 hasMore（不能先续拉再重拉）', () => {
  const decision = decideSync({ cursor: 1 }, { resyncRequired: true, hasMore: true })
  assert.equal(decision.action, 'resync')
})

test('newMutationTicket：每次生成唯一键，且原样带上 expectedRevision', () => {
  const a = newMutationTicket(7)
  const b = newMutationTicket(7)
  assert.notEqual(a.operationKey, b.operationKey)
  assert.equal(a.expectedRevision, 7)
  assert.equal(b.expectedRevision, 7)
  assert.match(a.operationKey, /^op-/)
})

test('newMutationTicket：revision 0 是合法值（新记忆的首次修改），不能被当成缺省', () => {
  const ticket = newMutationTicket(0)
  assert.equal(ticket.expectedRevision, 0)
  assert.equal(Number.isFinite(ticket.expectedRevision), true)
})

// ── 2026-11-07：日程页两处「字段名不匹配」回归 ──────────────────────────────
// 这两条守的是**同一类 bug**：服务端返回的字段名与前端读的名字不一致，
// 表现是"页面看起来坏了"，但类型检查、构建、既有断言全绿。
//
// ① 活动行时间恒为 `—`：服务端活动用 `startedAt/endedAt`，数据层白名单只映射 `startIso/start`。
// ② 生活引擎恒显示「未知」：服务端 providerId 是 `companion.life-engine`，前端比的是 `life-engine`。
import { createPanelApi } from '../../client/api/companion.ts'

test('lifeCalendar：活动的 startedAt/endedAt 必须被映射（否则时间列恒为 —）', async () => {
  const transport = {
    kind: 'ipc',
    nonce: () => 'test-nonce',
    invoke: async () => ({
      blocks: [
        { blockId: 'syn-sat-1', title: '早饭', startIso: '2026-11-07T05:50:00+08:00', endIso: '2026-11-07T06:30:00+08:00', kind: 'meal', place: 'home' },
      ],
      activities: [
        { activityId: 'syn-fri-5', title: '修复师', state: 'done', startedAt: '2026-11-07T09:00:00+08:00', endedAt: '2026-11-07T11:30:00+08:00', place: 'museum-lab-3' },
      ],
    }),
  }
  const api = createPanelApi(transport)
  const model = await api.lifeCalendar('today')
  const activity = model.activities[0]
  assert.equal(activity.startIso, '2026-11-07T09:00:00+08:00', '活动的 startedAt 必须进 startIso')
  assert.equal(activity.endIso, '2026-11-07T11:30:00+08:00', '活动的 endedAt 必须进 endIso')
  assert.equal(activity.startedAt, '2026-11-07T09:00:00+08:00')
  // 排定的块仍然走 startIso，不能被活动的字段名覆盖
  assert.equal(model.blocks[0].startIso, '2026-11-07T05:50:00+08:00')
})

test('lifeCalendar：块与活动共存时两种时间字段互不串味', async () => {
  const transport = {
    kind: 'ipc',
    nonce: () => 'test-nonce',
    invoke: async () => ({
      blocks: [{ blockId: 'b1', title: '午饭', startIso: '2026-11-07T12:00:00+08:00', endIso: '2026-11-07T12:40:00+08:00', kind: 'meal', place: 'home' }],
      activities: [{ activityId: 'a1', title: '工作', state: 'done', startedAt: '2026-11-07T09:00:00+08:00', endedAt: '2026-11-07T11:30:00+08:00', place: 'lab' }],
    }),
  }
  const model = await createPanelApi(transport).lifeCalendar('week')
  assert.notEqual(model.blocks[0].startIso, model.activities[0].startIso, '块与活动的时间不能混成同一个')
})

// ═══════════════════════════════════════════════════════════════════════════
// Wave B（2026-12）：通道键名对齐（G11）· 知识库 v2 解析（A1/A5/A6/B8）·
// 统计条归并（B1）· 类别推断镜像。全部纯逻辑，不需要宿主与浏览器。
// ═══════════════════════════════════════════════════════════════════════════
import { queryToParams, parseMemoryStats, createMemoryApi } from '../../client/api/memory.ts'
import {
  clampPercent,
  createKnowledgeApi,
  effectiveCategory,
  formatCharCount,
  formatMoment,
  formatRecallAgo,
  inferCategoryFromSource,
  isUpgradeableVideoDoc,
  memoryStrengthTone,
  summaryBadgeOf,
} from '../../client/api/knowledge.ts'
import { buildMemoryStatsTiles } from '../../client/components/memory-stats-model.ts'

// G11：单数键曾让 scope/kind 筛选"静默全量"——这条断言守的是服务端
// `normalizeMemoryQuery` 只认复数的事实，键名再错位测试立刻红。
test('memoryList/timeline：筛选键必须用复数（scopes/kinds）且能带 sort/pinnedOnly/includeArchived/dateField', () => {
  for (const route of ['list', 'timeline']) {
    const url = new URL(
      routeUrl(route, {
        scopes: 'contact_private', kinds: 'promise', sort: 'recalled_desc',
        pinnedOnly: true, includeArchived: true, dateField: 'occurred_at', text: '滑轮',
      }),
      'https://fixture.test',
    )
    assert.equal(url.pathname, `/dsh-companion/memory/${route}`)
    assert.equal(url.searchParams.get('scopes'), 'contact_private', `${route}: scopes 必须进查询串`)
    assert.equal(url.searchParams.get('kinds'), 'promise', `${route}: kinds 必须进查询串`)
    assert.equal(url.searchParams.get('sort'), 'recalled_desc', `${route}: sort 必须进查询串`)
    assert.equal(url.searchParams.get('pinnedOnly'), 'true', `${route}: pinnedOnly 必须进查询串`)
    assert.equal(url.searchParams.get('includeArchived'), 'true', `${route}: includeArchived 必须进查询串`)
    assert.equal(url.searchParams.get('dateField'), 'occurred_at', `${route}: dateField 必须进查询串`)
    assert.equal(url.searchParams.get('text'), '滑轮')
    // 对偶断言：单数键已从白名单移除，发不出去
    assert.equal(url.searchParams.get('scope'), null, `${route}: 单数 scope 不该再出现`)
    assert.equal(url.searchParams.get('kind'), null, `${route}: 单数 kind 不该再出现`)
  }
})

test('queryToParams：白名单用复数键名 + 新键透传；单数键被忽略', () => {
  const params = queryToParams({
    text: '补纸',
    scopes: ['contact_private', 'group_public'],
    kinds: ['promise'],
    status: ['active'],
    sort: 'recalled_desc',
    pinnedOnly: true,
    includeArchived: true,
    dateField: 'occurred_at',
    // 故意带旧单数键：必须被丢弃，否则服务端继续"静默全量"
    scope: 'legacy-singular',
    kind: 'legacy-singular',
  })
  assert.equal(params.text, '补纸')
  assert.equal(params.scopes, 'contact_private,group_public')
  assert.equal(params.kinds, 'promise')
  assert.equal(params.status, 'active')
  assert.equal(params.sort, 'recalled_desc')
  assert.equal(params.pinnedOnly, true)
  assert.equal(params.includeArchived, true)
  assert.equal(params.dateField, 'occurred_at')
  assert.equal(params.scope, undefined)
  assert.equal(params.kind, undefined)
})

test('memoryStats：可选 pinned / recallTotal 解析；未知省略不填 0；蛇形命名兜底', () => {
  const full = parseMemoryStats({
    byStatus: { active: 3, archived: 1 },
    byScope: { 'world-public': 2 },
    byKind: { promise: 2 },
    pinned: 2,
    recallTotal: 7,
    anomalies: { disputed: 0, quarantined: 0, degraded: 1 },
  })
  assert.equal(full.pinned, 2)
  assert.equal(full.recallTotal, 7)
  assert.equal(full.byStatus.active, 3)
  assert.equal(full.anomalies.degraded, 1)

  // 旧后端：没有 pinned/recallTotal → 省略（"不知道"≠"没有"）；蛇形键也要认
  const legacy = parseMemoryStats({ by_status: { active: 5 }, anomalies: {} })
  assert.equal(legacy.byStatus.active, 5)
  assert.equal(legacy.pinned, undefined)
  assert.equal(legacy.recallTotal, undefined)

  // 脏数据：非法数值丢弃而不是透传
  const dirty = parseMemoryStats({ byStatus: { active: 'x' }, pinned: 'nope', recallTotal: null })
  assert.equal(dirty.byStatus.active, undefined)
  assert.equal(dirty.pinned, undefined)
  assert.equal(dirty.recallTotal, undefined)
})

test('memoryApi.stats()：走解析层，返回带 pinned/recallTotal 的模型（ipc 桩）', async () => {
  const api = createMemoryApi({
    kind: 'ipc',
    nonce: () => 'n',
    invoke: async () => ({
      byStatus: { active: 2 }, byScope: {}, byKind: {},
      pinned: 1, recallTotal: 4,
      anomalies: { disputed: 0, quarantined: 0, degraded: 0 },
    }),
  })
  const stats = await api.stats()
  assert.equal(stats.pinned, 1)
  assert.equal(stats.recallTotal, 4)
  assert.equal(stats.byStatus.active, 2)
})

// ── 知识库 v2（A1/A5/A6/B8）────────────────────────────────────────────────

const ipcTransport = (handler) => ({ kind: 'ipc', nonce: () => 'test-nonce', invoke: handler })

test('knowledge.list：v2 八个新字段逐字段解析，脏值丢弃；stats 汇总完整解析', async () => {
  const api = createKnowledgeApi(ipcTransport((path) => {
    assert.equal(path, 'knowledge/list')
    return {
      docs: [
        {
          docId: 'kb-demo', title: '机械滑轮', source: '视频总结 · BV1xx', kind: 'text',
          chunkCount: 3, charCount: 900, addedAt: '2026-12-01T00:00:00Z', enabled: true,
          tier: 'misc', addedBy: 'bot',
          category: 'video', summaryQuality: 'high', summaryMode: 'subtitle-llm',
          retryAfterMs: 123, recallCount: 4, lastRecalledAt: '2026-12-02T00:00:00Z',
          archivedAt: '2026-12-01T00:00:00Z', bvid: 'BV1xx411c7mD',
        },
        {
          // 全脏字段：枚举外的类别/质量、非有限数字，一律按 undefined 处理
          docId: 'kb-dirty', title: '脏数据', source: '', kind: 'weird',
          chunkCount: 'x', charCount: 'y', addedAt: '', enabled: false,
          category: 'hacker-category', summaryQuality: 'ultra', summaryMode: 42,
          retryAfterMs: 'soon', recallCount: Number.POSITIVE_INFINITY,
          lastRecalledAt: 7, archivedAt: [], bvid: {},
        },
      ],
      totalChunks: 3, enabledCount: 1, root: '/data',
      stats: {
        byCategory: { video: 1 }, enabledCount: 1, totalDocs: 2, totalChunks: 3,
        upgradeableCount: 0, recallTotal: 4,
        topRecalled: [{ docId: 'kb-demo', title: '机械滑轮', recallCount: 4, lastRecalledAt: '2026-12-02T00:00:00Z' }],
        lastReceiptAt: '2026-12-03T00:00:00Z',
      },
    }
  }))
  const model = await api.list()

  const doc = model.docs[0]
  assert.equal(doc.category, 'video')
  assert.equal(doc.summaryQuality, 'high')
  assert.equal(doc.summaryMode, 'subtitle-llm')
  assert.equal(doc.retryAfterMs, 123)
  assert.equal(doc.recallCount, 4)
  assert.equal(doc.lastRecalledAt, '2026-12-02T00:00:00Z')
  assert.equal(doc.archivedAt, '2026-12-01T00:00:00Z')
  assert.equal(doc.bvid, 'BV1xx411c7mD')

  const dirty = model.docs[1]
  assert.equal(dirty.category, undefined, '枚举外类别必须丢弃')
  assert.equal(dirty.summaryQuality, undefined)
  assert.equal(dirty.summaryMode, undefined)
  assert.equal(dirty.retryAfterMs, undefined)
  assert.equal(dirty.recallCount, undefined)
  assert.equal(dirty.lastRecalledAt, undefined)
  assert.equal(dirty.archivedAt, undefined)
  assert.equal(dirty.bvid, undefined)
  assert.equal(dirty.kind, 'text', '未知 kind 兜底 text')

  assert.equal(model.stats.upgradeableCount, 0)
  assert.equal(model.stats.recallTotal, 4)
  assert.equal(model.stats.totalDocs, 2)
  assert.equal(model.stats.topRecalled[0].docId, 'kb-demo')
  assert.equal(model.stats.lastReceiptAt, '2026-12-03T00:00:00Z')
})

test('knowledge.list：旧后端不带 stats → undefined（不拿 0 冒充空库）', async () => {
  const api = createKnowledgeApi(ipcTransport(() => ({ docs: [], totalChunks: 0, enabledCount: 0, root: '/x' })))
  const model = await api.list()
  assert.equal(model.docs.length, 0)
  assert.equal(model.stats, undefined)
})

test('knowledge.resummarize：POST knowledge/resummarize，body 只带 docId，返回解析（A6）', async () => {
  const seen = []
  const api = createKnowledgeApi(ipcTransport(async (path, body) => {
    seen.push([path, body])
    return {
      docId: body.docId, mode: 'subtitle-llm', modeLabel: '完整字幕总结', summaryQuality: 'high',
      doc: { docId: body.docId, title: '机械滑轮', source: '视频总结 · x', kind: 'text', chunkCount: 9, charCount: 100, addedAt: '', enabled: true, category: 'video', summaryQuality: 'high' },
    }
  }))
  const result = await api.resummarize('kb-demo')
  assert.deepEqual(seen, [['knowledge/resummarize', { docId: 'kb-demo' }]])
  assert.equal(result.docId, 'kb-demo')
  assert.equal(result.modeLabel, '完整字幕总结')
  assert.equal(result.summaryQuality, 'high')
  assert.equal(result.doc.category, 'video')
  assert.equal(result.doc.summaryQuality, 'high')
})

test('knowledge.search：GET knowledge/search，q/topK/budgetChars 查询键齐全（B8）', async () => {
  const seen = []
  const api = createKnowledgeApi(ipcTransport(async (path, body, query) => {
    seen.push([path, body, query])
    return { docs: [{ docId: 'kb-1', title: '滑轮', category: 'video', summaryQuality: 'medium', hitScore: 1.5 }] }
  }))
  const result = await api.search('固定滑轮', { topK: 3, budgetChars: 800 })
  assert.deepEqual(seen, [['knowledge/search', undefined, { q: '固定滑轮', topK: 3, budgetChars: 800 }]])
  assert.equal(result.docs[0].docId, 'kb-1')
  assert.equal(result.docs[0].category, 'video')
  assert.equal(result.docs[0].summaryQuality, 'medium')
  assert.equal(result.docs[0].hitScore, 1.5)
})

// ── m115 全文阅读（knowledge/fulltext）────────────────────────────────────

test('knowledgeFulltext：路由登记 GET knowledge/fulltext，四个查询键全部在白名单里', () => {
  // `routeUrl` 只发白名单里的键 —— 少登记一个，那个功能就**静默**失效，
  // 所以这条断言逐个键验，而不是只看含 docId 就放行。
  const url = new URL(
    routeUrl('knowledgeFulltext', { docId: 'kb-1', offset: 6000, limit: 6000, query: '滑轮' }),
    'https://fixture.test',
  )
  assert.equal(url.pathname, '/dsh-companion/knowledge/fulltext')
  assert.equal(url.searchParams.get('docId'), 'kb-1')
  assert.equal(url.searchParams.get('offset'), '6000')
  assert.equal(url.searchParams.get('limit'), '6000')
  assert.equal(url.searchParams.get('query'), '滑轮')
})

test('knowledge.fulltext：连续读不带 query，翻页用 offset，返回逐字段解析', async () => {
  const seen = []
  // 假后端**不能**回 `{ ok: true, ... }`：`unwrap()` 会把它当成 IPC 信封，
  // 转而取 `record.value`（undefined），解析结果于是全是空值。
  // 真实宿主走 `{ data }` 信封，所以这里回裸对象才是对的形状。
  const api = createKnowledgeApi(ipcTransport(async (path, body, query) => {
    seen.push([path, body, query])
    return {
      docId: 'kb-1', hasFullText: true, totalChars: 12000, offset: query.offset,
      content: '字'.repeat(6000), truncated: true, recallCount: 4, lastRecalledAt: '2026-01-02T03:04:05.000Z',
      memoryStrength: 82,
    }
  }))
  const page = await api.fulltext('kb-1', { offset: 0, limit: 6000 })
  // 不带 query：空串也不发（服务端按"未传"处理，才不会误触发摘录模式）
  assert.deepEqual(seen, [['knowledge/fulltext', undefined, { docId: 'kb-1', offset: 0, limit: 6000 }]])
  assert.equal(page.docId, 'kb-1')
  assert.equal(page.hasFullText, true)
  assert.equal(page.totalChars, 12000)
  assert.equal(page.content.length, 6000)
  assert.equal(page.truncated, true)
  assert.equal(page.recallCount, 4)
  assert.equal(page.lastRecalledAt, '2026-01-02T03:04:05.000Z')
  assert.equal(page.memoryStrength, 82)
  assert.equal(page.matchedExcerpts, undefined, '没传 query 时不该凭空造出空摘录数组')
})

test('knowledge.fulltext：关键词模式透传 query，区分"没命中"与"没查"；脏值不冒充', async () => {
  const seen = []
  const api = createKnowledgeApi(ipcTransport(async (path, body, query) => {
    seen.push([path, body, query])
    return query.query === '没有这三个字'
      ? { docId: 'kb-1', hasFullText: false, totalChars: 90, offset: 0, content: '', truncated: false, matchedExcerpts: [] }
      : { docId: 'kb-1', hasFullText: false, totalChars: 90, offset: 0, content: '甲\n\n乙', truncated: false, matchedExcerpts: ['甲', '乙'], recallCount: 'x', memoryStrength: 240 }
  }))
  const hit = await api.fulltext('kb-1', { limit: 6000, query: '  滑轮  ' })
  // 关键词前后空白先裁掉再发（服务端也裁，但别让用户在 URL 里看到空格）
  assert.deepEqual(seen.at(-1), ['knowledge/fulltext', undefined, { docId: 'kb-1', offset: 0, limit: 6000, query: '滑轮' }])
  assert.deepEqual(hit.matchedExcerpts, ['甲', '乙'])
  assert.equal(hit.hasFullText, false, '旧库没有原文 → 界面显示「旧版分块回退」')
  assert.equal(hit.recallCount, 0, '非数值按 0，不显示 NaN')
  assert.equal(hit.memoryStrength, 100, '强度夹到 0–100')

  const miss = await api.fulltext('kb-1', { query: '没有这三个字' })
  assert.deepEqual(miss.matchedExcerpts, [], '查过但没命中：必须是 []，不是 undefined')
})

test('knowledge.list：全文与记忆热度字段透传；老后端缺字段时不伪造', async () => {
  const api = createKnowledgeApi(ipcTransport(async () => ({
    docs: [
      { docId: 'kb-1', title: '甲', source: 's', kind: 'text', chunkCount: 1, charCount: 10, addedAt: '', enabled: true, hasFullText: true, fullTextChars: 12345, memoryStrength: 78 },
      { docId: 'kb-2', title: '乙', source: 's', kind: 'text', chunkCount: 1, charCount: 10, addedAt: '', enabled: true },
      // `hasFullText: 'true'`（字符串脏值）不能被当成有全文
      { docId: 'kb-3', title: '丙', source: 's', kind: 'text', chunkCount: 1, charCount: 10, addedAt: '', enabled: true, hasFullText: 'true' },
    ],
    totalChunks: 3, enabledCount: 3, root: '/tmp/kb',
  })))
  const model = await api.list()
  assert.equal(model.docs[0].hasFullText, true)
  assert.equal(model.docs[0].fullTextChars, 12345)
  assert.equal(model.docs[0].memoryStrength, 78)
  assert.equal(model.docs[1].hasFullText, undefined, '老后端：缺省而不是 false（"不知道"≠"没有"）')
  assert.equal(model.docs[1].memoryStrength, undefined)
  assert.equal(model.docs[2].hasFullText, undefined, '脏值同样按缺省')
})

test('全文展示口径：字数中文写法 / 强度三档门槛 / 最近回想的相对时间', () => {
  // 字数：过万压成「N万字」，万以内加千分位
  assert.equal(formatCharCount(12_000), '1.2万字')
  assert.equal(formatCharCount(3450), '3,450 字')
  assert.equal(formatCharCount(40_000), '4万字', '整万不该写成 4.0万字')
  assert.equal(formatCharCount(0), '0 字')
  assert.equal(formatCharCount(undefined), '0 字')

  // 强度三档：≥70 高 / 35–69 中 / <35 低（与 CSS 的 data-tone 一一对应）
  assert.equal(memoryStrengthTone(70), 'high')
  assert.equal(memoryStrengthTone(100), 'high')
  assert.equal(memoryStrengthTone(69), 'medium')
  assert.equal(memoryStrengthTone(35), 'medium')
  assert.equal(memoryStrengthTone(34), 'low')
  assert.equal(memoryStrengthTone(undefined), 'low', '没算过强度 → 最低档')
  assert.equal(clampPercent(undefined), 0)
  assert.equal(clampPercent(-5), 0)
  assert.equal(clampPercent(140), 100)

  // 相对时间：粗粒度即可，解析失败/未来时间不出这一句
  const now = Date.parse('2026-05-01T12:00:00.000Z')
  assert.equal(formatRecallAgo('2026-05-01T11:59:40.000Z', now), '刚刚')
  assert.equal(formatRecallAgo('2026-05-01T11:30:00.000Z', now), '30 分钟前')
  assert.equal(formatRecallAgo('2026-05-01T03:00:00.000Z', now), '9 小时前')
  assert.equal(formatRecallAgo('2026-04-20T12:00:00.000Z', now), '11 天前')
  assert.equal(formatRecallAgo('2026-02-01T12:00:00.000Z', now), '2 个月前', '89 天按 30 天/月算')
  assert.equal(formatRecallAgo('2025-05-01T12:00:00.000Z', now), '1 年前')
  assert.equal(formatRecallAgo(undefined, now), undefined)
  assert.equal(formatRecallAgo('不是时间', now), undefined)
  assert.equal(formatRecallAgo('2026-05-02T12:00:00.000Z', now), undefined, '未来时间不报')

  /*
   * 绝对时刻（详情栏「最近召回」）：本地时间、到分钟、两位数补零。
   * 用本地构造的 Date 反推期望值，这样断言在任何时区下都成立 ——
   * 写死 `2026-05-01 20:00` 只在北京时区才算对。
   */
  const moment = new Date(2026, 0, 5, 7, 3, 42)
  assert.equal(formatMoment(moment.toISOString()), '2026-01-05 07:03', '补零 + 丢秒')
  assert.equal(formatMoment(''), '—', '空串不渲染原文')
  assert.equal(formatMoment(undefined), '—')
  assert.equal(formatMoment('不是时间'), '—', '解析失败给破折号而不是回显 ISO')
  assert.doesNotMatch(formatMoment(moment.toISOString()), /[TZ]/, '不把 ISO 的 T/Z 漏到界面上')
})

test('类别推断镜像（A1 面板侧）：source 前缀 → category，与 knowledge-store 同规则', () => {
  assert.equal(inferCategoryFromSource('视频总结 · BV1xx'), 'video')
  assert.equal(inferCategoryFromSource('观看记录 · B 站历史'), 'video')
  assert.equal(inferCategoryFromSource('阅读记录 · 小说 · 第一卷'), 'novel')
  assert.equal(inferCategoryFromSource('主动检索 · 滑轮'), 'research')
  assert.equal(inferCategoryFromSource('学习笔记 · ...'), 'note')
  assert.equal(inferCategoryFromSource('阅读记录 · 知乎回答'), 'article')
  assert.equal(inferCategoryFromSource('古籍修复手册.md'), undefined)
  // 显式 category 优先于来源推断
  assert.equal(effectiveCategory({ category: 'manual', source: '视频总结 · x' }), 'manual')
  assert.equal(effectiveCategory({ source: '视频总结 · x' }), 'video')
})

test('升级判定（isUpgradeableVideoDoc）：视频 + 无总结/fallback 才算，high/medium 不算', () => {
  assert.equal(isUpgradeableVideoDoc({ source: '视频总结 · x', summaryQuality: undefined }), true)
  assert.equal(isUpgradeableVideoDoc({ source: '视频总结 · x', summaryQuality: 'fallback' }), true)
  assert.equal(isUpgradeableVideoDoc({ source: '视频总结 · x', summaryQuality: 'high' }), false)
  assert.equal(isUpgradeableVideoDoc({ source: '视频总结 · x', summaryQuality: 'medium' }), false)
  assert.equal(isUpgradeableVideoDoc({ category: 'video', summaryQuality: 'fallback' }), true)
  assert.equal(isUpgradeableVideoDoc({ source: '主动检索 · x', summaryQuality: undefined }), false)
})

test('总结徽章三档（B2 ②）：high=ok / medium=info / fallback+观看记录=warn / 手动文档无徽章', () => {
  assert.deepEqual(summaryBadgeOf({ source: '视频总结 · x', summaryQuality: 'high', summaryMode: 'subtitle-llm' }), { text: '完整字幕总结', tone: 'ok' })
  assert.deepEqual(summaryBadgeOf({ source: 'x', summaryQuality: 'medium', summaryMode: 'vision-storyboard' }), { text: '视觉关键帧', tone: 'info' })
  assert.deepEqual(summaryBadgeOf({ source: 'x', summaryQuality: 'medium', summaryMode: 'subtitle-extract' }), { text: '字幕摘录', tone: 'info' })
  assert.deepEqual(summaryBadgeOf({ source: '视频总结 · x', summaryQuality: 'fallback' }), { text: '待重试升级', tone: 'warn' })
  // 观看记录（无总结）也亮 warn —— 它正是「重新总结/升级」的目标
  assert.deepEqual(summaryBadgeOf({ source: '观看记录 · B 站历史' }), { text: '待重试升级', tone: 'warn' })
  // 手动上传/常识包：不是视频归档，没有质量档 → 不渲染徽章
  assert.equal(summaryBadgeOf({ source: '古籍修复手册.md' }), undefined)
})

// ── 统计条归并（B1）────────────────────────────────────────────────────────

test('buildMemoryStatsTiles：五格归并——总数求和、召回相加、待升级可点、未知显「—」', () => {
  const memStats = parseMemoryStats({
    byStatus: { active: 12, archived: 3 },
    byKind: { promise: 2 },
    pinned: 4,
    recallTotal: 30,
    anomalies: { disputed: 0, quarantined: 0, degraded: 0 },
  })
  const kbStats = {
    byCategory: { video: 5, article: 2, manual: 1 },
    enabledCount: 7, totalDocs: 8, totalChunks: 40,
    upgradeableCount: 2, recallTotal: 9, topRecalled: [],
    lastReceiptAt: '2026-12-03T00:00:00Z',
  }
  const tiles = buildMemoryStatsTiles(memStats, kbStats)
  assert.deepEqual(tiles.map((tile) => tile.id), ['total', 'active', 'knowledge', 'recall', 'upgradeable'])
  assert.equal(tiles[0].value, '15 条', '总数 = byStatus 求和（含归档）')
  assert.equal(tiles[1].value, '12 条')
  assert.deepEqual(tiles[1].badges, [{ label: '置顶', count: 4 }])
  assert.equal(tiles[2].value, '8 份')
  assert.equal(tiles[2].badges[0].label, '视频总结')
  assert.equal(tiles[3].value, '39 次', '召回命中 = 记忆 30 + 知识 9')
  assert.equal(tiles[4].value, '2 份')
  assert.equal(tiles[4].tone, 'amber')
  assert.equal(tiles[4].actionable, true, '待升级 > 0 时格可点')

  // 旧后端两侧都缺 → 未知显「—」，待升级格静音且不可点
  const unknown = buildMemoryStatsTiles(undefined, undefined)
  assert.equal(unknown[0].value, '—')
  assert.equal(unknown[1].value, '—')
  assert.equal(unknown[2].value, '—')
  assert.equal(unknown[3].value, '—')
  assert.equal(unknown[4].value, '—')
  assert.equal(unknown[4].tone, 'muted')
  assert.equal(unknown[4].actionable, undefined)

  // 只有记忆侧有召回数：只报已知的一侧，不冒充 0+0
  const memoryOnly = buildMemoryStatsTiles(parseMemoryStats({ byStatus: { active: 1 }, recallTotal: 5, anomalies: {} }), undefined)
  assert.equal(memoryOnly[3].value, '5 次')
})

// ═══════════════════════════════════════════════════════════════════════════
// m108（2026-12）：GLM #6 / #11 / 建议 —— 主体键复数对齐（subjectIds/ownerIds）、
// 「已删除」chip 自动带 includeDeleted、最近召回原因读契约字段。全部纯逻辑，
// 不需要宿主与浏览器。
// ═══════════════════════════════════════════════════════════════════════════
import { buildMemoryListQuery } from '../../client/pages/memory-list/list-query.ts'
import { formatRecallScore, recallPathLabel, recallReasonLines } from '../../client/components/memory-labels.ts'

test('queryToParams：subjectIds/ownerIds 用复数键，旧单数串折算兼容（m108）', () => {
  // 复数数组 → 逗号串（服务端 normalizeMemoryQuery 按 ARRAY_QUERY_KEYS 只认这两个名字）
  const plural = queryToParams({ subjectIds: ['s1', 's2'], ownerIds: ['o1'] })
  assert.equal(plural.subjectIds, 's1,s2')
  assert.equal(plural.ownerIds, 'o1')

  // 单串直接透传：服务端本来就按逗号拆
  const single = queryToParams({ subjectIds: 's9', ownerIds: 'o9' })
  assert.equal(single.subjectIds, 's9')
  assert.equal(single.ownerIds, 'o9')

  // 旧调用点仍传单数键：折算进复数（服务端 query-service 读的是复数字段，
  // 单数键透传过去也没人消费——这和 scope/kind 直接丢弃不同，这里要保兼容）
  const legacy = queryToParams({ subjectId: 'legacy-subject', ownerId: ['legacy-owner'] })
  assert.equal(legacy.subjectIds, 'legacy-subject')
  assert.equal(legacy.ownerIds, 'legacy-owner')
  assert.equal(legacy.subjectId, undefined, '单数键本身不能再出现在参数里')
  assert.equal(legacy.ownerId, undefined)

  // 复数优先：同传时单数不覆盖复数
  const both = queryToParams({ subjectIds: ['new'], subjectId: 'old' })
  assert.equal(both.subjectIds, 'new')
})

test('memoryList/timeline/diagnostics：subjectIds/ownerIds 必须在白名单里（漏登记 = 静默丢弃）', () => {
  for (const route of ['list', 'timeline', 'diagnostics']) {
    const url = new URL(routeUrl(route, { subjectIds: 's1,s2', ownerIds: 'o1' }), 'https://fixture.test')
    assert.equal(url.searchParams.get('subjectIds'), 's1,s2', `${route}: subjectIds 必须发得出去`)
    assert.equal(url.searchParams.get('ownerIds'), 'o1', `${route}: ownerIds 必须发得出去`)
    assert.equal(url.searchParams.get('subjectId'), null, `${route}: 单数 subjectId 不该再出现`)
    assert.equal(url.searchParams.get('ownerId'), null, `${route}: 单数 ownerId 不该再出现`)
  }
})

test('buildMemoryListQuery：点「已删除」chip 必须自动带 includeDeleted（否则服务端恒 0 行）', () => {
  // 此前：status=['deleted'] 不带 includeDeleted → 服务端追加 `deleted_at is null`
  // → chip 永远查出空列表（GLM #11）
  const deleted = buildMemoryListQuery({ status: 'deleted' })
  assert.equal(deleted.status[0], 'deleted')
  assert.equal(deleted.includeDeleted, true, '已删除 chip 必须带 includeDeleted，否则恒 0 行')

  // 普通状态不带：别把墓碑混进默认视图
  const active = buildMemoryListQuery({ status: 'active' })
  assert.equal(active.includeDeleted, undefined)

  // 「含墓碑」开关（status 已切到 deleted）：两条路汇成同一条查询
  const tombstone = buildMemoryListQuery({ status: 'deleted', includeDeleted: true })
  assert.equal(tombstone.includeDeleted, true)

  // 全量筛选透传 + 默认值不进查询串
  const full = buildMemoryListQuery({ status: 'deleted', kind: 'promise', pinnedOnly: true, text: '滑轮', sort: 'recalled_desc' })
  assert.deepEqual(full, {
    status: ['deleted'], kinds: ['promise'], pinnedOnly: true, text: '滑轮', sort: 'recalled_desc', includeDeleted: true,
  })
  assert.deepEqual(buildMemoryListQuery({ status: 'active' }), { status: ['active'] })
})

test('最近召回原因：分数读 factors.score，命中词/路径/备注从契约字段渲染（GLM #11）', () => {
  const lines = recallReasonLines({
    at: '2026-12-03T10:00:00Z',
    path: 'keyword-fts',
    matchedTerms: ['滑轮', '补纸'],
    notes: ['降级为关键词检索'],
    factors: { relevance: 1.2, importance: 1, decay: 0.8, boost: 1, score: 0.96, ageDays: 3 },
  })
  assert.equal(lines.length, 3)
  assert.match(lines[0], /2026-12-03T10:00:00Z · 路径 关键词全文检索 · 分数 0\.9600/)
  assert.equal(lines[1], '命中词：滑轮、补纸')
  assert.equal(lines[2], '备注：降级为关键词检索')

  // 旧 bug 读的顶层 score / matchedReason 是不存在的字段：这里保证脏值也不冒充
  const dirty = recallReasonLines({ at: 7, path: 42, matchedTerms: ['ok', '', 3], notes: [null, ''], factors: 'junk' })
  assert.equal(dirty.length, 2, '非法 at/path/score 显「—」，脏命中词剔除后仍保留合法那条')
  assert.match(dirty[0], /— · 路径 — · 分数 —/)
  assert.equal(dirty[1], '命中词：ok')

  // 没有召回记录 / 非对象：空行，抽屉走「没有召回记录」
  assert.deepEqual(recallReasonLines(undefined), [])
  assert.deepEqual(recallReasonLines('junk'), [])

  // 分数格式：有限数字保留 4 位小数；0 是合法值；非有限数显「—」不冒充
  assert.equal(formatRecallScore(0.54321), '0.5432')
  assert.equal(formatRecallScore(0), '0.0000', '0 是合法分数，不是未知')
  assert.equal(formatRecallScore(Number.NaN), '—')
  assert.equal(formatRecallScore(undefined), '—')
  assert.equal(recallPathLabel('vector'), '向量相似')
  assert.equal(recallPathLabel('brand-new-path'), 'brand-new-path', '未知枚举原样透出，不吞新路径')
  assert.equal(recallPathLabel(undefined), '—')
})
