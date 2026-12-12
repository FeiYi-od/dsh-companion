/**
 * 公共契约 · Provider 通用形状（§03.2 §03.3 §03.7）
 *
 * 作用域：五个 Provider 接口的共同部分。所有 Provider 都必须能回答三个问题：
 * 我是什么版本、我现在健不健康、我声明支持哪些子能力。
 *
 * 失败语义：`describe()` 不得失败（纯静态信息）；`health()` 不得抛出，只能返回快照。
 * 超时行为：`health()` 自带 `probeTimeoutMs`；超时返回 `state: 'unknown'` + `reason: 'timeout'`。
 */
import type { CapabilityDescriptor, CapabilityStatus } from '../capabilities.ts'
import type { ContractVersion, HealthSnapshot, IsoTime } from '../common.ts'

/**
 * Provider 描述。
 *
 * 作用域：注册与版本协商（§03.3）。
 * 失败语义：`interfaceVersion` 不在宿主接受范围内时，注册方必须拒绝注册并把状态落成
 * `faulted`，而不是加载后运行期才炸。
 */
export interface ProviderDescriptor {
  /** Provider 实例 ID（同一包可以注册多个实例）。 */
  readonly providerId: string
  /** 展示名。 */
  readonly label: string
  /** Provider 种类。 */
  readonly kind: 'channel' | 'memory' | 'schedule' | 'persona' | 'media'
  /** 实现的契约版本。 */
  readonly interfaceVersion: ContractVersion
  /** 该 Provider 声明的能力（每个能力都有自己的七态状态）。 */
  readonly capabilities: readonly CapabilityDescriptor[]
  /** 注册时间。 */
  readonly registeredAt: IsoTime
}

/**
 * Provider 的可用性视图。
 *
 * 作用域：面板「扩展页」与调用前的可用性判断。
 * 语义：**只读快照**。要感知变化请订阅各自 Provider 的变更通知后重新拉取（§03.8）。
 */
export interface ProviderAvailability {
  readonly providerId: string
  readonly health: HealthSnapshot
  readonly capabilities: readonly CapabilityStatus[]
}
