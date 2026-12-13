/**
 * 公共契约 · 身份模型（§05）
 *
 * 作用域：整个底座**只有一套**身份词汇。凡是要回答"这是谁 / 这是哪个 Bot / 这条消息属于哪个
 * 会话"，一律用本文件的类型，不许各模块自造字段。
 *
 * 五层严格分离（§05.1，已冻结）：
 * 1. `BotIdentityId` —— 全局唯一**活动** Bot 身份（一个安装实例最多一个，§05.2）；
 * 2. `BotAccountId` —— 各平台上的 Bot 登录账号（一个身份可有多个平台账号）；
 * 3. `ContactId` —— 本地联系人稳定记录（三个平台的识别键都挂到它上面）；
 * 4. `ConversationId` —— 私聊/群聊会话标识（群号与成员号必须分开，§05.5 表述见下）；
 * 5. `DshSessionId` —— 宿主 DSH 的会话 id（与上面四层完全独立，不许互相顶替）。
 *
 * 失败语义：身份解析失败**不得**返回一个"猜的"联系人（§05.4）。识别不到就进
 * `VerificationState = 'pending-review'` 或直接不带 `ContactId`，绝不能模糊合并。
 *
 * 超时行为：本文件只是类型。身份解析实现（`src/core/identity/`）必须自行限时，超时按
 * `Result` 失败返回 `TIMEOUT`，不得阻塞消息流水线等待。
 */
import type {
  BotAccountId,
  BotIdentityId,
  ContactId,
  ConversationId,
  DshSessionId,
  EndpointId,
  IsoTime,
  Revision,
} from './common.ts'
import type { FavorabilityChange, RelationTier } from '../core/identity/relation.ts'

/**
 * 平台标识。
 *
 * 作用域：区分**同一平台的不同接入实现**，不是"平台族"。QQ 有 NapCat 与 SnowLuma 两条独立
 * 通道，它们的端点、鉴权、事件字段都不同（§04.4–§04.6），因此必须分开取值。
 */
export type Platform = 'qq-napcat' | 'qq-snowluma' | 'wechat' | 'bilibili' | 'zhihu' | 'xiaoheihe' | 'tieba' | 'douyin'

/** QQ 平台族（两个接入实现同属 QQ，识别键都是 QQ 号）。 */
/** QQ 平台族下的两个接入实现。作用域：端点与传输配置；识别键层面统一用 `qq`。失败语义：无。 */
export type QqPlatform = Extract<Platform, 'qq-napcat' | 'qq-snowluma'>

/**
 * 全局唯一活动 Bot 身份（第 1 层）。
 *
 * 作用域：人设、生活世界、记忆分区、主动消息预算全部挂在它下面。
 * 失败语义：查询到 0 个活动身份是合法状态（未完成初始化），查询到 >1 个是**一致性故障**，
 * 必须报错而不是随便挑一个（§05.12：需要更换身份时先停任务、归档旧身份）。
 */
export interface BotIdentity {
  readonly botIdentityId: BotIdentityId
  /** 展示名（来自人设，不是平台账号昵称）。 */
  readonly displayName: string
  /** 活动人设标识；首版只有一个（§07.8：不做多角色切换）。 */
  readonly personaId: string
  /** 生活世界标识；与 personaId 一一对应，首版同样只有一个。 */
  readonly worldId: string
  /** 身份配置修订号；任何影响身份语义的修改都必须递增（§05.12 版本记录）。 */
  readonly revision: Revision
  readonly activatedAt: IsoTime
  /** 归档时间；仅历史身份才有，活动身份必须为 `undefined`。 */
  readonly archivedAt?: IsoTime
}

/**
 * 平台 Bot 账号（第 2 层）。
 *
 * 作用域：一个身份在某平台上的登录账号。SnowLuma 支持多账号并行，NapCat 一 QQ 一配置
 * （见 `docs/channel-capability-matrix.md`），所以这一层必须是**多对一**挂到 `BotIdentityId`
 * 上，不能把账号塞进身份里。
 * 失败语义：`platform` 与 `botAccountId` 的组合必须唯一；重复注册视为配置错误。
 */
