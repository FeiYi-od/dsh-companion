/**
 * 公共契约 · 基础类型
 *
 * 作用域：全仓库共享的标识、结果、错误、取消、分页与变更通知形状。本文件**只放类型与
 * 常量**，没有任何运行时逻辑，也不导入任何 DSH SDK 包（§03.1、`docs/architecture.md`
 * 的依赖方向）。`core/**` 与 `channels/**` 都从这里取公共词汇，避免各自私有定义。
 *
 * 失败语义：本文件不产生失败，只定义"失败长什么样"。实现方一律用 `Result<T>` 返回可预期的
 * 业务失败，用 `throw` 只表达编程错误（契约违例），不要用异常传递业务失败。
 *
 * 超时行为：本文件不实现超时。凡接受 `CallOptions` 的接口，都必须遵守：
 * 1. `timeoutMs` 是**本层承诺的上界**，实现必须自己计时并主动中止，不依赖调用方；
 * 2. 触发超时返回 `Result` 失败且 `error.code === 'TIMEOUT'`，不得抛出；
 * 3. 超时一旦发生，实现不得在后台继续写入（写入类接口必须核对 `UNCERTAIN_RESULT` 语义）；
 * 4. 宿主 `dsh-tools` 的工具定义 `timeoutMs` 只是声明、注册表不强制（已核验，
 *    见 `docs/baseline-and-sources.md` §6.4），所以超时一律由本项目自己包装实现。
 */

/** 品牌化类型：给 `string` 加编译期标签，防止把 ContactId 当 EndpointId 传。 */
declare const companionBrand: unique symbol

/**
 * 编译期品牌。
 *
 * 作用域：仅类型层；运行时就是原始 string，`as` 断言只在边界（解析外部数据）处使用。
 */
export type Brand<T, Tag extends string> = T & { readonly [companionBrand]: Tag }

/** 全局唯一的活动 Bot 身份（§05.1、§05.2：一个安装实例最多一个活动身份）。 */
/** 第 1 层：全局唯一活动 Bot 身份标识（§05.1）。作用域：人设、生活世界、记忆分区的根。失败语义：无（纯标识）。 */
export type BotIdentityId = Brand<string, 'BotIdentityId'>

/** 平台 Bot 账号（某个平台上的登录账号）。与 `BotIdentityId` 是两层，见 `identity.ts`。 */
/** 第 2 层：平台 Bot 账号标识。作用域：一个身份在某平台的登录账号，与端点一对一。失败语义：无。 */
export type BotAccountId = Brand<string, 'BotAccountId'>

/** 端点实例（一条具体的传输端点，含传输角色），见 `endpoints.ts`。 */
/** 端点实例标识（含传输角色）。作用域：事件、能力状态、出站回执的寻址单位。失败语义：无。 */
export type EndpointId = Brand<string, 'EndpointId'>

/** 本地联系人稳定 ID（三个平台的识别键都挂到它上面，§05.6）。 */
/** 第 3 层：本地联系人稳定 ID。作用域：三平台识别键的归属目标；改名不改变它。失败语义：无。 */
export type ContactId = Brand<string, 'ContactId'>

/** 会话标识：私聊或群聊，见 `identity.ts` 的 `ConversationRef`。 */
/** 第 4 层：会话（私聊/群聊/频道）标识。作用域：队列分区与投递目标。失败语义：无。 */
export type ConversationId = Brand<string, 'ConversationId'>

/** 平台消息记录的本地 ID（弱引用的目标），不是协议 message_id。 */
/** 本地消息记录 ID。作用域：引用关系（`ReplyRelation.replyTo`）的弱引用目标，不是协议 message_id。失败语义：无。 */
export type LocalMessageId = Brand<string, 'LocalMessageId'>

/** 宿主 DSH 的 session id（与上面的本地标识完全独立，§05.1 第五层）。 */
/** 第 5 层：宿主 DSH 会话 ID。作用域：Agent 会话绑定；不得当业务主键。失败语义：无。 */
export type DshSessionId = Brand<string, 'DshSessionId'>

/** 生活账本事件 ID。 */
/** 生活账本事件 ID。作用域：`LifeFact` / `ActivityRecord` 的主键。失败语义：无。 */
export type LifeEventId = Brand<string, 'LifeEventId'>

/** 记忆记录 ID。 */
/** 记忆记录 ID。作用域：记忆召回、修正、删除的主键。失败语义：无。 */
export type MemoryId = Brand<string, 'MemoryId'>

/** 生活世界内的虚构角色 ID（家人/朋友/同事），与真实联系人严格分开（§08.6）。 */
/** 世界内虚构角色 ID（家人/朋友/同事）。作用域：与真实联系人严格分开（§08.6）。失败语义：无。 */
export type WorldActorId = Brand<string, 'WorldActorId'>

