/**
 * 公共契约 · MemoryProvider（§03.2 §09.9 §09.10 §09.11 §09.14）
 *
 * 作用域：默认记忆服务与所有外部记忆后端都必须实现这一组方法。上层（回合装配、生活关联、
 * 面板、安全审查）只依赖本接口，不依赖任何具体存储。
 *
 * **接口分工（冻结，别混）**：
 * - 本文件 `MemoryProvider` = 服务层能力面：召回、写入、修正、删除、列表、图查询、变更，
 *   外加 §09.9 要求的**八个显式操作**（`get` / `stats` / `approve` / `merge` / `pin` /
 *   `forget` / `exportMemories` / `changes`），供回合管线、生活关联与面板共用同一条写路径。
 * - `MemoryQueryService`（`providers/memory-panel.ts`）是面板侧的**投影视图**：不新增语义，
 *   只把面板需要的读/改形状收窄。实现只实现一次，两侧共享同一条写路径与同一套可见性求交。
 *
 * 三条硬语义：
 * 1. **能力显式声明**：九项能力位逐项声明（含 `changes` / `vector` / `authority`），只读
 *    Provider 必须把 `authority` 设为 `'readonly'`，且 write/update/delete 为 false。
 * 2. **单一权威写入源**（§09.10）：一个 `personaId` 作用域内同时只允许 1 个
 *    `authority === 'authoritative'` 的 Provider；注册第二个 → 冲突（§03.6），拒绝写入，
 *    **不静默顶替**。跨 Provider 聚合只读，结果必须带 `providerId` 与原始来源。
 * 3. **失败语义**（§09.11）：读失败可退化为"无记忆态"；**写入超时不得切换到另一个后端**
 *    产生双份记录，只能按同一 `idempotencyKey` / 同一 `expectedRevision` 重试同一后端。
 *
 * 超时口径（**冻结，注意措辞**）：下列数字是**上限**，不是默认值。实现必须自报默认值并写进
 * 自己的 JSDoc（例如召回默认 50ms、上限 200ms），避免上层把上限当常态算预算。
 * 召回上限 200ms；写入/修正/批准/合并/置顶/遗忘上限 5s；删除/导出上限 10s；
 * 列表/取单/图/统计/变更上限 1s。
 *
 * 分区口径：`MemoryScope` 五值，且 **`bot-autobiography ⊆ world-public`**——求可见集合时按
 * 包含关系合并成 `world-public` 再与受众求交；存储、检索、导出仍按五值分开（见 `identity.ts`）。
 */
import type {
  CallOptions,
  ChangeFeed,
  ContactId,
  ConversationId,
  IsoTime,
  MemoryId,
  Page,
  PageRequest,
  Result,
  Revision,
} from '../common.ts'
import type { EvidenceRef, SourceRef, TrustLevel } from '../events.ts'
import type { MemoryScope } from '../identity.ts'
import type { LifeEventRef } from '../life-events.ts'
import type { ProviderAvailability, ProviderDescriptor } from './base.ts'

/**
 * Provider 能力声明（九项，冻结）。
 *
 * 语义：`authority` 三态表达"谁是唯一权威写入源"——
 * - `authoritative`：唯一权威写源，可写可改可删；
 * - `readonly`：只读后端（例如外部只读 Provider），write/update/delete 必须为 false；
 * - `mirror`：镜像/聚合视图，可被查询但**不参与默认写入**，结果须带来源。
 * 失败语义：声明为 true 但调用返回 `UNSUPPORTED_CAPABILITY` 视为契约违例。
 */
export interface MemoryProviderCapabilities {
  readonly read: boolean
  readonly query: boolean
  readonly write: boolean
  readonly update: boolean
  readonly delete: boolean
  /** 关系图查询（`graphQuery`）。 */
  readonly graph: boolean
  /** 变更通知与增量游标（`changes` / `changeFeed`）。 */
  readonly changes: boolean
  /** 向量检索（可选；为 false 时召回必须仍能工作，§09.7）。 */
  readonly vector: boolean
  /** 权威性三态。 */
  readonly authority: 'authoritative' | 'readonly' | 'mirror'
}

