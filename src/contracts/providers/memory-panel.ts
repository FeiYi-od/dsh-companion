/**
 * 公共契约 · MemoryQueryService（面板唯一取数通道，§10.12 §10.16）
 *
 * 作用域：管理面板（浏览器）通过鉴权后的宿主 API 访问本接口。面板的**记忆读/改面是八个方法**，
 * v1.2 另加一个 `egressReceipts()`（只读出站回执，服务于 §10.11 安全诊断页，不属于记忆读写）。
 * 除此以外不再增加——新增需求先改 `docs/memory-provider-and-ui.md` 的接口清单，再改本文件；
 * **v1.2 是契约冻结终点**（见 `docs/architecture.md` §6.0b）。
 *
 * 明确排除（冻结）：
 * - `recallPreview` 属于只读诊断，放在 `diagnostics()` 的返回里，**不是**独立方法；
 * - 浏览器**不得**拿到 SQL、表名、`idem_key`、未脱敏 `quote`、文件路径或密钥（§10.12、§12.3）；
 * - 面板传入的 `scope` 只能**收窄**不能放宽；服务端必须与 `AudienceContext` 求交。
 *
 * 失败语义：鉴权失败 `UNAUTHORIZED`；越权 `FORBIDDEN_SCOPE`；游标过期 `INVALID_ARGUMENT`
 * （要求重新拉第一页，不得静默从头开始）。三类视图（列表/时间线/图谱）必须共用同一个
 * `MemoryQuery`，保证同样筛选条件下三个视图看到同样的集合（§10.16）。
 *
 * 超时行为：`list/get/timeline/graph` 默认 1s；`mutate` 默认 5s（写真实影响召回，超时返回
 * `UNCERTAIN_RESULT` 并要求面板按同一操作键重试）；`diagnostics` 默认 2s；`changes` 默认 1s。
 */
import type {
  CallOptions,
  ContextBudget,
  IsoTime,
  MemoryId,
  Page,
  PageRequest,
  Result,
  Revision,
} from '../common.ts'
import type { AudienceContext, MemoryScope } from '../identity.ts'
import type { EvidenceRef, OutboundReceipt, OutboundReceiptFilter, TrustLevel } from '../events.ts'
import type { GraphEdge, GraphNode, RecallExplanation } from './memory.ts'

/** 面板列表排序（`recalled_desc` 为只增扩展：召回次数/最近召回优先，§12.1.1）。 */
export type MemorySort =
  | 'occurred_desc'
  | 'occurred_asc'
  | 'importance_desc'
  | 'updated_desc'
  | 'relevance'
  | 'recalled_desc'

/**
 * 统一筛选对象（三视图共享，§10.16）。
 *
 * 语义：缺省值必须是"最严格"（`includeDeleted` 默认 false、`includeArchived` 默认 false、
 * `status` 默认只看 `active`/`disputed`）。
 */
export interface MemoryQuery {
  readonly personaId?: string
  readonly worldId?: string
  /** 只能收窄；服务端与可见集合求交。 */
  readonly scopes?: readonly MemoryScope[]
  /** 归属者：contact_id / group_id。 */
  readonly ownerIds?: readonly string[]
  readonly subjectIds?: readonly string[]
  /** 九类记忆类型。 */
  readonly kinds?: readonly string[]
  /** 七态生命周期状态。 */
  readonly status?: readonly string[]
  readonly sourceKinds?: readonly string[]
  readonly trustLevels?: readonly TrustLevel[]
  readonly dateField?: 'occurred_at' | 'recorded_at' | 'last_recalled_at'
  readonly dateFrom?: IsoTime
  readonly dateTo?: IsoTime
  /** 文本检索（实现负责 FTS 查询构造与转义）。 */
  readonly text?: string
  readonly pinnedOnly?: boolean
  readonly includeArchived?: boolean
  readonly includeSuperseded?: boolean
  /** 仅管理员角色可为 true。 */
  readonly includeDeleted?: boolean
  readonly sort?: MemorySort
}

