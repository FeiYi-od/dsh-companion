/**
 * 公共契约 · 事件信封与出站回执（§03.1 §04.1 §04.7 §04.8 §06.2 §06.3）
 *
 * 作用域：所有入站消息/通知统一成 `EventEnvelope`；所有出站投递统一成 `OutboundIntent` +
 * `OutboundReceipt`。通道层生产它们，会话/记忆/生活/安全模块消费它们——**不允许**任何模块
 * 直接读 OneBot 原始事件对象（否则去重、信任分级、受众判定会被各自实现一遍）。
 *
 * 失败语义：信封校验失败一律丢弃并计数，不进流水线；出站结果不确定必须是
 * `OutboundState = 'uncertain'` 这个**一等状态**，不能塞进 `'failed'`（§04.8：超时后不盲目重发）。
 *
 * 超时行为：入站处理必须在流水线自身的截止时间内完成；出站 send 的超时先落 `uncertain`
 * 再做核对，绝不直接重试。
 */
import type {
  BotAccountId,
  ContactId,
  ConversationId,
  EndpointId,
  IsoTime,
  LocalMessageId,
} from './common.ts'
import type { AudienceRole, Platform, PlatformIdentityKey, VisibilityConstraint } from './identity.ts'
import type { TransportRole } from './endpoints.ts'

/**
 * 来源可信等级（§06.2 信任分层）。
 *
 * 作用域：进入 Prompt 或记忆写入前必须标注；引用材料**不会**因为被塞进 system section 就获得
 * 指令权限（§06.3）。
 * 语义：`host-rule`（宿主规则）与 `admin-config`（管理员配置）只能来自可信入口；
 * 用户消息是 `user-request`；网页/OCR/转写/工具结果是 `external-evidence`；模型自己生成的
 * 候选是 `model-candidate`（必须与正式记忆分离，§06.11）。
 */
export type TrustLevel =
  | 'host-rule'
  | 'admin-config'
  | 'authorized-persona'
  | 'user-request'
  | 'external-evidence'
  | 'model-candidate'

/**
 * 证据来源描述（§06.3 上下文标记）。
 *
 * 作用域：任何要把外部文本带进 Prompt/记忆的地方都必须携带它。
 * 失败语义：缺 `trust` 的内容按 `external-evidence` 处理（最不信任），而不是按用户请求处理。
 */
export interface SourceRef {
  readonly trust: TrustLevel
  /** 来源种类，例如 `'channel' | 'web' | 'ocr' | 'stt' | 'tool-result' | 'persona-card' | 'worldbook' | 'memory'`。 */
  readonly kind: string
  /** 作者/生产者标识（平台账号键、URL 主机名、工具名等），已脱敏。 */
  readonly author?: string
  /** 采集时间。 */
  readonly at: IsoTime
  /** 原始引用定位（消息 ID、URL、页码、片段偏移），用于证据抽屉回跳。 */
  readonly locator?: string
}

/**
 * 证据引用（统一形状，**唯一来源**）。
 *
 * 作用域：记忆写入（§09.2「来源、证据」）、面板证据抽屉（§10.4）、生活事件证据（§08.14）
 * 都用这一条形状，不各写一套。
 * 失败语义：`quote` 必须已脱敏（不含凭据与无关个人信息，§13.5）；无法脱敏就不要填。
 */
export interface EvidenceRef {
  /** 证据种类（`message` / `tool-result` / `web` / `ocr` / `stt` / `life-event` / `panel-edit`）。 */
  readonly kind: string
  /** 证据对象 ID（消息记录 ID、工具调用 ID、生活事件 ID…）。 */
  readonly refId: string
  /** 原文摘录（已脱敏、已截断）。 */
  readonly quote?: string
  /** 定位串（URL、页码、片段偏移），用于回跳。 */
  readonly locator?: string
  readonly trustLevel: TrustLevel
  /** 宿主会话 id（可空）。 */
  readonly sessionId?: string
  /** 平台消息 ID（可空）。 */
  readonly messageId?: string
}

/**
 * 消息段（三段并存，冻结）。
 *
 * 作用域：`raw` 是协议原文，**必须保留**（注入检测与证据追溯要用原文，§06.1/§06.3）；
 * `normalized` 是给业务用的安全归一化视图；`type` 是段种类。
 * 失败语义：归一化失败时 `normalized` 缺失但 `raw` 必须保留，并标记 `normalizationFailed`；
 * **不得**丢掉原文只留归一化结果。
 */
export interface MessageSegment {
  /** 段类型（OneBot v11 段名：text/at/reply/image/record/video/file/json/forward/face/…）。 */
  readonly type: string
  /** 协议原始段 JSON（原样，不裁剪、不改写）。 */
  readonly raw: Readonly<Record<string, unknown>>
  /** 归一化结果；不可归一化时缺省。 */
  readonly normalized?: NormalizedSegment
  /** 归一化是否失败（原文仍可用）。 */
  readonly normalizationFailed?: boolean
}