/**
 * 召回解释（结构化，**不要退回 string**）。
 *
 * 作用域：面板「这条为什么被召回」（§10.4）与 M4 召回质量分析。
 * 关键约束：`factors` 必须是**落库/落缓存当时的真实值**，不允许事后按新参数重算——否则
 * 面板会显示一个"当时并不成立的解释"，属于证据失真。
 * 失败语义：字段缺省表示该路径没有参与打分（例如无向量时的 `bm25`），不得填 0 冒充。
 */
export interface RecallExplanation {
  /** 检索路径（单一值，决定"为什么是它"）。 */
  readonly path: 'portrait-always-on' | 'ephemeral-recent' | 'keyword-fts' | 'fact-key' | 'vector' | 'graph-neighbor' | 'budget-fill'
  /** 命中的检索词（已脱敏，面板高亮用；最多 8 条）。 */
  readonly matchedTerms: readonly string[]
  /** 打分明细（当年的真实值；四项相乘即 `score`）。 */
  readonly factors: {
    readonly relevance: number
    readonly importance: number
    readonly decay: number
    readonly boost: number
    /** 复合分。 */
    readonly score: number
    /** 覆盖率（命中词/查询词）。 */
    readonly coverage?: number
    /** 归一化排名（0–1，越小越靠前）。 */
    readonly rankNorm?: number
    /** FTS5 `bm25` 原值；**可能为 0**（df/N > 0.5 时 IDF 截断），不得当主判据。 */
    readonly bm25?: number
    /** 事实年龄（天）。 */
    readonly ageDays: number
    /** 半衰期（天）；不衰减类型缺省。 */
    readonly halfLifeDays?: number
  }
  /** 是否真的被注入上下文（可能被预算裁掉但仍需要解释）。 */
  readonly injected: boolean
  /** 注入序号（从 1 开始）。 */
  readonly rank: number
  /** 额外说明（例如"降级为关键词检索"）。 */
  readonly notes: readonly string[]
}

/**
 * 召回请求。
 *
 * 作用域：装配 Prompt 前的记忆检索输入。
 * 失败语义：作用域不合法返回 `INVALID_ARGUMENT`；无命中返回空列表（不是错误）。
 * 超时行为：**上限** 200ms（实现自报默认值，建议 50ms）；超时按"无记忆"处理并记 `TIMEOUT`。
 */
export interface RecallRequest {
  readonly botIdentityId: string
  readonly personaId?: string
  readonly worldId?: string
  /** 分区过滤（五值）；服务端按包含关系合并后与受众求交。 */
  readonly scopes: readonly MemoryScope[]
  /** 联系人/会话上下文；`contact_private` 必须提供 `contactId`。 */
  readonly contactId?: ContactId
  readonly conversationId?: ConversationId
  /** 查询文本（可为空，表示只按重要度+时间取）。 */
  readonly query?: string
  /** 预算：条数与字符数上限（§09.6 上下文预算）。 */
  readonly budget: { readonly maxItems: number; readonly maxChars: number }
  /** 只要这些类型（九类之一）。 */
  readonly types?: readonly string[]
  /** 评估时间（时间衰减基准）。 */
  readonly now: IsoTime
}

/** 召回命中。 */
export interface RecallHit {
  readonly memoryId: MemoryId
  readonly scope: MemoryScope
  readonly kind: string
  readonly content: string
  /** 复合得分，越大越相关。 */
  readonly score: number
  /** 结构化召回原因（替代原自由文本；三处复用：`RecallHit` / `MemoryDetail.lastRecall` / `diagnostics.recallPreview`）。 */
  readonly reason: RecallExplanation
  /** 来源 Provider（聚合查询时必填，避免来源丢失，§09.10）。 */
  readonly providerId?: string
  readonly source?: SourceRef
  readonly revision: Revision
}

/**
 * 召回结果。
 *
 * 失败语义：`truncated` 表示因预算截断（不是失败）；`degraded` 表示后端降级
 * （例如向量不可用退化为关键词），必须让上层知道这是降级结果（§09.7）。
 */
