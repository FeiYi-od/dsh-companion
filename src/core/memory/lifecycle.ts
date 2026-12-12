/**
 * 记忆核心 · 生命周期七态与删除级联（§09.8 / §09.12）
 *
 * 七态：`candidate` → `active` ⇄ `disputed` / `archived` → `forgotten` / `merged`，终点 `deleted`。
 * 状态迁移**必须**产生 `memory_revision` 记录，且 `memory_change_log` 会自动记一条
 * `state-changed`（由 `trg_mem_cl_au` 触发器负责，因为在同一事务里，不会漏）。
 *
 * 删除语义（§09.12 六处一致，缺一即视为 bug）：
 *   1. 正文 —— `content` / `search_seg` **物理清空**（不是只置状态位），并删掉 `memory_evidence`
 *      （证据里的原话摘录也是正文级敏感内容，契约的回执里没有它的位置，一并清掉并在文档里说明）；
 *   2. FTS 索引 —— 由 `trg_mem_fts_au` 在 `search_seg` 变更时同步移除，删完必须**重新查一次**
 *      并断言 `remainingHits === 0`；
 *   3. 向量索引 —— 删 `memory_embedding`；未配置向量时回执必须是 `'not-configured'` 而不是 0；
 *   4. 图关系 —— `memory_link` 是多态表（`src_type`/`dst_type`），**无法外键级联**，必须显式删；
 *   5. 派生摘要 —— `relation='summarizes'` 的入边单独计数，让面板能说明"顺带清了哪些摘要"；
 *   6. 缓存 —— 由注入的 `MemoryCachePort` 失效并**逐项回报名字**，不允许只回布尔。
 *   外加墓碑（跨库、不在同一事务）：`memory_tombstone` 存内容指纹，备份恢复据此拦截复活。
 *
 * 失败语义：任一必做项失败即整事务回滚并返回失败（不允许"部分成功但报成功"）；
 *          版本不匹配返回 `CONFLICT_REVISION`（不自动重读重写）；不存在返回 `NOT_FOUND`。
 * 超时行为：随 `delete()`，上限 10s；超时返回 `UNCERTAIN_RESULT`。
 */
import type { DatabaseSync } from 'node:sqlite'

import type { DeleteCascadeReport } from '../../contracts/providers/memory.ts'
import { toMatchExpr, toSearchSeg } from '../../infrastructure/storage/splitter.ts'
import { fail, ok, revisionConflict } from './result.ts'
import type { Result } from '../../contracts/common.ts'
import { findRowByUid, rowContentHash } from './row.ts'
import type { MemoryRow } from './row.ts'
import { purgeDeadline, writeTombstone } from './tombstone.ts'

/** 生命周期七态。 */
export const MEMORY_STATUSES = [
  'candidate',
  'active',
  'disputed',
  'archived',
  'forgotten',
  'merged',
  'deleted',
] as const

/** 状态类型。 */
export type MemoryStatus = (typeof MEMORY_STATUSES)[number]

/**
 * 允许的状态迁移。
 *
 * `deleted` 是终点：除了它自己（幂等重放）以外，不允许任何迁移离开它 ——
 * "删除不可逆"是 §09.12 的硬要求，类型上就堵住。
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<MemoryStatus, readonly MemoryStatus[]>> = {
  candidate: ['active', 'disputed', 'forgotten', 'deleted'],
  active: ['disputed', 'archived', 'forgotten', 'merged', 'deleted'],
  disputed: ['active', 'merged', 'forgotten', 'deleted'],
  archived: ['active', 'forgotten', 'deleted'],
  forgotten: ['active', 'deleted'],
  merged: ['active', 'deleted'],
  deleted: [],
}

/** 迁移是否合法。 */
export function canTransition(from: MemoryStatus, to: MemoryStatus): boolean {
  if (from === to) return true
  return ALLOWED_TRANSITIONS[from].includes(to)
}

/**
 * 缓存失效端口。
 *
 * 由服务层实现（内存 LRU / 画像快照 / 注入段落缓存）。**必须返回真正失效了的名字列表**，
 * 面板要逐项展示"清掉了哪些"，只回布尔无法证明生效（§12.2.6）。
 */
export interface MemoryCachePort {
  invalidate(names: readonly string[]): readonly string[];
}

/** 计算与某条记忆相关的缓存名（实现与文档 §7.3 第 6 项一致）。 */
export function cacheNamesForRow(row: MemoryRow): readonly string[] {
  const names = [
    `recall-cache:${row.persona_id}:${row.scope}${row.scope_owner_id === null ? '' : `:${row.scope_owner_id}`}`,
    `portrait-snapshot:${row.persona_id}:${row.scope_owner_id ?? 'global'}`,
    'prompt-section:memory',
    `memory-detail:${row.mem_uid}`,
  ]
  return names
}