/**
 * RFC3339 时间戳字符串，UTC，毫秒精度（例：`2026-11-06T02:21:37.000Z`）。
 *
 * 作用域：跨模块传输的时间一律用这个字符串形状，不传 `Date` 对象——避免 JSON 往返与时区歧义。
 * 实现必须在写入账本前统一成 UTC；展示层负责本地化。
 */
export type IsoTime = string

/**
 * 聚合修订号：同一聚合根（生活账本、人设、绑定关系）内单调递增。
 *
 * 作用域：并发与冲突检测（§05.11）。实现必须在**提交时**比较并递增，写入方不得自行设定。
 * 语义：`0` 表示尚未产生任何提交的初始态。
 */
export type Revision = number

/** 契约版本号：接口描述自身的语义版本（§03.1、§03.3 的版本协商）。 */
/** 契约版本号（`major.minor.patch`）。作用域：§03.3 版本协商；不支持即 `faulted`。失败语义：无。 */
export type ContractVersion = `${number}.${number}.${number}`

/** 取消信号。平台标准类型（Node 24 / 浏览器都有），无需依赖 DSH。 */
/** 取消信号别名（平台标准 `AbortSignal`）。作用域：所有 Provider 调用的取消入口。超时行为：与 `timeoutMs` 配合，触发后实现必须尽快中止。 */
export type CancellationSignal = AbortSignal

/**
 * 一次接口调用的通用控制参数。
 *
 * 作用域：所有 Provider 接口的最后一个参数，统一承载取消、超时、追踪。
 * 失败语义：信号触发时实现必须尽快中止并返回 `CANCELLED`；已经产生副作用的调用要按
 * `UNCERTAIN_RESULT` 处理，不允许静默重试。
 * 超时行为：`timeoutMs` 缺省由实现自报默认值并写进 JSDoc，**不允许"不超时"**。
 */
export interface CallOptions {
  /** 取消信号；触发后实现不得再写入任何持久状态。 */
  readonly signal?: CancellationSignal
  /** 本层承诺的等待上界（毫秒）。 */
  readonly timeoutMs?: number
  /** 追踪 ID，用于审计与可观测（§13.4）。 */
  readonly traceId?: string
  /** 调用方标识，用于审计记录"谁发起的"（§06.9 多调用路径同源校验）。 */
  readonly caller?: CallerRef
}

/**
 * 调用方描述。
 *
 * 作用域：§06.9 要求原生工具 / PTC / MCP / 后台任务 / 面板操作 / 直接 Provider 调用遵守
 * 同一服务层权限，因此每次调用都必须能说明自己来自哪条路径。
 */
export interface CallerRef {
  /** 调用路径种类。`panel` 表示管理面板（已过鉴权入口）。 */
  readonly kind: 'native-tool' | 'ptc' | 'mcp' | 'background' | 'panel' | 'channel' | 'internal'
  /** 发起调用的主体标识（例如工具名、面板操作者、调度任务 ID）。 */
  readonly subject: string
}

/**
 * 错误码。
 *
 * 作用域：所有公开接口的失败都用这套码，禁止各模块自造字符串（否则面板无法归类）。
 * 说明：`UNCERTAIN_RESULT` 表示"调用可能已生效但未拿到确认"，调用方**不得盲目重试**（§04.8、§09.11）。
 */
export type CompanionErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_SCOPE'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'CONFLICT_REVISION'
  | 'ILLEGAL_STATE'
  | 'UNSUPPORTED_CAPABILITY'
  | 'UNAVAILABLE'
  | 'DEGRADED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'BACKEND_ERROR'
  | 'UNCERTAIN_RESULT'

/**
 * 结构化错误。
 *
 * 作用域：跨模块传递的失败信封。
 * 失败语义：这是"失败"的载体，本身不是异常。
 * 超时行为：由 `code === 'TIMEOUT'` 表达，`retryable` 必须为 `true`（幂等读路径）或
 * `false`（写入路径，先走不确定态判定）。
 */
export interface CompanionError {
  readonly code: CompanionErrorCode
  /** 面向开发者的一句话说明；不得包含凭据、正文或个人信息（§13.5）。 */
  readonly message: string
  /** 是否允许自动重试。实现按"操作是否幂等"判定，不看错误是否严重。 */
  readonly retryable: boolean
  /** 建议重试间隔（毫秒）；`retryable` 为 false 时忽略。 */
  readonly retryAfterMs?: number
  /** 相关资源标识，便于面板定位。 */
  readonly resource?: string
  /** 结构化细节，只放非敏感字段。 */
  readonly detail?: Readonly<Record<string, string | number | boolean>>
}

/** 成功分支。 */
/** 成功分支。作用域：`Result` 的一半。失败语义：不适用。超时行为：不适用。 */
export interface ContractSuccess<T> {
  readonly ok: true
  readonly value: T
}

/** 失败分支。 */
/** 失败分支。作用域：`Result` 的另一半，必须带结构化 `error`。失败语义：不得返回半成功。超时行为：超时即 `code: TIMEOUT`。 */
export interface ContractFailure {
  readonly ok: false
  readonly error: CompanionError
}