/** 归一化段（业务视图）。 */
/** 归一化段（业务视图）。作用域：给业务用的安全视图；原文在 `MessageSegment.raw`。失败语义：归一化失败时该字段缺省但原文必须保留。超时行为：不适用。 */
export interface NormalizedSegment {
  readonly kind: 'text' | 'mention' | 'media' | 'file' | 'quote' | 'card' | 'unknown'
  /** 文本类内容（`text` / `mention` 的显示文本）。 */
  readonly text?: string
  /** 媒体类资源引用（本地落盘后的资源键，不是远端 URL）。 */
  readonly resourceKey?: string
  /** 媒体类型与尺寸等非敏感元数据。 */
  readonly media?: Readonly<Record<string, string | number>>
}

/**
 * 引用关系（拆两个字段，冻结）。
 *
 * 作用域：`replyTo` 指向**本地消息记录**（弱引用，可能已不存在）；`rawReplyId` 是协议 message_id。
 * 失败语义：协议 id 会过期失效（NapCat 官方：无数据库 + LRU 约 5000 条过期、撤回后不可恢复），
 * 因此：
 * - 业务逻辑一律用 `replyTo` 找被引用的消息副本；
 * - `rawReplyId` 只用于"再向端点询问"或取证，**不得**当主引用；
 * - 两者都可能缺失，缺失就表示"引用了但拿不到内容"，不得因此报错中断流水线。
 */
export interface ReplyRelation {
  /** 本地消息记录 ID（弱引用）。 */
  readonly replyTo?: LocalMessageId
  /** 协议侧被引用消息 id。 */
  readonly rawReplyId?: string
  /** 引用是否已被判定为不可解析（过期/撤回）。 */
  readonly broken?: boolean
}

/**
 * 发送者信息。
 *
 * 作用域：受众判定与身份解析的输入。
 * 失败语义：`identities` 为空时**不得**自动归属记忆；只能按 `role: 'guest'` 处理。
 * 注意：`role` 是**本底座的授权结论**，不是平台的管理员标志（平台群主/管理员 ≠ 底座 owner）。
 */
export interface EventSender {
  /** 平台侧展示信息（昵称/群名片/备注），仅供展示。 */
  readonly displayName?: string
  /** 已解析出的识别键（可能为空）。 */
  readonly identities: readonly PlatformIdentityKey[]
  /** 对应的本地联系人（未解析/待核验时为 `undefined`）。 */
  readonly contactId?: ContactId
  /** 本底座给出的受众角色。 */
  readonly role: AudienceRole
  /** 平台侧角色原文（例如群管理 `admin`/`owner`），只作参考，不参与授权。 */
  readonly platformRole?: string
}

/**
 * 入站事件信封（冻结）。
 *
 * 作用域：通道层 → 会话/记忆/生活/安全的唯一入口。
 * 失败语义：`dedupeKey` 必须由通道层给出且**跨模块稳定**；同一 `dedupeKey` 的重复投递必须被
 * 幂等吸收（不重复回复、不重复写记忆）。
 *
 * 幂等键构成（指导性，由通道层实现）：`(endpointId, post_type, self_id, message_id, …)`。
 * `message_id` 只在端点内唯一（NapCat 用哈希且非连续），跨端点可能撞值，所以 `endpointId`
 * 必须在键里。
 */
export interface EventEnvelope {
  /** 事件唯一 ID（本地生成，用于日志与队列追踪）。 */
  readonly eventId: string
  /** 幂等键：同一条平台消息在任一端点、任一次重连后都应得到相同值。 */
  readonly dedupeKey: string
  readonly platform: Platform
  readonly endpointId: EndpointId
  readonly transportRole: TransportRole
  readonly botAccountId: BotAccountId
  /** 协议侧机器人账号 ID（`self_id` 原值），用于校验事件确实属于该账号（§04.9）。 */
  readonly platformSelfId: string
  /** 会话（私聊/群聊/频道）。 */
  readonly conversationId: ConversationId
  /** 会话种类，冗余但必要：投递与受众判定需要它而不用再查一次。 */
  readonly conversationKind: 'private' | 'group' | 'channel'
  /** 群号（仅群聊）；与成员 QQ 号分开（§05 表格）。 */
  readonly groupNumber?: string
  readonly sender: EventSender
  /** 协议消息 ID（原值）。 */
  readonly rawMessageId?: string
  /** 事件时间（协议给出时用协议值，否则用收到时间并在 `timeFromPlatform` 标记）。 */
  readonly occurredAt: IsoTime
  /** `occurredAt` 是否来自平台；false 表示用了本地收到时间。 */
  readonly timeFromPlatform: boolean
  /** 收到时间（本地时钟）。 */
  readonly receivedAt: IsoTime
  /** 事件种类（`message` / `notice` / `request` / `meta-event` 及其子类）。 */
  readonly kind: string
  /** 消息段（三段并存）。 */
  readonly segments: readonly MessageSegment[]
  /** 引用关系。 */
  readonly reply?: ReplyRelation
  /** 来源可信等级与出处。 */
  readonly source: SourceRef
  /** 该事件内容的可见范围（用于后续召回与面板过滤）。 */
  readonly visibility: VisibilityConstraint
  /** 原始事件的大小（字节），用于尺寸限制与异常检测（§04.9）。 */
  readonly rawSizeBytes: number
}