export interface BotAccount {
  readonly botAccountId: BotAccountId
  readonly botIdentityId: BotIdentityId
  readonly platform: Platform
  /**
   * 平台侧账号键的**展示形态**：QQ 为 QQ 号字符串，B站为昵称，微信为微信号或"待绑定"标记。
   *
   * 注意：这里只放可展示的识别键，不许放协议内部 ID（wxid / peer id / openid 风格 ID）——
   * 那些值属于 `WechatIdentityKey.protocol`（§05.5）。
   */
  readonly accountKey: string
  /** 该账号当前绑定的端点；`null` 表示尚未配置端点。一个账号最多一个端点。 */
  readonly endpointId: EndpointId | null
  /** 账号绑定修订号。 */
  readonly revision: Revision
  readonly createdAt: IsoTime
}

// ---------------------------------------------------------------------------
// 三套识别键（§05.3 §05.4 §05.5）
// ---------------------------------------------------------------------------

/**
 * Bilibili 识别键 —— **昵称**（用户指定，不许换成 UID）。
 *
 * 作用域：配置、查找、展示、识别入口都走昵称；`mid` 只作内部消歧佐证，不要求用户配置。
 * 失败语义：仅凭消息正文里的自称、@ 文本、截图文字**不能**构造本结构；必须来自已鉴权的
 * 资料适配器返回值（§05.3）。重名或无法确认时置 `ambiguous: true` 并进待核验。
 */
export interface BilibiliIdentityKey {
  readonly kind: 'bilibili'
  /** 平台返回的昵称，精确匹配（不做大小写/全半角模糊合并）。 */
  readonly nickname: string
  /** 平台 UID，仅用于消歧与路由佐证；可为 `undefined`。 */
  readonly mid?: string
  /** 昵称变更历史（本底座自己记录；平台没有公开的曾用名接口）。 */
  readonly nicknameHistory: readonly AliasRecord[]
  /** 是否处于"重名/无法唯一确定"状态；为 true 时不允许自动归属记忆。 */
  readonly ambiguous: boolean
}

/**
 * QQ 识别键 —— **QQ 号**（用户指定）。
 *
 * 作用域：联系人与记忆归属以 QQ 号为准；昵称、群名片、备注只用于展示（§05 表格）。
 * 失败语义：缺 QQ 号的消息事件不得伪造；`uin` 必须来自协议 `sender.user_id`。
 */
export interface QqIdentityKey {
  readonly kind: 'qq'
  /** QQ 号（字符串形式，避免前导零与大整数精度问题）。 */
  readonly uin: string
}

/**
 * 微信识别键 —— **微信号**（用户指定）。
 *
 * 作用域：联系人归属与记忆归属用 `wechatId`；协议内部 ID 单独放在 `protocol` 里。
 * 失败语义（**冻结，最容易做歪的一条**）：三个候选桥接都只提供 openid 风格 ID
 * （见 `docs/channel-capability-matrix.md` §13），因此：
 * - 拿不到微信号时 `wechatId` 必须是 `null`，同时给 `pendingBindId`；
 * - **严禁**把 `protocol.peerId` / `protocol.accountId` / 手机号 / 昵称写进 `wechatId`（§05.5）；
 * - 只有通过可信账号资料或管理入口完成映射后，`wechatId` 才可非空，并递增绑定修订号。
 */
export interface WechatIdentityKey {
  readonly kind: 'wechat'
  /** 真实微信号；未绑定为 `null`。 */
  readonly wechatId: string | null
  /** 待绑定流程的标识（本地生成），绑定完成后仍保留以备追溯。 */
  readonly pendingBindId: string
  /**
   * 协议内部 ID 分层（只作路由，不作身份）。
   *
   * 已知形态：桥接层给 `wx:o9cq80…@im.wechat` 这类 openid 风格 chatId（§13 实测）。
   */
  readonly protocol: {
    /** 账号级内部 ID（若桥接提供）。 */
    readonly accountId?: string
    /** 会话级内部 ID（peer / chat id）。 */
    readonly peerId?: string
  }
}