/**
 * 契约结果类型。
 *
 * 作用域：所有公开 Provider 方法的返回形状。
 * 失败语义：`ok: false` 时必须带 `error`；实现不得返回"半成功"。
 * 超时行为：超时是 `ok: false` + `code: 'TIMEOUT'`。
 */
export type Result<T> = ContractSuccess<T> | ContractFailure

/**
 * 分页请求。
 *
 * 作用域：所有列表型公开接口（§03.8：分页与变更通知）。
 * 失败语义：`cursor` 无效时返回 `INVALID_ARGUMENT`，不得静默从头开始。
 * 超时行为：单页查询必须自行限时；不得因为翻页把超时累积到调用方。
 */
export interface PageRequest {
  /** 上一次返回的 `nextCursor`；首次请求省略。 */
  readonly cursor?: string
  /** 本页最多返回条数，实现自报上限。 */
  readonly limit: number
}

/** 分页响应。 */
/** 分页响应。作用域：所有列表型公开接口。失败语义：`nextCursor` 缺失表示末页，不得伪造。超时行为：单页查询各自限时。 */
export interface Page<T> {
  readonly items: readonly T[]
  /** 还有下一页时给出；没有则省略。 */
  readonly nextCursor?: string
  /** 当前筛选条件下的总数量，未知时省略。 */
  readonly total?: number
}

/** 取消订阅函数。 */
/** 取消订阅函数。作用域：所有 `subscribe*` 的返回值。失败语义：重复调用必须幂等无副作用。超时行为：同步返回。 */
export type Unsubscribe = () => void

/**
 * 变更通知（只读订阅）。
 *
 * 作用域：§03.8 要求扩展不直读核心数据库，只能通过公开服务接口 + 变更通知感知变化。
 * 使用约定（**已冻结**，用于回答 dev-channels 的提问）：对外暴露的能力状态与聚合快照一律
 * **只读快照**；调用方不得持有可变引用去改内部状态，只能订阅变更后重新拉取。
 * 失败语义：监听器抛异常不得影响其他监听器与生产方；生产方必须隔离。
 * 超时行为：通知本身同步尽力投递，不阻塞写路径；慢消费者由实现自行排队或丢弃并计数。
 */
export interface ChangeFeed<T> {
  subscribe(listener: (change: T) => void): Unsubscribe
}

/** 变更种类。 */
/** 变更种类四值。作用域：`ChangeEvent` 的分类字段。失败语义：无。 */
export type ChangeKind = 'created' | 'updated' | 'deleted' | 'state-changed'

/**
 * 通用变更事件。
 *
 * 作用域：`ChangeFeed` 的载荷；携带修订号，让消费方判断是否漏事件。
 */
export interface ChangeEvent {
  readonly kind: ChangeKind
  /** 聚合种类，例如 `'life-fact' | 'memory' | 'capability' | 'identity-binding'`。 */
  readonly aggregate: string
  /** 聚合实例 ID（字符串化，避免把品牌类型塞进通用通道）。 */
  readonly id: string
  /** 变更后的修订号。 */
  readonly revision: Revision
  readonly at: IsoTime
}

/**
 * 上下文预算。
 *
 * 作用域：装配 Prompt 或召回记忆时给"最多塞多少"的硬上界（§02.8、§09.6）。
 * 失败语义：超预算时实现必须裁剪并给出 `truncated: true`，不得静默截断正文中间。
 */
export interface ContextBudget {
  /** 最多条目数。 */
  readonly maxItems: number
  /** 最多字符数（按 Unicode 码点计，不按字节）。 */
  readonly maxChars: number
}

/** 裁剪结果信封。 */
/** 预算裁剪结果。作用域：按 `ContextBudget` 装配后的返回。失败语义：裁剪不算失败，须置 `truncated`。超时行为：裁剪本身必须同步完成。 */
export interface BudgetedList<T> {
  readonly items: readonly T[]
  readonly usedChars: number
  readonly truncated: boolean
}

/** 健康状态（§03.3 健康探测）。 */
/** 健康四态。作用域：Provider / 端点 / 服务的健康快照取值；`unknown` 表示本进程内还没探测过。失败语义：无。 */
export type HealthState = 'healthy' | 'degraded' | 'unhealthy' | 'unknown'

/**
 * 健康快照。
 *
 * 作用域：Provider / 端点 / 服务对外暴露的只读健康信息。
 * 失败语义：探测失败不得抛出，返回 `state: 'unknown'` 并填 `reason`。
 * 超时行为：探测自身必须有超时；超时按 `state: 'unhealthy'` + `reason: 'timeout'` 记。
 */
export interface HealthSnapshot {
  readonly state: HealthState
  /** 最近一次探测时间。 */
  readonly probedAt: IsoTime
  /** 人类可读原因，已脱敏。 */
  readonly reason?: string
}
