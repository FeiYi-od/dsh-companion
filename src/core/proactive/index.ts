/**
 * 主动层入口（`src/core/proactive/`）。
 *
 * 作用域：把"要不要现在开口"这件事收成一条队列 + 一套可配策略。
 * 本层不发送消息、不触碰通道：只产出 `DeliveryIntent`，由通道层执行后回报（§08.22）。
 */
export { DEFAULT_POLICY, decideDelivery, inWindow } from './policy.ts'
export type {
  ProactiveCandidate,
  ProactiveDecision,
  ProactivePolicyConfig,
} from './policy.ts'

export { ProactiveQueue } from './queue.ts'
export type { DeliveryIntent, QueueSnapshot, QueuedCandidate, TickInput, TickResult } from './queue.ts'

export { DEFAULT_RESPONSE_POLICY, shapeReply } from './response-policy.ts'
export type { LatencyHint, ReplyShaping, ReplyShapingInput, ResponsePolicyConfig } from './response-policy.ts'

// 有界延迟与忙碌判定的通用策略在 `core/policy`；这里重新导出，方便调用方一处取齐。
export { clampDeferral, deadlineExtensionSeconds, evaluateBusy, MAX_DEFERRAL_SECONDS } from '../policy/deferral.ts'
export type { BoundedRead, BusyStatus, DeferralSpan } from '../policy/deferral.ts'
