/**
 * 安全 · 上下文标记出口（§06.2 §06.3）
 *
 * 作用域：Prompt 装配与记忆写入前的打标入口。别绕过它直接拼字符串。
 */
export type { ContextTag, SectionPurpose, TaggedBlock } from './trust.ts'
export { checkSectionFit, detectSpoof, escapeMarkers, hasInstructionAuthority, renderMarked, tagExternal } from './trust.ts'
