/**
 * 记忆面板 API（对应契约 `MemoryQueryService` 的 8 个方法 + 出站回执/Provider）
 *
 * 形状（dev-contracts §11.4 定稿）：除 `mutate` 外全部 GET；`limit` 上限 200（超出夹到 200）；
 * `changes` 首次传 `cursor=0`；写操作带 `expectedRevision`，成功后用返回的 `revision` 失效缓存。
 *
 * 类型只做 **type-only** 引用（`src/contracts` 是唯一真源，运行时零依赖）。
 */

import type { MemoryPanelViewer, MemoryQueryService } from '../../src/contracts/providers/memory-panel.ts'
import type { GraphEdge, GraphNode } from '../../src/contracts/providers/memory.ts'
import { call, newMutationTicket, type AnyTransport } from './transport.ts'

/** 列表页返回：items 可能为空，但 hiddenPrivateCount 告诉你"其实有 N 条你看不到"。 */
export interface ListResult<T> {
  readonly items?: readonly T[]
  readonly nextCursor?: string
  readonly hiddenPrivateCount?: number
}

export interface PageParam {
  readonly limit?: number
  readonly cursor?: string
}

export interface GraphPage extends PageParam {
  readonly rootUid?: string
  readonly depth?: 1 | 2
  readonly nodeLimit?: number
  readonly all?: boolean | 'visible'
}

export interface GraphPageResult {
  readonly nodes: readonly GraphNode[]
  readonly edges: readonly GraphEdge[]
  readonly nextCursor?: string
}

/**
 * `stats()` 的解析结果（契约 `MemoryStats` 的客户端视图）。
 *
 * `pinned` / `recallTotal` 是 v1.2 的**可选**扩展（P1 #12）：旧后端不返回时保持
 * `undefined` —— 契约明确"未知项应省略而不是填 0"，这里照办。
 */
export interface MemoryStatsModel {
  readonly byScope: Readonly<Record<string, number>>
  readonly byKind: Readonly<Record<string, number>>
  readonly byStatus: Readonly<Record<string, number>>
  /** 可见且未删除的置顶条数（旧后端省略）。 */
  readonly pinned?: number
  /** 可见且未删除行的召回次数合计（旧后端省略）。 */
  readonly recallTotal?: number
  /** 近 24h 新增条数（m152 记忆健康度，旧后端省略）。 */
  readonly recent24hCreated?: number
  /** 近 7 天新增条数（旧后端省略）。 */
  readonly recent7dCreated?: number
  /** 近 24h 被想起次数（旧后端省略）。 */
  readonly recent24hRecalled?: number
  /** 曾被想起过的不同记忆条数（召回覆盖率分子，旧后端省略）。 */
  readonly recalledDistinct?: number
  /** 最近一次新增时间（ISO，旧后端省略）。 */
  readonly lastCreatedAt?: string
  /** 最近一次召回时间（ISO，旧后端省略）。 */
  readonly lastRecalledAt?: string
  readonly anomalies: { readonly disputed: number; readonly quarantined: number; readonly degraded: number }
}

/** 非空字符串才算有值 —— 空串会让「最近召回」显示成一片空白。 */
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** 服务端可能用 `by_status` 蛇形命名（提调服务先例），两种都认。 */
function numericEntries(value: unknown): Record<string, number> {
  const record = asRecord(value)
  const out: Record<string, number> = {}
  for (const [key, count] of Object.entries(record)) {
    const parsed = finiteNumber(count)
    if (parsed !== undefined) out[key] = parsed
  }
  return out
}

