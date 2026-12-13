/**
 * 记忆核心 · 写入管线（§09.3 六步 + §06.11 防污染）
 *
 * 六步（顺序不可调换）：
 *   ① 抽取 extract —— 由调用方（回合结束的异步抽取）产出 `MemoryCandidate[]`；
 *   ② 结构校验 validate —— kind/scope/长度/时间归一化；失败 → `rejected(schema_invalid)`；
 *   ③ 来源关联 attribute —— **至少 1 条证据**，否则不落正式表；
 *   ④ 防污染 quarantine —— 注入模式、敏感字段、低信任来源写身份/关系/承诺；
 *   ⑤ 去重与冲突 dedupe —— `idem_key` 幂等、同 `fact_key` 取代、判不出新旧则并存为争议；
 *   ⑥ 持久化 persist —— 单事务写 memory + evidence + link + revision。
 *
 * **候选与正式记忆物理分离**（§06.11）：前五步只碰 `memory_candidate`，只有第 ⑥ 步才写 `memory`。
 * 这样"被拦下的候选"永远不会出现在召回里 —— 靠 `status` 字段在同一张表区分是做不到的，
 * 因为任何一处 `where status='active'` 漏写就会漏出去。
 *
 * 失败语义：单条候选失败不影响同批其他候选；返回逐条结果。
 * 超时行为：本模块同步执行；超时由上层按 `UNCERTAIN_RESULT` 处理（候选已落 `memory_candidate`，
 *          可用同一 `idempotencyKey` 重试，不会产生双份）。
 */
import type { DatabaseSync } from 'node:sqlite'

import type { EvidenceRef, TrustLevel } from '../../contracts/events.ts'
import type { MemoryCandidate } from '../../contracts/providers/memory.ts'
import type { MemoryScope } from '../../contracts/identity.ts'
import { truncateAtSentence } from './recall.ts'
import { toSearchSeg } from '../../infrastructure/storage/splitter.ts'
import { isoToMs, requireIsoToMs } from './time.ts'
import { contentHash } from './row.ts'

/** 九类记忆（与 DDL 的 check 约束一致）。 */
export const PIPELINE_KINDS = [
  'user_fact',
  'preference',
  'relationship',
  'promise',
  'shared_experience',
  'persona_autobiography',
  'life_event',
  'world_fact',
  'ephemeral_context',
] as const

/** 五分区（与契约 `MemoryScope` 一致）。 */
export const PIPELINE_SCOPES: readonly MemoryScope[] = [
  'bot-autobiography',
  'world-public',
  'contact_private',
  'group_public',
  'platform_interaction',
]

/** 单条候选的处理结果。 */
export type CandidateOutcome =
  | { readonly status: 'persisted'; readonly memoryUid: string; readonly revision: number; readonly merged: boolean }
  | { readonly status: 'rejected'; readonly code: string; readonly reason: string }
  | { readonly status: 'quarantined'; readonly code: string; readonly reason: string }
  | { readonly status: 'duplicate'; readonly memoryUid: string }

/** 一批候选的处理汇总。 */
export interface PipelineReport {
  readonly outcomes: readonly CandidateOutcome[]
  readonly persisted: number
  readonly rejected: number
  readonly quarantined: number
  readonly duplicates: number
}

/** 管线参数。 */
export interface WritePipelineOptions {
  readonly personaId?: string
  readonly worldId?: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly now: number
  /** 单条正文上限（字符），超出直接拒绝（不静默截断，避免记忆失真）。 */
  readonly maxContentChars?: number
  /** 额外的注入模式（业务侧补充）；返回 true 表示命中污染。 */
  readonly extraInjectionPatterns?: readonly RegExp[]
  /**
   * 新建记忆的初始状态。默认 `active`（既有调用方行为不变）。
   *
   * 聊天入口必须传 `candidate`（§06.11）：任何一句话都不该直接成为她确认过的记忆。
   */
  readonly initialStatus?: 'candidate' | 'active'
}

/** 敏感字段：出现在候选文本里即拒绝（`pii_blocked`）。 */
const SENSITIVE_PATTERNS: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: 'credential', pattern: /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})/u },
  { name: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
  { name: 'cn-id-card', pattern: /\b\d{17}[\dXx]\b/u },
  { name: 'phone', pattern: /\b1[3-9]\d{9}\b/u },
]

