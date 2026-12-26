/**
 * 记忆核心 · 面板查询服务（`MemoryQueryService` 默认实现，§10.12 / §10.16）
 *
 * 唯一取数通道：浏览器只访问鉴权后的宿主 API，**不直读 SQLite**；本文件是记忆层唯一
 * 对外暴露读/改删面的地方，面板八方法 + 只读出站回执全部在这里落地。
 *
 * 三条硬约束（与契约 JSDoc 一致）：
 * 1. **作用域只能收窄**：`query.scopes` 必须与 `resolveVisibleScopes(audience)` 求交，
 *    面板传什么都放不大。求交结果为空 → 直接返回空集，**绝不因为"没限制"而放开全库**。
 * 2. **三视图共享同一 `MemoryQuery`**（§10.16）：`list` / `timeline` / `graph` 共用同一个
 *    `buildFilter()`，保证同筛选条件下三个视图看到同一集合。
 * 3. **`includeDeleted` 只给管理员**：非管理员传 true 会被忽略（不是报错，避免面板误传整页崩）。
 *
 * 失败语义：鉴权/越权 → `FORBIDDEN_SCOPE`；游标非法 → `INVALID_ARGUMENT`；
 *          不存在 → `NOT_FOUND`；未实现的出站回执 → `UNSUPPORTED_CAPABILITY`。
 * 超时行为：本实现同步执行（本地 SQLite，实测单次 <10ms）；超时由宿主调用方计时。
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import type { IsoTime, Page, PageRequest, Result } from '../../contracts/common.ts'
import type { AudienceContext, MemoryScope } from '../../contracts/identity.ts'
import type { OutboundReceipt, OutboundReceiptFilter } from '../../contracts/events.ts'
import type { GraphEdge, GraphNode, RecallExplanation } from '../../contracts/providers/memory.ts'
import type {
  MemoryChanges,
  MemoryDetail,
  MemoryDiagnostics,
  MemoryMutation,
  MemoryPanelViewer,
  MemoryQuery,
  MemoryQueryService,
  MemoryStats,
  MemorySummary,
  MutationResult,
  TimelineBucket,
} from '../../contracts/providers/memory-panel.ts'

import { fail, ok } from './result.ts'
import { isoToMs, msToIso, msToIsoOrUndefined } from './time.ts'
import { memoryColumns } from './row.ts'
import type { MemoryRow } from './row.ts'
import { changeMemoryStatus, correctMemory, deleteMemory, cacheNamesForRow, MEMORY_STATUSES } from './lifecycle.ts'
import type { MemoryCachePort } from './lifecycle.ts'
import { readChanges } from './change-log.ts'
import { recallMemory, PORTRAIT_BUDGET, EVENT_BUDGET } from './recall.ts'

/** 默认每页条数。 */
export const DEFAULT_PAGE_SIZE = 50
/** 单页上限（面板不得一次拉全库）。 */
export const MAX_PAGE_SIZE = 200
/** 图谱节点上限。 */
export const MAX_GRAPH_NODES = 200

/**
 * 求交后的可见受众。
 *
 * `contactId` / `groupId` 用于 `contact_private` / `group_public` 的属主匹配。
 */
export interface ResolvedAudience {
  readonly scopes: readonly MemoryScope[]
  readonly contactId?: string
  readonly groupId?: string
}

/**
 * 可见作用域解析器（**唯一判权入口**）。
 *
 * 正式实现应落在 `src/core/policy/`（§09.14 与 §05.10 共用的访问规则）。
 * 本文件提供一个**保守的默认实现**，并在构造时允许注入，避免出现第二套真相：
 * 一旦 policy 版就位，注入它即可，本文件不需要改。
 */
export type VisibleScopeResolver = (audience: AudienceContext) => ResolvedAudience

/**
 * 保守默认：只给"世界公共 + 自传"，再加有属主的私密/群内。
 *
 * 注意：`platform_interaction` 只在平台侧会话（非面板）里可见 —— 面板默认看不到平台互动原文，
 * 与 §05.9「群成员不能借提问读他人私聊」同一取向：宁可少给，不多给。
 */
export function defaultVisibleScopeResolver(audience: AudienceContext): ResolvedAudience {
  const scopes: MemoryScope[] = ['world-public', 'bot-autobiography']
  const result: { scopes: MemoryScope[]; contactId?: string; groupId?: string } = { scopes }
  if (audience.role === 'panel_admin') {
    scopes.push('contact_private', 'group_public', 'platform_interaction')
  } else {
    if (audience.contactId !== undefined) scopes.push('contact_private')
    if (audience.groupId !== undefined) scopes.push('group_public')
  }
  if (audience.platform !== 'panel' && audience.contactId !== undefined) {
    scopes.push('platform_interaction')
    result.contactId = audience.contactId
  }
  if (audience.contactId !== undefined) result.contactId = audience.contactId
  if (audience.groupId !== undefined) result.groupId = audience.groupId
  return { scopes, ...(result.contactId === undefined ? {} : { contactId: result.contactId }), ...(result.groupId === undefined ? {} : { groupId: result.groupId }) }
}

/**
 * 出站回执查询端口（**委托给通道层**，记忆库不建表）。
 *
 * 为什么不在这里建表：`OutboundReceipt` 是通道域的真实数据（`src/channels/onebot11/outbox.ts`）。
 * 记忆库另存一份就出现**两个"发没发出去"的真相**；`uncertain` 态一旦不一致，
 * 面板会告诉用户"没发出去"而实际发了 —— 这是最不能出错的地方。
 */
export interface OutboundReceiptQueryPort {
  list(filter: OutboundReceiptFilter, page: PageRequest): Promise<Page<OutboundReceipt>>
}

/** 服务构造参数。 */
export interface MemoryQueryServiceOptions {
  /** 取当前连接（服务不自持连接，便于宿主管理生命周期与只读/可写切换）。 */
  readonly getDb: () => DatabaseSync
  /** 判权实现；缺省用保守默认实现。 */
  readonly resolveScopes?: VisibleScopeResolver
  /** 缓存失效端口（面板改删后必须真实失效）。 */
  readonly cache?: MemoryCachePort
  /** 出站回执端口；**未提供时 `egressReceipts` 返回 `UNSUPPORTED_CAPABILITY`**（不建临时表凑数）。 */
  readonly outboundReceipts?: OutboundReceiptQueryPort
  /** 归属者展示名解析（联系人/群名）。缺省不显示名字，而不是编一个。 */
  readonly labelFor?: (ownerId: string) => string | undefined
  /** 归属者亲密关系等级解析，供面板按亲密关系分类展示。 */
  readonly relationTierFor?: (ownerId: string) => MemoryPanelViewer['relationTier']
  /** 时间源（测试注入）。 */
  readonly now?: () => number
  /**
   * SQL 调试出口（**只在排障时开**）：把最终执行的 where 与 args 打出来。
   *
   * 为什么要有：2026-11-06 "库里 3 条、面板全空"那次，没有 SQL 日志只能猜；
   * 有了它，`status in ('c','a','n',…)` 这种**字符串被展开成字符**的错误一眼可见。
   */
  readonly debugSql?: (info: {
    readonly op: 'list' | 'timeline' | 'stats' | 'graph' | 'diagnostics'
    readonly where: string
    readonly args: readonly (string | number)[]
  }) => void
  /** 角色/世界 id（面板受众用）；缺省 `default`。装配侧应传 `character.json` 的真实值。 */
  readonly personaId?: string
  /** 世界 id（面板受众用）；缺省 `default`。 */
  readonly worldId?: string
  /**
   * 惰性身份提供者（**优先于**上面两个静态字段）。
   *
   * 为什么惰性：装配顺序上角色卡加载晚于本服务创建，静态值只能写死 `default`；
   * 闭包让它"用的时候才读"，从而永远与 `character.json` 一致。
   */
  readonly identityIds?: () => { readonly personaId: string; readonly worldId: string }
  /** 请求级参数，由通过面板鉴权的路由提供。 */
  readonly panelViewer?: () => MemoryPanelViewer | undefined
}

const REAL_SOURCE_KINDS: ReadonlySet<string> = new Set(['user_message', 'platform_event', 'manual_panel', 'import'])

/** 时间线里区分"现实事件"与"模拟经历"（§10.5）。 */
function originOf(sourceKind: string): 'real' | 'simulated' {
  return REAL_SOURCE_KINDS.has(sourceKind) ? 'real' : 'simulated'
}

/** 默认状态（缺省必须是最严格口径）。 */
const DEFAULT_STATUS = ['active', 'disputed'] as const
const OVERVIEW_STATUSES = MEMORY_STATUSES.filter((status) => status !== 'deleted')

/**
 * `memory_link.source` 的合法取值（与 `LifeFactSourceKind` 六值一致）。
 *
 * 用途：图边映射成契约 `GraphEdge.sourceKind` 前先校验 —— 数据表里的 `source` 是自由文本，
 * 直接透传会让面板拿到契约外的值（面板按六值做样式映射，遇到未知值只能退回默认样式）。
 */
const LINK_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'simulated',
  'tool-receipt',
  'user-provided',
  'environment',
  'derived',
  'imagined',
])

interface FilterBuild {
  readonly where: string
  readonly args: (string | number)[]
  readonly scopes: readonly MemoryScope[]
}

interface GraphLinkRow {
  readonly src_type: string
  readonly src_id: string
  readonly dst_type: string
  readonly dst_id: string
  readonly relation: string
  readonly scope: MemoryScope
  readonly source: string
  readonly confidence: number
  readonly valid_from: number | null
  readonly valid_to: number | null
}

function graphEdgeFromRow(link: GraphLinkRow, from: string, to: string): GraphEdge {
  return {
    from,
    to,
    relation: link.relation,
    scope: link.scope,
    ...(LINK_SOURCE_KINDS.has(link.source) ? { sourceKind: link.source as GraphEdge['sourceKind'] } : {}),
    ...(link.valid_from === null ? {} : { validFrom: msToIso(link.valid_from) }),
    ...(link.valid_to === null ? {} : { validTo: msToIso(link.valid_to) }),
    confidence: link.confidence,
  }
}

/**
 * 把 `MemoryQuery` + 可见受众编译成 SQL 条件。
 *
 * **三视图共用这一个编译函数**（§10.16）：任何筛选语义只改这里，不允许在 list/timeline/graph
 * 各写一遍 —— 那样迟早会出现"列表能看到、时间线看不到"。
 */
