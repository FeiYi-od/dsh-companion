/**
 * 公共契约 · ChannelProvider（§03.2 §04）
 *
 * 作用域：把任意消息通道（NapCat / SnowLuma / 微信桥 / B站适配器）收敛成同一组方法，
 * 让会话层不需要知道 OneBot 的存在。**通道层只负责传输与端点状态**，不负责决定发给谁、
 * 也不负责写记忆。
 *
 * 失败语义：所有方法返回 `Result`；`send()` 的失败必须区分"确定没发出"（`failed`）与
 * "可能已发出"（`uncertain`），后者通过 `OutboundReceipt.state` 表达，**不得**直接抛错或重试。
 *
 * 超时行为：`send()` 默认超时由实现自报（建议 10s，需在实现 JSDoc 写明）；超时落
 * `uncertain` + `uncertaintyReason: 'timeout'`。`probe()` 默认 5s，超时记 `faulted`。
 */
import type { CallOptions, ChangeFeed, EndpointId, Result, Unsubscribe } from '../common.ts'
import type { Endpoint, EndpointSelector, EndpointState } from '../endpoints.ts'
import type { EventEnvelope, OutboundIntent, OutboundReceipt } from '../events.ts'
import type { ProviderAvailability, ProviderDescriptor } from './base.ts'

/**
 * 通道 Provider。
 *
 * 作用域：一个 Provider 实例可以承载多个端点（同一实现的多条连接），但一个端点只属于一个
 * 账号（见 `endpoints.ts`）。
 */
export interface ChannelProvider {
  /** 静态描述；不得失败。 */
  describe(): ProviderDescriptor

  /** 可用性快照（只读）；不得失败。 */
  availability(options?: CallOptions): Promise<Result<ProviderAvailability>>

  /**
   * 枚举本 Provider 负责的端点。
   *
   * 失败语义：查询失败返回 `UNAVAILABLE`，不返回空数组冒充"没有端点"。
   * 超时行为：由 `options.timeoutMs` 约束，默认 3s。
   */
  listEndpoints(selector?: EndpointSelector, options?: CallOptions): Promise<Result<readonly Endpoint[]>>

  /**
   * 端点运行状态（只读快照）。
   *
   * 失败语义：未知端点返回 `NOT_FOUND`；探测未做过返回 `health.state === 'unknown'`。
   * 超时行为：默认 3s；超时返回 `TIMEOUT`，不得回退到上一次快照冒充当前状态。
   */
  getEndpointState(endpointId: EndpointId, options?: CallOptions): Promise<Result<EndpointState>>

  /**
   * 主动探测端点能力（登录状态、事件字段、媒体行为、扩展 action）。
   *
   * 失败语义：探测失败要落成能力状态 `faulted` 并保留原因（§03.4），不是返回"不支持"。
   * 超时行为：默认 5s；超时记 `probe-timeout`。
   */
  probe(endpointId: EndpointId, options?: CallOptions): Promise<Result<EndpointState>>

  /**
   * 投递一条出站意图。
   *
   * 作用域：目标会话必须由可信绑定给出（调用方负责校验，§06.13）；本方法不做受众判定。
   * 失败语义：明确失败返回 `state: 'failed'`；**结果不确定返回 `state: 'uncertain'`，调用方
   * 不得据此重发**（§04.8）。重复 `intentKey` 必须幂等。
   * 超时行为：默认 10s；超时 → `uncertain` + `uncertaintyReason: 'timeout'`。
   */
  send(intent: OutboundIntent, options?: CallOptions): Promise<Result<OutboundReceipt>>

  /**
   * 订阅入站事件。
   *
   * 作用域：通道层是**唯一**的事件生产方；多个消费者可以订阅，但去重由 `dedupeKey` 统一裁决。
   * 失败语义：监听器异常必须被隔离，不得影响其他订阅者与传输本身。
   * 超时行为：投递是同步尽力；慢消费者由实现排队或丢弃并计数，不阻塞传输。
   */
  subscribeIngress(listener: (event: EventEnvelope) => void): Unsubscribe

  /**
   * 订阅出站回执变化（含 `uncertain` → `acked/failed` 的核对结果）。
   *
   * 失败语义：回执丢失时不得伪造终态；`uncertain` 会一直保留直到核对完成。
   */
  subscribeReceipts(listener: (receipt: OutboundReceipt) => void): Unsubscribe

  /** 能力状态变更通知（只读快照 + 通知，见 `capabilities.ts`）。 */
  readonly capabilityChanges: ChangeFeed<{ readonly capabilityId: string }>
}