/**
 * 知乎身份键。只接受可信通道提供的规范化用户 URL token。
 * 通知系统的发送者、昵称和消息正文不能产生此键。
 */
export interface ZhihuIdentityKey {
  readonly kind: 'zhihu'
  readonly accountId: string
}

/**
 * 小黑盒身份键。只接受可信通道提供的真实个人账号 heybox_id。
 * 昵称与消息正文自称不能构造本键。
 */
export interface XiaoheiheIdentityKey {
  readonly kind: 'xiaoheihe'
  /** 小黑盒真实账号 ID（heybox_id）。 */
  readonly accountId: string
}

/** 身份解析与联系人归属的输入。解析不出就留空，超时行为不适用（纯形状）。 */
export type PlatformIdentityKey =
  | BilibiliIdentityKey
  | QqIdentityKey
  | WechatIdentityKey
  | ZhihuIdentityKey
  | XiaoheiheIdentityKey

/**
 * 已登记但未取得可信身份的平台占位键（M42）。
 *
 * 面板用它显示还没识别出真实账号的平台：
 * - **不参与身份匹配**（`identityKeyEquals()` 对它恒 false），不能凭它归属记忆；
 * - `accountId` 可空；
 * - 知乎取得可信账号时使用 `ZhihuIdentityKey`。已有的知乎占位键可继续作为历史记录显示。
 *
 * 失败语义：`accountId` 只用于展示/拼头像 URL，**不得**当成已验证的身份归属。
 */
export interface PendingPlatformKey {
  readonly kind: 'pending-platform'
  /** 允许未取得可信身份的平台，含历史知乎占位键。 */
  readonly platform: Exclude<PlatformFamily, 'qq' | 'wechat' | 'bilibili'>
  /** 平台侧账号键（可空；未接入时通常没有）。 */
  readonly accountId?: string
  /** 展示名（面板用；不是身份依据）。 */
  readonly displayName?: string
}

/**
 * 识别键的**全量**联合：真实键与面板占位键。
 *
 * 为什么要分开两个类型：`PlatformIdentityKey` 是"能用来识别一个人"的集合，
 * 加进 `pending-platform` 会让 `identityKeyEquals` / `attachIdentity` / 跨平台合并
 * 都要处理一个永远匹配不上的分支。需要"能回答 8 个平台状态"的地方（面板、头像）
 * 用本类型；需要"这是谁"的地方继续用 `PlatformIdentityKey`。
 */
export type AnyPlatformIdentityKey = PlatformIdentityKey | PendingPlatformKey

/**
 * 别名历史记录（§05.6）。
 *
 * 作用域：昵称/备注/群名片等**展示性**标识的变更轨迹。别名变化**不**改写历史记录里的归属，
 * 只追加一条。
 * 失败语义：别名不能用来建立身份（只能说"这人以前叫这个"），更不能因为别名相同而继承权限（§05.4）。
 */
export interface AliasRecord {
  /** 别名原文。 */
  readonly value: string
  /** 该别名来自哪个平台。 */
  readonly platform: Platform
  /** 别名种类：昵称 / 群名片 / 备注 / 平台返回的曾用名。 */
  readonly kind: 'nickname' | 'group-card' | 'remark' | 'platform-history'
  /** 首次观察到的时间。 */
  readonly firstSeenAt: IsoTime
  /** 最后一次观察到的时间。 */
  readonly lastSeenAt: IsoTime
  /** 记录来源（例如 `'adapter:bilibili-profile'`），用于证据追溯。 */
  readonly source: string
}

/**
 * 核验状态（§05.4）。
 *
 * 作用域：任何"这个识别键对应哪个联系人"的判定结果。
 * 语义：`pending-review` 表示**不许自动归属**，只能进管理端人工确认；
 * `rejected` 表示已判定为冒用/冲突，后续同名匹配直接拒绝而不是重新猜。
 */
