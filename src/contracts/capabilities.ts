/**
 * 公共契约 · 能力描述、注册状态与所有权（§03.3 §03.4 §03.5 §03.6）
 *
 * 作用域：任何"某个能力现在能不能用、为什么不能用、谁负责"的问题都查这里。
 * 三件事必须同时有答案，缺一不可：
 * 1. `state`：七态注册状态（§03.4）；
 * 2. `probeAt`：最近一次探测时间（没有它，面板无法解释状态是不是过期了）；
 * 3. `evidence`：证据等级（没有它，面板分不清"没验证过"和"确认不支持"）。
 *
 * 证据等级与 §01.7 的四级**对齐为同一套**，不并行第二套：`D1` 源码片段已核验、`D2` 文档候选、
 * `D3` 已通过契约测试、`D4` 已实机联调，另加 `D0` 表示**未验证**（§01.7 没有这一级，但
 * §03.4 的"已发现"与通道能力矩阵里的 D4 需要它，否则只能用缺省值表达，面板说不清）。
 * 与 `docs/channel-capability-matrix.md` 自有 D 标度的换算见 `docs/architecture.md` §5。
 *
 * 失败语义：探测失败不得把能力直接标成"不支持"，必须落成 `degraded`/`faulted` 并保留原因；
 * 不允许静默失败（§03.4 要求"不可用能力显式报状态"）。
 *
 * 超时行为：`probe` 类操作的超时由探测方自报并在 `probeTimeoutMs` 声明；超时记 `faulted`
 * 并把 `reason` 设为 `'probe-timeout'`，不得沿用上一次的成功状态装作健康。
 */
import type { ContractVersion, IsoTime, Revision } from './common.ts'

/**
 * 能力注册状态（七态，冻结）。
 *
 * 语义边界（越界即误用）：
 * - `installed`：包已安装，但宿主还没发现它（例如未激活/被 disabled）；
 * - `discovered`：宿主发现了 Provider/通道，尚未做接口适配；
 * - `adapted`：接口已适配（版本、方法签名对得上），但没验证权限；
 * - `authorized`：本底座已授予其所需权限/受众范围；
 * - `callable`：实际可调用（上面全部通过）。
 * - `degraded`：可调用但**降级**（缺可选能力/部分动作不支持/回退到只读）；
 * - `faulted`：不可调用（鉴权失败、版本不匹配、连接断开、探测超时等）。
 *
 * 只允许"向下"流动而不自动向上：`faulted → callable` 必须经过一次新的探测（§03.7 熔断后恢复）。
 */
export type CapabilityState =
  | 'installed'
  | 'discovered'
  | 'adapted'
  | 'authorized'
  | 'callable'
  | 'degraded'
  | 'faulted'

/**
 * 证据等级（与 §01.7 对齐，另加 `D0` = 未验证）。
 *
 * 语义：描述"我们凭什么断言这个状态"。
 */
export type EvidenceGrade = 'D0' | 'D1' | 'D2' | 'D3' | 'D4'

/**
 * 探测方式。
 *
 * 作用域：解释 `probeAt` 那次探测是怎么做的；通道能力矩阵里的一次性只读实测（其 D3）
 * 落在 `one-shot-probe`，不能等同于契约测试。
 */
export type ProbeMethod = 'none' | 'doc-read' | 'source-read' | 'one-shot-probe' | 'contract-test' | 'live-integration'

/**
 * 能力描述（静态部分）。
 *
 * 作用域：注册时确定、之后不变的部分。
 * 失败语义：`interfaceVersion` 与宿主声明的期望范围不符时，加载方必须把状态落成 `faulted`
 * 并给出 `UNSUPPORTED_CAPABILITY`，不得"试着调用看看"。
 */
export interface CapabilityDescriptor {
  /** 能力 ID，命名空间化，例如 `'memory.default'`、`'channel.napcat'`、`'media.tts'`。 */
  readonly id: string
  /** 人类可读名称。 */
  readonly label: string
  /** 能力种类，用于面板分组。 */
  readonly kind: 'channel' | 'memory' | 'schedule' | 'persona' | 'media' | 'security' | 'ui'
  /** 接口版本（§03.3 版本协商）。 */
  readonly interfaceVersion: ContractVersion
  /** 本能力声明的可选子能力（例如只读 Provider 没有 `write`），用于面板解释降级。 */
  readonly features?: readonly string[]
}