/** 列表摘要。 */
/** 列表摘要。作用域：面板列表/时间线/增量共用的轻量视图。失败语义：正文必须已截断，不得回传全文。超时行为：随 `list()`。 */
export interface MemorySummary {
  readonly memoryId: MemoryId
  readonly scope: MemoryScope
  readonly kind: string
  /** 已截断的正文。 */
  readonly content: string
  readonly occurredAt: IsoTime
  readonly importance: number
  readonly status: string
  readonly subjectLabel?: string
  readonly ownerLabel?: string
  readonly pinned: boolean
  readonly conflictCount: number
  readonly revision: Revision
  /** 被召回累计次数（未知时省略，不填 0）。 */
  readonly recallCount?: number
  /** 最近一次被召回的时间（从未召回时省略）。 */
  readonly lastRecalledAt?: IsoTime
  /** 最近一次更新时间（缺省时省略）。 */
  readonly updatedAt?: IsoTime
}

/** 详情（一次拿全，避免 N+1）。 */
/** 详情（一次拿全，避免 N+1）。作用域：证据抽屉与修改记录展示。失败语义：`quote` 必须已脱敏。超时行为：随 `get()`，默认 1s。 */
export interface MemoryDetail extends MemorySummary {
  readonly contentFull: string
  readonly evidence: readonly EvidenceRef[]
  readonly revisions: readonly {
    readonly revision: Revision
    readonly at: IsoTime
    readonly actor: string
    readonly change: string
  }[]
  readonly conflictsWith: readonly MemoryId[]
  readonly visibility: { readonly scope: MemoryScope; readonly ownerId?: string; readonly privacyLevel?: string }
  /** 最近一次召回的解释（与 `RecallHit.reason` 同一形状，v1.1 起不再是自由文本）。 */
  readonly lastRecall?: RecallExplanation & { readonly at: IsoTime }
  readonly lifeEventRef?: { readonly eventId: string; readonly occurredAt: IsoTime }
}

/** 时间线分桶（现实事件与模拟经历必须区分显示，§10.5）。 */
/** 时间线分桶。作用域：`timeline()` 返回，按天分组；`origin` 区分现实/模拟。失败语义：不混排现实与模拟。超时行为：随 `timeline()`。 */
export interface TimelineBucket {
  readonly dayKey: string
  readonly items: readonly (MemorySummary & { readonly origin: 'real' | 'simulated' })[]
}

/** 统计（总览页）。 */
/** 统计（总览页）。作用域：`stats()` 返回的计数与异常数。失败语义：未知项应省略而不是填 0。超时行为：随 `stats()`，默认 2s。 */
export interface MemoryStats {
  readonly byScope: Readonly<Record<string, number>>
  readonly byKind: Readonly<Record<string, number>>
  readonly byStatus: Readonly<Record<string, number>>
  /** 当前可见且未删除的行里 `pinned = 1` 的条数（未知时省略，不填 0）。 */
  readonly pinned?: number
  /** 当前可见且未删除的行的 `COALESCE(SUM(recall_count), 0)`（未知时省略）。 */
  readonly recallTotal?: number
  readonly anomalies: { readonly disputed: number; readonly quarantined: number; readonly degraded: number }
  /** 近 24 小时新增（`created_at`）的条数（未知时省略）。 */
  readonly recent24hCreated?: number
  /** 近 7 天新增（`created_at`）的条数（未知时省略）。 */
  readonly recent7dCreated?: number
  /** 近 24 小时被召回过的不同记忆条数（未知时省略）。 */
  readonly recent24hRecalled?: number
  /** 累计被召回过的不同记忆条数（未知时省略）。 */
  readonly recalledDistinct?: number
  /** 最新一条记忆的写入时间（库里没数据时省略）。 */
  readonly lastCreatedAt?: IsoTime
  /** 最近一次记忆召回时间（从未召回时省略）。 */
  readonly lastRecalledAt?: IsoTime
}

/**
 * 变更操作（§10.8 改删闭环）。
 *
 * 语义：`forget` 与 `delete` 是两个动作——前者可逆（遗忘），后者不可逆；实现必须分开处理
 * （§09.8、§09.12）。所有操作必须产生修订记录并真实影响后续召回。
 */