export type VerificationState = 'verified' | 'pending-review' | 'rejected'

/**
 * 本地联系人记录（第 3 层，§05.6）。
 *
 * 作用域：所有平台识别键最终都指向它；记忆分区、权限授予、主动消息预算都以它为粒度。
 * 失败语义：`contactId` 不会因为改名而改变；解绑/回收走 `revokedAt` + 修订号（§05.13），
 * 不删除历史记录。
 */
export interface Contact {
  readonly contactId: ContactId
  readonly botIdentityId: BotIdentityId
  /** 该联系人已知的各平台识别键；同一平台最多一条。 */
  readonly identities: readonly PlatformIdentityKey[]
  /** 展示名（管理端用），优先级：备注 > 昵称 > 号码。 */
  readonly displayName: string
  /** 别名历史（展示性标识的轨迹）。 */
  readonly aliases: readonly AliasRecord[]
  /** 核验状态；`pending-review` 的联系人不能被生活/记忆模块自动归属。 */
  readonly verification: VerificationState
  /** 绑定修订号：识别键、核验状态、可见范围任何变化都要递增（§09.15 身份索引用它判新旧）。 */
  readonly revision: Revision
  readonly createdAt: IsoTime
  /** 解绑时间；解绑后仍可查询历史，但不再接收新的归属。 */
  readonly revokedAt?: IsoTime
  /**
   * 关系等级（2026-11-09）。
   *
   * 用户要求：「只能设置一个主人，其他好感度最高也只能是朋友，最低是拉黑」。
   * 判据与上限见 `core/identity/relation.ts`。
   *
   * **省略时按 `stranger` 处理** —— 老数据不用迁移。
   */
  readonly relationTier?: RelationTier
  /**
   * 好感度 0–100（2026-11-09）。
   *
   * **永远被 `relationTier` 的上限夹住**：非主人最高 80。改等级时会被重新夹。
   *
   * 省略时按该等级的基准值处理。
   */
  readonly favorability?: number
  /**
   * 好感度变化记录（最近的若干条）。
   *
   * 只存数字的话，用户看到 78 分不知道是怎么来的。留个账。
   */
  readonly favorabilityLog?: readonly FavorabilityChange[]
}

// ---------------------------------------------------------------------------
// 第 4 层：会话标识
// ---------------------------------------------------------------------------

/**
 * 会话种类。
 *
 * 注意：`group` 的 `externalConversationKey` 是**群号**；群成员的 QQ 号在 `EventEnvelope.sender`
 * 的识别键里。两者不得混为一个字段（§05 表格最后一行：群号和成员 QQ 号分开存储）。
 */
export type ConversationKind = 'private' | 'group' | 'channel'

/**
 * 会话引用（第 4 层）。
 *
 * 作用域：投递目标、队列分区（§05.11 各会话独立队列）、受众判定的最小单位。
 * 失败语义：`externalConversationKey` 缺失时不得投递；必须报 `INVALID_ARGUMENT`。
 */
export interface ConversationRef {
  readonly conversationId: ConversationId
  readonly kind: ConversationKind
  readonly platform: Platform
  readonly botAccountId: BotAccountId
  /** 平台侧会话键：私聊为对端平台键，群聊为群号，频道为频道 ID。 */
  readonly externalConversationKey: string
}

/**
 * 第 5 层：DSH 会话绑定。
 *
 * 作用域：一个底座会话对应哪个宿主 Agent 会话（§02.5–§02.6）。
 * 失败语义：一个 `ConversationId` 同时绑到多个活动 `DshSessionId` 视为故障；冷会话恢复时
 * 必须显式替换绑定并留痕（§02.5 恢复冷会话）。
 */
export interface DshSessionBinding {
  readonly dshSessionId: DshSessionId
  readonly conversationId: ConversationId
  readonly botIdentityId: BotIdentityId
  readonly boundAt: IsoTime
  /** 解绑时间；用于审计"迟到结果"该丢弃给谁看（§03.7 注销后的迟到结果丢弃）。 */
  readonly unboundAt?: IsoTime
}