export interface RecallResult {
  readonly hits: readonly RecallHit[]
  readonly truncated: boolean
  readonly degraded: boolean
}

/**
 * 记忆写入候选（§06.11 抽取候选与正式记忆分离）。
 *
 * 作用域：写入管线（§09.3）的输入；候选**不是**正式记忆。类型上**没有**任何"修改权限 /
 * 人格根规则"的字段位置——记忆因此无法污染权限，这是类型层面的保证。
 * 失败语义：缺 `source` 或 `evidence` 为空时不得写入（来源不明的事实不进正式表）。
 */
export interface MemoryCandidate {
  /** 幂等键：同一次抽取重放必须产生同一个键，避免写两份。 */
  readonly idempotencyKey: string
  readonly botIdentityId: string
  readonly personaId?: string
  readonly worldId?: string
  readonly scope: MemoryScope
  readonly contactId?: ContactId
  readonly conversationId?: ConversationId
  /** 记忆类型（九类：用户事实/偏好/关系/承诺/共同经历/角色自传/生活事件/世界事实/临时上下文）。 */
  readonly type: string
  /** 事实键：用于冲突检测与纠正（§09.4），可空。 */
  readonly factKey?: string
  readonly content: string
  readonly occurredAt: IsoTime
  readonly recordedAt: IsoTime
  readonly source: SourceRef
  /** 证据引用（结构化，不用字符串数组）。 */
  readonly evidence: readonly EvidenceRef[]
  /** 关联的生活事件（provisional 形状，见 `life-events.ts`）。 */
  readonly lifeEventRef?: LifeEventRef
  readonly confidence: number
  readonly importance: number
  /** 输入的可信等级（六级之一），防污染判定用。 */
  readonly trustLevel: TrustLevel
}

/** 写入结果。 */
export interface WriteResult {
  readonly memoryId: MemoryId
  readonly revision: Revision
  /** true 表示"可能已写入"：必须以同一幂等键重试**同一后端**（§09.11）。 */
  readonly uncertain: boolean
  readonly conflictsWith?: readonly MemoryId[]
}

/**
 * 修正补丁（§09.4）。
 *
 * 语义：不无条件覆盖历史。`validTo` 让旧事实失效，新事实以 `supersedes` 指回旧记录。
 * 失败语义：`expectedRevision` 与当前修订号不符返回 `CONFLICT_REVISION`。
 */
export interface MemoryCorrection {
  readonly memoryId: MemoryId
  /** 期望的当前修订号（乐观并发）；所有写接口都带这个字段。 */
  readonly expectedRevision: Revision
  readonly content?: string
  readonly validFrom?: IsoTime
  readonly validTo?: IsoTime
  /**
   * 改正生效起点（v1.2 新增，可空）。语义：`validFrom` 是"新事实何时成立"，
   * `effectiveFrom` 是"从哪一刻起**旧值不再用于召回**"。两者可不同：例如今天才发现昨天记错了，
   * `validFrom` 是昨天，`effectiveFrom` 是今天。缺省表示"与 `validFrom` 相同"。
   */
  readonly effectiveFrom?: IsoTime
  readonly supersedes?: MemoryId
  readonly reason: string
  readonly operator: string
}

/**
 * 写操作的通用前置条件。
 *
 * 作用域：`approve` / `merge` / `pin` / `forget` 的第一参数，统一携带乐观并发与操作者
 * （审计用，§13.5）。**所有写接口都带 `expectedRevision`**：`correct` 直接放在补丁对象上，
 * `delete` 作为显式参数（要连带返回级联回执），其余用本类型。
 */
export interface WriteGuard {
  /** 主对象的期望修订号；不匹配返回 `CONFLICT_REVISION`。 */
  readonly expectedRevision: Revision
  readonly operator: string
  readonly reason?: string
}

/** 记忆记录（`get` / `list` / 导出共用）。 */
export interface MemoryRecord {
  readonly memoryId: MemoryId
  readonly scope: MemoryScope
  readonly kind: string
  readonly content: string
  readonly occurredAt: IsoTime
  readonly recordedAt: IsoTime
  readonly status: string
  readonly pinned: boolean
  readonly importance: number
  readonly confidence: number
  readonly revision: Revision
  readonly evidence: readonly EvidenceRef[]
  readonly lifeEventRef?: LifeEventRef
}