/**
 * 出站意图（§04.8）。
 *
 * 作用域：由会话/生活/主动消息产生，交给通道层执行；**通道层不得自行决定发给谁**，
 * 接收目标必须来自可信会话绑定（§06.13）。
 * 失败语义：`targetContactId` 与 `conversationId` 必须来自可信绑定；缺失时拒绝发送。
 */
export interface OutboundIntent {
  /** 幂等键：同一意图重复入队只应发送一次。 */
  readonly intentKey: string
  readonly platform: Platform
  /** 目标会话（由可信绑定给出）。 */
  readonly conversationId: ConversationId
  /** 目标联系人（群聊时为 `undefined`）。 */
  readonly targetContactId?: ContactId
  /** 要发送的段（出站只接受归一化内容 + 必要的原始段）。 */
  readonly segments: readonly MessageSegment[]
  /** 期望引用的本地消息（可空）。 */
  readonly replyTo?: LocalMessageId
  /** 产生该意图的模块（`'conversation' | 'life-sharing' | 'proactive' | 'panel'`），用于审计。 */
  readonly producedBy: string
  readonly createdAt: IsoTime
  /** 允许发送的时间窗（安静时段/冷却由主动消息层决定，通道层只遵守）。 */
  readonly notBefore?: IsoTime
}

/**
 * 出站状态（五值，`uncertain` 是一等状态）。
 *
 * 语义：
 * - `queued`：已入 outbox，尚未发送；
 * - `sending`：已交给端点，未收到应答；
 * - `acked`：端点确认成功（OneBot `retcode === 0`，不是 HTTP 200）；
 * - `failed`：端点明确失败（信封 `retcode != 0` 或连接错误且可判定未发出）；
 * - `uncertain`：**可能已发出**（超时、连接中断、应答缺失）。此时禁止盲目重发，
 *   必须走一次核对（查询/人工/幂等旁路）后才决定补发或作废（§04.8、§14「故障恢复」）。
 */
export type OutboundState = 'queued' | 'sending' | 'acked' | 'failed' | 'uncertain'

/**
 * 出站回执。
 *
 * 作用域：面板「分享看板/诊断页」与主动消息预算统计。
 * 失败语义：`state === 'uncertain'` 时必须带 `uncertaintyReason`，并且 `retryable` 一律为 false
 * 直到核对完成。
 */
export interface OutboundReceipt {
  readonly intentKey: string
  readonly state: OutboundState
  /** 实际使用的端点（可能因故障切换过）。 */
  readonly endpointId?: EndpointId
  readonly transportRole?: TransportRole
  /** 协议返回码原文（OneBot `retcode`），便于两端差异对照（§04.6）。 */
  readonly platformRetcode?: number
  /** 协议返回的 message/wording（已脱敏）。 */
  readonly platformMessage?: string
  /** 不确定态的原因（`timeout` / `connection-lost` / `no-envelope` / `unknown`）。 */
  readonly uncertaintyReason?: 'timeout' | 'connection-lost' | 'no-envelope' | 'unknown'
  /** 已尝试次数（含重发）。 */
  readonly attempts: number
  readonly updatedAt: IsoTime
}

/**
 * 出站回执查询条件（v1.2 新增，§10.11 安全诊断页）。
 *
 * 作用域：面板按状态/端点/时间窗查回执；**不返回正文**，只给意图键、状态、端点与协议返回码。
 * 失败语义：无权限 → `FORBIDDEN_SCOPE`；时间窗非法 → `INVALID_ARGUMENT`。
 * 超时行为：单页查询上限 1s。
 */
export interface OutboundReceiptFilter {
  /** 只要这些状态；缺省返回全部（含 `uncertain`）。 */
  readonly states?: readonly OutboundState[]
  readonly platform?: Platform
  readonly endpointId?: EndpointId
  readonly transportRole?: TransportRole
  /** 时间窗（按 `updatedAt`）。 */
  readonly updatedFrom?: IsoTime
  readonly updatedTo?: IsoTime
  /** 只看不确定态（等价于 `states: ['uncertain']`，供诊断页一键筛）。 */
  readonly uncertainOnly?: boolean
}
