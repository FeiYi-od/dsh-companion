/**
 * 安全 · 授权出口（§06.4 §06.5 §06.6 §06.7 §06.8 §06.12）
 *
 * 作用域：工具面收敛、参数授权、管理操作分流、主动行为防劫持。
 * 宿主接线在 `src/host/dsh/tool-guards.ts`（不在本文件）；这里只有策略与结构视图。
 */
export type { AdminDecision, AdminDenyCode, AdminOperation, CallerContext, EntryKind } from './admin.ts'
export { checkProactiveOrigin, decideAdminOperation } from './admin.ts'
export type { HostToolRegistry, InstalledGuards } from './host-binding.ts'
export { collaborativePreExecute, installCompanionGuards } from './host-binding.ts'
export type {
  CallPath,
  CompanionToolPolicy,
  DenyCode,
  QuotaLedger,
  ToolCallView,
  ToolDecision,
} from './policy.ts'
export { DEFAULT_COMPANION_POLICY, decideToolCall, isHardDenied, restrictFilter } from './policy.ts'
