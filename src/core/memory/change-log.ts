/**
 * 记忆核心 · 增量变更游标（§10.16 "面板开着时后台在写"）
 *
 * 为什么不用 `memory_revision` 当游标（**实测缺陷，别再改回去**）：
 * `memory_revision.memory_id` 是 `on delete cascade`，硬删记忆时修订行一起被删，
 * 于是增量通道**必然丢删除事件** —— 面板会永久留着一条早已删掉的幽灵记忆。
 * 实测：3 条记忆 → 取游标 3 → 后台改 1 条删 1 条 → 用 revision 当游标只看到 1 条事件，
 * 删除事件消失；用本文件的追加式日志则看到 2 条（含 deleted）。
 *
 * 三条语义保证：
 * 1. **单调无空洞**：`seq` 是 `integer primary key autoincrement`，实测区间连续；
 * 2. **删除一定可见**：`memory_change_log` 无外键、不级联，记忆硬删后事件仍在；
 * 3. **跨连接只见已提交**：日志与业务写入同事务，另一个连接只能读到已提交的 `seq`。
 *    → 因此 `changes()` **必须走独立读连接**，否则会把未提交状态暴露给面板。
 *
 * 保留与压缩（TODO，本轮只登记不实现，见文档 §17 待办）：
 * - 保留窗口默认 30 天 / 20 万条，取先到者；
 * - 同一 `mem_uid` 的连续 `updated` 可折叠为最后一条；
 * - `deleted` 事件**永不折叠、永不删除**（只允许在墓碑已持久化后降级为墓碑引用）；
 * - 清理前必须先更新水位 `minRetainedSeq`，保证 `changes()` 能返回 `resyncRequired`；
 * - 压缩不得破坏 `seq` 单调性。
 */
import type { DatabaseSync } from 'node:sqlite'

import type { MemoryScope } from '../../contracts/identity.ts'

/** 变更种类（`state-changed` 对应七态迁移，面板必须看得见）。 */
export type ChangeLogKind = 'created' | 'updated' | 'deleted' | 'state-changed'

/** 一条变更日志。 */
export interface ChangeLogEntry {
  readonly seq: number
  readonly kind: ChangeLogKind
  readonly memUid: string
  readonly scope: string
  readonly scopeOwnerId: string | null
  readonly revision: number
  readonly at: number
}

/** 读变更的参数。 */
export interface ReadChangesParams {
  /** 上一轮的 `nextSeq`；`0` 表示从头（首次全量）。 */
  readonly sinceSeq: number
  /** 只看这些分区（调用方已与受众求交）。 */
  readonly scopes?: readonly MemoryScope[]
  /** 只看这些归属者。 */
  readonly ownerIds?: readonly string[]
  /** 单页上限，缺省 200、上限 1000。 */
  readonly limit?: number
}

/** 读变更的结果。 */
export interface ReadChangesResult {
  readonly entries: readonly ChangeLogEntry[]
  /** 下一轮传它；无新事件时等于 `sinceSeq`。 */
  readonly nextSeq: number
  /** `true` 时应立刻续拉，不要等轮询。 */
  readonly hasMore: boolean
  /** 日志保留水位：早于它的游标已失效。 */
  readonly minRetainedSeq: number
  /** 游标失效：调用方必须丢弃本地状态并全量重拉（不得静默从头开始）。 */
  readonly resyncRequired: boolean
}

export const DEFAULT_CHANGES_PAGE_SIZE = 200
export const MAX_CHANGES_PAGE_SIZE = 1000

/** 当前最大 seq（无事件时为 0）。 */
export function currentMaxSeq(db: DatabaseSync): number {
  const row = db.prepare('select coalesce(max(seq), 0) as s from memory_change_log').get() as
    | { s: number | bigint }
    | undefined
  return row === undefined ? 0 : Number(row.s)
}

/** 日志保留水位（最小可用 seq）。
 *
 * 取「现存最小 seq」与「持久化水位」的较大值。
 * **不能只看 `min(seq)`**：日志被清空后 `min(seq)` 回到 0，会让"游标过期"永远判不出来
 * （`sinceSeq < 0 - 1` 恒假），面板会静默丢掉一段变更。水位由 `trimChangeLog()` 落盘。
 */