/** 防御式解析 `memory.stats()` 响应：字段缺失/脏数据时给出可用的零值。 */
export function parseMemoryStats(raw: unknown): MemoryStatsModel {
  const record = asRecord(raw)
  const anomalies = asRecord(record['anomalies'])
  const pinned = finiteNumber(record['pinned'])
  const recallTotal = finiteNumber(record['recallTotal'])
  const recent24hCreated = finiteNumber(record['recent24hCreated'] ?? record['recent_24h_created'])
  const recent7dCreated = finiteNumber(record['recent7dCreated'] ?? record['recent_7d_created'])
  const recent24hRecalled = finiteNumber(record['recent24hRecalled'] ?? record['recent_24h_recalled'])
  const recalledDistinct = finiteNumber(record['recalledDistinct'] ?? record['recalled_distinct'])
  const lastCreatedAt = nonEmptyString(record['lastCreatedAt'] ?? record['last_created_at'])
  const lastRecalledAt = nonEmptyString(record['lastRecalledAt'] ?? record['last_recalled_at'])
  return {
    byScope: numericEntries(record['byScope'] ?? record['by_scope']),
    byKind: numericEntries(record['byKind'] ?? record['by_kind']),
    byStatus: numericEntries(record['byStatus'] ?? record['by_status']),
    ...(pinned === undefined ? {} : { pinned }),
    ...(recallTotal === undefined ? {} : { recallTotal }),
    ...(recent24hCreated === undefined ? {} : { recent24hCreated }),
    ...(recent7dCreated === undefined ? {} : { recent7dCreated }),
    ...(recent24hRecalled === undefined ? {} : { recent24hRecalled }),
    ...(recalledDistinct === undefined ? {} : { recalledDistinct }),
    ...(lastCreatedAt === undefined ? {} : { lastCreatedAt }),
    ...(lastRecalledAt === undefined ? {} : { lastRecalledAt }),
    anomalies: {
      disputed: finiteNumber(anomalies['disputed']) ?? 0,
      quarantined: finiteNumber(anomalies['quarantined']) ?? 0,
      degraded: finiteNumber(anomalies['degraded']) ?? 0,
    },
  }
}

export interface MemoryApi {
  readonly list: (query?: unknown, page?: PageParam) => Promise<unknown>
  readonly get: (memoryId: string) => Promise<unknown>
  readonly timeline: (query?: unknown, page?: PageParam) => Promise<unknown>
  readonly graph: (query?: unknown, options?: GraphPage) => Promise<GraphPageResult>
  readonly stats: () => Promise<MemoryStatsModel>
  readonly mutate: (mutation: unknown, audience: unknown, expectedRevision: number) => Promise<unknown>
  readonly diagnostics: (query?: unknown) => Promise<unknown>
  readonly changes: (cursor?: string) => Promise<unknown>
  readonly viewers?: () => Promise<{ readonly items: readonly MemoryPanelViewer[] }>
  readonly forViewer?: (viewer: MemoryPanelViewer) => MemoryApi
  readonly egressReceipts: (filter?: { readonly uncertainOnly?: boolean; readonly states?: string }) => Promise<unknown>
  readonly providersHealth: () => Promise<unknown>
  readonly providersConflicts: () => Promise<unknown>
  /** 编译期与契约对齐的锚点（运行时不参与）。 */
  readonly contract?: MemoryQueryService
}

const pageQuery = (page?: PageParam): Record<string, number | string | undefined> => ({
  limit: page?.limit ?? 50,
  cursor: page?.cursor,
})

/*
 * 把 `MemoryQuery` 里服务端认的键摊平成查询串。
 *
 * G11 修复（2026-12）：`scope`→`scopes`、`kind`→`kinds` —— 服务端 `normalizeMemoryQuery`
 * 的 `ARRAY_QUERY_KEYS` 只认复数；单数键会被静默丢弃，于是面板的分区/类型筛选
 * "看起来生效、实际全量"。同时补 `sort` / `pinnedOnly` / `includeArchived` / `dateField`。
 *
 * m108（GLM 建议）：`subjectId`→`subjectIds`、`ownerId`→`ownerIds` —— 同一规则：
 * 服务端 ARRAY_QUERY_KEYS 是 `ownerIds`/`subjectIds`，query-service 只读复数字段。
 * **旧单数键向后兼容**：仍传单数（字符串或数组）的调用点折算进复数键
 * （服务端本来就按逗号拆），不会像 scope/kind 那样直接丢弃。
 *
 * 导出给单测（tests/visual/api.logic.test.mjs）：白名单键名错位是"静默失效"类 bug，
 * 必须有断言盯着，不能靠肉眼。
 */
const QUERY_KEYS = [
  'text', 'scopes', 'status', 'kinds', 'sort', 'pinnedOnly', 'includeArchived', 'dateField',
  'subjectIds', 'ownerIds', 'dateFrom', 'dateTo', 'includeDeleted',
] as const

/** 旧单数键 → 复数键（向后兼容；复数已给值时优先复数）。 */
const LEGACY_KEY_ALIAS = { subjectId: 'subjectIds', ownerId: 'ownerIds' } as const

