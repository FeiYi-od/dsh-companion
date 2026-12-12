/**
 * 记忆写入口（§06.11 / §09.3）
 *
 * 问题：`createMemoryQueryService` 是**只读**的。收到 QQ 消息只 `log` 一句就回固定话，
 * 记忆库一条没写——所以"她不记事"。本文件补的就是那个缺口。
 *
 * 三条硬要求（都是踩过的坑，不是风格偏好）：
 *
 * 1. **`idem_key` 用 `eventId`**：WS 重连会重放事件；`memory(idem_key)` 有唯一索引，
 *    重复写会直接撞库。用 `eventId` 当幂等键，重放就是 `created: false`，不会多一条。
 * 2. **新记忆 `status = 'candidate'`**：直接写 `active` 等于让任何一句话都能污染人设（§06.11）。
 *    候选要先被复核才升级——而且候选**不进常规召回**（`recall.ts` 只查 `active`/`disputed`），
 *    所以"她刚听到的话"与"她已确认的记忆"是两件事，不能混。
 * 3. **`persona_id` / `world_id` 来自角色卡**，不是硬编码 `'default'`：写进去读不到的坑就是这么来的。
 *    本文件不自己去读文件——由调用方传 `readPersonaIds()` 的结果，避免 core 依赖宿主。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ContactId, ConversationId } from '../../contracts/common.ts'
import type { EvidenceRef, SourceRef, TrustLevel } from '../../contracts/events.ts'
import type { MemoryScope } from '../../contracts/identity.ts'
import type { MemoryCandidate } from '../../contracts/providers/memory.ts'
import { runWritePipeline } from './pipeline.ts'

/** 写入口的输入：一条来自通道的消息事件。 */
export interface MemoryIngestInput {
  /** 平台侧事件 ID。**幂等键就是它**——重连重放必须幂等。 */
  readonly eventId: string
  readonly scope: MemoryScope
  readonly content: string
  /** 谁说的（联系人 ID；群聊为群 ID）。私密/群作用域必须给，否则管线会拒。 */
  readonly ownerId?: string
  readonly contactId?: ContactId
  readonly conversationId?: ConversationId
  /** 说话人标识（写进证据，便于回查"这句话是谁说的"）。 */
  readonly speaker?: string
  /** 发生时刻（ISO）。缺省用 `now`。 */
  readonly occurredAt?: string
  /** 来源引用（通道/会话）。 */
  readonly sourceRef?: SourceRef
  /**
   * 这条记忆是从哪个 DSH 会话里说出来的（2026-11-18）。
   *
   * ## 为什么必须传
   *
   * 星图详情页要回答「这句话她是在哪儿听说的」，链路是：
   * ```text
   * memory.session_id → platform_session.conversation（`bilibili:dm:100000002`）
   *                   → 平台 = bilibili，目标 = 私聊 100000002
   * ```
   * 少了这一环，平台只能靠"这个 owner 有哪些账号"去猜 ——
   * 主人同时有 QQ 和 B 站时，只能说「可能来自 QQ / B 站」，
   * 而说不出到底是哪个。
   *
   * NAS 实测：修这个之前 96 条记忆里只有 19 条能精确定源。
   */
  readonly sessionId?: string
  /** 记忆类型，默认 `ephemeral_context`（"刚才说了什么"属于临时上下文）。 */
  readonly type?: string
  readonly importance?: number
  readonly confidence?: number
  readonly trustLevel?: TrustLevel
}

/** 角色身份（来自 `readPersonaIds()`，**不许硬编码**）。 */
export interface PersonaIds {
  readonly personaId: string
  readonly worldId: string
}

/** 写入结果。 */
export interface MemoryIngestResult {
  /** 记忆 UID（`mem_*`）。重复写入时返回**原来那条**。 */
  readonly memoryId: string
  /** 这次是否真的新建。`false` = 幂等命中。 */
  readonly created: boolean
  /** 落库状态：新写入恒为 `candidate`。 */
  readonly status: 'candidate'
}

/** 写入口（端口）。 */
export interface MemoryWritePort {
  ingest(input: MemoryIngestInput): { readonly ok: true; readonly value: MemoryIngestResult } | { readonly ok: false; readonly code: string; readonly message: string }
}

/** 默认的"刚说过的话"记忆类型。 */
export const DEFAULT_INGEST_TYPE = 'ephemeral_context'

/**
 * 建一个写入口。
 *
 * @param ids 角色身份；**传错就会"写进去读不到"**，所以这个参数是必填而不是可选。
 */
