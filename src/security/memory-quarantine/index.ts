/**
 * 安全 · 记忆防污染出口（§06.11）
 *
 * 作用域：抽取候选进正式表前的审核闸门；不写记忆存储（那是 M3-C 的职责）。
 */
export type { QuarantineCategory, QuarantineResult, QuarantineVerdict } from './candidate.ts'
export { assertNoRuleAuthority, screenCandidate } from './candidate.ts'