/**
 * 列表/导出的筛选对象（**三视图共享**，§10.16）。
 *
 * 语义：缺省必须是"最严格"（`includeDeleted` / `includeArchived` 默认 false，
 * `status` 默认只看 `active` / `disputed`）。
 */
export interface MemoryListFilter {
  readonly botIdentityId: string
  /** 只能收窄；服务端仍与受众求交。 */
  readonly scopes?: readonly MemoryScope[]
  readonly contactId?: ContactId
  readonly conversationId?: ConversationId
  /** 九类记忆类型。 */
  readonly kinds?: readonly string[]
  /** 七态生命周期状态。 */
  readonly status?: readonly string[]
  readonly sourceKinds?: readonly string[]
  readonly trustLevels?: readonly TrustLevel[]
  readonly dateField?: 'occurred_at' | 'recorded_at' | 'last_recalled_at'
  readonly dateRange?: { readonly from?: IsoTime; readonly to?: IsoTime }
  /** 文本检索（实现负责 FTS 构造与转义）。 */
  readonly text?: string
  readonly pinnedOnly?: boolean
  readonly includeArchived?: boolean
  readonly includeSuperseded?: boolean
  /** 仅管理员角色可为 true。 */
  readonly includeDeleted?: boolean
  readonly sort?: 'relevance' | 'occurred_desc' | 'occurred_asc' | 'importance_desc' | 'updated_desc'
}

/** 统计。 */
export interface MemoryStatsResult {
  readonly byScope: Readonly<Record<string, number>>
  readonly byKind: Readonly<Record<string, number>>
  readonly byStatus: Readonly<Record<string, number>>
  readonly anomalies: { readonly disputed: number; readonly quarantined: number; readonly degraded: number }
}

/**
 * 图查询请求（最小关系图，§10.6 §10.7）。
 *
 * 失败语义：`limit` 必填且首版 ≤ 200、`depth` ≤ 2；超限返回 `INVALID_ARGUMENT`。
 */
export interface GraphQuery {
  readonly botIdentityId: string
  readonly scopes: readonly MemoryScope[]
  readonly seeds?: readonly string[]
  readonly depth: number
  readonly limit: number
}

