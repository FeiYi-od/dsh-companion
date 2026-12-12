/**
 * 安全 · 审计出口（§06.10 §13.5）
 *
 * 作用域：脱敏与审计记录。**脱敏发生在记录时**，不要等到展示时才做。
 */
export type { AuditRecord, AuditSink, RedactionOptions } from './redact.ts'
export { assertNoChatBody, fingerprint, InMemoryAuditSink, makeAuditRecord, redactText } from './redact.ts'
