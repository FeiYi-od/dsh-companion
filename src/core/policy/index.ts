/**
 * 策略层入口（`src/core/policy/`）。
 *
 * 边界：通用策略（有界延迟、忙碌判定），不含任何具体业务词汇。
 */
export {
  clampDeferral,
  deadlineExtensionSeconds,
  evaluateBusy,
  MAX_DEFERRAL_SECONDS,
} from './deferral.ts'
export type { BoundedRead, BusyStatus, ClampedDeferral, DeferralSpan } from './deferral.ts'