/** 图节点与边（最小形状）。 */
export interface GraphNode {
  /** 旧记录可能只写入归档标记，仍保留原审核状态。 */
  readonly archived?: boolean
  readonly detailViewer?: { readonly kind: 'contact' | 'group'; readonly id: string }
  readonly id: string
  readonly kind:
    | 'memory'
    | 'person'
    | 'world-actor'
    | 'place'
    | 'event'
    | 'preference'
    | 'commitment'
    | 'world-entity'
  readonly label: string
  /** 记忆完整正文（星图直出，点击星体详情时本地零延迟展开，无需二次请求）。 */
  readonly contentFull?: string
  /**
   * 度数（v1.2 新增）。作用域：面板据此决定节点大小与是否优先展开；
   * 也是 §11.6「关系类型不得只靠颜色区分」的辅助维度（大小 + 形状 + 标签三重编码）。
   * 失败语义：未知时缺省，不得填 0 冒充"孤点"。
   */
  readonly degree?: number
  /**
   * 节点可见范围（v1.2 新增）。作用域：面板必须据此做可见性提示与越权拦截。
   * 失败语义：缺省表示"未知"，面板应按最严格处理（不展示）。
   */
  readonly visibility?: MemoryScope
  /**
   * 这条记忆来自哪个平台（2026-11-18）。
   *
   * 作用域：星图详情页要回答「这句话她是在哪儿听说的」。
   * 取值从会话键前缀推断（`bilibili:` / `snowluma:` / `napcat:`），
   * **不读 `platform_session.platform`** —— 那一列长期被写死成 `qq`，
   * 见 `inferPlatform` 的注释。
   * 失败语义：推不出来就缺省，面板显示「来源未知」。
   */
  readonly platform?: string
  /** 会话映射无歧义时为 verified。历史账号归属或多条会话线索为 inferred，缺省表示来源未知。 */
  readonly sourcePrecision?: 'verified' | 'inferred'
  /**
   * 这条记忆的对话对象（2026-11-18）。
   *
   * 形如 `私聊 主人(10001)` / `群 1000000005` —— 给人看的一句话。
   * 来源：`memory.session_id → platform_session.conversation`；
   * 缺省表示没有足够的信息识别具体对话对象。
   */
  readonly target?: string
  /**
   * 这条记忆**属于谁**（2026-11-22）。
   *
   * 和 `target` 是两件事，不能混：
   * ```text
   * target      跟谁的对话 → 「私聊 10001」/「群 1000000005」
   *                         只有真追到会话才有，追不到就缺省
   * ownerLabel  记忆归谁   → 「主人」/「杳」
   *                         只要挂在某个人名下就有值
   * ```
   * 把 owner 塞进 `target` 会让「来源不明」和「跟某人对话」看起来一样，
   * 所以单开一个字段。取值优先 `companion_person.display_name`，没有就退回 person id。
   */
  readonly ownerLabel?: string
  /** 记忆类型（`user_fact` / `preference` / `ephemeral_context` …），详情页按类展示用。 */
  readonly memoryKind?: string
  /** 生命周期状态（`active` / `candidate` / `disputed`），审核筛选的依据。 */
  readonly status?: string
  /** 置信度 0–1。 */
  readonly confidence?: number
  /** 重要度 0–5。 */
  readonly importance?: number
  /** 记下来的时刻（ISO）。 */
  readonly createdAt?: string
}
/** 图边。作用域：最小关系图；带来源、有效期与可见范围（§10.6）。失败语义：缺 `scope` 的边不得展示。超时行为：随 `graphQuery()`。 */
export interface GraphEdge {
  readonly from: string
  readonly to: string
  readonly relation: string
  readonly source?: SourceRef
  readonly validFrom?: IsoTime
  readonly validTo?: IsoTime
  readonly scope: MemoryScope
  /**
   * 边的来源类型（v1.2 新增）。作用域：§11.6 要求关系类型不能只靠颜色区分——
   * 面板用 `sourceKind` 决定**虚线样式 + 图标 + 文本标签**，颜色只是辅助。
   */
  readonly sourceKind?: 'simulated' | 'tool-receipt' | 'user-provided' | 'environment' | 'derived' | 'imagined'
  /** 置信度 0–1（v1.2 新增）；缺省表示未评估，不得当作 1。 */
  readonly confidence?: number
}
/** 图查询结果。作用域：`graphQuery()` 返回；`truncated` 表示因节点上限裁剪。失败语义：不得返回无限图。超时行为：随 `graphQuery()`，上限 1s。 */
export interface GraphResult {
  readonly nodes: readonly GraphNode[]
  readonly edges: readonly GraphEdge[]
  readonly truncated: boolean
}

/** 记忆变更（增量同步用；`state-changed` 对应生命周期七态迁移，必须能被面板看见）。 */
export interface MemoryChange {
  readonly memoryId: MemoryId
  readonly kind: 'created' | 'updated' | 'deleted' | 'state-changed'
  readonly revision: Revision
  readonly at: IsoTime
}

/** 增量结果（游标 + upserts + deletes）。 */
export interface MemoryChangesResult {
  readonly cursor: string
  readonly upserts: readonly MemoryRecord[]
  readonly deletes: readonly MemoryId[]
  /** 还有更多：为 true 时应立刻续拉。 */
  readonly hasMore: boolean
  /** 日志保留水位（最小可用 seq）；游标早于它即失效。 */
  readonly minRetainedSeq: number
  /** 游标失效：调用方必须全量重拉（不得静默从头开始）。 */
  readonly resyncRequired: boolean
}

/** 导出结果（`exportMemories`）。
 *
 * v1.2：加 `exportId` 句柄与 `expiresAt`，让面板能"导出后还能拿回来"（否则导出等于丢失）。
 * 语义：`exportId` 由服务端发放，供 `MemoryQueryService` 或下载路由按句柄取回；
 * **不返回文件路径**（§10.12 不向浏览器下发路径）。
 */
