/**
 * 记忆核心 · 行映射与内容指纹
 *
 * 作用域：持久层记录形状（`MemoryRow`）与"行 → 契约类型"的映射。所有 SQL 结果先落到
 * `MemoryRow`，再由本文件映射成 `MemoryRecord` / `MemorySummary`，**不允许**各查询点各写一套映射
 * （否则字段漏填、时间格式不一致这类 bug 会散落在全项目）。
 *
 * 失败语义：映射函数只做形状转换，不抛业务错误；缺字段按 `contracts` 的可选性缺省，
 * **不得用 0 / 空串冒充**（缺省与 0 是两件事，见文档 §18 与 lead 批准的 factors 口径）。
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import type { MemoryRecord } from '../../contracts/providers/memory.ts'
import type { MemoryScope } from '../../contracts/identity.ts'
import { msToIso, msToIsoOrUndefined } from './time.ts'

/** `memory` 表的一行（只声明实际会用到的列，避免 SELECT * 带来的耦合）。 */
export interface MemoryRow {
  readonly id: number
  readonly mem_uid: string
  readonly scope: string
  readonly scope_owner_id: string | null
  readonly persona_id: string
  readonly world_id: string
  readonly subject_id: string | null
  readonly subject_kind: string
  readonly kind: string
  readonly content: string
  readonly search_seg: string
  readonly occurred_at: number | null
  readonly recorded_at: number
  readonly source_kind: string
  readonly source_ref: string | null
  readonly confidence: number
  readonly importance: number
  readonly salience_user: number
  readonly status: string
  readonly revision: number
  readonly fact_key: string | null
  readonly valid_from: number | null
  readonly valid_to: number | null
  readonly superseded_by: number | null
  readonly conflict_group: string | null
  readonly last_recalled_at: number | null
  readonly recall_count: number
  readonly pinned: number
  readonly archived: number
  readonly privacy_level: number
  readonly evidence_count: number
  readonly session_id: string | null
  readonly idem_key: string
  readonly deleted_at: number | null
  readonly delete_reason: string | null
  readonly created_at: number
  readonly updated_at: number
  /**
   * 现实层级（迁移 005，2026-11-10）。
   *
   * `confidence` 回答「有多确定」，这一列回答「**这是什么性质**」。
   * 两者不能互相替代：用户说「我是古籍修复师」和她在角色扮演里说
   * 「我今天吃了三碗大白饭」，confidence 可能都是 0.9，
   * 但前者能当事实引用，后者只能当语气。
   */
  readonly reality_level: string
  /**
   * 提及策略（迁移 005，2026-11-10）。
   *
   * 每条记忆自己决定该怎么提，不是全局规则。
   * 全局规则（`wr-memory-voice`）仍然生效，两者是总闸 + 分闸。
   */
  readonly mention_policy: string
}

/** 查询记忆行时统一使用的列清单（与 `MemoryRow` 一一对应）。 */
export const MEMORY_COLUMNS = [
  'id', 'mem_uid', 'scope', 'scope_owner_id', 'persona_id', 'world_id', 'subject_id',
  'subject_kind', 'kind', 'content', 'search_seg', 'occurred_at', 'recorded_at', 'source_kind',
  'source_ref', 'confidence', 'importance', 'salience_user', 'status', 'revision', 'fact_key',
  'valid_from', 'valid_to', 'superseded_by', 'conflict_group', 'last_recalled_at', 'recall_count',
  'pinned', 'archived', 'privacy_level', 'evidence_count', 'session_id', 'idem_key', 'deleted_at',
  'delete_reason', 'created_at', 'updated_at',
  /* 迁移 005（2026-11-10）：现实层级 + 提及策略。 */
  'reality_level', 'mention_policy',
] as const

/**
 * 生成带表别名的列清单。
 *
 * **不要用字符串替换去加前缀**（例如 `MEMORY_COLUMNS.replace(/id/g,'m.id')`）：
 * 列名一旦改（如新增 `confidence`）就会静默改错或漏改，而 SQL 仍然能跑、结果却错位。
 * 这里显式逐列拼，改列名时 TypeScript 会在 `MemoryRow` 上报错，跑不掉。
 */