function buildFilter(
  query: MemoryQuery,
  audience: ResolvedAudience,
  actor: { readonly isAdmin: boolean },
  /** 统计视图专用：管理员看统计时**不按状态收窄**，否则 `candidate` 永远不出现在 byStatus 里。 */
  options: {
    readonly allStatuses?: boolean
    /** 全量星图专用，只能由已核验的管理面板请求启用。 */
    readonly includeAllOwners?: boolean
    /**
     * 当前生效的人设 id（2026-11-09）。
     *
     * 调用方没在 `query` 里显式指定 `personaId` 时，用它兜底 —— 见下面
     * 「人设隔离」那段注释。传 `undefined` 表示调用方确实不想按人设收窄。
     */
    readonly defaultPersonaId?: string
  } = {},
): FilterBuild {
  // 作用域求交：面板只能收窄
  const requested = query.scopes ?? audience.scopes
  const scopes = requested.filter((scope) => audience.scopes.includes(scope))

  const parts: string[] = []
  const args: (string | number)[] = []

  if (scopes.length === 0) return { where: '0 = 1', args: [], scopes }

  // 作用域 + 属主：private 必须带 owner，否则一条都不给
  const scopeParts: string[] = []
  for (const scope of scopes) {
    if (options.includeAllOwners === true || scope === 'world-public' || scope === 'bot-autobiography') {
      scopeParts.push('scope = ?')
      args.push(scope)
    } else if (scope === 'contact_private' && audience.contactId !== undefined) {
      scopeParts.push('(scope = ? and scope_owner_id = ?)')
      args.push(scope, audience.contactId)
    } else if (scope === 'group_public' && audience.groupId !== undefined) {
      scopeParts.push('(scope = ? and scope_owner_id = ?)')
      args.push(scope, audience.groupId)
    } else if (scope === 'platform_interaction' && audience.contactId !== undefined) {
      scopeParts.push('(scope = ? and scope_owner_id = ?)')
      args.push(scope, audience.contactId)
    }
  }
  if (scopeParts.length === 0) return { where: '0 = 1', args: [], scopes }
  parts.push(`(${scopeParts.join(' or ')})`)

  // 状态：缺省只看 active/disputed；includeDeleted 仅管理员
  // 注意：includeDeleted 必须**把 deleted 加进状态集合**，否则 DEFAULT_STATUS 里没有 deleted
  // 时它会被下面的 `status in (...)` 直接排掉（实测：面板勾"含墓碑"永远 0 行）。
  //
  // `options.allStatuses`（统计视图）：管理员看统计时**不加状态条件**——
  // 否则"库里有 3 条 candidate、byStatus 却是空"这种自相矛盾无法解释（2026-11-06 事故）。
  const statuses = query.status ?? DEFAULT_STATUS
  const effectiveStatus = [...statuses]
  if (query.includeDeleted === true && actor.isAdmin && !effectiveStatus.includes('deleted')) {
    effectiveStatus.push('deleted')
  }
  if (options.allStatuses === true) {
    // 统计不过滤状态：byStatus 要能显示 candidate/deleted/…，否则"看不到"会被误判成"没写进去"
  } else if (query.includeDeleted !== true || !actor.isAdmin) {
    const withoutDeleted = effectiveStatus.filter((s) => s !== 'deleted')
    const allowedStatuses = withoutDeleted.length === 0 ? ['__none__'] : withoutDeleted
    parts.push(`status in (${allowedStatuses.map(() => '?').join(',')})`)
    args.push(...allowedStatuses)
    /*
     * 软删要用 `deleted_at` 判，不能只看 `status`（2026-11-18 修）。
     *
     * ## 原来的 bug
     *
     * 这里只加了 `status in (...)`。但软删只写 `deleted_at`、**不改 `status`**：
     * ```sql
     * update memory set deleted_at = ?, delete_reason = ? where id = ?
     * ```
     * 于是 status 还是 `candidate` 的记忆，即使已经软删，也照样通过状态过滤。
     *
     * NAS 实测：`p-0` 名下 29 条记忆 `deleted_at` 有值，星图却把它们全画出来了 ——
     * 面板上看到一堆"平台未知"的星点，其实早就删过了。
     *
     * 两个条件都要：`status` 管语义（active/candidate/disputed），
     * `deleted_at` 管墓碑。缺一个就会漏。
     */
    parts.push('deleted_at is null')
  } else {
    parts.push(`status in (${effectiveStatus.map(() => '?').join(',')})`)
    args.push(...effectiveStatus)
  }

  if (query.includeArchived !== true) parts.push('archived = 0')
  if (query.includeSuperseded === false) parts.push('valid_to is null')
  if (query.pinnedOnly === true) parts.push('pinned = 1')

  if (query.ownerIds !== undefined && query.ownerIds.length > 0) {
    parts.push(`scope_owner_id in (${query.ownerIds.map(() => '?').join(',')})`)
    args.push(...query.ownerIds)
  }
  if (query.subjectIds !== undefined && query.subjectIds.length > 0) {
    parts.push(`subject_id in (${query.subjectIds.map(() => '?').join(',')})`)
    args.push(...query.subjectIds)
  }
  if (query.kinds !== undefined && query.kinds.length > 0) {
    parts.push(`kind in (${query.kinds.map(() => '?').join(',')})`)
    args.push(...query.kinds)
  }
  if (query.sourceKinds !== undefined && query.sourceKinds.length > 0) {
    parts.push(`source_kind in (${query.sourceKinds.map(() => '?').join(',')})`)
    args.push(...query.sourceKinds)
  }
  if (query.trustLevels !== undefined && query.trustLevels.length > 0) {
    // 可信等级挂在证据上，用 exists 子查询（避免行数放大）
    parts.push(
      `exists (select 1 from memory_evidence e where e.memory_id = memory.id
               and e.trust_level in (${query.trustLevels.map(() => '?').join(',')}))`,
    )
    args.push(...query.trustLevels)
  }
  /*
   * 人设隔离（2026-11-09）。
   *
   * 原来只在调用方显式传了 `personaId` 时才过滤 —— 而面板的 `memory/list`
   * **没有传**，于是换了人设之后，新角色会"继承"上一个角色的记忆：
   * 示例角色的「在修复室加到八点」会出现在新角色的记忆列表里。
   *
   * 那不是"数据没隔离"，那是**换角色之后她记得别人的事** —— 最伤沉浸感的一种 bug。
   *
   * 修法：调用方没传就**默认填当前生效的人设**（`identityIds` 是同一个
   * `character.json` 读出来的，不会和实际人设漂移）。
   *
   * 想跨人设查看历史（比如"我换回来看看以前"），显式传 `personaId`
   * 或 `worldId` 即可 —— 显式优先，默认兜底。
   */
  const effectivePersonaId = query.personaId ?? options.defaultPersonaId
  if (effectivePersonaId !== undefined && effectivePersonaId.length > 0 && effectivePersonaId !== '*') {
    parts.push('persona_id = ?')
    args.push(effectivePersonaId)
  }
  if (query.worldId !== undefined) {
    parts.push('world_id = ?')
    args.push(query.worldId)
  }

  const dateField = query.dateField ?? 'occurred_at'
  const column = dateField === 'recorded_at' ? 'recorded_at' : dateField === 'last_recalled_at' ? 'last_recalled_at' : 'coalesce(occurred_at, recorded_at)'
  const from = query.dateFrom === undefined ? undefined : isoToMs(query.dateFrom)
  const to = query.dateTo === undefined ? undefined : isoToMs(query.dateTo)
  if (from !== undefined) {
    parts.push(`${column} >= ?`)
    args.push(from)
  }
  if (to !== undefined) {
    parts.push(`${column} <= ?`)
    args.push(to)
  }

  return { where: parts.join(' and '), args, scopes }
}

/**
 * `last_recalled_at` 为空时参与排序/keyset 的哨兵值。
 *
 * 必须落在 INTEGER 区间里（SQLite 的 INTEGER 是 64 位有符号），且比任何真实毫秒时间戳都小，
 * 这样"从未召回"的条目稳定排在最后，keyset 才能用等值比较跨过它。
 */
const NULL_RECALLED_AT = -1

/** 一天（毫秒）。健康统计的 24h / 7d 窗口都按真实经过时间算，不按自然日切。 */
const DAY_MS = 24 * 60 * 60 * 1000