// ---------------------------------------------------------------------------
// 受众与可见范围（§05.8 §05.9 §05.10、§09.14）
// ---------------------------------------------------------------------------

/**
 * 受众身份（§05.10）。
 *
 * 作用域：管理面板与出站检查的权限判定。
 * 语义：`owner`（主人）> `allowed_contact` / `allowed_group` > `member`（普通成员）> `guest`。
 * **识别人名与授予权限是两个步骤**：识别成 `owner` 的会话不会因为昵称相同而变成别人，
 * 但反过来，能识别出是谁也不等于已经授权（这是两件事，别合并）。
 *
 * 命名冻结：采用 snake_case（与 `docs/memory-provider-and-ui.md` §14 已冻结的
 * `AudienceContext.role` 一致，避免持久层再映射一次）。
 */
export type AudienceRole = 'owner' | 'allowed_contact' | 'allowed_group' | 'member' | 'guest' | 'panel_admin'

/**
 * 数据分区（§09.14，**唯一来源**）。
 *
 * 五值（冻结口径，**不要压回四值**）：
 * - `bot-autobiography`：Bot 自传（"我是谁、我怎么来的"），**独立归属**，可单独检索与整体导出；
 * - `world-public`：世界公共事实（世界规则、公共事件、公共人物关系）；
 * - `contact_private`：仅该联系人私聊可见，群内不可召回（§05.9）；
 * - `group_public`：该群内公开，其他群与私聊不可见；
 * - `platform_interaction`：与某平台账号的互动记录，属于该联系人。
 *
 * **包含关系（写死，否则三视图与召回口径会分裂）**：
 * `bot-autobiography ⊆ world-public` —— 自传的**可见性**与世界公共同级（所有会话可见），
 * 因此求可见集合时先按包含关系合并成 `world-public` 再与受众求交；
 * 但**存储、检索、导出**仍按五值分开，因为自传有独立归属（可整体导出/迁移、面板可单独筛选）。
 *
 * 失败语义：越界召回必须返回空集或 `FORBIDDEN_SCOPE`，**不得**返回"脱敏后的正文"。
 */
export type MemoryScope =
  | 'bot-autobiography'
  | 'world-public'
  | 'contact_private'
  | 'group_public'
  | 'platform_interaction'

/**
 * 可见范围（**与 `MemoryScope` 是同一个类型**，不并行第二套）。
 *
 * 说明：`src/core/life/` 与出站检查也需要表达"谁能看到"，为了可读性保留这个别名；
 * 任何一侧新增取值必须同时是另一侧的取值。缺省**不是**"公开"：缺省按最严格处理
 * （`contact_private` 且无归属联系人 ⇒ 不可召回）。
 */
export type VisibilityScope = MemoryScope

/**
 * 可见范围约束的载体。
 *
 * 作用域：凡是能产生"可被谁看到"的实体（记忆、生活事件、分享记录）都带一个它。
 */
export interface VisibilityConstraint {
  readonly scope: MemoryScope
  /** 作用域所属的联系人/会话；`scope` 为 `contact_private` 时必填。 */
  readonly ownerContactId?: ContactId
  /** 作用域所属会话；`scope` 为 `group_public` 时必填。 */
  readonly ownerConversationId?: ConversationId
}

/**
 * 平台族（**八值**，M42 由三值扩展而来）。
 *
 * 作用域：**识别键层面**只需要回答"这是哪个平台的人"，不需要区分 NapCat 还是 SnowLuma。
 * 与 `Platform`（四值，含接入实现）的关系：`qq-napcat` 与 `qq-snowluma` 都属于 `qq`。
 * 冻结原因：记忆与联系人表按平台族建索引，通道层按 `Platform` 分端点，两者不能互相顶替。
 *
 * 为什么从三值扩到八值：面板要显示"8 个平台各绑没绑"，而"有哪 8 个"这件事
 * 已经由 `src/core/platform/registry.ts` 的 `PLATFORM_IDS` 定义过一次 —— 平台族是
 * 那份清单在识别键层面的名字，不该再存在第二份三值清单（两份清单必然漂移）。
 *
 * **能力差异要说清**：`qq` / `bilibili` 有真实识别键；`wechat` 有识别键但拿不到头像；
 * 其余 5 个平台当前**没有任何协议端**，它们的"绑定状态"只能是未绑定
 * （识别键用 `PendingPlatformKey` 占位，不伪造账号）。
 */
