/**
 * 公共契约 · 生活事实、状态修订与分享（§08）
 *
 * 作用域：`src/core/life/**` 与 `src/core/proactive/**` 的唯一数据形状来源。本文件**只描述形状**，
 * 不含任何推进规则、随机规则或状态机实现——那些属于 dev-life。
 *
 * 三条硬语义（冻结，实现不得绕过）：
 * 1. **唯一权威账本**：所有平台读同一份已提交事实（§08.1）；事实只能通过"提交"产生，提交带
 *    `revision`，并发按修订号串行（§05.11）。
 * 2. **来源必须可分**：模拟、真实工具回执、用户提供、环境数据分别标记（§08.12、§08.19）；
 *    合成素材不得冒称实拍证据，`LifeEvidence.kind` 里没有"实拍"这种含糊值。
 * 3. **随机一经提交不得重抽**（§08.11）：`CommittedDraw` 一旦写入就是事实，重放必须复用同一条。
 *
 * 失败语义：写入冲突返回 `CONFLICT_REVISION`，实现必须重新读取后重试或放弃，**不得覆盖**。
 * 超时行为：离线补算必须"有界"（§08.13）——超时按 `TIMEOUT` 结束并提交已完成部分，
 * 不得空转模型或补造从未执行过的浏览/工具动作。
 */
import type {
  BotIdentityId,
  ContactId,
  ConversationId,
  IsoTime,
  LifeEventId,
  Revision,
  WorldActorId,
} from './common.ts'
import type { VisibilityConstraint } from './identity.ts'
import type { EvidenceRef, TrustLevel } from './events.ts'

/**
 * 事实来源种类（§08.12 §08.14 §08.19）。
 *
 * 语义：
 * - `simulated`：角色世界内的模拟经历（自己"做过"的事，来自活动状态机）；
 * - `tool-receipt`：真实工具/浏览/创作产生了回执，可追溯到标题、链接、产物（§08.14）；
 * - `user-provided`：用户给的资料（例如"我昨天去爬山了"），属于用户事实而非角色经历；
 * - `environment`：已验证的天气/日期/节日等外部标记；
 * - `derived`：由其他事实推导（例如精力低于阈值推出一条状态变化）；
 * - `imagined`：角色想象/梦境/计划中的虚构内容，必须与上面任何"已发生"区分（§08.15、§08.19）。
 */
export type LifeFactSourceKind = 'simulated' | 'tool-receipt' | 'user-provided' | 'environment' | 'derived' | 'imagined'

/**
 * 事实来源。
 *
 * 作用域：每条生活事实、每条证据、每条分享记录都必须能回答"这是怎么来的"。
 * 失败语义：缺少 `kind` 的事实不得写入账本（宁可不写，不许写一个来源不明的事实）。
 */
export interface LifeFactSource {
  readonly kind: LifeFactSourceKind
  /** 可信等级，沿用事件契约的同一套枚举（不另立一套）。 */
  readonly trust: TrustLevel
  /** 具体出处：工具名、URL、资料条目、环境数据源。 */
  readonly locator?: string
  readonly at: IsoTime
}

/**
 * 生活证据（§08.14）。
 *
 * 作用域：把事实关联到"看得见的东西"——状态转移、工具回执、内容片段、产物、合成素材标注。
 * **与 `events.ts` 的 `EvidenceRef` 是同一个类型**（别名，不是第二套形状）：证据在记忆、
 * 面板、生活三处必须能互相回跳，形状分叉会导致证据抽屉拼不起来。
 * 失败语义：`kind: 'synthetic-media'` 的素材在对外表达时**必须**标注为合成（§08.19）；
 * 实现若无法保证标注，则应拒绝把该素材用于分享。
 */
export type LifeEvidence = EvidenceRef