/** 游标：`v1|<sort>|<key...>` 的 base64url。 */
function encodeCursor(sort: string, keys: readonly (string | number)[]): string {
  return Buffer.from(['v1', sort, ...keys.map(String)].join('|'), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): readonly string[] | undefined {
  try {
    const parts = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
    if (parts[0] !== 'v1' || parts.length < 3) return undefined
    return parts.slice(1)
  } catch {
    return undefined
  }
}

interface SummaryRow extends MemoryRow {
  readonly conflict_count: number
}

function toSummary(row: SummaryRow, labels: { readonly labelFor?: (ownerId: string) => string | undefined }): MemorySummary {
  const ownerLabel =
    row.scope_owner_id === null ? undefined : labels.labelFor?.(row.scope_owner_id)
  return {
    memoryId: row.mem_uid as MemorySummary['memoryId'],
    scope: row.scope as MemoryScope,
    kind: row.kind,
    content: row.content.length > 80 ? `${row.content.slice(0, 78)}…` : row.content,
    occurredAt: msToIso(row.occurred_at ?? row.recorded_at),
    importance: row.importance,
    status: row.status,
    ...(ownerLabel === undefined ? {} : { ownerLabel }),
    ...(row.subject_id === null ? {} : { subjectLabel: row.subject_id }),
    pinned: row.pinned !== 0,
    conflictCount: Number(row.conflict_count),
    revision: row.revision,
    /*
     * 健康统计透传：`recall_count` 是 NOT NULL（缺省 0），直接给数；
     * 两个时间列可为 NULL —— 面板用"省略"表达"从未召回/没有更新时间"，
     * 所以这里不能塞占位时间戳。
     */
    recallCount: Number(row.recall_count ?? 0),
    ...(row.last_recalled_at === null || row.last_recalled_at === undefined
      ? {}
      : { lastRecalledAt: msToIso(row.last_recalled_at) }),
    ...(row.updated_at === null || row.updated_at === undefined ? {} : { updatedAt: msToIso(row.updated_at) }),
  }
}

/*
 * ── keyset 翻页：直接绑游标里的键，别包成子查询 ─────────────────────────────
 *
 * 游标是 `v1|<sort>|<key…>` 的 base64url，key 就是边界行的排序键。
 * 两个坑都真的踩过（换 5 这种小整数一切正常，所以老用例没暴露）：
 *
 * 1. **空串当 NULL 哨兵**：`coalesce(last_recalled_at, '')` 在 SQLite 的
 *    `NULL < INTEGER < … < TEXT` 排序下把空串排到所有时间戳**之后**，而
 *    keyset 里 `last_recalled_at = ''` 永远不成立 —— 翻页卡死在边界行，
 *    "下一页"变成"再读一遍"。改为整数哨兵 `NULL_RECALLED_AT`（比任何真实
 *    毫秒时间戳都小，且仍是 INTEGER），排序与比较两边用**同一个表达式**。
 *
 * 2. **把边界行写成子查询**（`(select rc from memory where rowid = ?) < rc`）：
 *    本想躲开 REAL 绑定的精度问题，实测反而在已迁移的 schema 上悄悄返回错误的行集
 *    （同一行既被当成"更小"又被当成"相等"），和别的子查询/参数组合时还会直接抛
 *    `datatype mismatch`（errcode 20）。最终采用最朴素的形式：把游标里的数值直接
 *    绑给 `coalesce(last_recalled_at, -1) < ?`，实测在 1.76e12 量级精确。
 *
 * 顺带：`limit ?` 与 WHERE 里的子查询同时出现也会 errcode 20，所以 `listImpl`
 * 把 `limit` 内联成常量（值来自 `pageSize(page)`，已钳到整数区间）。
 */
type SortFamily = 'occurred' | 'importance' | 'updated' | 'recalled'

/** 排序族 → 参与排序的键表达式（与 `buildSort` 里的 ORDER BY 必须一字不差）。 */
function sortKeysOf(family: SortFamily): readonly string[] {
  switch (family) {
    case 'occurred':
      return ['coalesce(occurred_at, recorded_at)']
    case 'importance':
      return ['importance', 'updated_at']
    case 'updated':
      return ['updated_at']
    case 'recalled':
      return ['recall_count', `coalesce(last_recalled_at, ${NULL_RECALLED_AT})`]
    default:
      return []
  }
}

/**
 * 游标键（字符串）→ keyset 的绑定值。
 *
 * 每个排序键出现**两次**（`key op ?` 与 `key = ?`），所以这里也是每个键返回两个值，
 * 顺序与 `boundaryKeyset` 里 `?` 从左到右的出现顺序一致。
 * 空串/非数字回落到 `NULL_RECALLED_AT`。
 */
function cursorValues(family: SortFamily, cursor: readonly string[]): number[] {
  const keys = cursor.slice(1)
  const values: number[] = []
  // 不能用 `map`：`keys` 可能比排序键少（形成稀疏数组，`map` 跳过空槽），
  // 参数个数一旦少于 `?`，`LIMIT`/过滤条件就会被绑到错误的占位符上。
  for (let index = 0; index < sortKeysOf(family).length; index += 1) {
    const raw = keys[index]
    const value = raw === undefined || raw === '' ? Number.NaN : Number(raw)
    const bound = Number.isFinite(value) ? value : NULL_RECALLED_AT
    values.push(bound, bound)
  }
  return values
}

/**
 * 生成 keyset 条件（见上方注释）。
 *
 * `sql` 里每个 `?` 对应一个排序键（顺序同 ORDER BY），最后一层按 `id` 决胜；
 * `id` 从游标里取值后**内联**成整数常量，这里绝不能再多出一个 `?`
 * （游标键个数与 `sortKeysOf` 一样多，多要一个参数就会和 `LIMIT`/过滤条件错位）。
 *
 * `direction` 是**排序键**的方向；`idTiebreak` 是 ORDER BY 里 `id` 自身的比较方向 ——
 * 两者不一定相同：`recalled_desc` 的排序键全部 DESC，但并列时 `id` 是 ASC。
 */
function boundaryKeyset(
  family: SortFamily,
  direction: 'asc' | 'desc',
  cursor: readonly string[],
  idTiebreak: 'asc' | 'desc' = direction,
): string {
  const keys = sortKeysOf(family)
  const op = direction === 'asc' ? '>' : '<'
  const boundaryId = cursorIdOf(cursor, keys.length)
  let sql = idTiebreak === 'asc' ? `id > ${String(boundaryId)}` : `id < ${String(boundaryId)}`
  for (let index = keys.length - 1; index >= 0; index -= 1) {
    sql = `(${keys[index]} ${op} ? or (${keys[index]} = ? and ${sql}))`
  }
  return `(${sql})`
}

/**
 * keyset 条件里 `?` 的个数（= 排序键数 × 2）。
 *
 * `?` 的个数必须与 `cursorValues` 返回的个数**严格相等**：`node:sqlite` 遇到占位符
 * 多于参数时不会报"参数不足"，而是把 `LIMIT`/过滤条件绑到错误的占位符上，
 * 表现为"下一页少几行"或 `datatype mismatch`。所以这里显式算出来，由调用方断言。
 */
function boundaryKeysetArgCount(family: SortFamily): number {
  return sortKeysOf(family).length * 2
}

/** 游标里的 `id` 决胜键（`sortKeys` 之后的那一格）；非安全整数时兜底 `0`。 */
function cursorIdOf(cursor: readonly string[], keyCount: number): number {
  const raw = cursor[keyCount + 1]
  const value = raw === undefined ? Number.NaN : Number(raw)
  return Number.isSafeInteger(value) ? value : 0
}

/** 按 `sort` 生成 ORDER BY 与 keyset 条件。 */
function buildSort(
  sort: NonNullable<MemoryQuery['sort']>,
  cursor: readonly string[] | undefined,
): { orderBy: string; family: SortFamily; keyset: { sql: string; args: (string | number)[] } | undefined } {
  // `cursor` 形如 `[sort, ...keys]`，键的个数与类型已由 `listImpl` 校验过。
  /** 把「排序族 + 方向」组装成返回值，`family` 回传给调用方做 `?` 个数自检。 */
  const shape = (family: SortFamily, direction: 'asc' | 'desc', orderBy: string, idTiebreak: 'asc' | 'desc' = direction) => ({
    orderBy,
    family,
    keyset:
      cursor === undefined
        ? undefined
        : { sql: boundaryKeyset(family, direction, cursor, idTiebreak), args: cursorValues(family, cursor) },
  })
  switch (sort) {
    case 'occurred_asc':
      return shape('occurred', 'asc', 'coalesce(occurred_at, recorded_at) asc, id asc')
    case 'importance_desc':
      return shape('importance', 'desc', 'importance desc, updated_at desc, id desc')
    case 'updated_desc':
      return shape('updated', 'desc', 'updated_at desc, id desc')
    case 'recalled_desc':
      /*
       * `last_recalled_at` 可空，排序与 keyset 必须用**同一个**表达式。
       *
       * 这里原本是 `coalesce(last_recalled_at, '')`：SQLite 的类型排序是
       * 「NULL < INTEGER < … < TEXT」，于是空串（TEXT）排在所有时间戳**之后**，
       * 而 keyset 里再写一次 `''` 与 `last_recalled_at = ''` 永远不相等 ——
       * 翻页就卡在边界上，同一页被反复取回（"下一页"变成"再读一遍"）。
       * 换成一个比任何真实时间戳都小的整数哨兵：排序与比较两边一致，且仍在 INTEGER 内。
       *
       * 注意并列时的 `id asc`：排序键全是 DESC，但 `id` 决胜是 ASC，
       * 所以 keyset 最后那层必须是 `id > ?`（传 `idTiebreak = 'asc'`）。
       */
      return shape(
        'recalled',
        'desc',
        `recall_count desc, coalesce(last_recalled_at, ${NULL_RECALLED_AT}) desc, id asc`,
        'asc',
      )
    case 'relevance':
    case 'occurred_desc':
    default:
      return shape('occurred', 'desc', 'coalesce(occurred_at, recorded_at) desc, id desc')
  }
}

/**
 * 构造默认 `MemoryQueryService`。
 *
 * @returns 面板唯一取数通道。所有方法同步执行，包在 `Promise.resolve` 里以满足契约签名。
 */
/** 记忆列表页：在契约的 `Page` 上多一个"因受众过滤而未显示"的计数。 */
export interface MemoryPage extends Page<MemorySummary> {
  /**
   * 因受众过滤而未显示的 `contact_private` 条数（**只给数，不给内容**）。
   *
   * 为什么必须有：用户刚跟她聊完，打开面板看到空列表，会以为"她没记住"。
   * 隐私设计让她看不到内容是对的，但"看不见"和"没记住"必须能区分。
   * 只在 >0 时出现。
   */
  readonly hiddenPrivateCount?: number
}

export function createMemoryQueryService(options: MemoryQueryServiceOptions): MemoryQueryService {
  const resolveScopes = options.resolveScopes ?? defaultVisibleScopeResolver
  const now = options.now ?? (() => Date.now())
  const labels = { ...(options.labelFor === undefined ? {} : { labelFor: options.labelFor }) }

  const pageSize = (page: PageRequest): number =>
    Math.min(Math.max(1, page.limit > 0 ? page.limit : DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE)

  /**
   * 当前生效的人设 id（2026-11-09）。
   *
   * `identityIds` 由装配侧注入，读的是同一个 `character.json`，
   * 所以它和实际人设不会漂移。读不到就返回 `undefined`（此时不过滤，
   * 退回旧行为 —— 宁可显示全部，也不要因为读不到人设就一条记忆都没有）。
   */
  const defaultPersonaId = (): string | undefined => {
    try {
      const ids = options.identityIds?.()
      return ids === undefined || ids.personaId.length === 0 ? undefined : ids.personaId
    } catch {
      return undefined
    }
  }

  return {
    async viewers() {
      const ids = options.identityIds?.()
      if (ids === undefined) return ok({ items: [] })
      const db = options.getDb()
      /*
       * 不能写 `group by kind, id`：memory 表本身就有 `kind` 和 `id` 两列，
       * SQLite 会按表的主键列分组；同时必须排除已软删除行与哨兵占位 ID（`0`/`p-0`）。
       */
      const rows = db.prepare(
        `select case scope when 'group_public' then 'group' else 'contact' end as viewer_kind,
                scope_owner_id as viewer_id,
                count(*) as viewer_count
         from memory
         where persona_id = ? and world_id = ?
           and deleted_at is null and status <> 'deleted'
           and scope in ('contact_private', 'platform_interaction', 'group_public')
           and scope_owner_id is not null and scope_owner_id <> ''
           and scope_owner_id not in ('0', 'p-0')
         group by case scope when 'group_public' then 'group' else 'contact' end, scope_owner_id
         order by case when scope_owner_id = 'p-owner' then 0 else 1 end,
                  count(*) desc,
                  max(updated_at) desc
         limit 256`,
      ).all(ids.personaId, ids.worldId) as unknown as {
        readonly viewer_kind: MemoryPanelViewer['kind']
        readonly viewer_id: string
        readonly viewer_count: number
      }[]

      // 只补齐当前人设和世界实际列出的对象。旧记录可能用裸平台 ID，也可能带 p- 前缀。
      const visibleRows = rows.filter(({ viewer_id }) => typeof viewer_id === 'string' && /^[A-Za-z0-9_:-]{1,160}$/u.test(viewer_id))
      if (!visibleRows.length) return ok({ items: [] })
      const lookupIds = new Set<string>()
      for (const { viewer_id: id } of visibleRows) {
        const bare = id.startsWith('p-') ? id.slice(2) : id
        lookupIds.add(bare)
        lookupIds.add(`p-${bare}`)
      }
      const keys = [...lookupIds]
      const viewerKeys = `with viewer_keys(id) as (values ${keys.map(() => '(?)').join(',')})`
      const personLabels = new Map<string, string>()
      const personPlatforms = new Map<string, string>()
      try {
        const people = db.prepare(`${viewerKeys}
          select person_id, display_name from companion_person
          where person_id in (select id from viewer_keys)`).iterate(...keys)
        for (const row of people) {
          if (typeof row.person_id === 'string' && typeof row.display_name === 'string' && row.display_name.trim().length > 0) {
            personLabels.set(row.person_id, row.display_name.trim())
          }
        }
        // 一个对象可能绑定很多账号。按原创建顺序逐行读取，只保留所需键的首个有效平台。
        const links = db.prepare(`${viewerKeys}
          select person_id, platform, platform_uid from companion_person_link
          where person_id in (select id from viewer_keys) or platform_uid in (select id from viewer_keys)
          order by created_at asc`).iterate(...keys)
        for (const row of links) {
          if (typeof row.platform !== 'string' || row.platform.trim().length === 0 || row.platform === 'unknown') continue
          if (typeof row.person_id === 'string' && lookupIds.has(row.person_id) && !personPlatforms.has(row.person_id)) {
            personPlatforms.set(row.person_id, row.platform)
          }
          if (typeof row.platform_uid === 'string' && lookupIds.has(row.platform_uid) && !personPlatforms.has(row.platform_uid)) {
            personPlatforms.set(row.platform_uid, row.platform)
          }
        }
      } catch {
        // 最小迁移库里无 companion_person 表时安静跳过
      }

      const seen = new Set<string>()
      const items: MemoryPanelViewer[] = []
      for (const row of visibleRows) {
        const key = `${row.viewer_kind}:${row.viewer_id}`
        if (seen.has(key)) continue
        seen.add(key)
        const bare = row.viewer_id.startsWith('p-') ? row.viewer_id.slice(2) : row.viewer_id
        const resolvedLabel =
          row.viewer_kind === 'contact' && row.viewer_id === 'p-owner'
            ? '主人'
            : options.labelFor?.(row.viewer_id)?.trim()
              || personLabels.get(row.viewer_id)
              || personLabels.get(`p-${bare}`)
              || undefined
        const resolvedPlatform =
          personPlatforms.get(row.viewer_id)
          ?? personPlatforms.get(`p-${bare}`)
          ?? personPlatforms.get(bare)
        const resolvedTier =
          row.viewer_kind === 'group'
            ? undefined
            : row.viewer_id === 'p-owner'
              ? 'owner'
              : (options.relationTierFor?.(row.viewer_id) ?? 'stranger')
        items.push({
          kind: row.viewer_kind,
          id: row.viewer_id,
          ...(resolvedLabel ? { label: resolvedLabel } : {}),
          count: Number(row.viewer_count) || 0,
          ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
          ...(resolvedTier ? { relationTier: resolvedTier } : {}),
        })
      }
      const tierRank = (viewer: MemoryPanelViewer): number => {
        if (viewer.kind === 'group') return 4
        switch (viewer.relationTier) {
          case 'owner': return 0
          case 'friend': return 1
          case 'acquaintance': return 2
          case 'stranger': return 3
          case 'blocked': return 5
          default: return 3
        }
      }
      items.sort((a, b) => {
        const diff = tierRank(a) - tierRank(b)
        if (diff !== 0) return diff
        return (b.count ?? 0) - (a.count ?? 0)
      })
      return ok({ items })
    },
    list(query, page) {
      return Promise.resolve(listImpl(query, page))
    },

    get(memoryId) {
      return Promise.resolve(getImpl(memoryId))
    },

    timeline(query, page) {
      return Promise.resolve(timelineImpl(query, page))
    },

    graph(query, graphOptions, call) {
      void call
      return Promise.resolve(graphImpl(query, graphOptions))
    },

    graphOverview(query, page, range) {
      return Promise.resolve(graphOverviewImpl(query, page, range))
    },

    stats(range) {
      return Promise.resolve(statsImpl(range))
    },

    async mutate(mutation, audience) {
      return mutateImpl(mutation, audience)
    },

    diagnostics(query) {
      return Promise.resolve(diagnosticsImpl(query))
    },

    async egressReceipts(filter, page) {
      if (options.outboundReceipts === undefined) {
        return fail('UNSUPPORTED_CAPABILITY', 'outbound receipts are owned by the channel layer; no port was provided', {
          detail: { capability: 'egressReceipts' },
        })
      }
      try {
        const result = await options.outboundReceipts.list(filter, page)
        return ok(result)
      } catch (error) {
        return fail('UNAVAILABLE', error instanceof Error ? error.message : String(error), { retryable: true })
      }
    },

    changes(cursor) {
      return Promise.resolve(changesImpl(cursor))
    },
  }

  // ─────────────────────────── 8 个方法实现 ───────────────────────────

  function audienceOf(audience: AudienceContext): { resolved: ResolvedAudience; isAdmin: boolean } {
    return { resolved: resolveScopes(audience), isAdmin: audience.role === 'panel_admin' }
  }

  /**
   * 面板身份从哪来：`MemoryQueryService` 的契约里只有 `mutate` 显式收 `AudienceContext`，
   * 其余方法没有受众参数 —— 说明宿主 HTTP 层必须在调用前把受众注入进来。
   * 本实现的处理：**读路径默认按面板管理员处理**（面板已过鉴权入口），但**作用域仍然求交**，
   * 且 `includeDeleted` 之外没有额外放大；真实部署时宿主应通过注入的 `resolveScopes`
   * 把"当前面板操作的受众"带进来。这条限制写在 `docs/memory-provider-and-ui.md` §12.4。
   */
  function readAudience(): { resolved: ResolvedAudience; isAdmin: boolean } {
    const ids = options.identityIds?.() ?? { personaId: options.personaId ?? 'default', worldId: options.worldId ?? 'default' }
    return panelAudienceOf(ids, options.panelViewer?.())
  }

  function panelAudienceOf(
    ids: { readonly personaId: string; readonly worldId: string },
    viewer?: MemoryPanelViewer,
  ): { resolved: ResolvedAudience; isAdmin: boolean } {
    const panelAudience: AudienceContext = {
      sessionId: 'panel',
      // 角色/世界 id 由装配侧注入（`character.json` 的真实值），不再写死 `default`——
      // 写死会出现"写入用 sample-char、读取用 default"这类不一致（2026-11-06 核对项）。
      personaId: ids.personaId,
      worldId: ids.worldId,
      platform: 'panel',
      role: 'panel_admin',
      ...(viewer?.kind === 'contact' ? { contactId: viewer.id } : {}),
      ...(viewer?.kind === 'group' ? { groupId: viewer.id } : {}),
    }
    return audienceOf(panelAudience)
  }

  /**
   * 数一数"本受众看不到的私聊记忆"有几条。
   *
   * 规则与 `buildFilter` 保持一致：
   * - 面板管理员（无 contactId）看不到任何 `contact_private` → 全部计入隐藏；
   * - 带 contactId 的受众只看到自己那份 → 别人的私聊计入隐藏。
   *
   * 只返回数字，不返回任何正文/标识。
   */


  function countHiddenPrivate(
    db: import('node:sqlite').DatabaseSync,
    resolved: ResolvedAudience,
    query: MemoryQuery,
  ): number {
    const filter = hiddenPrivateFilter(resolved, query.status)
    const row = db.prepare(`select count(*) as n from memory where ${filter.where}`).get(...filter.args) as { n: number }
    return Number(row.n)
  }



  function listImpl(query: MemoryQuery, page: PageRequest): Result<MemoryPage> {
    const db = options.getDb()
    const { resolved, isAdmin } = readAudience()
    const filter = buildFilter(query, resolved, { isAdmin }, { defaultPersonaId: defaultPersonaId() })
    // 排障用：把最终 where/args 交出去（`DSH_COMPANION_DEBUG_SQL=1` 时装配侧打印）
    options.debugSql?.({ op: 'list', where: filter.where, args: filter.args })
    const sort = query.sort ?? 'occurred_desc'
    const decoded = page.cursor === undefined ? undefined : decodeCursor(page.cursor)
    if (page.cursor !== undefined && decoded === undefined) {
      return fail('INVALID_ARGUMENT', 'invalid cursor', { detail: { cursor: page.cursor } })
    }
    if (sort === 'relevance' && (query.text === undefined || query.text.length === 0)) {
      return fail('INVALID_ARGUMENT', 'sort=relevance requires text filter')
    }
    // `relevance` 的游标语义与 occurred 不同，本实现退回按时间排（并在此声明，避免假装支持）
    const effectiveSort = sort === 'relevance' ? 'occurred_desc' : sort
    if (decoded !== undefined) {
      /*
       * 游标自校验（2026-12 · 重审修复）。
       *
       * 游标是不透明的 base64，但它里面带着**排序名和排序键**。以前只校验了
       * "能解出 v1"，于是这几种输入会一路走到 SQL：
       * ```
       * 换了 sort 却沿用旧游标   → 用 A 排序的键去喂 B 排序的 keyset，结果是错位的下一页
       * 键的类型不对（日期串）   → Number('2026-11-07') = NaN，NaN 永远参与不了比较
       * 键的个数不对             → cursor[2] 为 undefined，同样变成 NaN
       * ```
       * NaN 不会报错，只会让"下一页"和"从头开始"以各种奇怪的方式交替出现。
       * 这里一律判为 INVALID_ARGUMENT（400），让调用方从头取。
       */
      if (decoded[0] !== effectiveSort) {
        return fail('INVALID_ARGUMENT', 'cursor does not match requested sort', {
          detail: { cursor: String(page.cursor), sort: effectiveSort },
        })
      }
      const expectedKeys = effectiveSort === 'importance_desc' ? 3
        : effectiveSort === 'updated_desc' ? 2
          : effectiveSort === 'recalled_desc' ? 3
            : 2
      const keys = decoded.slice(1)
      if (keys.length !== expectedKeys) {
        return fail('INVALID_ARGUMENT', 'cursor key count mismatch', {
          detail: { cursor: String(page.cursor), expected: expectedKeys },
        })
      }
      /*
       * 数值键必须是有限数字。按时间排序的键是毫秒时间戳（integer 列）；
       * `recalled_desc` 的第 2 个键（最近召回时间）允许空串（列可空），
       * 第 3 个键是边界行的 `id`（旧版是 `occurred_at` 风格的时间戳，已改用 id）。
       */
      const numeric = effectiveSort === 'recalled_desc' ? [keys[0], keys[2]] : keys.slice(0, -1)
      if (numeric.some((key) => key === undefined || !Number.isFinite(Number(key)))) {
        return fail('INVALID_ARGUMENT', 'cursor key is not numeric', { detail: { cursor: String(page.cursor) } })
      }
      if (effectiveSort === 'recalled_desc' && !Number.isInteger(Number(keys[2]))) {
        return fail('INVALID_ARGUMENT', 'cursor boundary id is not an integer', {
          detail: { cursor: String(page.cursor) },
        })
      }
    }
    const { orderBy, family, keyset } = buildSort(effectiveSort, decoded)
    const limit = pageSize(page)

    let whereParts = [filter.where]
    let args = [...filter.args]
    if (keyset !== undefined) {
      /*
       * 自检：`?` 的个数必须与绑定值个数一致。`node:sqlite` 在参数不足时不会报错，
       * 而是把后面的 `LIMIT`/过滤条件绑到错位的占位符上（翻页漏行或 errcode 20），
       * 那类 bug 极难定位，这里提前拦住。
       */
      const placeholders = keyset.sql.split('?').length - 1
      if (placeholders !== keyset.args.length || placeholders !== boundaryKeysetArgCount(family)) {
        return fail('BACKEND_ERROR', 'keyset placeholder count mismatch', {
          detail: { placeholders, args: keyset.args.length, expected: boundaryKeysetArgCount(family) },
        })
      }
      whereParts = [...whereParts, keyset.sql]
      args = [...args, ...keyset.args]
    }
    if (query.text !== undefined && query.text.length > 0) {
      whereParts.push('id in (select rowid from memory_fts where memory_fts match ?)')
      args.push(toMatchExprSafe(query.text))
    }

    /*
     * `limit` 直接内联成常量，**不要**用 `limit ?` 绑定：
     * `node:sqlite`（Node 26）在「WHERE 里带子查询」+「LIMIT ?」同时出现时会把参数错位，
     * 抛 `datatype mismatch`（errcode 20）。最小复现：
     * ```
     * select id from m where (select rc from m where rowid = ?) < rc limit ?
     * ```
     * `limit` 来自 `pageSize(page)`（已钳到 1..200 的整数），内联不存在注入面。
     */
    const rows = db
      .prepare(
        `select ${memoryColumns()},
                (select count(*) from memory m2 where m2.conflict_group = memory.conflict_group
                   and m2.conflict_group is not null and m2.id <> memory.id) as conflict_count
         from memory
         where ${whereParts.join(' and ')}
         order by ${orderBy}
         limit ${String(limit + 1)}`,
      )
      .all(...args) as unknown as SummaryRow[]

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const items = pageRows.map((row) => toSummary(row, labels))
    const last = pageRows[pageRows.length - 1]
    const nextCursor =
      hasMore && last !== undefined
        ? effectiveSort === 'importance_desc'
          ? encodeCursor(effectiveSort, [last.importance, last.updated_at, last.id])
          : effectiveSort === 'updated_desc'
            ? encodeCursor(effectiveSort, [last.updated_at, last.id])
            : effectiveSort === 'recalled_desc'
              ? encodeCursor(effectiveSort, [last.recall_count, last.last_recalled_at ?? NULL_RECALLED_AT, last.id])
              : encodeCursor(effectiveSort, [last.occurred_at ?? last.recorded_at, last.id])
        : undefined
    // 隐私口径：这里的计数必须与 buildFilter 的裁剪规则一致（同一条"谁能看见什么"）
    const hiddenPrivate = countHiddenPrivate(db, resolved, query)
    return ok({
      items,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(hiddenPrivate > 0 ? { hiddenPrivateCount: hiddenPrivate } : {}),
    })
  }

  function getImpl(memoryId: string): Result<MemoryDetail> {
    const db = options.getDb()
    const { resolved, isAdmin } = readAudience()
    // ⚠ 详情**不能**套用列表的默认状态过滤（只 active/disputed）。
    // 否则从"归档/遗忘"筛选里点开一条，详情会返 NOT_FOUND —— 用户看到"列表里有、点进去没有"。
    // 这里放行全部状态；`buildFilter` 仍会对非管理员剔除 `deleted`，
    // 所以"已删除只有管理员能看"这条不变。
    const filter = buildFilter({ status: [...MEMORY_STATUSES], includeArchived: true }, resolved, { isAdmin }, { defaultPersonaId: defaultPersonaId() })
    const row = db
      .prepare(
        `select ${memoryColumns()},
                (select count(*) from memory m2 where m2.conflict_group = memory.conflict_group
                   and m2.conflict_group is not null and m2.id <> memory.id) as conflict_count
         from memory where mem_uid = ? and ${filter.where}`,
      )
      .get(memoryId, ...filter.args) as unknown as SummaryRow | undefined
    if (row === undefined) return fail('NOT_FOUND', 'memory not found or not visible', { resource: memoryId })

    const evidence = db
      .prepare(
        `select ev_kind, ref_id, quote, locator, trust_level, session_id, message_id
         from memory_evidence where memory_id = ? order by captured_at desc limit 50`,
      )
      .all(row.id) as {
      ev_kind: string
      ref_id: string | null
      quote: string | null
      locator: string | null
      trust_level: string
      session_id: string | null
      message_id: string | null
    }[]

    const revisions = db
      .prepare(
        `select revision, change, actor, reason, created_at from memory_revision
         where memory_id = ? order by revision desc limit 100`,
      )
      .all(row.id) as { revision: number; change: string; actor: string; reason: string | null; created_at: number }[]

    const conflicts =
      row.conflict_group === null
        ? []
        : (db
            .prepare(`select mem_uid from memory where conflict_group = ? and id <> ? limit 20`)
            .all(row.conflict_group, row.id) as { mem_uid: string }[]).map((r) => r.mem_uid as MemoryDetail['conflictsWith'][number])

    const lastRecallRow = db
      .prepare(
        `select created_at, score, rel, imp, decay, boost, coverage, rank_norm, bm25, age_days,
                half_life_days, path, matched_seg, rank, injected, notes
         from memory_recall_log where memory_id = ? order by created_at desc limit 1`,
      )
      .get(row.id) as
      | {
          created_at: number
          score: number
          rel: number | null
          imp: number | null
          decay: number | null
          boost: number | null
          coverage: number | null
          rank_norm: number | null
          bm25: number | null
          age_days: number | null
          half_life_days: number | null
          path: string | null
          matched_seg: string | null
          rank: number | null
          injected: number
          notes: string | null
        }
      | undefined

    const summary = toSummary(row, labels)
    return ok({
      ...summary,
      contentFull: row.content,
      evidence: evidence.map((e) => ({
        kind: e.ev_kind,
        refId: e.ref_id ?? '',
        ...(e.quote === null ? {} : { quote: e.quote }),
        ...(e.locator === null ? {} : { locator: e.locator }),
        trustLevel: e.trust_level as never,
        ...(e.session_id === null ? {} : { sessionId: e.session_id }),
        ...(e.message_id === null ? {} : { messageId: e.message_id }),
      })),
      revisions: revisions.map((r) => ({
        revision: r.revision,
        at: msToIso(r.created_at),
        actor: r.actor,
        change: r.change,
      })),
      conflictsWith: conflicts,
      visibility: {
        scope: row.scope as MemoryScope,
        ...(row.scope_owner_id === null ? {} : { ownerId: row.scope_owner_id }),
        privacyLevel: String(row.privacy_level),
      },
      ...(lastRecallRow === undefined
        ? {}
        : {
            // 契约 v1.2：`lastRecall` = `RecallExplanation & { at }`，不是裸字符串。
            // 所有数值都是**召回当时的落库真值**，绝不按当前参数重算（否则解释会随配置漂移）。
            lastRecall: {
              at: msToIso(lastRecallRow.created_at),
              path: (lastRecallRow.path ?? 'portrait-always-on') as RecallExplanation['path'],
              matchedTerms:
                lastRecallRow.matched_seg === null || lastRecallRow.matched_seg.length === 0
                  ? []
                  : lastRecallRow.matched_seg.split(','),
              factors: {
                relevance: lastRecallRow.rel ?? 0,
                importance: lastRecallRow.imp ?? 0,
                decay: lastRecallRow.decay ?? 0,
                boost: lastRecallRow.boost ?? 0,
                score: lastRecallRow.score,
                ...(lastRecallRow.coverage === null ? {} : { coverage: lastRecallRow.coverage }),
                ...(lastRecallRow.rank_norm === null ? {} : { rankNorm: lastRecallRow.rank_norm }),
                ...(lastRecallRow.bm25 === null ? {} : { bm25: lastRecallRow.bm25 }),
                ageDays: lastRecallRow.age_days ?? 0,
                ...(lastRecallRow.half_life_days === null ? {} : { halfLifeDays: lastRecallRow.half_life_days }),
              },
              injected: lastRecallRow.injected !== 0,
              rank: lastRecallRow.rank ?? 0,
              notes:
                lastRecallRow.notes === null || lastRecallRow.notes.length === 0
                  ? []
                  : lastRecallRow.notes.split(','),
            },
          }),
    })
  }

  function timelineImpl(query: MemoryQuery, page: PageRequest): Result<Page<TimelineBucket>> {
    /*
     * 时间线 = 按天分桶的列表；分页单位是**桶**而不是条目。
     *
     * 翻页要用**底层列表的游标**，不能自己发明一个 `timeline|<日期>` 的游标：
     * `listImpl` 的 keyset 是 `(毫秒时间戳, id)`，把一个 `'2026-11-07'` 这样的
     * 日期串喂回去，`Number('2026-11-07')` 是 NaN —— 第二页要么空、要么重复第一页，
     * 而这正是"往下滚一屏就没了"的来源。
     */
    const sort = query.sort ?? 'occurred_desc'
    const limit = pageSize(page)
    /*
     * 多取一些条目：一个桶（一天）可能有很多条，按"条"取 limit×20 再切"桶"，
     * 切完不足 limit 个桶时还得继续往下取 —— 否则一天有 100 条时第二页是空的。
     */
    const collected = new Map<string, (MemorySummary & { origin: 'real' | 'simulated' })[]>()
    /*
     * 每条可见记忆的**原始排序列**（`mem_uid` → 值）。
     * `MemorySummary` 只暴露展示字段（`occurredAt` 是 ISO 字符串，召回信息干脆没有），
     * 而时间线翻页的游标必须装 `buildSort` keyset 认得的**原始类型**，
     * 所以在这里顺手留一份，避免下一页把 ISO 串喂给毫秒时间戳那一列。
     */
    const sortColumns = new Map<string, { occurred: number; importance: number; updated: number; recalled: number; recallCount: number }>()
    const db = options.getDb()
    let cursor = page.cursor
    let hiddenPrivateCount: number | undefined
    // 本页之后是否还有更多条目：只有底层列表**确实**返回了 nextCursor 才算。
    let hasMoreItems = false
    // 最多翻几屏，防止"每天几百条"时把整个库读一遍。
    for (let round = 0; round < 20; round += 1) {
      const listResult = listImpl(
        { ...query, sort },
        { limit: Math.min(MAX_PAGE_SIZE, limit * 20), ...(cursor === undefined ? {} : { cursor }) },
      )
      if (!listResult.ok) return listResult
      /*
       * 隐私口径跟着走：`hiddenPrivateCount` 只在 `listImpl` 里算得出来
       * （它依赖 `buildFilter` 的受众裁剪），时间线页必须原样透传，
       * 否则"看不见"和"没记住"在时间线视图里又混在一起了。
       */
      hiddenPrivateCount ??= listResult.value.hiddenPrivateCount
      for (const item of listResult.value.items) {
        const dayKey = item.occurredAt.slice(0, 10)
        const memUid = String(item.memoryId)
        const raw = db
          .prepare(
            `select source_kind, occurred_at, recorded_at, importance, updated_at, recall_count, last_recalled_at
               from memory where mem_uid = ?`,
          )
          .get(memUid) as
          | {
              source_kind: string
              occurred_at: number | null
              recorded_at: number
              importance: number
              updated_at: number
              recall_count: number
              last_recalled_at: number | null
            }
          | undefined
        if (raw !== undefined) {
          sortColumns.set(memUid, {
            occurred: raw.occurred_at ?? raw.recorded_at,
            importance: raw.importance,
            updated: raw.updated_at,
            recalled: raw.last_recalled_at ?? NULL_RECALLED_AT,
            recallCount: raw.recall_count,
          })
        }
        const entry = { ...item, origin: originOf(raw?.source_kind ?? 'import') }
        const existing = collected.get(dayKey)
        if (existing === undefined) collected.set(dayKey, [entry])
        else existing.push(entry)
      }
      cursor = listResult.value.nextCursor
      /*
       * `hasMoreItems` = 底层列表后面**还有没读的条目**。注意不能只看 `cursor === undefined`：
       * 这里每次请求的 limit 是 `limit × 20`，一轮就把整库读完了（`cursor` 为 undefined），
       * 但读到的条目可能横跨很多天 —— 于是"桶"还有剩余，必须给出 nextCursor，
       * 否则时间线只有第一页（这正是"往下滚一屏就没了"）。
       */
      hasMoreItems = cursor !== undefined
      if (cursor === undefined) {
        // 一次读完：后面还有没有桶，由下面 `all.length > limit` 判断。
        break
      }
      /*
       * 已经攒够 limit+1 个桶就不必再取：下一页游标只需要知道"还有更多"。
       * 必须用 `>`，不能用 `>=`：正好 limit 个桶时若提前收手，`hasMore` 会算出
       * "没有了"，于是**只交出第一页**（后面几天的记忆永远看不到）。
       */
      if (collected.size > limit) break
    }
    const all = [...collected.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
      .map(([dayKey, items]) => ({ dayKey, items }))
    const slice = all.slice(0, limit)
    /*
     * 下一页游标。
     *
     * 情况一：切片之后还有桶 → 用**切片最后一桶的最后一条**当边界，按当前排序族重新编码；
     * 情况二：桶都发完了但底层还有没读的条目 → 原样转发底层列表的游标。
     *
     * 不能只转发底层游标：一轮就读完整个库时底层没有游标，而桶可能还有很多，
     * 那时"转发"等于把第二页直接吞掉（时间线看起来只有一屏）。
     */
    const nextCursor =
      all.length > limit
        ? cursorForLastBucket(db, sort, slice, sortColumns)
        : hasMoreItems && cursor !== undefined
          ? cursor
          : undefined
    return ok({
      items: slice,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      // 只在 >0 时出现，和 `MemoryPage` 的约定一致。
      ...(hiddenPrivateCount === undefined ? {} : { hiddenPrivateCount }),
    })
  }

  /**
   * 用「已发出的最后一个桶的最后一条」拼出下一页游标。
   *
   * 键的布局必须与 `buildSort` 的 keyset 完全一致（排序族决定键序与个数），
   * 否则下一页会被 `listImpl` 当成"游标与排序不匹配"而拒绝。
   */
  function cursorForLastBucket(
    db: import('node:sqlite').DatabaseSync,
    sort: NonNullable<MemoryQuery['sort']>,
    slice: readonly { readonly items: readonly { readonly memoryId: string }[] }[],
    columns: ReadonlyMap<string, { occurred: number; importance: number; updated: number; recalled: number; recallCount: number }>,
  ): string | undefined {
    const boundary = slice.at(-1)?.items.at(-1)
    if (boundary === undefined) return undefined
    const memUid = String(boundary.memoryId)
    const keys = columns.get(memUid)
    if (keys === undefined) return undefined
    /*
     * `id` 决胜键：`listImpl` 的 ORDER BY 用 `id`，而 `id` 就是 `rowid`
     * （迁移后的 schema 里 `id integer primary key autoincrement` 是 rowid 的别名），
     * 所以按 `rowid` 取即可，不需要额外的投影列。
     */
    const row = db.prepare('select id as id from memory where mem_uid = ?').get(memUid) as { id: number } | undefined
    if (row === undefined) return undefined
    const id = String(row.id)
    switch (sort) {
      case 'importance_desc':
        return encodeCursor(sort, [String(keys.importance), String(keys.updated), id])
      case 'updated_desc':
        return encodeCursor(sort, [String(keys.updated), id])
      case 'recalled_desc':
        return encodeCursor(sort, [String(keys.recallCount), String(keys.recalled), id])
      default:
        return encodeCursor(sort, [String(keys.occurred), id])
    }
  }

  function graphImpl(
    query: MemoryQuery,
    graphOptions: { readonly rootUid?: string; readonly depth?: 1 | 2; readonly nodeLimit?: number },
  ): Result<{ nodes: readonly GraphNode[]; edges: readonly GraphEdge[] }> {
    const db = options.getDb()
    const depth = graphOptions.depth ?? 1
    const nodeLimit = Math.min(graphOptions.nodeLimit ?? 120, MAX_GRAPH_NODES)
    if (depth < 1 || depth > 2) return fail('INVALID_ARGUMENT', 'depth must be 1 or 2')

    const { resolved, isAdmin } = readAudience()
    const filter = buildFilter({ ...query, kinds: undefined }, resolved, { isAdmin }, { defaultPersonaId: defaultPersonaId() })

    // 种子：显式 rootUid 优先，否则取筛选结果的前 30 条记忆
    let seedUids: string[]
    if (graphOptions.rootUid !== undefined) {
      seedUids = [graphOptions.rootUid]
    } else {
      const rows = db
        .prepare(`select mem_uid from memory where ${filter.where} order by importance desc limit 30`)
        .all(...filter.args) as { mem_uid: string }[]
      seedUids = rows.map((r) => r.mem_uid)
    }
    if (seedUids.length === 0) return ok({ nodes: [], edges: [] })

    const nodes = new Map<string, GraphNode>()
    const edges: GraphEdge[] = []
    const edgeKeys = new Set<string>()

    const readVisibleMemory = (uid: string) => db
      .prepare(`select content, scope from memory where mem_uid = ? and ${filter.where}`)
      .get(uid, ...filter.args) as { content: string; scope: MemoryScope } | undefined

    const addMemoryNode = (uid: string): boolean => {
      if (nodes.has(`memory:${uid}`)) return true
      if (nodes.size >= nodeLimit) return false
      const row = readVisibleMemory(uid)
      if (row === undefined) return false
      nodes.set(`memory:${uid}`, {
        id: uid,
        kind: 'memory',
        label: row.content.length > 24 ? `${row.content.slice(0, 22)}…` : row.content,
        visibility: row.scope,
      })
      return true
    }

    let frontier = seedUids.filter(addMemoryNode)
    for (let hop = 0; hop < depth; hop += 1) {
      const next: string[] = []
      for (const uid of frontier) {
        if (nodes.size >= nodeLimit) break
        const links = db
          .prepare(
            `select src_type, src_id, dst_type, dst_id, relation, scope, source, confidence, valid_from, valid_to
             from memory_link
             where ((src_type='memory' and src_id=?) or (dst_type='memory' and dst_id=?))
               and scope in (${filter.scopes.map(() => '?').join(',') || "''"})
             limit 50`,
          )
          .all(uid, uid, ...filter.scopes) as unknown as GraphLinkRow[]

        for (const link of links) {
          if (edges.length >= nodeLimit * 3) break
          const fromAnchor = link.src_type === 'memory' && link.src_id === uid
          const counterpart = fromAnchor ? link.dst_id : link.src_id
          const counterpartType = fromAnchor ? link.dst_type : link.src_type
          const nodeId = counterpartType === 'memory' ? counterpart : `${counterpartType}:${counterpart}`
          const anchor = nodes.get(`memory:${uid}`)
          if (link.scope !== 'world-public' && link.scope !== 'bot-autobiography' && anchor?.visibility !== link.scope) {
            if (counterpartType !== 'memory' || readVisibleMemory(counterpart)?.scope !== link.scope) continue
          }
          if (counterpartType === 'memory') {
            const alreadyVisited = nodes.has(`memory:${counterpart}`)
            if (!addMemoryNode(counterpart)) continue
            if (!alreadyVisited) next.push(counterpart)
          } else if (!nodes.has(nodeId)) {
            if (nodes.size >= nodeLimit) break
            nodes.set(nodeId, {
              id: counterpart,
              kind: mapNodeKind(counterpartType),
              label: counterpart,
              visibility: link.scope,
            })
          }
          const edgeKey = `${uid}|${nodeId}|${link.relation}`
          if (edgeKeys.has(edgeKey)) continue
          edgeKeys.add(edgeKey)
          edges.push(graphEdgeFromRow(link, uid, nodeId))
        }
      }
      frontier = next
    }

    const visibleDegree = new Map<string, number>()
    for (const edge of edges) {
      visibleDegree.set(edge.from, (visibleDegree.get(edge.from) ?? 0) + 1)
      visibleDegree.set(edge.to, (visibleDegree.get(edge.to) ?? 0) + 1)
    }
    return ok({ nodes: [...nodes].map(([key, node]) => ({ ...node, degree: visibleDegree.get(key.startsWith('memory:') ? node.id : key) ?? 0 })), edges })
  }

  function graphOverviewImpl(
    query: MemoryQuery,
    page: PageRequest,
    range?: 'visible',
  ): Result<{ nodes: readonly GraphNode[]; edges: readonly GraphEdge[]; nextCursor?: string }> {
    const ids = options.identityIds?.() ?? { personaId: options.personaId ?? '', worldId: options.worldId ?? '' }
    if (ids.personaId.length === 0 || ids.personaId === '*' || ids.worldId.length === 0) {
      return fail('UNAVAILABLE', '当前人设与世界未就绪')
    }
    const viewer = options.panelViewer?.()
    const scoped = range === 'visible' || viewer !== undefined
    const { resolved, isAdmin } = panelAudienceOf(ids, viewer)
    const filter = buildFilter({
      ...query,
      personaId: ids.personaId,
      worldId: ids.worldId,
      includeArchived: query.includeArchived ?? true,
      includeDeleted: false,
      status: query.status ?? OVERVIEW_STATUSES,
    }, resolved, { isAdmin }, { includeAllOwners: !scoped })
    // 即使筛选无结果导致 SQL 条件简化，游标也绑定当前人设与世界。
    const cursorKey = createHash('sha256')
      .update(JSON.stringify([ids.personaId, ids.worldId, scoped, viewer?.kind, viewer?.id, filter.where, filter.args]))
      .digest('base64url')
    const order = 'graph-overview'
    const decoded = page.cursor === undefined ? [order, cursorKey, '0', '0'] : decodeCursor(page.cursor)
    const [cursorOrder, key, memoryBoundary, linkBoundary] = decoded ?? []
    const isBoundary = (value: string | undefined): value is string =>
      value !== undefined && (value === '-' || (/^\d+$/u.test(value) && Number.isSafeInteger(Number(value))))
    if (decoded?.length !== 4 || cursorOrder !== order || key !== cursorKey ||
      !isBoundary(memoryBoundary) || !isBoundary(linkBoundary)) {
      return fail('INVALID_ARGUMENT', '全量星图游标无效，或当前人设与筛选已变化')
    }
    if (filter.scopes.length === 0) return ok({ nodes: [], edges: [] })

    const db = options.getDb()
    const limit = Math.floor(pageSize(page))
    const memoryRows = memoryBoundary === '-' ? [] : db.prepare(
      `select id, mem_uid, substr(content, 1, 25) as label, substr(content, 1, 2000) as content_full, scope,
              kind, status, archived, confidence, importance, created_at, session_id, scope_owner_id
       from memory where ${filter.where} and id > ? order by id limit ?`,
    ).all(...filter.args, Number(memoryBoundary), limit + 1) as unknown as {
      id: number
      mem_uid: string
      label: string
      content_full: string
      scope: MemoryScope
      kind: string
      status: string
      archived: number
      confidence: number
      importance: number
      created_at: number
      session_id: string | null
      scope_owner_id: string | null
    }[]
    const memoryPage = memoryRows.slice(0, limit)

    /*
     * 「这条记忆来自哪个平台、哪个目标」（2026-11-18）。
     *
     * ## 为什么要单独查
     *
     * `memory` 只存 `session_id`（DSH 会话 ID），平台和目标在 `platform_session`：
     * `conversation` 是 `bilibili:dm:10002` 这种键。星图详情页要回答
     * 「她这句话是在哪儿听说的」，就得把这条链补上。
     *
     * ## 为什么不用 `platform_session.platform`
     *
     * 那一列长期被写死成 `qq`（建会话时传的是常量），B 站的会话也被记成 QQ。
     * 所以平台一律**从 `conversation` 前缀推断**，和发送路径同一个口径。
     *
     * ## 兜底
     *
     * 只有一部分记忆带 `session_id`（面板手写、世界事件来的都没有）。
     * 这一类退回 `scope_owner_id`：至少能说出"这是谁的记忆"。
     */
    const sessionIds = [...new Set(memoryPage.map((row) => row.session_id).filter((id): id is string => id !== null))]
    const conversationsBySession = new Map<string, string[]>()
    if (sessionIds.length > 0 && db.prepare("select 1 from sqlite_schema where type = 'table' and name = 'platform_session'").get()) {
      const placeholders = sessionIds.map(() => '?').join(',')
      const sessionRows = db
        .prepare(`select dsh_session_id, conversation from platform_session where dsh_session_id in (${placeholders})`)
        .all(...sessionIds) as unknown as { dsh_session_id: string; conversation: string }[]
      for (const row of sessionRows) {
        const conversations = conversationsBySession.get(row.dsh_session_id) ?? []
        conversations.push(row.conversation)
        conversationsBySession.set(row.dsh_session_id, conversations)
      }
    }

    const channelAliases: Readonly<Record<string, string>> = { snowluma: 'qq-snowluma', napcat: 'qq-napcat' }
    const knownChannels = new Set(['qq', 'qq-snowluma', 'qq-napcat', 'bilibili', 'wechat', 'zhihu', 'douyin', 'xiaoheihe', 'tieba'])
    const displayPlatform = (key: string): string => channelAliases[key] ?? key
    const conversationTarget: Readonly<Record<string, string>> = { group: '群', private: '私聊', dm: '私聊', live: '直播间' }
    const describeConversation = (conversation: string): { platform: string; target?: string } | undefined => {
      const [prefix = '', ...parts] = conversation.split(':')
      const platform = displayPlatform(prefix)
      if (!knownChannels.has(platform)) return undefined
      const kindIndex = parts.findIndex((part) => Object.hasOwn(conversationTarget, part))
      if (kindIndex < 0) return { platform }
      const target = parts.slice(kindIndex + 1).join(':').trim()
      return target.length === 0 ? { platform } : { platform, target: `${conversationTarget[parts[kindIndex]!]!} ${target}` }
    }

    /*
     * 没有 `session_id` 时退回「这个人有哪些平台账号」（2026-11-18）。
     *
     * 实测大部分原话记忆没带 `session_id`（写入时没传），于是平台永远是空的。
     * 但 `companion_person_link` 知道 `p-owner` 关联了 `qq:` 和 `bilibili:` ——
     * 那就诚实地说「可能来自 QQ / B 站」，而不是显示"未知"。
     */
    const ownerIds = [...new Set(memoryPage.map((row) => row.scope_owner_id).filter((id): id is string => id !== null))]
    const platformsByOwner = new Map<string, string[]>()
    if (ownerIds.length > 0) {
      const placeholders = ownerIds.map(() => '?').join(',')
      /*
       * 两种键都查：
       * ```text
       * person_id in (...)    → 正常情况（owner 就是 person_id）
       * platform_uid in (...) → 老数据里 owner 是裸平台 id（`10001`）
       *                         —— 迁移 006 之前写进去的，没带 `p-` 前缀
       * ```
       * 少了第二种，那批记忆的平台永远是空的。
       */
      const linkRows = db
        .prepare(
          `select person_id, platform_uid, platform from companion_person_link
           where person_id in (${placeholders}) or platform_uid in (${placeholders})
           order by platform`,
        )
        .all(...ownerIds, ...ownerIds) as unknown as {
          person_id: string
          platform_uid: string
          platform: string
        }[]
      for (const row of linkRows) {
        for (const key of [row.person_id, row.platform_uid]) {
          const list = platformsByOwner.get(key) ?? []
          const platform = displayPlatform(row.platform)
          if (platform !== 'unknown' && !list.includes(platform)) list.push(platform)
          platformsByOwner.set(key, list)
        }
      }
    }

    /**
     * 从 owner id 本身反推平台。
     *
     * 迁移 006 建的孤立身份用的是 `p-<platform>-<uid>`（`p-qq-snowluma-10001`），
     * 它们没有对应的 `companion_person_link` 记录 —— 于是查表查不到平台。
     * 但 id 里就写着平台，直接拆出来比显示"未知"准确。
     */
    const platformFromOwnerId = (ownerId: string): string | undefined => {
      const match = /^p-(qq-snowluma|qq-napcat|qq|bilibili|wechat|zhihu|douyin|xiaoheihe|tieba)-/u.exec(ownerId)
      return match?.[1]
    }

    /**
     * owner id → 给人看的名字（2026-11-22）。
     *
     * `p-owner` 这种内部 id 不能直接给用户看。有 `display_name` 就用它（「主人」），
     * 没有才退回 id —— 这是「目标」字段没有会话可依据时的兜底。
     */
    const nameByOwner = new Map<string, string>()
    if (ownerIds.length > 0) {
      const placeholders = ownerIds.map(() => '?').join(',')
      const rows = db
        .prepare(`select person_id, display_name from companion_person where person_id in (${placeholders})`)
        .all(...ownerIds) as unknown as { person_id: string; display_name: string | null }[]
      for (const row of rows) {
        if (typeof row.display_name === 'string' && row.display_name.length > 0) nameByOwner.set(row.person_id, row.display_name)
      }
    }

    const nodes: GraphNode[] = memoryPage.map((row) => {
      const conversations = row.session_id === null ? [] : conversationsBySession.get(row.session_id) ?? []
      const sources = conversations.map(describeConversation)
      const first = sources[0]
      const source = first !== undefined && sources.every((item) => item?.platform === first.platform && item.target === first.target)
        ? first
        : undefined
      const platformsFromSessions = sources.flatMap((item) => item === undefined ? [] : [item.platform])
      const ownerPlatforms = row.scope_owner_id === null ? undefined : platformsByOwner.get(row.scope_owner_id)
      const inferredPlatforms = platformsFromSessions.length > 0 ? platformsFromSessions : ownerPlatforms ?? []
      const platform = source?.platform ?? (
        inferredPlatforms.length === 0
          ? row.scope_owner_id === null ? undefined : platformFromOwnerId(row.scope_owner_id)
          : [...new Set(inferredPlatforms)].sort().join(' / ')
      )
      /*
       * 三个字段各管一件事，不要混（2026-11-22）：
       * ```text
       * platform    来自哪个平台   → 'bilibili / qq'（并列表可能）
       * target      跟谁的对话     → '私聊 10001'；追不到会话就缺省
       * ownerLabel  记忆归谁       → '主人'；挂在某人名下就有值
       * ```
       * 用户的要求是"每一条记忆都能看来自哪个平台、哪个目标"——
       * `target` 缺省说明**无法确定具体对话**，此时 `ownerLabel` 仍然回答"属于谁"，
       * 两者一起才是完整答案，不能用一个顶替另一个。
       */
      const target = source?.target
      const ownerLabel = row.scope_owner_id === null
        ? undefined
        : nameByOwner.get(row.scope_owner_id) ?? row.scope_owner_id
      return {
        id: row.mem_uid,
        kind: 'memory',
        label: row.label.length > 24 ? `${row.label.slice(0, 22)}…` : row.label,
        ...(typeof row.content_full === 'string' && row.content_full.length > 0 ? { contentFull: row.content_full } : {}),
        visibility: row.scope,
        memoryKind: row.kind,
        ...(row.archived || row.status === 'archived' ? { archived: true } : {}),
        ...(!scoped && row.scope_owner_id && ['contact_private','platform_interaction','group_public'].includes(row.scope)
          ? {detailViewer:{kind:row.scope==='group_public'?'group' as const:'contact' as const,id:row.scope_owner_id}}:{}),
        status: row.status,
        confidence: row.confidence,
        importance: row.importance,
        createdAt: new Date(row.created_at).toISOString(),
        ...(platform === undefined ? {} : { platform, sourcePrecision: source === undefined ? 'inferred' as const : 'verified' as const }),
        ...(target === undefined ? {} : { target }),
        ...(ownerLabel === undefined ? {} : { ownerLabel }),
      }
    })

    /**
     * 派生边：让星图从「放射状」变成「星座」（2026-11-22）。
     *
     * ## 为什么需要
     *
     * `memory_link` 表实机是 **0 条**，所以星图上除了"中心到每颗星"的放射线，
     * 星与星之间没有任何联系 —— 看起来就是一盘散沙，不是星座。
     *
     * 但记忆之间**天然存在**可证明的时序关系：
     * ```text
     * 同一次对话里的前后两句        ← session_id 相同
     * 同一个人一天内的几句话        ← owner + 日期相同
     * ```
     * 这不是"猜测的语义相似度"，是数据库里就写着的事实。
     *
     * ## 为什么只连相邻
     *
     * 一个会话里有 20 句，全连是 190 条边 —— 星图会糊成一团。
     * **按时间排序后只连相邻的前后两条**，形成星链/星座，形状清晰且不爆炸。
     *
     * ## 为什么不写进 memory_link
     *
     * 写入即"事实边"，会影响受众隔离与删除回收（见 m69 交接的维护边界）。
     * 派生边只是**展示层**的读时计算：规则改了立刻生效，不用迁移数据。
     * 用 `sourceKind: 'derived'` 标记，面板可据此区分"真关系"与"时序相邻"。
     */
    const deriveEdges = (rows: readonly typeof memoryPage[number][]): GraphEdge[] => {
      const out: GraphEdge[] = []
      const byKey = new Map<string, { id: string; at: number; scope: MemoryScope }[]>()

      const push = (key: string, row: (typeof memoryPage)[number]): void => {
        const bucket = byKey.get(key) ?? []
        bucket.push({ id: row.mem_uid, at: row.created_at, scope: row.scope })
        byKey.set(key, bucket)
      }

      for (const row of rows) {
        /* ① 同一次对话 */
        if (row.session_id !== null && row.session_id.length > 0) push(`s:${row.session_id}`, row)
        /* ② 同一个人 + 同一天（按陪伴世界时区不是重点，这里只用 UTC 日界做粗分） */
        if (row.scope_owner_id !== null) {
          const day = new Date(row.created_at).toISOString().slice(0, 10)
          push(`d:${row.scope_owner_id}:${day}`, row)
        }
      }

      /**
       * 两条记忆的边取更严格的那个可见范围 —— 私密的不能被公开边带出去。
       */
      const stricterScope = (a: MemoryScope, b: MemoryScope): MemoryScope =>
        a === 'contact_private' || b === 'contact_private' ? 'contact_private' : a

      /*
       * 「同一天」不等于「连着聊」。
       *
       * NAS 实测：42 条记忆全落在 2026-11-09，按"同一天"连相邻会串成一整条长链,
       * 星图看起来像一根蛇，不是星座。真正有意义的相邻是**时间上挨着说的那几句**。
       *
       * 所以同一天内部再加一个间隔阈值：只连间隔 ≤ 30 分钟的相邻两条。
       * 30 分钟的依据是"一轮对话很少中断半小时后还接着同一话题"——
       * 更长的间隔靠 `same-session` 去连（那是真会话边界，不受时间限制）。
       */
      const SAME_DAY_GAP_MS = 30 * 60_000

      for (const [key, bucket] of byKey) {
        if (bucket.length < 2) continue
        const sorted = [...bucket].sort((x, y) => x.at - y.at || x.id.localeCompare(y.id))
        const isSession = key.startsWith('s:')
        const relation = isSession ? 'same-session' : 'same-day'
        for (let i = 1; i < sorted.length; i += 1) {
          const prev = sorted[i - 1]!
          const cur = sorted[i]!
          /* 同一天只在时间挨着时连；同会话不受限（那是真的一段对话） */
          if (!isSession && cur.at - prev.at > SAME_DAY_GAP_MS) continue
          out.push({
            from: prev.id,
            to: cur.id,
            relation,
            scope: stricterScope(prev.scope, cur.scope),
            sourceKind: 'derived',
            /* 同会话比同一天更可信：前者是"同一场对话"，后者只是"同一天里挨着说" */
            confidence: isSession ? 0.9 : 0.5,
          })
        }
      }
      return out
    }

    // 边单独按 id 翻页，跨页节点间的边只返回一次。所有记忆端点必须在同一授权集合内。
    const edgeLimit = limit * 3
    const linkRows = linkBoundary === '-' ? [] : db.prepare(
      `with visible as (select mem_uid, scope from memory where ${filter.where})
       select link.id, link.src_type, link.src_id, link.dst_type, link.dst_id,
              link.relation, link.scope, link.source, link.confidence, link.valid_from, link.valid_to
       from memory_link link
       left join visible src on link.src_type = 'memory' and src.mem_uid = link.src_id
       left join visible dst on link.dst_type = 'memory' and dst.mem_uid = link.dst_id
       where link.id > ? and link.scope in (${filter.scopes.map(() => '?').join(',')})
         and (src.mem_uid is not null or dst.mem_uid is not null)
         and (link.src_type <> 'memory' or src.mem_uid is not null)
         and (link.dst_type <> 'memory' or dst.mem_uid is not null)
         and (link.scope in ('world-public', 'bot-autobiography') or link.scope = src.scope or link.scope = dst.scope)
       order by link.id limit ?`,
    ).all(...filter.args, Number(linkBoundary), ...filter.scopes, edgeLimit + 1) as unknown as (GraphLinkRow & { id: number })[]
    const linkPage = linkRows.slice(0, edgeLimit)
    const entities = new Map<string, GraphNode>()
    const endpoint = (type: string, id: string, scope: MemoryScope): string => {
      if (type === 'memory') return id
      const key = `${type}:${id}`
      if (!entities.has(key)) entities.set(key, { id: key, kind: mapNodeKind(type), label: id, visibility: scope })
      return key
    }
    const linkEdges = linkPage.map((link) => graphEdgeFromRow(
      link,
      endpoint(link.src_type, link.src_id, link.scope),
      endpoint(link.dst_type, link.dst_id, link.scope),
    ))
    const nextMemory = memoryRows.length > limit ? memoryPage.at(-1)!.id : '-'
    const nextLink = linkRows.length > edgeLimit ? linkPage.at(-1)!.id : '-'
    /*
     * 真关系边在前，派生边在后 —— 面板按 `sourceKind` 区分样式，
     * 顺序保证"事实"先画，派生边不覆盖它。
     */
    const edges: GraphEdge[] = [...linkEdges, ...deriveEdges(memoryPage)]
    return ok({
      nodes: [...nodes, ...entities.values()],
      edges,
      ...(nextMemory === '-' && nextLink === '-' ? {} : { nextCursor: encodeCursor(order, [cursorKey, nextMemory, nextLink]) }),
    })
  }

  function statsImpl(range?: { readonly from?: IsoTime; readonly to?: IsoTime }): Result<MemoryStats> {
    const db = options.getDb()
    const { resolved, isAdmin } = readAudience()
    const filter = buildFilter(
      {
        ...(range?.from === undefined ? {} : { dateFrom: range.from }),
        ...(range?.to === undefined ? {} : { dateTo: range.to }),
      },
      resolved,
      { isAdmin },
      // 统计视图：管理员**不按状态收窄**，否则 `candidate` 永远不出现在 byStatus，
      // 用户会以为"没写进去"（2026-11-06 事故：库里 3 条 candidate、面板全空）。
      { allStatuses: isAdmin, defaultPersonaId: defaultPersonaId() },
    )
    options.debugSql?.({ op: 'stats', where: filter.where, args: filter.args })
    // `pinned` / `recallTotal` 的“未删除可见行”口径必须独立于统计视图的 allStatuses
    // （后者为了显示 candidate 故意不按状态收窄，会把墓碑也算进来）。
    const visibleFilter = buildFilter(
      {
        ...(range?.from === undefined ? {} : { dateFrom: range.from }),
        ...(range?.to === undefined ? {} : { dateTo: range.to }),
        status: OVERVIEW_STATUSES,
        includeDeleted: false,
      },
      resolved,
      { isAdmin },
      { defaultPersonaId: defaultPersonaId() },
    )
    const pinnedRow = db
      .prepare(`select count(*) as c from memory where ${visibleFilter.where} and pinned = 1`)
      .get(...visibleFilter.args) as { c: number | bigint } | undefined
    const recallRow = db
      .prepare(`select coalesce(sum(recall_count), 0) as total from memory where ${visibleFilter.where}`)
      .get(...visibleFilter.args) as { total: number | bigint } | undefined
    /*
     * 健康指标一次扫表取全（口径同 `pinned` / `recallTotal`：可见 + 未删除，
     * `OVERVIEW_STATUSES` 含 `active`/`candidate`/`disputed`，只排除 `deleted`）。
     * 拆成多条 SQL 会重复解析同一次全表扫描，且各条之间没有一致性保证。
     */
    const nowMs = now()
    const since24h = nowMs - DAY_MS
    const since7d = nowMs - 7 * DAY_MS
    const healthRow = db
      .prepare(
        `select
           coalesce(sum(case when created_at >= ? then 1 else 0 end), 0) as recent24hCreated,
           coalesce(sum(case when created_at >= ? then 1 else 0 end), 0) as recent7dCreated,
           coalesce(sum(case when last_recalled_at >= ? then 1 else 0 end), 0) as recent24hRecalled,
           coalesce(sum(case when recall_count > 0 then 1 else 0 end), 0) as recalledDistinct,
           max(created_at) as lastCreatedAt,
           max(last_recalled_at) as lastRecalledAt
         from memory where ${visibleFilter.where}`,
      )
      .get(since24h, since7d, since24h, ...visibleFilter.args) as
      | {
          readonly recent24hCreated: number | bigint
          readonly recent7dCreated: number | bigint
          readonly recent24hRecalled: number | bigint
          readonly recalledDistinct: number | bigint
          readonly lastCreatedAt: number | bigint | null
          readonly lastRecalledAt: number | bigint | null
        }
      | undefined
    const lastCreatedAt = healthRow?.lastCreatedAt
    const lastRecalledAt = healthRow?.lastRecalledAt
    const group = (column: string): Record<string, number> => {
      const rows = db
        .prepare(`select ${column} as k, count(*) as c from memory where ${filter.where} group by ${column}`)
        .all(...filter.args) as { k: string; c: number | bigint }[]
      const out: Record<string, number> = {}
      for (const row of rows) out[row.k] = Number(row.c)
      return out
    }
    const quarantined = (
      db.prepare(`select count(*) as c from memory_candidate where status = 'quarantined'`).get() as
        | { c: number | bigint }
        | undefined
    )?.c
    return ok({
      byScope: group('scope'),
      byKind: group('kind'),
      byStatus: group('status'),
      pinned: Number(pinnedRow?.c ?? 0),
      recallTotal: Number(recallRow?.total ?? 0),
      recent24hCreated: Number(healthRow?.recent24hCreated ?? 0),
      recent7dCreated: Number(healthRow?.recent7dCreated ?? 0),
      recent24hRecalled: Number(healthRow?.recent24hRecalled ?? 0),
      recalledDistinct: Number(healthRow?.recalledDistinct ?? 0),
      ...(lastCreatedAt === null || lastCreatedAt === undefined || !Number.isFinite(Number(lastCreatedAt))
        ? {}
        : { lastCreatedAt: msToIso(Number(lastCreatedAt)) }),
      ...(lastRecalledAt === null || lastRecalledAt === undefined || !Number.isFinite(Number(lastRecalledAt))
        ? {}
        : { lastRecalledAt: msToIso(Number(lastRecalledAt)) }),
      anomalies: {
        disputed: Number(group('status')['disputed'] ?? 0),
        quarantined: Number(quarantined ?? 0),
        // 降级数由 Provider 健康探测得出；本服务只看本地 SQLite，恒为 0 并在 diagnostics 里说明
        degraded: 0,
      },
    })
  }

  async function mutateImpl(mutation: MemoryMutation, audience: AudienceContext): Promise<Result<MutationResult>> {
    const { resolved, isAdmin } = audienceOf(audience)
    const db = options.getDb()
    const expects = (uid: string, _revision: number): Result<MutationResult> | undefined => {
      const row = db.prepare('select scope, scope_owner_id, status from memory where mem_uid = ?').get(uid) as
        | { scope: string; scope_owner_id: string | null; status: string }
        | undefined
      if (row === undefined) return fail('NOT_FOUND', 'memory not found', { resource: uid })
      if (!isAdmin) {
        // 非管理员只能改自己作用域内的记忆
        const allowed =
          row.scope === 'world-public' ||
          row.scope === 'bot-autobiography' ||
          (row.scope === 'contact_private' && row.scope_owner_id === resolved.contactId) ||
          (row.scope === 'group_public' && row.scope_owner_id === resolved.groupId)
        if (!allowed) return fail('FORBIDDEN_SCOPE', 'memory is outside caller scope', { resource: uid })
      }
      return undefined
    }

    switch (mutation.action) {
      case 'correct': {
        const guard = expects(String(mutation.memoryId), mutation.expectedRevision)
        if (guard !== undefined) return guard
        const effectiveFromMs = mutation.effectiveFrom === undefined ? undefined : isoToMs(mutation.effectiveFrom)
        const result = correctMemory(db, {
          memUid: String(mutation.memoryId),
          expectedRevision: mutation.expectedRevision,
          content: mutation.content,
          reason: mutation.reason,
          actor: 'panel_user',
          now: now(),
          ...(effectiveFromMs === undefined ? {} : { effectiveFrom: effectiveFromMs }),
          ...(options.cache === undefined ? {} : { cache: options.cache }),
        })
        if (!result.ok) return result
        return ok({
          affected: [mutation.memoryId],
          revision: result.value.revision,
          uncertain: false,
        })
      }
      case 'delete': {
        const guard = expects(String(mutation.memoryId), mutation.expectedRevision)
        if (guard !== undefined) return guard
        const result = deleteMemory(db, {
          memUid: String(mutation.memoryId),
          expectedRevision: mutation.expectedRevision,
          reason: mutation.reason,
          actor: 'panel_user',
          now: now(),
          vectorConfigured: db.prepare('select 1 as x from memory_embedding limit 1').get() !== undefined,
          ...(options.cache === undefined ? {} : { cache: options.cache }),
        })
        if (!result.ok) return result
        return ok({ affected: [mutation.memoryId], revision: 0, uncertain: false })
      }
      case 'export': {
        // 导出走 `MemoryProvider.exportMemories`；这里只回"会导出哪些"，不假装能返回内容。
        const preview = listImpl(mutation.query, { limit: MAX_PAGE_SIZE })
        if (!preview.ok) return preview
        return ok({
          affected: preview.value.items.map((item) => item.memoryId),
          revision: 0,
          uncertain: false,
        })
      }
      case 'merge': {
        /*
         * 先验参数再动库。
         *
         * `mutation.memoryIds` 来自面板请求体，可能是 `undefined` / 非数组 / 空数组。
         * 直接 `.map()` 会抛 TypeError，被外层当成 500 BACKEND_ERROR —— 那是**调用方**写错了，
         * 该回 400 INVALID_ARGUMENT，否则面板会把一次请求格式错误显示成"记忆库出错"。
         */
        if (!Array.isArray(mutation.memoryIds)) {
          return fail('INVALID_ARGUMENT', 'merge requires memoryIds array')
        }
        const ids = mutation.memoryIds.map(String).filter((id) => id.length > 0)
        if (ids.length < 2) return fail('INVALID_ARGUMENT', 'merge needs at least two memories')
        const targetUid = ids[0]
        if (targetUid === undefined) return fail('INVALID_ARGUMENT', 'merge target is missing')
        /*
         * 每个参与合并的记忆都要过作用域校验 —— 只查第一个等于允许把别人的私密记忆
         * 挂到自己的记忆下面（`superseded_by` 会指过去），等于一次越权改写。
         */
        for (const uid of ids) {
          const guard = expects(uid, mutation.expectedRevision)
          if (guard !== undefined) return guard
        }
        db.exec('begin')
        try {
          const sources = ids.slice(1)
          for (const source of sources) {
            db.prepare(
              `update memory set status = 'merged', revision = revision + 1, updated_at = ?,
                 superseded_by = (select id from memory where mem_uid = ?)
               where mem_uid = ? and deleted_at is null`,
            ).run(now(), targetUid, source)
          }
          db.exec('commit')
        } catch (error) {
          try {
            db.exec('rollback')
          } catch {
            // 忽略二次回滚失败。
          }
          return fail('BACKEND_ERROR', error instanceof Error ? error.message : String(error), { retryable: true })
        }
        if (options.cache !== undefined) {
          const first = db.prepare('select persona_id, scope, scope_owner_id, mem_uid from memory where mem_uid = ?').get(targetUid) as
            | { persona_id: string; scope: string; scope_owner_id: string | null; mem_uid: string }
            | undefined
          if (first !== undefined) {
            options.cache.invalidate(
              cacheNamesForRow({
                persona_id: first.persona_id,
                scope: first.scope,
                scope_owner_id: first.scope_owner_id,
                mem_uid: first.mem_uid,
              } as never),
            )
          }
        }
        return ok({ affected: mutation.memoryIds, revision: 0, uncertain: false })
      }
      default: {
        // approve / pin / unpin / forget / unforget / archive / restore / split
        const target = mapStatusForAction(mutation)
        if (target === undefined) {
          return fail('UNSUPPORTED_CAPABILITY', `action ${mutation.action} is not supported yet`, {
            detail: { action: mutation.action },
          })
        }
        const guard = expects(String(mutation.memoryId), mutation.expectedRevision)
        if (guard !== undefined) return guard
        const result = changeMemoryStatus(db, {
          memUid: String(mutation.memoryId),
          expectedRevision: mutation.expectedRevision,
          to: target,
          actor: 'panel_user',
          now: now(),
          ...(options.cache === undefined ? {} : { cache: options.cache }),
        })
        if (!result.ok) return result
        return ok({
          affected: [mutation.memoryId],
          revision: result.value.revision,
          uncertain: false,
        })
      }
    }
  }

  function diagnosticsImpl(query?: MemoryQuery): Result<MemoryDiagnostics> {
    const db = options.getDb()
    const { resolved, isAdmin } = readAudience()

    const quarantined = db
      .prepare(
        `select idem_key, reject_code, created_at from memory_candidate
         where status = 'quarantined' order by created_at desc limit 50`,
      )
      .all() as { idem_key: string; reject_code: string | null; created_at: number }[]

    const rejections = db
      .prepare(
        `select idem_key, reject_code, created_at from memory_candidate
         where status = 'rejected' order by decided_at desc limit 50`,
      )
      .all() as { idem_key: string; reject_code: string | null; created_at: number }[]

    let integrity = 'unknown'
    try {
      const check = db.prepare('select count(*) as c from memory_fts').get() as { c: number | bigint } | undefined
      integrity = check === undefined ? 'unknown' : 'readable'
    } catch {
      integrity = 'unreadable'
    }

    const base: MemoryDiagnostics = {
      providers: [
        {
          providerId: 'default-sqlite',
          authority: 'authoritative',
          // 本地 SQLite 无网络依赖；健康与否看能否读到索引
          health: integrity === 'readable' ? 'healthy' : 'degraded',
          ...(integrity === 'readable' ? {} : { reason: `fts index ${integrity}` }),
        },
      ],
      conflicts: [],
      quarantinedCandidates: quarantined.map((row) => ({
        candidateKey: row.idem_key,
        reason: row.reject_code ?? 'unknown',
        at: msToIso(row.created_at),
      })),
      recentRejections: rejections.map((row) => ({
        at: msToIso(row.created_at),
        code: row.reject_code ?? 'unknown',
        subject: row.idem_key,
      })),
      indexHealth: {
        fts: 'memory_fts (external content)',
        integrity,
        lastCheckAt: msToIso(now()),
      },
    }

    // 召回预览：只读、可回放（不写任何数据、不更新复习计数）
    if (query === undefined || query.text === undefined || query.text.length === 0) return ok(base)
    const ids = options.identityIds?.()
    const personaId = query.personaId ?? ids?.personaId ?? options.personaId
    const worldId = query.worldId ?? ids?.worldId ?? options.worldId
    const filter = buildFilter(query, resolved, { isAdmin }, { defaultPersonaId: personaId })
    const budget = {
      maxItems: PORTRAIT_BUDGET.maxItems + EVENT_BUDGET.maxItems,
      maxChars: PORTRAIT_BUDGET.maxChars + EVENT_BUDGET.maxChars,
    }
    const outcome = recallMemory(db, {
      scopes: filter.scopes,
      ...(personaId === undefined ? {} : { personaId }),
      ...(worldId === undefined ? {} : { worldId }),
      ...(resolved.contactId === undefined ? {} : { contactId: resolved.contactId }),
      ...(resolved.groupId === undefined ? {} : { groupId: resolved.groupId }),
      query: query.text,
      nowMs: now(),
      budget,
    })
    return ok({
      ...base,
      recallPreview: {
        query: query.text,
        visibleScopes: filter.scopes,
        budget,
        candidates: outcome.candidates.map((candidate) => ({
          ...candidate.explanation,
          memoryId: candidate.row.mem_uid as never,
          ...(candidate.dropped === undefined ? {} : { dropped: candidate.dropped }),
        })),
        injected: outcome.candidates
          .filter((candidate) => candidate.explanation.injected)
          .map((candidate) => ({
            memoryId: candidate.row.mem_uid as never,
            chars: candidate.injectedText?.length ?? 0,
          })),
        usedChars: outcome.usedChars,
        truncated: outcome.truncated,
      },
    })
  }

  function changesImpl(cursor: string): Result<MemoryChanges> {
    const db = options.getDb()
    const { resolved, isAdmin } = readAudience()
    const filter = buildFilter({}, resolved, { isAdmin }, { defaultPersonaId: defaultPersonaId() })
    const sinceSeq = Number.parseInt(cursor, 10)
    if (!Number.isFinite(sinceSeq) || sinceSeq < 0) {
      return fail('INVALID_ARGUMENT', 'invalid changes cursor', { detail: { cursor } })
    }
    const page = readChanges(db, { sinceSeq, scopes: filter.scopes, limit: MAX_PAGE_SIZE })
    if (page.resyncRequired) {
      // 契约要求：游标过期返回 INVALID_ARGUMENT，且**不得静默从头开始**
      return fail('INVALID_ARGUMENT', 'changes cursor is older than retention window; full reload required', {
        detail: { cursor, minRetainedSeq: page.minRetainedSeq },
      })
    }

    const upserts: MemorySummary[] = []
    const deletes: string[] = []
    const seen = new Set<string>()
    const personaId = defaultPersonaId()
    const visible = (scope: string, owner: string | null): boolean => {
      if (!resolved.scopes.some((allowed) => allowed === scope)) return false
      if (scope === 'world-public' || scope === 'bot-autobiography') return true
      if (scope === 'group_public') return resolved.groupId !== undefined && resolved.groupId === owner
      return resolved.contactId !== undefined && resolved.contactId === owner
    }
    for (const entry of page.entries) {
      if (!visible(entry.scope, entry.scopeOwnerId)) continue
      if (seen.has(entry.memUid)) continue
      seen.add(entry.memUid)
      const row = db
        .prepare(
          `select ${memoryColumns()},
                  (select count(*) from memory m2 where m2.conflict_group = memory.conflict_group
                     and m2.conflict_group is not null and m2.id <> memory.id) as conflict_count
           from memory where mem_uid = ?`,
        )
        .get(entry.memUid) as unknown as SummaryRow | undefined
      if (row === undefined || row.status === 'deleted' || row.deleted_at !== null) {
        // 已删：归入 deletes，绝不出现在 upserts（否则面板会留幽灵记忆）
        deletes.push(entry.memUid)
        continue
      }
      if (visible(row.scope, row.scope_owner_id) && (personaId === undefined || row.persona_id === personaId)) {
        upserts.push(toSummary(row, labels))
      }
    }

    return ok({
      cursor: String(page.nextSeq),
      upserts,
      deletes: deletes as never,
      hasMore: page.hasMore,
      minRetainedSeq: page.minRetainedSeq,
      resyncRequired: false,
    })
  }
}

/** 面板动作 → 目标状态。 */
function mapStatusForAction(mutation: MemoryMutation): import('./lifecycle.ts').MemoryStatus | undefined {
  switch (mutation.action) {
    case 'approve':
      return 'active'
    case 'forget':
      return 'forgotten'
    case 'unforget':
    case 'restore':
      return 'active'
    case 'archive':
      return 'archived'
    case 'pin':
    case 'unpin':
      // pin/unpin 只改置顶位与 salience，不改状态；本实现用 active 兜底并在文档说明
      return 'active'
    case 'split':
      return undefined
    default:
      return undefined
  }
}

/** 安全构造 MATCH 表达式（避免在非文本查询上误用）。 */
function toMatchExprSafe(text: string): string {
  // 与召回一致：只用区分度 gram，避免单字把候选打满
  const grams = text
    .match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2FA1F}]+|[A-Za-z0-9_]+/gu)
    ?.flatMap((run) => {
      const points = Array.from(run)
      const out: string[] = []
      if (points.length === 1 && /^[A-Za-z0-9_]$/u.test(points[0] ?? '')) return [run.toLowerCase()]
      for (let i = 0; i + 1 < points.length; i += 1) out.push(`${points[i] ?? ''}${points[i + 1] ?? ''}`)
      return out.length > 0 ? out : [run]
    })
  if (grams === undefined || grams.length === 0) return '""'
  return grams.map((gram) => `"${gram.replaceAll('"', '""')}"`).join(' OR ')
}