/** 修订记录写入（导出给 `correctMemory` / 删除路径共用）。 */
export function appendRevisionRow(
  db: DatabaseSync,
  row: MemoryRow,
  change: string,
  actor: string,
  reason: string | null,
  now: number,
  beforeJson: string | null,
  afterJson: string | null,
  nextRevision: number,
): void {
  db.prepare(
    `insert into memory_revision
       (memory_id, revision, change, before_json, after_json, actor, reason, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, nextRevision, change, beforeJson, afterJson, actor, reason, now)
}

export interface ChangeStatusInput {
  readonly memUid: string
  readonly expectedRevision: number
  readonly to: MemoryStatus
  readonly actor: string
  readonly reason?: string
  readonly now: number
  readonly cache?: MemoryCachePort
}

/** 状态迁移结果。 */
export interface ChangeStatusOutcome {
  readonly memoryId: string
  readonly revision: number
  readonly status: MemoryStatus
  readonly invalidatedCaches: readonly string[]
}

/**
 * 在七态之间迁移（approve / pin / forget / archive / restore 的公共实现）。
 *
 * @returns 成功时给出**写后新修订号**；失败时按契约错误码返回。
 */
export function changeMemoryStatus(
  db: DatabaseSync,
  input: ChangeStatusInput,
): Result<ChangeStatusOutcome> {
  const row = findRowByUid(db, input.memUid)
  if (row === undefined) {
    return fail('NOT_FOUND', 'memory not found', { resource: input.memUid })
  }
  if (row.revision !== input.expectedRevision) {
    return revisionConflict(input.memUid, input.expectedRevision, row.revision)
  }
  const from = row.status as MemoryStatus
  if (!canTransition(from, input.to)) {
    return fail('ILLEGAL_STATE', `illegal status transition: ${from} -> ${input.to}`, {
      resource: input.memUid,
      detail: { from, to: input.to },
    })
  }

  const nextRevision = row.revision + 1
  const invalidated: string[] = []

  db.exec('begin')
  try {
    db.prepare(
      `update memory
         set status = ?, revision = ?, updated_at = ?,
             archived = case when ? = 'archived' then 1 when ? = 'active' then 0 else archived end
       where id = ?`,
    ).run(input.to, nextRevision, input.now, input.to, input.to, row.id)

    appendRevisionRow(
      db,
      row,
      input.to === 'forgotten' ? 'forget' : input.to === 'archived' ? 'archive' : input.to === 'merged' ? 'merge' : 'restore',
      input.actor,
      input.reason ?? null,
      input.now,
      JSON.stringify({ status: from }),
      JSON.stringify({ status: input.to }),
      nextRevision,
    )
    db.exec('commit')
  } catch (error) {
    try {
      db.exec('rollback')
    } catch {
      // 事务可能已被 SQLite 自动回滚。
    }
    return fail('BACKEND_ERROR', error instanceof Error ? error.message : String(error), {
      retryable: true,
      resource: input.memUid,
    })
  }

  if (input.cache !== undefined) {
    const names = cacheNamesForRow(row)
    invalidated.push(...input.cache.invalidate(names))
  }

  return ok({
    memoryId: row.mem_uid,
    revision: nextRevision,
    status: input.to,
    invalidatedCaches: invalidated,
  })
}

export interface CorrectMemoryInput {
  readonly memUid: string
  readonly expectedRevision: number
  readonly content?: string
  readonly validFrom?: number
  readonly validTo?: number
  /**
   * 改正生效起点（v1.2 契约字段，与 `validFrom` **不是一回事**）。
   * `validFrom` = 新事实何时成立；`effectiveFrom` = 从哪一刻起**旧值不再用于召回**。
   * 缺省视为与 `validFrom` 相同。本实现把 `effectiveFrom` 写进旧行的 `valid_to`，
   * 这样"今天才发现昨天记错了"也能正确表达：新事实从昨天成立，但旧值到昨天为止有效。
   */
  readonly effectiveFrom?: number
  readonly supersedes?: string
  readonly reason: string
  readonly actor: string
  readonly now: number
  readonly cache?: MemoryCachePort
}

/** 修正结果。 */
export interface CorrectMemoryOutcome {
  readonly memoryId: string
  readonly revision: number
  readonly supersededUid?: string
  readonly invalidatedCaches: readonly string[]
}

/**
 * 纠正一条记忆（§09.4：**不无条件覆盖历史**）。
 *
 * 两种情形：
 * 1. **原地修正**（同一事实、只是内容写错了/补充细节）：保留行，改 `content` + `search_seg`，
 *    `revision + 1`，写 `memory_revision(change='correct')` 并留 `before_json` / `after_json`。
 * 2. **事实取代**（给了 `supersedes`，或旧记录与新内容冲突）：旧行 `valid_to` 置为
 *    `effectiveFrom ?? validFrom`，旧行**不删不改正文**，可随时撤销。
 *
 * 失败语义：修订号不匹配 `CONFLICT_REVISION`；不存在 `NOT_FOUND`。
 */
export function correctMemory(
  db: DatabaseSync,
  input: CorrectMemoryInput,
): Result<CorrectMemoryOutcome> {
  const row = findRowByUid(db, input.memUid)
  if (row === undefined) return fail('NOT_FOUND', 'memory not found', { resource: input.memUid })
  if (row.revision !== input.expectedRevision) {
    return revisionConflict(input.memUid, input.expectedRevision, row.revision)
  }
  if (row.status === 'deleted') {
    return fail('ILLEGAL_STATE', 'cannot correct a deleted memory', { resource: input.memUid })
  }

  const nextRevision = row.revision + 1
  const nextContent = input.content ?? row.content
  const invalidated: string[] = []

  db.exec('begin')
  try {
    // 观：只有内容变了才需要重算 search_seg（否则触发器不会触发，索引也就不需要动）
    const contentChanged = nextContent !== row.content
    db.prepare(
      `update memory
         set content = ?, search_seg = ?, revision = ?, updated_at = ?,
             valid_from = coalesce(?, valid_from),
             valid_to = coalesce(?, valid_to)
       where id = ?`,
    ).run(
      nextContent,
      contentChanged ? toSearchSeg(nextContent) : row.search_seg,
      nextRevision,
      input.now,
      input.validFrom ?? null,
      input.validTo ?? null,
      row.id,
    )

    // 事实取代：旧行（supersedes 指向的那条）标记失效，但不改正文、不删除
    if (input.supersedes !== undefined) {
      const effectiveAt = input.effectiveFrom ?? input.validFrom ?? input.now
      db.prepare(
        `update memory set valid_to = ?, superseded_by = ?, revision = revision + 1, updated_at = ?
         where mem_uid = ? and deleted_at is null`,
      ).run(effectiveAt, row.id, input.now, input.supersedes)
    }

    appendRevisionRow(
      db,
      row,
      'correct',
      input.actor,
      input.reason,
      input.now,
      JSON.stringify({ content: row.content, validFrom: row.valid_from, validTo: row.valid_to }),
      JSON.stringify({ content: nextContent, validFrom: input.validFrom ?? row.valid_from, validTo: input.validTo ?? row.valid_to }),
      nextRevision,
    )
    db.exec('commit')
  } catch (error) {
    try {
      db.exec('rollback')
    } catch {
      // 事务可能已被 SQLite 自动回滚。
    }
    return fail('BACKEND_ERROR', error instanceof Error ? error.message : String(error), {
      retryable: true,
      resource: input.memUid,
    })
  }

  if (input.cache !== undefined) {
    invalidated.push(...input.cache.invalidate(cacheNamesForRow(row)))
  }

  return ok({
    memoryId: row.mem_uid,
    revision: nextRevision,
    ...(input.supersedes === undefined ? {} : { supersededUid: input.supersedes }),
    invalidatedCaches: invalidated,
  })
}

export interface DeleteMemoryInput {
  readonly memUid: string
  readonly expectedRevision: number
  readonly reason: string
  readonly actor: string
  readonly now: number
  /** 是否配置了向量 Provider；未配置时回执给 `'not-configured'`，**不得填 0 冒充**。 */
  readonly vectorConfigured?: boolean
  readonly cache?: MemoryCachePort
  /** 正文硬清除窗口（天），缺省 90。 */
  readonly purgeAfterDays?: number
}

/**
 * 删除一条记忆，返回六处级联回执。
 *
 * @returns `DeleteCascadeReport`（契约 v1.1 形状）。任一必做项失败即整体失败。
 */
export function deleteMemory(
  db: DatabaseSync,
  input: DeleteMemoryInput,
): Result<DeleteCascadeReport> {
  const row = findRowByUid(db, input.memUid)
  if (row === undefined) {
    return fail('NOT_FOUND', 'memory not found', { resource: input.memUid })
  }
  if (row.revision !== input.expectedRevision) {
    return revisionConflict(input.memUid, input.expectedRevision, row.revision)
  }
  if (row.status === 'deleted') {
    return fail('ILLEGAL_STATE', 'memory is already deleted', { resource: input.memUid })
  }

  // 指纹必须在清空正文**之前**算，否则拿到的是空串 hash（恢复时永远匹配不上）。
  const hash = rowContentHash(row)
  const originalMatchExpr = toMatchExpr(row.content)
  const nextRevision = row.revision + 1

  let graphLinksRemoved = 0
  let derivationsRemoved = 0
  let vectorsRemoved = 0

  db.exec('begin')
  try {
    // ── 第 1 处：正文物理清空 + 证据一并删除（证据里的原话摘录同属正文级内容）
    db.prepare(
      `update memory
         set content = '', search_seg = '', status = 'deleted', revision = ?,
             deleted_at = ?, delete_reason = ?, updated_at = ?
       where id = ?`,
    ).run(nextRevision, input.now, input.reason, input.now, row.id)
    db.prepare('delete from memory_evidence where memory_id = ?').run(row.id)

    // ── 第 3 处：向量索引
    const vectorResult = db
      .prepare('delete from memory_embedding where memory_id = ?')
      .run(row.id)
    vectorsRemoved = Number(vectorResult.changes)

    // ── 第 4/5 处：图关系（多态表，无法外键级联，必须显式删）+ 派生摘要计数
    const derivations = db
      .prepare(
        `select count(*) as c from memory_link
         where relation = 'summarizes'
           and ((src_type = 'memory' and src_id = ?) or (dst_type = 'memory' and dst_id = ?))`,
      )
      .get(row.mem_uid, row.mem_uid) as { c: number | bigint } | undefined
    derivationsRemoved = derivations === undefined ? 0 : Number(derivations.c)

    const links = db
      .prepare(
        `delete from memory_link
         where (src_type = 'memory' and src_id = ?) or (dst_type = 'memory' and dst_id = ?)`,
      )
      .run(row.mem_uid, row.mem_uid)
    graphLinksRemoved = Number(links.changes)

    // ── 修订记录 + 墓碑（同事务，删了但没留指纹 = 恢复时会复活）
    appendRevisionRow(
      db,
      row,
      'delete',
      input.actor,
      input.reason,
      input.now,
      JSON.stringify({ status: row.status, contentLength: row.content.length }),
      JSON.stringify({ status: 'deleted' }),
      nextRevision,
    )
    writeTombstone(db, {
      memUid: row.mem_uid,
      contentHash: hash,
      scope: row.scope,
      subjectId: row.subject_id,
      factKey: row.fact_key,
      deletedAt: input.now,
      deleteReason: input.reason,
      actor: input.actor,
      purgeAfter: purgeDeadline(input.now, input.purgeAfterDays),
    })

    db.exec('commit')
  } catch (error) {
    try {
      db.exec('rollback')
    } catch {
      // 事务可能已被 SQLite 自动回滚。
    }
    return fail('BACKEND_ERROR', error instanceof Error ? error.message : String(error), {
      retryable: true,
      resource: input.memUid,
    })
  }

  // ── 第 2 处：FTS 索引。触发器已同步，这里**重新查一次**证明真的查不到了。
  //    必须在提交后查：事务内的 external content 索引状态不保证与提交后一致。
  const remainingHits =
    originalMatchExpr.length === 0
      ? 0
      : Number(
          (
            db
              .prepare(
                `select count(*) as c from memory_fts f
                 join memory m on m.id = f.rowid
                 where memory_fts match ? and m.mem_uid = ?`,
              )
              .get(originalMatchExpr, row.mem_uid) as { c: number | bigint } | undefined
          )?.c ?? 0,
        )

  if (remainingHits > 0) {
    // 不静默：索引没清干净意味着"删了但还能被检索到"，这是最严重的一类失败。
    return fail('BACKEND_ERROR', 'delete incomplete: memory still present in full-text index', {
      retryable: true,
      resource: input.memUid,
      detail: { remainingHits },
    })
  }

  // ── 第 6 处：缓存。逐项回报名字，只回布尔无法证明生效。
  const invalidated = input.cache === undefined ? [] : input.cache.invalidate(cacheNamesForRow(row))

  return ok({
    content: 'cleared',
    ftsIndex: { removed: true, remainingHits },
    vectorIndex: input.vectorConfigured === true ? { removed: vectorsRemoved } : 'not-configured',
    graphLinks: { removed: graphLinksRemoved },
    derivations: { removed: derivationsRemoved },
    caches: { invalidated },
    tombstone: { memoryId: row.mem_uid, contentHash: hash },
  })
}