/** 数组折成逗号串，标量原样；其余类型（对象/null/undefined）丢弃。 */
const scalarOrList = (value: unknown): string | number | boolean | undefined => {
  if (Array.isArray(value)) return value.join(',')
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return undefined
}

export function queryToParams(query?: unknown): Record<string, string | number | boolean | undefined> {
  if (typeof query !== 'object' || query === null) return {}
  const record = query as Record<string, unknown>
  const params: Record<string, string | number | boolean | undefined> = {}
  for (const key of QUERY_KEYS) {
    const value = scalarOrList(record[key])
    if (value !== undefined) params[key] = value
  }
  for (const [legacyKey, pluralKey] of Object.entries(LEGACY_KEY_ALIAS)) {
    if (params[pluralKey] !== undefined) continue
    const value = scalarOrList(record[legacyKey])
    if (value !== undefined) params[pluralKey] = value
  }
  return params
}

export function createMemoryApi(transport: AnyTransport): MemoryApi {
  return {
    list: (query, page) => call(transport, 'list', undefined, { ...queryToParams(query), ...pageQuery(page) }),
    get: (memoryId) => call(transport, 'get', undefined, { memoryId }),
    timeline: (query, page) => call(transport, 'timeline', undefined, { ...queryToParams(query), ...pageQuery(page) }),
    graph: (query, options) =>
      call(transport, 'graph', undefined, {
        ...queryToParams(query),
        rootUid: options?.rootUid,
        depth: options?.depth,
        nodeLimit: options?.nodeLimit,
        all: options?.all === 'visible' || (options?.all && 'viewer' in transport && transport.viewer?.()) ? 'visible' : options?.all ? 1 : undefined,
        limit: options?.limit,
        cursor: options?.cursor,
      }),
    stats: async () => parseMemoryStats(await call(transport, 'stats')),
    mutate: (mutation, audience, expectedRevision) =>
      call(transport, 'mutate', {
        mutation,
        audience,
        // 乐观锁 + 幂等键：409 重新 get() 再重试；202 只重查不重发
        ticket: newMutationTicket(expectedRevision),
      }),
    diagnostics: (query) => call(transport, 'diagnostics', undefined, queryToParams(query)),
    changes: (cursor = '0') => call(transport, 'changes', undefined, { cursor }),
    ...(transport.kind === 'http' ? {
      viewers: () => call<{ readonly items: readonly MemoryPanelViewer[] }>(transport, 'memoryViewers'),
      forViewer: (viewer: MemoryPanelViewer) => createMemoryApi({ ...transport, viewer: () => viewer }),
    } : {}),
    egressReceipts: (filter) =>
      call(transport, 'egressReceipts', undefined, { uncertainOnly: filter?.uncertainOnly === true ? 1 : undefined, states: filter?.states }),
    providersHealth: () => call(transport, 'providersHealth'),
    providersConflicts: () => call(transport, 'providersConflicts'),
  }
}

/** 逐页读取当前人设的完整图谱。每页仍由宿主单独授权。 */
export async function readAllMemoryGraph(
  api: Pick<MemoryApi, 'graph'>,
  query?: unknown,
  signal?: AbortSignal,
  range: true | 'visible' = true,
): Promise<GraphPageResult> {
  const nodes = new Map<string, GraphNode>()
  const edges = new Map<string, GraphEdge>()
  const visitedCursors = new Set<string>()
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await api.graph(query, { all: range, limit: 200, ...(cursor === undefined ? {} : { cursor }) })
    signal?.throwIfAborted()
    for (const node of page.nodes) nodes.set(node.id, node)
    for (const edge of page.edges) edges.set(JSON.stringify([edge.from, edge.to, edge.relation]), edge)
    cursor = page.nextCursor || undefined
    if (cursor !== undefined) {
      if (visitedCursors.has(cursor)) throw new Error('图谱分页游标重复，请刷新后重试。')
      visitedCursors.add(cursor)
    }
  } while (cursor !== undefined)
  const visibleEdges = [...edges.values()].filter(({ from, to }) => nodes.has(from) && nodes.has(to))
  const degrees = new Map<string, number>()
  for (const { from, to } of visibleEdges) {
    degrees.set(from, (degrees.get(from) ?? 0) + 1)
    if (to !== from) degrees.set(to, (degrees.get(to) ?? 0) + 1)
  }
  return {
    nodes: [...nodes.values()].map((node) => ({ ...node, degree: degrees.get(node.id) ?? 0 })),
    edges: visibleEdges,
  }
}
