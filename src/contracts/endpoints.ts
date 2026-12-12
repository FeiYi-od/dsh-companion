/**
 * 公共契约 · 端点与传输角色（§04.2 §04.3 §04.9）
 *
 * 作用域：回答"这条连接是哪个端点、它负责收还是发、它用哪一种传输"。通道层、能力状态、
 * 出站回执、鉴权与心跳全部按本文件的维度组织。
 *
 * **命名冻结**：`transportRole` 的四个取值直接采用 OneBot 生态的端点名
 * `HTTP-API` / `WS-IN` / `WS-OUT` / `HTTP-REPORT`，**不使用"正向 / 反向 WebSocket"**这类相对说法。
 * 原因（实测依据见 `docs/channel-capability-matrix.md` §1）：NapCat 把自己配置里的 `wsServers`
 * 叫作正向、`wsClients` 叫作反向，与"我方作为客户端/服务端"的视角正好相反；一旦契约里出现
 * 正/反二字，鉴权与连接状态机必然串味。
 *
 * 失败语义：`EndpointId` 必须唯一定位一条端点实例；一个端点只能绑定一个 `BotAccountId`
 * （SnowLuma 支持多账号并行、NapCat 一 QQ 一配置，所以是"多端点对一账号"的反方向不成立）。
 * 端点状态查询失败返回 `Result` 失败，不得返回"看起来正常"的默认值。
 *
 * 超时行为：本文件只是类型。端点探测与 action 调用必须自行限时（§03.7）；超时按
 * `TIMEOUT` 返回，且不得把超时当"失败"直接重发（§04.8 不确定态）。
 */
import type { BotAccountId, EndpointId, HealthSnapshot, IsoTime } from './common.ts'
import type { Platform } from './identity.ts'

/**
 * 传输角色（四值，冻结）。
 *
 * 语义（每条都要单独一套状态机，尤其注意第 2、3 条互不通用）：
 * 1. `HTTP-API`：我方作为**客户端**发 action，一问一答（NapCat `HTTP-API` / SnowLuma `httpServers`）。
 * 2. `WS-IN`：我方作为**客户端**连出去收事件，同一连接上也可发 action（NapCat `WS-IN` /
 *    SnowLuma `wsClients` + `role: Universal`）。
 * 3. `WS-OUT`：我方作为**服务端**接受协议端连入推事件（NapCat `WS-OUT` / SnowLuma `wsServers`）。
 *    这条方向的鉴权是"校验对端带来的 token"，心跳是"等对端心跳/主动探测"，退避是"等重连"，
 *    与 `WS-IN` 完全不同，**不得复用同一个连接状态机**（§04.3）。
 * 4. `HTTP-REPORT`：协议端主动 POST 事件到我的地址（NapCat `HTTP-REPORT` / SnowLuma `httpClients`），
 *    同一批事件可能重复投递，必须靠幂等键去重。
 */
export type TransportRole = 'HTTP-API' | 'WS-IN' | 'WS-OUT' | 'HTTP-REPORT'

/**
 * 端点角色能做什么（只读能力形状）。
 *
 * 作用域：避免调用方凭 `transportRole` 猜"这个端点能不能收事件/发 action"。
 * 失败语义：`canSendAction === false` 时调用发 action 必须立刻返回
 * `UNSUPPORTED_CAPABILITY`，而不是发出去等超时。
 */
export interface TransportCapabilities {
  /** 能否通过本端点发送 action。 */
  readonly canSendAction: boolean
  /** 能否通过本端点接收事件。 */
  readonly canReceiveEvent: boolean
  /** 请求-应答如何配对：HTTP 状态码 / `echo` 字段 / 无（单向推送）。 */
  readonly requestCorrelation: 'http-status' | 'echo' | 'none'
  /** 事件是否可能重复投递（多消费者或多端点）。 */
  readonly duplicateEventsLikely: boolean
}

/**
 * 端点实例。
 *
 * 作用域：通道层唯一可寻址单位；事件信封、能力状态、出站回执都带 `endpointId`。
 * 失败语义：构造时必须满足 `botAccountId` 唯一归属；运行时重复绑定视为配置错误，必须报
 * `ALREADY_EXISTS` 并拒绝激活，而不是后者覆盖前者。
 *
 * 安全：本类型**不携带凭据明文**。凭据只以引用形式出现（`credentialRef`），由宿主凭据存储
 * 持有（§04.9 连接凭据与正文分离、§13.5 日志脱敏）。
 */
export interface Endpoint {
  readonly endpointId: EndpointId
  readonly platform: Platform
  /** 该端点承载的 Bot 账号；一个端点一个账号，不允许为空。 */
  readonly botAccountId: BotAccountId
  readonly transportRole: TransportRole
  readonly transport: TransportCapabilities
  /** 人类可读名称（管理端展示用，不含凭据）。 */
  readonly displayName: string
  /** 凭据引用键（例如宿主凭据存储里的条目名）；不含 token 本身。 */
  readonly credentialRef?: string
  /** 监听/连接目标的可展示形式（host:port / URL 去掉 query 中的 token）。 */
  readonly target: string
  readonly createdAt: IsoTime
}

/**
 * 端点运行状态。
 *
 * 作用域：面板「安全与诊断」页与通道层自身的健康判断。
 * 失败语义：探测失败不得抛出，落成 `state` + `reason`；`lastErrorCode` 用公共错误码，
 * 便于按端点和传输角色聚合（回答"是哪条端点的鉴权失败"）。
 */
export interface EndpointState {
  readonly endpointId: EndpointId
  readonly transportRole: TransportRole
  /** 与公共 `HealthState` 对齐；`unknown` 表示本次进程内还没探测过。 */
  readonly health: HealthSnapshot
  /** 是否已完成鉴权（`WS-OUT` 是"对端是否带着有效 token 连进来"）。 */
  readonly authenticated: boolean
  /** 最近一次错误码（公共错误码），用于面板定位。 */
  readonly lastErrorCode?: string
  /** 最近一次收到事件的时间。 */
  readonly lastEventAt?: IsoTime
  /** 最近一次成功发送的时间。 */
  readonly lastSentAt?: IsoTime
  /** 连续失败次数（用于退避展示）。 */
  readonly consecutiveFailures: number
}

/**
 * 端点选择器。
 *
 * 作用域：能力状态与出站队列按"平台 × 传输角色"聚合时的查询条件（错误码要带这一维）。
 */
export interface EndpointSelector {
  readonly platform?: Platform
  readonly transportRole?: TransportRole
  readonly endpointId?: EndpointId
}