/**
 * 生活事件引用（**provisional，待 dev-life 确认**）。
 *
 * 作用域：记忆侧与生活侧之间的唯一交叉引用（§09.16 生活与记忆关联）。
 * 为什么现在就冻结：dev-life（task-4）还在跑，而 dev-memory（task-11）被本契约阻塞；
 * 先冻结一个最小形状，两边都不许自己另写一份，等 dev-life 交付后再对齐字段（只会加字段，不会改已有字段名）。
 *
 * 字段说明：
 * - `eventId`：账本事件 ID（`LifeEventId`）；
 * - `occurredAt`：事件发生时间（ISO 字符串；需要 epoch ms 时用 `Date.parse()`，不另设数字字段）；
 * - `sourceKind`：与 `LifeFactSourceKind` 同值，保证"现实 / 模拟 / 想象"不会在记忆侧丢失；
 * - `stateRevision`：可选——记忆侧用它判断"这条引用对应的账本版本是否已过期"。
 */
export interface LifeEventRef {
  readonly eventId: LifeEventId
  readonly occurredAt: IsoTime
  readonly sourceKind: LifeFactSourceKind
  readonly evidenceRef?: EvidenceRef
  readonly stateRevision?: Revision
}

/**
 * 生活事实（账本条目，§08.1）。
 *
 * 作用域：生活世界的唯一权威记录。状态（身体/情绪/地点）、活动、项目、社会关系、承诺
 * 都以"事实"形式提交，各平台从中读取同一份已提交结果。
 * 失败语义：`validTo` 表示事实失效时间，**不删除**历史（§09.4 修正语义同理）。
 */
export interface LifeFact {
  readonly factId: LifeEventId
  readonly botIdentityId: BotIdentityId
  readonly worldId: string
  /** 事实类别。 */
  readonly kind:
    | 'body-state'
    | 'mood-state'
    | 'location'
    | 'activity'
    | 'project'
    | 'social'
    | 'resource'
    | 'commitment'
    | 'environment'
  /** 主体：角色本人用 `'bot'`，世界内虚构角色用 `WorldActorId`（与真实联系人严格分开）。 */
  readonly subject: 'bot' | WorldActorId
  /** 事实键（用于"同一件事"的新旧对比，例如 `body.energy`）。 */
  readonly key: string
  /** 值（标量或结构化，保持 JSON 可序列化）。 */
  readonly value: string | number | boolean | Readonly<Record<string, unknown>>
  /** 生效时间与失效时间（区间语义）。 */
  readonly validFrom: IsoTime
  readonly validTo?: IsoTime
  /** 写入账本的时间。 */
  readonly recordedAt: IsoTime
  /** 提交修订号：由账本在提交时分配并单调递增。 */
  readonly revision: Revision
  readonly source: LifeFactSource
  /** 证据链。 */
  readonly evidence: readonly LifeEvidence[]
  /** 可见范围（分享与面板过滤都要用）。 */
  readonly visibility: VisibilityConstraint
}

/**
 * 已提交随机结果（§08.11）。
 *
 * 作用域：任何"少量随机事件"的落点。一经提交即事实，重放/重算必须复用，不允许重问重抽。
 */
export interface CommittedDraw {
  readonly seed: string
  readonly roll: number
  readonly committedAt: IsoTime
  /** 抽的是什么（便于审计"为什么这次失败了"）。 */
  readonly purpose: string
}

/**
 * 活动状态（§08.9，六态）。
 *
 * 语义：`planned → in-progress → (paused →) → completed | failed | cancelled`。
 * 终态（`completed` / `failed` / `cancelled`）不可回退；要"重做"必须新开一个活动。
 */
export type ActivityState = 'planned' | 'in-progress' | 'paused' | 'failed' | 'completed' | 'cancelled'

/**
 * 资源变化（§08.2 §08.7）。
 *
 * 作用域：活动对精力/饥饿/疲劳/压力等的净影响；同类字段的量纲由实现定义但必须自洽。
 */
export interface ResourceDelta {
  readonly energy?: number
  readonly sleepDebt?: number
  readonly hunger?: number
  readonly fatigue?: number
  readonly stress?: number
  readonly socialWillingness?: number
}

/**
 * 活动记录（§08.4 §08.9）。
 *
 * 作用域：一次可被推进/暂停/失败的活动的完整事实。
 * 失败语义：`state === 'failed'` 时必须带 `outcome.reason`，且必须允许"后续调整"表达
 * （`followUps`），否则生活线会退化成每天重置（§08.10）。
 */