export function memoryColumns(alias?: string): string {
  if (alias === undefined || alias.length === 0) return MEMORY_COLUMNS.join(', ')
  return MEMORY_COLUMNS.map((column) => `${alias}.${column}`).join(', ')
}

/** 按 `mem_uid` 取一行；不存在返回 `undefined`。 */
export function findRowByUid(db: DatabaseSync, memUid: string): MemoryRow | undefined {
  return db
    .prepare(`select ${memoryColumns()} from memory where mem_uid = ?`)
    .get(memUid) as MemoryRow | undefined
}

/** 按内部 `id` 取一行；不存在返回 `undefined`。 */
export function findRowById(db: DatabaseSync, id: number): MemoryRow | undefined {
  return db
    .prepare(`select ${memoryColumns()} from memory where id = ?`)
    .get(id) as MemoryRow | undefined
}

/** 记忆是否处于"对外已删除"状态（`status` 或 `deleted_at` 任一表明即可）。 */
export function isDeletedRow(row: MemoryRow): boolean {
  return row.status === 'deleted' || row.deleted_at !== null
}

/** 记忆是否可参与常规召回（七态里只有 `active` 与 `disputed` 进召回）。 */
export function isRecallableRow(row: MemoryRow): boolean {
  if (isDeletedRow(row)) return false
  if (row.archived !== 0) return false
  return row.status === 'active' || row.status === 'disputed'
}

/**
 * 内容指纹（墓碑与备份恢复对账用）。
 *
 * 组成：`scope | subject_id | fact_key | content`。**不含 `mem_uid`** —— 恢复后 id 会变，
 * 但"同一个人、同一方面、同一句话"应当被判为同一条被删记忆，否则备份恢复会静默复活它。
 *
 * 注意：正文本身**不存进墓碑**，只存这个 hash（§09.12）。
 */
export function contentHash(input: {
  readonly scope: string
  readonly subjectId: string | null
  readonly factKey: string | null
  readonly content: string
}): string {
  const material = [input.scope, input.subjectId ?? '', input.factKey ?? '', input.content].join('\u0000')
  return createHash('sha256').update(material, 'utf8').digest('hex')
}

/** 行的内容指纹（**必须在清空正文之前算**）。 */
export function rowContentHash(row: MemoryRow): string {
  return contentHash({
    scope: row.scope,
    subjectId: row.subject_id,
    factKey: row.fact_key,
    content: row.content,
  })
}

/**
 * 行 → 契约 `MemoryRecord`。
 *
 * @param evidence 已查好的证据列表（由调用方批量取，避免 N+1）。
 * @param lifeEventRef 关联的生活事件（从 `memory_link` 反查得到；没有就不传，**不编造**）。
 */
export function rowToRecord(
  row: MemoryRow,
  evidence: MemoryRecord['evidence'],
  lifeEventRef?: MemoryRecord['lifeEventRef'],
): MemoryRecord {
  return {
    memoryId: row.mem_uid as MemoryRecord['memoryId'],
    scope: row.scope as MemoryScope,
    kind: row.kind,
    content: row.content,
    // 契约要求必填；`occurred_at` 可空时退化为 `recorded_at` —— 这是"未知发生时间"最合理的替身，
    // 但**不得**把它写成 null 或 0（会让时间线出现 1970 年）。
    occurredAt: msToIso(row.occurred_at ?? row.recorded_at),
    recordedAt: msToIso(row.recorded_at),
    status: row.status,
    pinned: row.pinned !== 0,
    importance: row.importance,
    confidence: row.confidence,
    revision: row.revision,
    evidence,
    ...(lifeEventRef === undefined ? {} : { lifeEventRef }),
  }
}

/**
 * 行 → 面板摘要用的可选时间（`last_recalled_at` 可能为空）。
 *
 * 单独给一个函数是因为"最近召回时间"在面板上必须能显示"从未召回"，
 * 而 `MemoryRecord` 没有这个字段，不能靠 `msToIso` 硬塞一个假时间。
 */
export function lastRecalledIso(row: MemoryRow): string | undefined {
  return msToIsoOrUndefined(row.last_recalled_at)
}
