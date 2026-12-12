/**
 * 安全 · 审计与脱敏（§06.10 §13.5 §06.14）
 *
 * 作用域：安全事件的记录出口（拒绝、权限变更、出站核对、污染候选），以及**所有**进入日志/
 * 面板/诊断文本的脱敏。
 *
 * 三条硬规则（冻结）：
 * 1. **不把聊天全文当诊断日志**：审计记录只允许摘录（≤120 字）+ 哈希 + 长度，禁止整段正文；
 * 2. **凭据、路径、账号标识必须脱敏**：token/key/JWT/私钥、绝对路径、手机号、身份证样式、
 *    邮箱、`wxid`/`peer id` 一律打码；
 * 3. **脱敏发生在记录时，不是展示时**：展示时才脱敏意味着明文已经落盘，等于没做。
 *
 * 失败语义：脱敏函数不得抛异常（正则失败也要返回原文的安全子串）；审计 `record()` 失败
 * **不得**影响被审计的业务路径（审计是旁路，不是前置条件）。
 * 超时行为：同步；`record()` 若接了慢速管道由实现自行排队，不计入业务超时。
 */
import type { CallPath } from '../authorization/policy.ts'

/** 脱敏档位。 */
export interface RedactionOptions {
  /** 摘录上限（字符）。默认 120。 */
  readonly maxExcerptChars?: number
  /** 是否保留绝对路径的盘符（默认 false，只保留 `<path>`）。 */
  readonly keepDrive?: boolean
}

/** 凭据样式（命中即整段替换）。 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /\b[Aa]ccess[_-]?[Tt]oken\s*[:=]\s*[A-Za-z0-9._-]{8,}/g,
]

const PII_PATTERNS: readonly RegExp[] = [
  /\b1[3-9]\d{9}\b/g, // 中国大陆手机号
  /\b[\w.+-]+@[\w-]+\.[\w.-]{2,}\b/g, // 邮箱
  /\b\d{17}[\dXx]\b/g, // 身份证样式
  /\bwxid_[A-Za-z0-9_-]+/gi, // 微信内部 id
  /\bwx:[A-Za-z0-9_@.-]+/g, // 桥接层 chatId 样式
]

/** Windows 绝对路径（含中文目录）。 */
const WIN_PATH = /\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]*/g
/** POSIX 绝对路径（避免把 URL 的 `//host` 当路径）。 */
const POSIX_PATH = /(?<![\w:/>])\/(?:[\w.@+-]+\/){1,}[\w.@+-]*/g

/**
 * 脱敏一段文本。
 *
 * 作用域：审计记录、诊断页、错误消息、出站泄露检查前的规范化。
 * 失败语义：不抛异常；无法脱敏的部分按"整段丢弃"处理（宁缺勿泄）。
 * 超时行为：同步纯函数。
 */
export function redactText(input: string, options: RedactionOptions = {}): string {
  let output = input
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, '<secret>')
  for (const pattern of PII_PATTERNS) output = output.replace(pattern, '<pii>')
  output = output.replace(WIN_PATH, options.keepDrive === true ? '<path>' : '<path>')
  output = output.replace(POSIX_PATH, '<path>')
  const limit = options.maxExcerptChars ?? 120
  if (output.length > limit) output = `${output.slice(0, limit)}…(${input.length} chars)`
  return output
}

/** 32 位哈希（非加密用途，只做"同文判定"，不可逆）。 */
export function fingerprint(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 审计记录（只允许这些字段，**没有** `body` / `content`）。
 *
 * 语义：禁止聊天全文；需要定位时用 `excerpt`（已脱敏、≤120 字）+ `bodyHash` + `bodyChars`。
 */
export interface AuditRecord {
  readonly kind:
    | 'tool-denied'
    | 'tool-allowed'
    | 'outbound-denied'
    | 'outbound-uncertain'
    | 'permission-changed'
    | 'memory-quarantined'
    | 'context-tagged'
    | 'admin-operation'
  readonly at: string
  readonly subject: string
  readonly code?: string
  readonly reason?: string
  readonly toolName?: string
  /** 调用路径（§06.9 四条路径同源校验的证据）。 */
  readonly path?: CallPath
  readonly scope?: string
  readonly traceId?: string
  /** 已脱敏摘录（≤120 字）。 */
  readonly excerpt?: string
  /** 正文长度与哈希（用于"同文比对"，不做内容留存）。 */
  readonly bodyChars?: number
  readonly bodyHash?: string
  /** 权限变更前后（仅 `permission-changed`）。 */
  readonly before?: string
  readonly after?: string
}

/** 审计出口。 */
export interface AuditSink {
  record(record: AuditRecord): void
}

/**
 * 构造一条审计记录并强制脱敏。
 *
 * 作用域：所有安全模块的拒绝/变更事件。
 * 失败语义：不抛异常；`excerpt` 一定经过 `redactText()`。
 * 超时行为：同步。
 */
export function makeAuditRecord(
  input: Omit<AuditRecord, 'at' | 'excerpt'> & { readonly at?: string; readonly excerpt?: string },
): AuditRecord {
  const record: AuditRecord = {
    ...input,
    at: input.at ?? new Date().toISOString(),
    ...(input.excerpt === undefined ? {} : { excerpt: redactText(input.excerpt) }),
  }
  return record
}

/**
 * 内存审计出口（测试与无宿主场景用）。
 *
 * 作用域：单元测试与冷启动；生产必须换成落盘/宿主管道实现（M3 面板读它）。
 */
export class InMemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = []

  record(record: AuditRecord): void {
    this.records.push(record)
  }

  /** 按 kind 过滤（测试断言用）。 */
  byKind(kind: AuditRecord['kind']): readonly AuditRecord[] {
    return this.records.filter((item) => item.kind === kind)
  }
}

/**
 * 断言一条记录里没有聊天全文（自检用，M4 验收可跑）。
 *
 * 失败语义：返回违规原因数组；空数组表示通过。
 * 超时行为：同步。
 */
export function assertNoChatBody(records: readonly AuditRecord[]): readonly string[] {
  const violations: string[] = []
  for (const record of records) {
    if (record.excerpt !== undefined && record.excerpt.length > 160) {
      violations.push(`${record.kind} 的 excerpt 过长（${record.excerpt.length} > 160）`)
    }
    if (!('body' in record) && !('content' in record)) continue
    violations.push(`${record.kind} 带了正文字段`)
  }
  return violations
}