export type MemoryMutation =
  | { readonly action: 'approve'; readonly memoryId: MemoryId; readonly expectedRevision: Revision }
  | {
      readonly action: 'correct'
      readonly memoryId: MemoryId
      readonly content: string
      readonly reason: string
      readonly expectedRevision: Revision
      /** 改正生效起点（v1.2）：缺省与 `validFrom` 相同。 */
      readonly effectiveFrom?: IsoTime
    }
  | {
      readonly action: 'merge'
      readonly memoryIds: readonly MemoryId[]
      readonly reason: string
      readonly expectedRevision: Revision
    }
  | { readonly action: 'split'; readonly memoryId: MemoryId; readonly reason: string; readonly expectedRevision: Revision }
  | {
      readonly action: 'pin' | 'unpin' | 'forget' | 'unforget' | 'archive' | 'restore'
      readonly memoryId: MemoryId
      readonly expectedRevision: Revision
    }
  | { readonly action: 'delete'; readonly memoryId: MemoryId; readonly reason: string; readonly expectedRevision: Revision }
  | { readonly action: 'export'; readonly query: MemoryQuery }

/** 变更结果。 */
/** 变更结果。作用域：`mutate()` 返回；`revision` 用于前端失效缓存。失败语义：`uncertain` 为 true 时不得重复提交同一操作。超时行为：随 `mutate()`，默认 5s。 */
export interface MutationResult {
  readonly affected: readonly MemoryId[]
  readonly revision: Revision
  readonly uncertain: boolean
}

/** 诊断信息（安全与诊断页；只读、已脱敏）。 */
/** 诊断信息（安全与诊断页；只读、已脱敏）。作用域：Provider 健康/冲突/污染候选/拒绝原因/索引状态；`recallPreview` 只在这里出现。失败语义：不得包含未脱敏原文与路径。超时行为：随 `diagnostics()`，默认 2s。 */
export interface MemoryDiagnostics {
  readonly providers: readonly {
    readonly providerId: string
    readonly authority: 'authoritative' | 'readonly' | 'mirror'
    readonly health: string
    readonly reason?: string
  }[]
  readonly conflicts: readonly { readonly key: string; readonly parties: readonly string[] }[]
  /** 污染候选（脱敏后的摘要，不含原文）。 */
  readonly quarantinedCandidates: readonly { readonly candidateKey: string; readonly reason: string; readonly at: IsoTime }[]
  /** 最近拒绝原因（权限/作用域/防污染）。 */
  readonly recentRejections: readonly { readonly at: IsoTime; readonly code: string; readonly subject: string }[]
  /** 索引与 integrity 状态。 */
  readonly indexHealth: { readonly fts: string; readonly integrity: string; readonly lastCheckAt?: IsoTime }
  /** 召回预览（只读诊断用，**不是**独立方法；v1.1 起带完整归因）。 */
  readonly recallPreview?: {
    readonly query: string
    /** 本次求交后的可见分区集合。 */
    readonly visibleScopes: readonly MemoryScope[]
    readonly budget: ContextBudget
    /** 候选与逐条判定（被丢弃的必须给出原因，否则面板无法解释"为什么没想起它"）。 */
    readonly candidates: readonly (RecallExplanation & {
      readonly memoryId: MemoryId
      readonly dropped?: 'below-min-rel' | 'over-budget' | 'deduped' | 'scope-filtered' | 'injection-blocked'
    })[]
    /** 真正注入的条目与占用字符。 */
    readonly injected: readonly { readonly memoryId: MemoryId; readonly chars: number }[]
    readonly usedChars: number
    readonly truncated: boolean
  }
}

/** 增量变更（三视图同步刷新）。 */
/** 增量变更（三视图同步刷新）。作用域：`changes(cursor)` 返回。失败语义：游标过期返回 `INVALID_ARGUMENT`，不得静默重置。超时行为：随 `changes()`，默认 1s。 */
export interface MemoryChanges {
  readonly cursor: string
  readonly upserts: readonly MemorySummary[]
  readonly deletes: readonly MemoryId[]
  /** 还有更多：为 true 时面板应立刻续拉，不要等轮询。 */
  readonly hasMore: boolean
  /** 日志保留水位（最小可用 seq）；游标早于它即失效。 */
  readonly minRetainedSeq: number
  /** 游标失效：面板必须丢弃本地状态全量重拉（不得静默从头开始）。 */
  readonly resyncRequired: boolean
}