/**
 * 能力状态快照（动态部分，只读）。
 *
 * 作用域：面板「扩展页/安全诊断页」与调度前的可用性判断（§03.4）。
 * 失败语义：本快照是**不可变只读值**；要感知变化必须订阅 `ChangeFeed<CapabilityChange>` 后
 * 重新拉取（回答 dev-channels 的提问：端点能力状态是只读快照 + 变更通知，不是可变引用）。
 */
export interface CapabilityStatus {
  readonly capabilityId: string
  readonly state: CapabilityState
  /** 最近一次探测时间；`state === 'installed'` 时可缺省。 */
  readonly probeAt?: IsoTime
  /** 证据等级；缺省等价于 `D0`。 */
  readonly evidence?: EvidenceGrade
  /** 探测方式；缺省等价于 `'none'`。 */
  readonly probeMethod?: ProbeMethod
  /** 声明过的探测超时（毫秒）。 */
  readonly probeTimeoutMs?: number
  /** 状态原因（人类可读，已脱敏）；`degraded`/`faulted` 必填。 */
  readonly reason?: string
  /** 状态修订号；每次状态变化递增，供消费方判断是否漏事件。 */
  readonly revision: Revision
}

/** 能力状态变更事件。 */
/** 能力状态变更事件。作用域：`ChangeFeed` 的载荷，携带修订号供消费方判断漏事件。失败语义：不可变值，不承载拒绝原因。超时行为：同步尽力投递。 */
export interface CapabilityChange {
  readonly capabilityId: string
  readonly from: CapabilityState
  readonly to: CapabilityState
  readonly at: IsoTime
  readonly revision: Revision
}

/**
 * 能力所有权条目（§03.5）。
 *
 * 作用域：回答"这件事谁说了算"。同一作用域内，下列职责各自**只能有一个负责方**：
 * 回复、人格注入、记忆写入、记忆召回、主动唤醒。
 * 失败语义：检测到两个负责方时必须把两者都标 `faulted` 并拒绝裁决（不做"先到先得"），
 * 否则会出现双回复/双写记忆（§03.6 冲突处理）。
 */
export type CapabilityOwnershipRole =
  | 'reply'
  | 'persona-injection'
  | 'memory-write'
  | 'memory-recall'
  | 'proactive-wakeup'

/** 所有权登记项。 */
/** 所有权登记项。作用域：§03.5 唯一负责方表的数据形态；同一 `role + scope` 只能有一条。失败语义：重复登记即冲突，须双方标 `faulted`。超时行为：不适用。 */
export interface CapabilityOwnership {
  readonly role: CapabilityOwnershipRole
  /** 作用域键：`bot` / `contact:<id>` / `group:<id>` / `global`。 */
  readonly scope: string
  /** 负责方标识（模块名或 Provider id）。 */
  readonly owner: string
  /** 是否被显式让渡（例如外部记忆 Provider 接管写入）。 */
  readonly delegatedFrom?: string
  readonly registeredAt: IsoTime
}

/**
 * 冲突记录（§03.6）。
 *
 * 作用域：同名工具、bundle ID、HTTP 路由、UI 插槽、Prompt section、重复事件处理的冲突登记。
 * 失败语义：冲突未解决前，相关能力一律 `faulted`；面板必须能列出冲突双方与发现时间。
 */
export interface CapabilityConflict {
  readonly kind: 'tool-name' | 'bundle-id' | 'http-route' | 'ui-slot' | 'prompt-section' | 'duplicate-event'
  /** 冲突的资源键。 */
  readonly key: string
  /** 冲突双方。 */
  readonly parties: readonly string[]
  readonly detectedAt: IsoTime
  /** 是否已解决；解决方式与时间。 */
  readonly resolvedAt?: IsoTime
  readonly resolution?: string
}