export function minRetainedSeq(db: DatabaseSync): number {
  const row = db.prepare('select coalesce(min(seq), 0) as s from memory_change_log').get() as
    | { s: number | bigint }
    | undefined
  const actual = row === undefined ? 0 : Number(row.s)
  const stored = readWatermark(db)
  return Math.max(actual, stored)
}

/** `memory_meta` 里的水位键。 */
export const MIN_RETAINED_META_KEY = 'change_log.min_retained_seq'

/** 读持久化水位；读不到（或表不存在）返回 0。 */
function readWatermark(db: DatabaseSync): number {
  try {
    const row = db
      .prepare('select value from memory_meta where key = ?')
      .get(MIN_RETAINED_META_KEY) as { value: string } | undefined
    if (row === undefined) return 0
    const parsed = Number.parseInt(row.value, 10)
    return Number.isFinite(parsed) ? parsed : 0
  } catch {
    // `memory_meta` 尚未迁移出来（旧库）：退回只看现存最小 seq。
    return 0
  }
}

/** 写持久化水位（只前进，不回退）。 */
function writeWatermark(db: DatabaseSync, seq: number): void {
  const current = readWatermark(db)
  if (seq <= current) return
  db.prepare(
    `insert into memory_meta(key, value) values (?, ?)
     on conflict(key) do update set value = excluded.value`,
  ).run(MIN_RETAINED_META_KEY, String(seq))
}

/**
 * 读自 `sinceSeq` 之后的变更。
 *
 * @param db **独立读连接**（不要在写事务进行中的连接上调用）。
 */
export function readChanges(db: DatabaseSync, params: ReadChangesParams): ReadChangesResult {
  const limit = Math.min(
    Math.max(1, params.limit ?? DEFAULT_CHANGES_PAGE_SIZE),
    MAX_CHANGES_PAGE_SIZE,
  )
  const floor = minRetainedSeq(db)
  // 游标早于水位：事件已被清理，必须全量重拉。
  const resyncRequired = params.sinceSeq < floor - 1

  const conditions: string[] = ['seq > ?']
  const args: (string | number)[] = [params.sinceSeq]

  if (params.scopes !== undefined && params.scopes.length > 0) {
    conditions.push(`scope in (${params.scopes.map(() => '?').join(',')})`)
    args.push(...params.scopes)
  }
  if (params.ownerIds !== undefined && params.ownerIds.length > 0) {
    conditions.push(
      `(scope_owner_id is not null and scope_owner_id in (${params.ownerIds.map(() => '?').join(',')}))`,
    )
    args.push(...params.ownerIds)
  }

  // 多取一条用于判断 hasMore，避免再发一次 count 查询。
  const rows = db
    .prepare(
      `select seq, kind, mem_uid, scope, scope_owner_id, revision, at
       from memory_change_log
       where ${conditions.join(' and ')}
       order by seq asc
       limit ?`,
    )
    .all(...args, limit + 1) as {
    seq: number
    kind: string
    mem_uid: string
    scope: string
    scope_owner_id: string | null
    revision: number
    at: number
  }[]

  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const entries: ChangeLogEntry[] = page.map((row) => ({
    seq: Number(row.seq),
    kind: row.kind as ChangeLogKind,
    memUid: row.mem_uid,
    scope: row.scope,
    scopeOwnerId: row.scope_owner_id,
    revision: Number(row.revision),
    at: Number(row.at),
  }))

  return {
    entries,
    nextSeq: entries.length > 0 ? (entries[entries.length - 1]?.seq ?? params.sinceSeq) : params.sinceSeq,
    hasMore,
    minRetainedSeq: floor,
    resyncRequired,
  }
}

/**
 * 清理窗口之外的日志。
 *
 * **必须先把水位落盘再删行**：否则删完 `min(seq)` 归零，
 * 过期游标就再也判不出来（见 `minRetainedSeq()` 的说明）。
 * 本轮只做"按 seq 上界删"，压缩策略（同 `mem_uid` 连续 updated 折叠、`deleted` 永不折叠）
 * 尚未实现，见 `docs/memory-provider-and-ui.md` §17 待办。
 *
 * @returns 实际删除的行数。
 */
export function trimChangeLog(db: DatabaseSync, keepUntilSeq: number): number {
  writeWatermark(db, keepUntilSeq)
  const result = db.prepare('delete from memory_change_log where seq < ?').run(keepUntilSeq)
  return Number(result.changes)
}