/** 记忆面板中用于联系人分组的关系等级。 */
export type MemoryViewerRelationTier = 'owner' | 'friend' | 'acquaintance' | 'stranger' | 'blocked'

/** 已验证面板会话可显式选择的联系人或群记忆归属。 */
export interface MemoryPanelViewer {
  readonly kind: 'contact' | 'group'
  readonly id: string
  /** 可读展示名（如「主人」或联系人昵称）；缺省时由面板兜底格式化。 */
  readonly label?: string
  /** 该归属下未删除记忆条数。 */
  readonly count?: number
  /** 已知来源平台（如 `qq` / `wechat` / `bilibili`）。 */
  readonly platform?: string
  /** 亲密关系等级（仅联系人有效；群聊留空）。 */
  readonly relationTier?: MemoryViewerRelationTier
}

/** 面板记忆查询与维护服务。所有读取遵守当前人设和受众范围。 */
export interface MemoryQueryService {
  /** 当前人设已有的记忆归属。只有明确核验的宿主面板会话可以枚举。 */
  viewers?(): Promise<Result<{ readonly items: readonly MemoryPanelViewer[] }>>
  /** 列表（§10.3）。 */
  list(query: MemoryQuery, page: PageRequest, options?: CallOptions): Promise<Result<Page<MemorySummary>>>

  /** 详情（§10.4）。 */
  get(memoryId: MemoryId, options?: CallOptions): Promise<Result<MemoryDetail>>

  /** 时间线（§10.5）。 */
  timeline(query: MemoryQuery, page: PageRequest, options?: CallOptions): Promise<Result<Page<TimelineBucket>>>

  /** 关系图（§10.6 §10.7）。 */
  graph(
    query: MemoryQuery,
    options: { readonly rootUid?: string; readonly depth?: 1 | 2; readonly nodeLimit?: number },
    call?: CallOptions,
  ): Promise<Result<{ readonly nodes: readonly GraphNode[]; readonly edges: readonly GraphEdge[] }>>

  /** 当前人设与世界的全量星图。调用方须在每一页查询前验证管理会话。 */
  graphOverview?(
    query: MemoryQuery,
    page: PageRequest,
    range?: 'visible',
  ): Promise<Result<{ readonly nodes: readonly GraphNode[]; readonly edges: readonly GraphEdge[]; readonly nextCursor?: string }>>

  /** 统计（§10.2）。 */
  stats(range?: { readonly from?: IsoTime; readonly to?: IsoTime }, options?: CallOptions): Promise<Result<MemoryStats>>

  /** 改删闭环（§10.8）：全部经服务层写回并真实影响后续召回。 */
  mutate(mutation: MemoryMutation, audience: AudienceContext, options?: CallOptions): Promise<Result<MutationResult>>

  /** 诊断（§10.10 §10.11）。v1.2：可传 `query` 让 `recallPreview` 按面板当前筛选复算（同参复验）。 */
  diagnostics(query?: MemoryQuery, options?: CallOptions): Promise<Result<MemoryDiagnostics>>

  /**
   * 出站回执查询（v1.2 新增，§10.11 安全诊断页）。
   *
   * 作用域：展示"这条主动消息/回复发出去了没有、是不是不确定态"；只读，且**不含正文**
   * （正文留在会话记录里，这里只给意图键、状态、端点、协议返回码）。
   * 失败语义：无权限 → `FORBIDDEN_SCOPE`；游标非法 → `INVALID_ARGUMENT`。
   * 超时行为：上限 1s。
   */
  egressReceipts(
    filter: OutboundReceiptFilter,
    page: PageRequest,
    options?: CallOptions,
  ): Promise<Result<Page<OutboundReceipt>>>

  /** 增量（§10.16）：面板按游标拉取，避免全量刷新。 */
  changes(cursor: string, options?: CallOptions): Promise<Result<MemoryChanges>>
}