export interface ActivityRecord {
  readonly activityId: LifeEventId
  readonly botIdentityId: BotIdentityId
  readonly state: ActivityState
  /** 计划（活动开始前就要有的部分）。 */
  readonly plan: {
    readonly title: string
    readonly description?: string
    readonly locationKey?: string
    /** 前置条件（物品、精力阈值、他人参与）。 */
    readonly prerequisites?: readonly string[]
    readonly plannedStart?: IsoTime
    readonly plannedDurationMin?: number
    /** 关联的项目/目标。 */
    readonly projectId?: string
  }
  /** 实际执行（进行中之后才有）。 */
  readonly actual?: {
    readonly startedAt?: IsoTime
    readonly endedAt?: IsoTime
    readonly elapsedMin?: number
    readonly locationKey?: string
  }
  /** 资源净变化。 */
  readonly resourceDelta?: ResourceDelta
  /** 结果与后续影响。 */
  readonly outcome?: {
    readonly summary?: string
    readonly failed?: boolean
    readonly reason?: string
    readonly progressDelta?: number
    /** 后续要做的事（保留"未完成的事"，§08.10）。 */
    readonly followUps?: readonly string[]
  }
  /** 本次涉及的随机结果（若有）。 */
  readonly draw?: CommittedDraw
  readonly revision: Revision
  readonly createdAt: IsoTime
  readonly updatedAt: IsoTime
  /** 可见范围。 */
  readonly visibility: VisibilityConstraint
}

/**
 * 日程条目（§08.8）。
 *
 * 作用域：日/周/阶段计划、预约、纪念日、临时安排。
 * 失败语义：冲突不自动解决，必须保留双方并在 `conflictsWith` 里列出（§08.8 冲突、延误与补偿）。
 */
export interface ScheduleEntry {
  readonly entryId: string
  readonly botIdentityId: BotIdentityId
  readonly title: string
  readonly kind: 'daily' | 'weekly' | 'phase' | 'appointment' | 'anniversary' | 'ad-hoc'
  readonly startsAt: IsoTime
  readonly endsAt?: IsoTime
  /** 重复规则（简化的 RRULE 子集或自然语言键，由实现定义并保持一致）。 */
  readonly recurrence?: string
  /** 关联活动。 */
  readonly activityId?: LifeEventId
  /** 冲突条目。 */
  readonly conflictsWith?: readonly string[]
  /** 延误与补偿说明（§08.8）。 */
  readonly delayNote?: string
  readonly revision: Revision
}

/**
 * 长期生活线 / 项目（§08.4 §08.10）。
 *
 * 作用域：跨天推进的目标。必须能回答"现在还差多少、上次为什么没推进"。
 */
export interface ProjectRecord {
  readonly projectId: string
  readonly botIdentityId: BotIdentityId
  readonly title: string
  readonly kind: 'work' | 'study' | 'hobby' | 'creative' | 'personal'
  /** 阶段目标。 */
  readonly milestones: readonly {
    readonly id: string
    readonly title: string
    readonly done: boolean
    readonly dueAt?: IsoTime
  }[]
  /** 进度 0–1（实现自定精度，但必须单调可解释）。 */
  readonly progress: number
  /** 当前困难（保留挫败与小挫折，§08.10、§08.11）。 */
  readonly blockers?: readonly string[]
  /** 合作对象（世界内角色）。 */
  readonly collaborators?: readonly WorldActorId[]
  /** 截止时间。 */
  readonly dueAt?: IsoTime
  readonly revision: Revision
}

/**
 * 分享素材（§08.15）。
 *
 * 作用域：从已完成/进行中事件里提取的"小细节、感受、意外、收获、未解决问题"。
 * 关键约束：`aspect` 必须区分**计划 / 完成 / 想象**——三者对外表达完全不同，混用等于撒谎。
 */
