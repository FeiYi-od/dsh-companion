/**
 * 记忆核心 · 删除墓碑（§09.12 备份恢复不得无提示复活）
 *
 * 作用域：删除记忆时写一条墓碑；备份恢复时按 `content_hash` 拦截"已被删掉的记忆又活过来"。
 *
 * **墓碑只存指纹与元数据，不存正文**。它是唯一允许在"彻底删除"之后仍然保留的东西，
 * 因为不留指纹就无法在恢复时识别出"这条是用户删过的"。
 *
 * 失败语义：墓碑写入必须与删除在**同一事务**内提交（否则删了但没留指纹 = 恢复时复活）。
 * 超时行为：随 `delete()`，不单独计时。
 */
import type { DatabaseSync } from 'node:sqlite'

/** 墓碑记录。 */
export interface TombstoneRecord {
  readonly memUid: string
  readonly contentHash: string
  readonly scope: string
  readonly subjectId: string | null
  readonly factKey: string | null
  readonly deletedAt: number
  readonly deleteReason: string | null
  readonly actor: string
  readonly purgeAfter: number | null
}

/** 墓碑默认保留期（天）：正文硬清除窗口；指纹本身永久保留。 */
export const DEFAULT_PURGE_AFTER_DAYS = 90

/**
 * 写墓碑（`insert or replace`）。
 *
 * 用 `replace` 而不是 `insert`：重复删除同一条（重试、并发）应当幂等更新，而不是报主键冲突。
 */
export function writeTombstone(db: DatabaseSync, record: TombstoneRecord): void {
  db.prepare(
    `insert into memory_tombstone
       (mem_uid, content_hash, scope, subject_id, fact_key, deleted_at, delete_reason, actor, purge_after)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(mem_uid) do update set
       content_hash  = excluded.content_hash,
       scope         = excluded.scope,
       subject_id    = excluded.subject_id,
       fact_key      = excluded.fact_key,
       deleted_at    = excluded.deleted_at,
       delete_reason = excluded.delete_reason,
       actor         = excluded.actor,
       purge_after   = excluded.purge_after`,
  ).run(
    record.memUid,
    record.contentHash,
    record.scope,
    record.subjectId,
    record.factKey,
    record.deletedAt,
    record.deleteReason,
    record.actor,
    record.purgeAfter,
  )
}

/** 读墓碑；不存在返回 `undefined`。 */
export function readTombstone(db: DatabaseSync, memUid: string): TombstoneRecord | undefined {
  const row = db
    .prepare(
      `select mem_uid, content_hash, scope, subject_id, fact_key, deleted_at, delete_reason, actor, purge_after
       from memory_tombstone where mem_uid = ?`,
    )
    .get(memUid) as
    | {
        mem_uid: string
        content_hash: string
        scope: string
        subject_id: string | null
        fact_key: string | null
        deleted_at: number
        delete_reason: string | null
        actor: string
        purge_after: number | null
      }
    | undefined
  if (row === undefined) return undefined
  return {
    memUid: row.mem_uid,
    contentHash: row.content_hash,
    scope: row.scope,
    subjectId: row.subject_id,
    factKey: row.fact_key,
    deletedAt: row.deleted_at,
    deleteReason: row.delete_reason,
    actor: row.actor,
    purgeAfter: row.purge_after,
  }
}

/**
 * 该内容指纹是否已被删除过。
 *
 * 备份恢复对账时用它判断"恢复出来的这条是不是用户删过的"。
 */
export function isTombstoned(db: DatabaseSync, hash: string): boolean {
  const row = db
    .prepare('select 1 as hit from memory_tombstone where content_hash = ? limit 1')
    .get(hash)
  return row !== undefined
}

/** 按指纹取墓碑（恢复对账要拿 `deleted_at` / `actor` 写回修订记录）。 */
export function findTombstoneByHash(db: DatabaseSync, hash: string): TombstoneRecord | undefined {
  const row = db
    .prepare('select mem_uid from memory_tombstone where content_hash = ? limit 1')
    .get(hash) as { mem_uid: string } | undefined
  if (row === undefined) return undefined
  return readTombstone(db, row.mem_uid)
}

/** 墓碑总数（诊断用）。 */
export function countTombstones(db: DatabaseSync): number {
  const row = db.prepare('select count(*) as c from memory_tombstone').get() as
    | { c: number | bigint }
    | undefined
  return row === undefined ? 0 : Number(row.c)
}

/** 计算正文硬清除截止时间（毫秒）。 */
export function purgeDeadline(deletedAt: number, days = DEFAULT_PURGE_AFTER_DAYS): number {
  return deletedAt + days * 86_400_000
}