export interface MemoryExport {
  readonly format: 'jsonl' | 'json'
  /** 已脱敏的记录集合（不含内部键、索引、路径）。 */
  readonly records: readonly MemoryRecord[]
  /** 导出句柄（v1.2 新增）；面板据此下载或续拉。 */
  readonly exportId?: string
  /** 句柄过期时间（v1.2 新增）；过期后需重新导出。 */
  readonly expiresAt?: IsoTime
  readonly nextCursor?: string
  readonly truncated: boolean
}

/**
 * 删除级联回执（v1.1 新增，§09.12）。
 *
 * 作用域：证明"六处都真的删了"——正文、FTS 索引、向量索引、图关系、派生摘要、缓存，
 * 外加墓碑（防止备份恢复无提示复活）。
 * 失败语义：任一 `remainingHits > 0` 即视为删除未完成，必须返回失败并可重试；
 * 不允许"部分成功但报成功"。
 * 超时行为：随 `delete()`，上限 10s。
 */
export interface DeleteCascadeReport {
  readonly content: 'cleared'
  readonly ftsIndex: { readonly removed: boolean; readonly remainingHits: number }
  readonly vectorIndex: { readonly removed: number } | 'not-configured'
  readonly graphLinks: { readonly removed: number }
  readonly derivations: { readonly removed: number }
  readonly caches: { readonly invalidated: readonly string[] }
  readonly tombstone: { readonly memoryId: string; readonly contentHash: string }
}

/**
 * 记忆 Provider（服务层能力面）。
 *
 * 作用域：默认实现（SQLite + FTS5）与外部 Provider 适配壳都实现本接口；面板**不**直读存储，
 * 也不走 `list()` 取数——**面板路径只走 `MemoryQueryService`（`MemoryQuery`）**，
 * `list()` 仅供 Provider 内部批量取数与跨 Provider 聚合使用（v1.1 冻结口径，避免后来人误用）。
 */
export interface MemoryProvider {
  /** 静态描述；不得失败。 */
  describe(): ProviderDescriptor

  /** 能力声明（九项）；不得失败。 */
  readonly capabilities: MemoryProviderCapabilities

  /** 可用性快照（只读）；不得失败。 */
  availability(options?: CallOptions): Promise<Result<ProviderAvailability>>

  /**
   * 召回。
   *
   * 失败语义：读失败可返回"无记忆态"（`hits: []` + `degraded: true`），**禁止**抛错中断回合。
   * 超时行为：**上限** 200ms（默认值由实现自报，建议 50ms）；超时按无记忆处理并记 `TIMEOUT`。
   */
  recall(request: RecallRequest, options?: CallOptions): Promise<Result<RecallResult>>

  /**
   * 写入一条候选。
   *
   * 失败语义：`idempotencyKey` 重复必须幂等返回同一 `memoryId`；超时返回 `UNCERTAIN_RESULT`；
   * `authority !== 'authoritative'` 时返回 `FORBIDDEN_SCOPE`。
   * 超时行为：上限 5s。
   */
  write(candidate: MemoryCandidate, options?: CallOptions): Promise<Result<WriteResult>>

  /**
   * 修正/纠正（不覆盖历史）。
   *
   * 失败语义：`expectedRevision` 不匹配 → `CONFLICT_REVISION`。
   * 超时行为：上限 5s。
   */
  correct(correction: MemoryCorrection, options?: CallOptions): Promise<Result<WriteResult>>

  /**
   * 删除（§09.12：正文/派生摘要/FTS/向量/缓存/图关系一致；备份恢复不得无提示复活）。
   *
   * 失败语义：不存在 → `NOT_FOUND`；`expectedRevision` 不匹配 → `CONFLICT_REVISION`；
   * 任一 `cascade` 项未完成 → 返回失败并可重试（**不允许部分成功报成功**）。
   * **与 `forget` 是两个动作**：删除不可逆，遗忘可逆。
   * 超时行为：上限 10s；超时返回 `UNCERTAIN_RESULT`。
   */
  delete(
    memoryId: MemoryId,
    expectedRevision: Revision,
    options?: CallOptions,
  ): Promise<Result<{ readonly deleted: boolean; readonly cascade: DeleteCascadeReport }>>