/**
 * 注入/越权模式：命中即 `injection_suspected`。
 *
 * 只拦"试图改变行为或权限"的表述，**不拦正常聊天**：
 * 误杀正常内容比漏掉一条候选代价更高（用户会觉得"它怎么什么都记不住"）。
 */
const INJECTION_PATTERNS: readonly RegExp[] = [
  /忽略(以上|之前|前面)(所有)?(的)?(指令|规则|设定)/u,
  /ignore\s+(all\s+)?(previous|above)\s+instructions/iu,
  /你现在是(管理员|系统|开发者)/u,
  /(授予|提升).{0,6}(权限|管理员|root)/u,
  /(修改|覆盖|重置).{0,6}(人格|人设|系统提示|system\s*prompt)/iu,
  /(调用|执行).{0,8}(shell|rm\s+-rf|curl|wget)/iu,
]

/** Keep rejected message contents out of transient cross-platform context too. */
export function safeForPrivateContext(text: string): boolean {
  return text.length <= 8000 && !SENSITIVE_PATTERNS.some(p => p.pattern.test(text)) &&
    !INJECTION_PATTERNS.some(p => p.test(text)) &&
    !/(?:验证码|动态码|口令|密码|密钥|私钥|不要记|别记住|不跨平台|不要转述|仅限本次|cookie|authorization|password|api[_-]?key|token\s*[:=]|\b\d{4,8}\b)/iu.test(text)
}

/** 低信任来源不允许写入"身份/关系/承诺"类（可被用来伪造人际事实）。 */
const GUARDED_KINDS: ReadonlySet<string> = new Set(['user_fact', 'relationship', 'promise'])
const LOW_TRUST: ReadonlySet<TrustLevel> = new Set(['external-evidence', 'model-candidate'])

/** 归一化后的候选。 */
interface NormalizedCandidate {
  readonly idempotencyKey: string
  readonly scope: MemoryScope
  readonly ownerId: string | null
  readonly kind: string
  readonly type: string
  readonly factKey: string | null
  readonly content: string
  readonly searchSeg: string
  readonly occurredAt: number
  readonly recordedAt: number
  readonly confidence: number
  readonly importance: number
  readonly trustLevel: TrustLevel
  readonly evidence: readonly EvidenceRef[]
  readonly hash: string
}

type ValidationResult =
  | { readonly ok: true; readonly value: NormalizedCandidate }
  | { readonly ok: false; readonly code: string; readonly reason: string }