export interface ShareMaterial {
  readonly materialId: string
  /** 来源事实/活动。 */
  readonly factId?: LifeEventId
  readonly activityId?: LifeEventId
  /** 素材视角。 */
  readonly aspect: 'planned' | 'done' | 'imagined'
  /** 素材类型。 */
  readonly kind: 'detail' | 'feeling' | 'surprise' | 'takeaway' | 'open-question'
  /** 素材正文（可被改写成不同平台的表达，但事实内核不可变）。 */
  readonly content: string
  /** 重要度 0–1（主动分享排序用，§08.21）。 */
  readonly importance: number
  /** 与联系人的关联度 0–1。 */
  readonly relevance: number
  readonly createdAt: IsoTime
  /** 来源链，供面板追溯。 */
  readonly evidence: readonly LifeEvidence[]
}

/**
 * 分享记录（§08.16 §08.17）。
 *
 * 作用域：一次投递的事实留痕。追问时必须能用它说清"前因后果、当前进度、后来结果"。
 * 失败语义：`delivery` 只能是"投递意图/回执引用"，**不得**在这里写"已送达"这种由通道层
 * 才能确认的结论；不确定态照抄 `OutboundState`。
 */
export interface ShareRecord {
  readonly shareId: string
  readonly botIdentityId: BotIdentityId
  /** 用了哪些素材。 */
  readonly materialIds: readonly string[]
  /** 受众。 */
  readonly audience: {
    readonly contactId?: ContactId
    readonly conversationId: ConversationId
    readonly scope: VisibilityConstraint['scope']
  }
  /** 实际表达（按平台调整后的文本；与被投递内容同源）。 */
  readonly expression: string
  /** 投递留痕：意图键 + 状态，状态沿用出站回执的五个状态。 */
  readonly delivery: {
    readonly intentKey: string
    readonly state: 'queued' | 'sending' | 'acked' | 'failed' | 'uncertain'
  }
  readonly sharedAt: IsoTime
  /** 用户回应与后续变化（回填，用于"后来结果"）。 */
  readonly followUp?: string
  /** 修订号（分享内容被纠正时递增，§08.23 事件纠正）。 */
  readonly revision: Revision
}

/**
 * 离线推进结果（§08.13）。
 *
 * 作用域：进程停机后重新打开时"补算"的产物。
 * 失败语义：必须有界——`bounded` 为 true 表示因为预算/时间窗截断，此时**不得**声称
 * 补算了全部时间；`skippedReasons` 记录跳过了什么。
 */
export interface OfflineAdvanceResult {
  readonly from: IsoTime
  readonly to: IsoTime
  readonly bounded: boolean
  /** 产生了哪些事实（ID 列表，供审计）。 */
  readonly factIds: readonly LifeEventId[]
  /** 被跳过的时间段/原因（例如"模型预算用尽"、"外部数据缺失"）。 */
  readonly skippedReasons: readonly string[]
  /** 补算结束时的账本修订号。 */
  readonly revision: Revision
}

/**
 * 主动消息守卫条件（§08.21 §08.22）。
 *
 * 作用域：决定"这次要不要主动说"的输入快照；实际裁决在 `src/core/proactive/`。
 * 失败语义：任一字段时间戳过期即视为未知，按"不发"处理（宁可不打扰）。
 */
export interface ProactiveGate {
  readonly botIdentityId: BotIdentityId
  /** 目标联系人/会话（跨平台绑定后应判为同一人，避免重复轰炸）。 */
  readonly contactId?: ContactId
  readonly conversationId: ConversationId
  /** 当前是否安静时段。 */
  readonly quietHours: boolean
  /** 距上次主动消息的分钟数。 */
  readonly minutesSinceLastShare?: number
  readonly minutesSinceLastChat?: number
  readonly chatActive?: boolean
  readonly lastChatLocalMinute?: number
  /** 该联系人今日已用预算与全局已用预算。 */
  readonly budgetUsed: { readonly perContact: number; readonly global: number }
  /** 是否处于退出/暂停状态。 */
  readonly muted: boolean
  /** 评估时间。 */
  readonly evaluatedAt: IsoTime
}
