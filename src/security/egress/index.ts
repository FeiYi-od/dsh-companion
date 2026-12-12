/**
 * 安全 · 出站检查出口（§06.13）
 *
 * 作用域：投递前的目标校验与泄露检查。通道层执行投递，本模块只裁决"能不能发、发给谁"。
 */
export type { EgressDecision, EgressDenyCode, EgressOrigin, TrustedBinding } from './outbound.ts'
export { adviseUncertainReceipt, decideOutbound } from './outbound.ts'