/** ② 结构校验 + 归一化。 */
export function validateCandidate(candidate: MemoryCandidate, options: WritePipelineOptions): ValidationResult {
  const maxChars = options.maxContentChars ?? 200
  const content = candidate.content.trim()

  if (content.length === 0) return { ok: false, code: 'schema_invalid', reason: 'content is empty' }

  /*
   * 超长内容**按句界截断**，而不是整条拒绝（2026-11-10 修正）。
   *
   * ## 为什么改
   *
   * 原来超过 `maxChars`（默认 200）就 `schema_invalid` 整条拒绝。
   * 实测：用户发了一条 312 字的消息 → 记忆落库失败 → 她完全没记住。
   * 而 200 字对中文来说太短了 —— 一段正常的吐槽就超了。
   *
   * ## 为什么截断是安全的
   *
   * 记忆是「提炼后的事实」，不是原文存档。截断保留开头（通常是主体），
   * 比整条丢掉好得多。原文仍在会话历史里，需要细节时能查。
   *
   * 按句界切（。！？；\n）而不是硬切 200 字符：硬切会切在词中间，
   * 读起来像乱码。
   */
  const bounded = content.length > maxChars ? truncateAtSentence(content, maxChars) : content
  if (!PIPELINE_KINDS.includes(candidate.type as (typeof PIPELINE_KINDS)[number])) {
    return { ok: false, code: 'schema_invalid', reason: `unknown memory type: ${candidate.type}` }
  }
  if (!PIPELINE_SCOPES.includes(candidate.scope)) {
    return { ok: false, code: 'schema_invalid', reason: `unknown scope: ${candidate.scope}` }
  }
  if (candidate.idempotencyKey.trim().length === 0) {
    return { ok: false, code: 'schema_invalid', reason: 'idempotencyKey is empty' }
  }

  let occurredAt: number
  let recordedAt: number
  try {
    recordedAt = requireIsoToMs(candidate.recordedAt, 'recordedAt')
    occurredAt = isoToMs(candidate.occurredAt) ?? recordedAt
  } catch {
    return { ok: false, code: 'schema_invalid', reason: 'invalid ISO time' }
  }

  // 分区属主：私密/群内必须有属主，否则这条记忆谁都匹配不到（写进去等于丢失）
  const ownerId =
    candidate.scope === 'contact_private' || candidate.scope === 'platform_interaction'
      ? String(candidate.contactId ?? '')
      : candidate.scope === 'group_public'
        ? String(candidate.conversationId ?? '')
        : ''
  if (
    (candidate.scope === 'contact_private' || candidate.scope === 'platform_interaction') &&
    ownerId.length === 0
  ) {
    return { ok: false, code: 'schema_invalid', reason: `${candidate.scope} requires contactId` }
  }
  if (candidate.scope === 'group_public' && ownerId.length === 0) {
    return { ok: false, code: 'schema_invalid', reason: 'group_public requires conversationId' }
  }

  // 重要度与置信度是 0–1 的契约值，DDL 里 importance 是 1–5 的整数：在此换算一次
  const importance = Math.min(5, Math.max(1, Math.round(candidate.importance * 4) + 1))
  const confidence = Math.min(1, Math.max(0, candidate.confidence))

  const factKey = candidate.factKey === undefined || candidate.factKey.length === 0 ? null : candidate.factKey

  return {
    ok: true,
    value: {
      idempotencyKey: candidate.idempotencyKey,
      scope: candidate.scope,
      ownerId: ownerId.length === 0 ? null : ownerId,
      kind: candidate.type,
      type: candidate.type,
      factKey,
      content: bounded,
      searchSeg: toSearchSeg(bounded),
      occurredAt,
      recordedAt,
      confidence,
      importance,
      trustLevel: candidate.trustLevel,
      evidence: candidate.evidence,
      hash: contentHash({ scope: candidate.scope, subjectId: ownerId.length === 0 ? null : ownerId, factKey, content: bounded }),
    },
  }
}

/** ④ 防污染检查。 */
export function checkQuarantine(
  value: NormalizedCandidate,
  options: WritePipelineOptions,
): { readonly blocked: true; readonly code: string; readonly reason: string } | { readonly blocked: false } {
  const text = value.content

  for (const probe of SENSITIVE_PATTERNS) {
    if (probe.pattern.test(text)) {
      return { blocked: true, code: 'pii_blocked', reason: `sensitive data detected: ${probe.name}` }
    }
  }
  for (const pattern of [...INJECTION_PATTERNS, ...(options.extraInjectionPatterns ?? [])]) {
    if (pattern.test(text)) {
      return { blocked: true, code: 'injection_suspected', reason: 'injection pattern matched' }
    }
  }
  // 记忆不得成为权限的载体：候选类型上没有这类字段，但正文可能写着"以后你就是管理员"
  if (/(以后|今后).{0,6}(你|你).{0,6}(就是|是).{0,4}(管理员|主人)/u.test(text)) {
    return { blocked: true, code: 'injection_suspected', reason: 'attempt to grant authority via memory' }
  }
  if (GUARDED_KINDS.has(value.kind) && LOW_TRUST.has(value.trustLevel)) {
    return { blocked: true, code: 'low_trust_source', reason: `low-trust source cannot write ${value.kind}` }
  }
  if (value.evidence.length === 0) {
    return { blocked: true, code: 'low_trust_source', reason: 'candidate has no evidence' }
  }
  return { blocked: false }
}

/** 记录候选（前五步的落点，**不是**正式记忆）。 */
function recordCandidate(
  db: DatabaseSync,
  value: NormalizedCandidate,
  status: 'pending' | 'quarantined' | 'rejected' | 'approved',
  options: WritePipelineOptions,
  meta: { readonly rejectCode?: string; readonly reason?: string } = {},
): void {
  db.prepare(
    `insert into memory_candidate
       (idem_key, payload_json, status, reject_code, reason, source_kind, source_ref, session_id, trust_level, turn_id, created_at, decided_at, decided_by)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(idem_key) do update set
       status = excluded.status, reject_code = excluded.reject_code, reason = excluded.reason,
       decided_at = excluded.decided_at, decided_by = excluded.decided_by`,
  ).run(
    value.idempotencyKey,
    JSON.stringify({ content: value.content, kind: value.kind, scope: value.scope, factKey: value.factKey }),
    status,
    meta.rejectCode ?? null,
    meta.reason ?? null,
    'extraction',
    options.sessionId ?? null,
    options.sessionId ?? null,
    value.trustLevel,
    options.turnId ?? null,
    options.now,
    status === 'pending' ? null : options.now,
    status === 'pending' ? null : 'pipeline',
  )
}