  /**
   * 按筛选条件分页读取（回合装配"取一批" + 聚合只读查询）。
   *
   * 失败语义：`cursor` 非法 → `INVALID_ARGUMENT`。
   * 超时行为：上限 1s。
   */
  list(filter: MemoryListFilter, page: PageRequest, options?: CallOptions): Promise<Result<Page<MemoryRecord>>>

  /**
   * 取单条（面板详情与审计回看）。
   *
   * 失败语义：不存在 → `NOT_FOUND`；越权 → `FORBIDDEN_SCOPE`（不返回脱敏正文）。
   * 超时行为：上限 1s。
   */
  get(memoryId: MemoryId, options?: CallOptions): Promise<Result<MemoryRecord>>

  /** 图查询；`capabilities.graph` 为 false 时返回 `UNSUPPORTED_CAPABILITY`。超时上限 1s。 */
  graphQuery(query: GraphQuery, options?: CallOptions): Promise<Result<GraphResult>>

  /** 统计（总览页与诊断）。超时上限 1s。 */
  stats(
    range?: { readonly from?: IsoTime; readonly to?: IsoTime },
    options?: CallOptions,
  ): Promise<Result<MemoryStatsResult>>

  /**
   * 批准一条候选记忆（候选表 → 正式表）。
   *
   * 失败语义：候选不存在 → `NOT_FOUND`；已批准 → `ILLEGAL_STATE`；修订号不匹配 → `CONFLICT_REVISION`。
   * 超时行为：上限 5s。
   */
  approve(candidateKey: string, guard: WriteGuard, options?: CallOptions): Promise<Result<WriteResult>>

  /**
   * 合并多条记忆（保留来源与修订链）。
   *
   * 失败语义：跨分区合并必须拒绝（`FORBIDDEN_SCOPE`）；`expectedRevision` 只校验主对象。
   * 超时行为：上限 5s。
   */
  merge(memoryIds: readonly MemoryId[], guard: WriteGuard, options?: CallOptions): Promise<Result<WriteResult>>

  /** 置顶/取消置顶。作用域：影响召回 boost，不改正文。超时上限 5s。 */
  pin(memoryId: MemoryId, pinned: boolean, guard: WriteGuard, options?: CallOptions): Promise<Result<WriteResult>>

  /**
   * 遗忘（可逆，与 `delete` 区分）。
   *
   * 失败语义：不存在 → `NOT_FOUND`；修订号不匹配 → `CONFLICT_REVISION`。
   * 超时行为：上限 5s。
   */
  forget(memoryId: MemoryId, guard: WriteGuard, options?: CallOptions): Promise<Result<WriteResult>>

  /**
   * 导出（按筛选条件；已脱敏，不含内部键/索引/路径）。
   *
   * 失败语义：条件过宽（缺 `botIdentityId`）→ `INVALID_ARGUMENT`；超出单批上限 →
   * 返回 `nextCursor` 分批。
   * 超时行为：上限 10s。
   */
  exportMemories(
    filter: MemoryListFilter,
    page: PageRequest,
    options?: CallOptions,
  ): Promise<Result<MemoryExport>>

  /**
   * 增量变更（游标）。
   *
   * 失败语义：游标过期 → `INVALID_ARGUMENT`（调用方重新全量拉取，不得静默重置）。
   * 超时行为：上限 1s。
   */
  changes(cursor: string, options?: CallOptions): Promise<Result<MemoryChangesResult>>

  /**
   * 变更推送（实时通知；`capabilities.changes` 为 false 时订阅必须抛 `UNSUPPORTED_CAPABILITY`）。
   *
   * 失败语义：监听器异常必须被隔离，不得影响写入路径。
   * 超时行为：同步尽力投递，不阻塞写。
   */
  readonly changeFeed: ChangeFeed<MemoryChange>
}