/** 图节点种类映射（`memory_link` 的多态类型 → 面板节点类型）。 */
function mapNodeKind(type: string): GraphNode['kind'] {
  switch (type) {
    case 'contact':
      return 'person'
    case 'world_entity':
      return 'world-entity'
    case 'place':
      return 'place'
    case 'promise':
      return 'commitment'
    case 'preference':
      return 'preference'
    case 'life_event':
      return 'event'
    case 'memory':
      return 'memory'
    default:
      return 'world-actor'
  }
}

/** 供测试与诊断：把原始行映射成摘要（避免测试自己再写一份）。 */
export function summaryOfRow(row: MemoryRow, conflictCount = 0): MemorySummary {
  return toSummary({ ...row, conflict_count: conflictCount }, {})
}

export { msToIsoOrUndefined }


/**
 * "本受众看不到的私聊记忆"的 where 条件（**纯函数**，便于单独断言）。
 *
 * 规则与 `buildFilter` 同源：
 * - 无 `contactId`（面板管理员）→ 不加上属主条件，等于把所有私聊都算作隐藏；
 * - 有 `contactId` → 只把**别人的**私聊算作隐藏（`scope_owner_id <> 本人`）。
 */
export function hiddenPrivateFilter(
  resolved: ResolvedAudience,
  statuses?: readonly string[],
): { readonly where: string; readonly args: readonly (string | number)[] } {
  const args: (string | number)[] = []
  let where = "scope = 'contact_private' and deleted_at is null and archived = 0"
  const owner = resolved.contactId
  if (owner !== undefined) {
    where += ' and (scope_owner_id is null or scope_owner_id <> ?)'
    args.push(owner)
  }
  const usable = (statuses ?? ['active', 'disputed', 'candidate']).filter((status) => status !== 'deleted')
  if (usable.length > 0) {
    where += ` and status in (${usable.map(() => '?').join(',')})`
    args.push(...usable)
  }
  return { where, args }
}