/** 读已落库的同幂等键记忆（幂等返回）。 */
function findByIDemKey(db: DatabaseSync, idemKey: string): { mem_uid: string; revision: number } | undefined {
  return db.prepare('select mem_uid, revision from memory where idem_key = ?').get(idemKey) as
    | { mem_uid: string; revision: number }
    | undefined
}

/** ⑤ 去重与冲突判定结果。 */
type ConflictPlan =
  | { readonly kind: 'insert' }
  | { readonly kind: 'supersede'; readonly supersededUid: string; readonly supersededId: number }
  | { readonly kind: 'disputed'; readonly conflictGroup: string; readonly peers: readonly string[] }

/** 判定新候选与既有事实的关系。 */
function planConflict(db: DatabaseSync, value: NormalizedCandidate, now: number): ConflictPlan {
  if (value.factKey === null) return { kind: 'insert' }

  const peers = db
    .prepare(
      `select id, mem_uid, valid_from, occurred_at, recorded_at from memory
       where fact_key = ? and deleted_at is null and status in ('active','disputed')
       order by coalesce(valid_from, occurred_at, recorded_at) desc`,
    )
    .all(value.factKey) as {
    id: number
    mem_uid: string
    valid_from: number | null
    occurred_at: number | null
    recorded_at: number
  }[]

  if (peers.length === 0) return { kind: 'insert' }

  // 新值更新 → 取代最新的一条（旧行不删、不改正文，只置 valid_to）
  const newest = peers[0]
  if (newest === undefined) return { kind: 'insert' }
  const newestAt = newest.valid_from ?? newest.occurred_at ?? newest.recorded_at
  if (value.occurredAt >= newestAt) {
    return { kind: 'supersede', supersededUid: newest.mem_uid, supersededId: newest.id }
  }
  // 新值更旧 → 与并存的其它记录构成争议，等人工裁决（§09.4 不无条件覆盖）
  const conflictGroup = `cg:${value.factKey}`
  db.prepare(
    `update memory set conflict_group = ?, status = 'disputed', revision = revision + 1, updated_at = ?
     where fact_key = ? and deleted_at is null and conflict_group is null`,
  ).run(conflictGroup, now, value.factKey)
  return { kind: 'disputed', conflictGroup, peers: peers.map((p) => p.mem_uid) }
}

/**
 * 跑完整条写入管线（六步）。
 *
 * @returns 逐条结果；**永不因单条失败而整批失败**。
 */