export function createMemoryWritePort(db: DatabaseSync, ids: PersonaIds): MemoryWritePort {
  if (ids.personaId.length === 0 || ids.worldId.length === 0) {
    throw new Error('createMemoryWritePort 需要真实的 personaId/worldId（不许空、不许 default）')
  }
  return {
    ingest(input) {
      const content = input.content.trim()
      if (content.length === 0) return { ok: false, code: 'schema_invalid', message: '内容为空' }
      if (input.eventId.trim().length === 0) return { ok: false, code: 'schema_invalid', message: '缺少事件 ID' }

      const now = Date.now()
      const evidence: EvidenceRef[] = [
        {
          kind: 'message',
          refId: input.eventId,
          ...(input.speaker === undefined ? {} : { quote: input.speaker.slice(0, 60) }),
          ...(input.speaker === undefined ? {} : { locator: input.speaker }),
          trustLevel: input.trustLevel ?? 'user-request',
          ...(input.conversationId === undefined ? {} : { sessionId: String(input.conversationId) }),
          messageId: input.eventId,
        } as EvidenceRef,
      ]

      const candidate: MemoryCandidate = {
        // ★ 硬要求 1：幂等键就是事件 ID
        idempotencyKey: input.eventId,
        botIdentityId: ids.personaId,
        personaId: ids.personaId,
        worldId: ids.worldId,
        scope: input.scope,
        // 私密/群作用域必须带 owner：ownerId 是通道给的"这是谁说的"，没有就别想写进私密记忆
        ...(input.contactId !== undefined
          ? { contactId: input.contactId }
          : input.ownerId === undefined
            ? {}
            : { contactId: input.ownerId as ContactId }),
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        type: input.type ?? DEFAULT_INGEST_TYPE,
        content,
        occurredAt: input.occurredAt ?? new Date(now).toISOString(),
        recordedAt: new Date(now).toISOString(),
        source: input.sourceRef ?? ({ kind: 'channel-message', locator: input.speaker ?? 'qq' } as SourceRef),
        evidence,
        confidence: input.confidence ?? 0.8,
        importance: input.importance ?? 2,
        trustLevel: input.trustLevel ?? 'user-request',
      }

      const report = runWritePipeline(db, [candidate], {
        personaId: ids.personaId,
        worldId: ids.worldId,
        now,
        /*
         * 会话 id 必须一路传到 `memory.session_id`（2026-11-18）。
         *
         * 之前这里没传，于是新写的记忆 `session_id` 全是 null ——
         * 星图只能退化成"这个 owner 有哪些平台账号"的推断，
         * 主人在 QQ 和 B 站都说过话时，两边就分不出来了。
         */
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        // ★ 硬要求 2：新记忆先是候选
        initialStatus: 'candidate',
      })

      const outcome = report.outcomes[0] as
        | { readonly status: 'persisted' | 'duplicate'; readonly memoryUid: string }
        | { readonly status: 'rejected' | 'quarantined'; readonly code: string; readonly reason: string }
        | undefined
      if (outcome === undefined) return { ok: false, code: 'unknown', message: '管线没有返回结果' }
      if (outcome.status === 'persisted') {
        return { ok: true, value: { memoryId: outcome.memoryUid, created: true, status: 'candidate' } }
      }
      if (outcome.status === 'duplicate') {
        // ★ 幂等命中：返回原来那条，不新建
        return { ok: true, value: { memoryId: outcome.memoryUid, created: false, status: 'candidate' } }
      }
      if (outcome.status === 'rejected' || outcome.status === 'quarantined') {
        return { ok: false, code: outcome.code, message: outcome.reason }
      }
      return { ok: false, code: 'unknown', message: String(outcome.status) }
    },
  }
}

/** 一条"最近听到的话"（面板与回复规则都用它）。 */
export interface RecentMemory {
  readonly memoryId: string
  readonly content: string
  readonly scope: MemoryScope
  readonly status: string
  readonly occurredAt: string
}

/**
 * 读"最近听到的话"。
 *
 * 即时回复包含未归档的候选，调用方应传入会话归属和当前人设、世界。
 */
export function recentMemories(
  db: DatabaseSync,
  options: Partial<PersonaIds> & { readonly scope?: MemoryScope; readonly ownerId?: string; readonly limit?: number } = {}
): readonly RecentMemory[] {
  const limit = Math.max(1, Math.min(50, options.limit ?? 10))
  const clauses: string[] = ['deleted_at is null', 'archived = 0', "status in ('candidate','active','disputed')"]
  const params: (string | number)[] = []
  if (options.personaId !== undefined) {
    clauses.push('persona_id = ?')
    params.push(options.personaId)
  }
  if (options.worldId !== undefined) {
    clauses.push('world_id = ?')
    params.push(options.worldId)
  }
  if (options.scope !== undefined) {
    clauses.push('scope = ?')
    params.push(options.scope)
  }
  if (options.ownerId !== undefined) {
    clauses.push('scope_owner_id = ?')
    params.push(options.ownerId)
  }
  const rows = db
    .prepare(
      `select mem_uid, content, scope, status, occurred_at, recorded_at
         from memory
        where ${clauses.join(' and ')}
        order by coalesce(occurred_at, recorded_at) desc, id desc
        limit ?`,
    )
    .all(...params, limit) as { mem_uid: string; content: string; scope: string; status: string; occurred_at: number | null; recorded_at: number }[]

  return rows.map((row) => ({
    memoryId: row.mem_uid,
    content: row.content,
    scope: row.scope as MemoryScope,
    status: row.status,
    occurredAt: new Date(row.occurred_at ?? row.recorded_at).toISOString(),
  }))
}