export type PlatformFamily =
  | 'qq'
  | 'wechat'
  | 'bilibili'
  | 'xiaohongshu'
  | 'douyin'
  | 'zhihu'
  | 'xiaoheihe'
  | 'tieba'

/** 别名引用的短名（与 `AliasRecord` 同形，不另立字段）。 */
/** 别名引用的短名（与 `AliasRecord` 同形，不另立字段）。作用域：`ContactRef.aliases`。失败语义：别名不能用于建立身份。 */
export type AliasRef = AliasRecord

/**
 * 联系人引用（给记忆/生活模块用的轻量视图）。
 *
 * 作用域：跨模块传"这是哪个联系人"时用它，避免每次传整个 `Contact`。
 * 关键设计（冻结，§05.6）：`aliases` 与 `bindRevision` 是**两件事**——
 * - `aliases` 是展示性标识的历史轨迹，追加不改写；
 * - `bindRevision` 是绑定关系（识别键集合、核验状态、可见范围）的修订号，任何绑定变化递增。
 * 标识变更**不改写历史记录**，只追加别名并递增修订号；所以二者不能塞进一个字段。
 */
export interface ContactRef {
  readonly contactId: ContactId
  /** 该联系人所属的平台族（一个联系人可跨族，见 `CrossPlatformLink`；此处给主平台）。 */
  readonly platform: PlatformFamily
  readonly aliases: readonly AliasRef[]
  /** 绑定修订号（单调递增，用于判断本地缓存/索引是否过期，§09.15）。 */
  readonly bindRevision: Revision
}

/**
 * 受众上下文（`resolveVisibleScopes()` 的输入，§05.8–§05.10、§10.12）。
 *
 * 作用域：服务端据此与本会话可见集合**求交**；调用方（含面板）传入的范围只能收窄不能放宽。
 * 失败语义：缺 `role` 或 `sessionId` 视为未鉴权，返回 `UNAUTHORIZED`，不得按 `guest` 静默放行。
 */
export interface AudienceContext {
  /** 宿主 DSH 会话 id（第 5 层）；面板来源用 `'panel'` 前缀的自有会话键。 */
  readonly sessionId: string
  readonly personaId: string
  readonly worldId: string
  /** 平台；`panel` 表示来自管理面板（已过鉴权入口）。 */
  readonly platform: PlatformFamily | 'panel'
  readonly contactId?: string
  readonly groupId?: string
  readonly role: AudienceRole
}

/**
 * 跨平台关系合并（§05.7）。
 *
 * 作用域：把 B站昵称、QQ 号、微信号判为同一个人之后的关系记录。
 * 失败语义（**冻结**）：只能由显式确认产生；同名、相同数字串、模型推测**一律不得**自动合并。
 * 因此本类型的 `confirmedBy` 是必填，缺它就无法构造一个合法合并。
 */
export interface CrossPlatformLink {
  readonly contactId: ContactId
  /** 参与合并的识别键（至少两条，且来自不同平台）。 */
  readonly identities: readonly PlatformIdentityKey[]
  /** 确认人：管理端操作者标识（人工确认），或 `'owner-migration'`（旧数据迁移且已人工复核）。 */
  readonly confirmedBy: string
  readonly confirmedAt: IsoTime
  /** 合并后的联系人修订号。拆分时递增（§05.13）。 */
  readonly revision: Revision
  /** 拆分时间；拆分后本条只作历史。 */
  readonly splitAt?: IsoTime
}