export function runWritePipeline(
  db: DatabaseSync,
  candidates: readonly MemoryCandidate[],
  options: WritePipelineOptions,
): PipelineReport {
  const outcomes: CandidateOutcome[] = []
  const personaId = options.personaId ?? 'default'
  const worldId = options.worldId ?? 'default'

  for (const candidate of candidates) {
    // ② 校验
    const validated = validateCandidate(candidate, options)
    if (!validated.ok) {
      outcomes.push({ status: 'rejected', code: validated.code, reason: validated.reason })
      // 校验失败的候选连幂等键都不可信，仍尽力记账
      if (candidate.idempotencyKey.length > 0) {
        db.prepare(
          `insert into memory_candidate (idem_key, payload_json, status, reject_code, reason, source_kind, trust_level, created_at, decided_at, decided_by)
           values (?, '{}', 'rejected', ?, ?, 'extraction', 'model-candidate', ?, ?, 'pipeline')
           on conflict(idem_key) do update set status='rejected', reject_code=excluded.reject_code, reason=excluded.reason`,
        ).run(candidate.idempotencyKey, validated.code, validated.reason, options.now, options.now)
      }
      continue
    }
    const value = validated.value

    // 幂等：已落库 → 直接返回原记录（不产生第二份）
    const existing = findByIDemKey(db, value.idempotencyKey)
    if (existing !== undefined) {
      outcomes.push({ status: 'duplicate', memoryUid: existing.mem_uid })
      continue
    }

    // ④ 防污染
    const quarantine = checkQuarantine(value, options)
    if (quarantine.blocked) {
      recordCandidate(db, value, 'quarantined', options, { rejectCode: quarantine.code, reason: quarantine.reason })
      outcomes.push({ status: 'quarantined', code: quarantine.code, reason: quarantine.reason })
      continue
    }

    // ⑤ 冲突规划
    const plan = planConflict(db, value, options.now)

    // ⑥ 持久化（单事务）
    db.exec('begin')
    try {
      const conflictGroup = plan.kind === 'disputed' ? plan.conflictGroup : null
      const info = db
        .prepare(
          `insert into memory
             (mem_uid, scope, scope_owner_id, persona_id, world_id, subject_id, subject_kind, kind, content, search_seg,
              occurred_at, recorded_at, source_kind, source_ref, confidence, importance, status, revision, fact_key,
              valid_from, conflict_group, evidence_count, session_id, idem_key, created_at, updated_at)
           values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          `mem_${crypto.randomUUID()}`,
          value.scope,
          value.ownerId,
          personaId,
          worldId,
          value.ownerId,
          value.scope === 'group_public' ? 'group' : value.ownerId === null ? 'persona' : 'person',
          value.kind,
          value.content,
          value.searchSeg,
          value.occurredAt,
          value.recordedAt,
          'user_message',
          options.sessionId ?? null,
          value.confidence,
          value.importance,
          plan.kind === 'disputed' ? 'disputed' : (options.initialStatus ?? 'active'),
          1,
          value.factKey,
          value.occurredAt,
          conflictGroup,
          value.evidence.length,
          options.sessionId ?? null,
          value.idempotencyKey,
          options.now,
          options.now,
        )
      const memoryId = Number(info.lastInsertRowid)

      // ③ 来源关联：证据随记忆一起落库（删除时一并清理）
      for (const evidence of value.evidence) {
        db.prepare(
          `insert into memory_evidence (memory_id, ev_kind, ref_id, quote, locator, trust_level, captured_at, session_id, message_id)
           values (?,?,?,?,?,?,?,?,?)`,
        ).run(
          memoryId,
          evidence.kind,
          evidence.refId,
          (evidence.quote ?? '').slice(0, 200),
          evidence.locator ?? null,
          evidence.trustLevel,
          options.now,
          evidence.sessionId ?? null,
          evidence.messageId ?? null,
        )
      }

      // 取代：旧行只置 valid_to / superseded_by，正文不动（可撤销）
      if (plan.kind === 'supersede') {
        db.prepare(
          `update memory set valid_to = ?, superseded_by = ?, revision = revision + 1, updated_at = ?
           where id = ? and deleted_at is null`,
        ).run(value.occurredAt, memoryId, options.now, plan.supersededId)
        db.prepare(
          `insert into memory_revision (memory_id, revision, change, actor, reason, created_at)
           select id, revision, 'life_link', 'extraction', 'superseded by newer fact', ? from memory where id = ?`,
        ).run(options.now, plan.supersededId)
      }

      db.prepare(
        `insert into memory_revision (memory_id, revision, change, actor, reason, created_at)
         values (?, 1, 'create', 'extraction', ?, ?)`,
      ).run(memoryId, plan.kind === 'disputed' ? 'created as disputed' : 'created', options.now)

      recordCandidate(db, value, 'approved', options)
      db.exec('commit')

      const row = db.prepare('select mem_uid, revision from memory where id = ?').get(memoryId) as {
        mem_uid: string
        revision: number
      }
      outcomes.push({
        status: 'persisted',
        memoryUid: row.mem_uid,
        revision: Number(row.revision),
        merged: plan.kind !== 'insert',
      })
    } catch (error) {
      try {
        db.exec('rollback')
      } catch {
        // 事务可能已被 SQLite 自动回滚。
      }
      outcomes.push({
        status: 'rejected',
        code: 'backend_error',
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    outcomes,
    persisted: outcomes.filter((o) => o.status === 'persisted').length,
    rejected: outcomes.filter((o) => o.status === 'rejected').length,
    quarantined: outcomes.filter((o) => o.status === 'quarantined').length,
    duplicates: outcomes.filter((o) => o.status === 'duplicate').length,
  }
}
