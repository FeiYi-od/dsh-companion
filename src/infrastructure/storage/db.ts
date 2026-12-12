/**
 * 基础设施 · 记忆库连接与 PRAGMA 基线
 *
 * 作用域：默认记忆 Provider 的唯一连接工厂。**任何**打开记忆库的代码都走这里，
 * 避免不同调用点用不同 PRAGMA 组合导致行为漂移（例如一边开 `foreign_keys` 一边没开，
 * 删除级联就会时灵时不灵）。
 *
 * 实测依据（`tests/memory/probe-sqlite.mjs`）：宿主 SQLite 3.53.4、`node:sqlite` 免 flag 可用、
 * WAL / `synchronous` / `busy_timeout` / `backup` / `function` / `aggregate` / `serialize` 均可用，
 * **没有** `db.transaction()` 助手（须自己 `exec('begin'/'commit'/'rollback')`）。
 *
 * 失败语义：打开失败直接抛（属于启动期错误，不可静默降级）；`integrity` 检查失败抛
 * `MemoryStorageIntegrityError`，由上层决定是否 rebuild。
 * 超时行为：默认 `busy_timeout=5000ms`；锁冲突超过该值由 SQLite 抛 `SQLITE_BUSY`。
 */
import { DatabaseSync } from 'node:sqlite'
import type { SQLOutputValue } from 'node:sqlite'

/** 默认忙等上限：抽取管线是异步小事务，5s 足够吸收面板并发写。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000

export interface OpenMemoryDatabaseOptions {
  /** 数据库文件路径；`':memory:'` 仅用于测试。 */
  readonly path: string
  /** 只读打开（面板等只读路径用，写操作直接失败）。 */
  readonly readOnly?: boolean
  /** 忙等上限，缺省 `DEFAULT_BUSY_TIMEOUT_MS`。 */
  readonly busyTimeoutMs?: number
}

/** 存储层完整性检查失败（与业务失败区分，属基础设施错误）。 */
export class MemoryStorageIntegrityError extends Error {
  readonly detail: string

  constructor(detail: string) {
    super(`memory storage integrity check failed: ${detail}`)
    this.name = 'MemoryStorageIntegrityError'
    this.detail = detail
  }
}

/** 把 SQLite 标量结果转成 number；非数值返回 `undefined`。 */
function toNumber(value: SQLOutputValue | undefined): number | undefined {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  return undefined
}

/** 把 SQLite 标量结果转成 string；非字符串返回 `undefined`。 */
function toStringValue(value: SQLOutputValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * 打开记忆库并应用 PRAGMA 基线。
 *
 * 应用的 PRAGMA（顺序有意义）：
 * 1. `busy_timeout` —— 必须先设，后续 PRAGMA 也可能撞锁；
 * 2. `journal_mode=WAL` —— 读写并发的基础；只读连接跳过（会报错）；
 * 3. `synchronous=NORMAL` —— WAL 下的常规选择，兼顾问安全与写入量；
 * 4. `foreign_keys=ON` —— 删除级联依赖它，务必显式开（SQLite 默认是关的）。
 */
export function openMemoryDatabase(options: OpenMemoryDatabaseOptions): DatabaseSync {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
  const db = new DatabaseSync(options.path, {
    readOnly: options.readOnly === true,
    enableForeignKeyConstraints: true,
    timeout: busyTimeoutMs,
  })

  db.exec(`pragma busy_timeout = ${String(busyTimeoutMs)}`)
  if (options.readOnly !== true) {
    // 只读连接上设置 journal_mode 会报错，必须跳过。
    db.exec('pragma journal_mode = WAL')
    db.exec('pragma synchronous = NORMAL')
  }
  db.exec('pragma foreign_keys = ON')
  return db
}

/** 读 `pragma user_version`（迁移版本号的 O(1) 判定入口）。 */
export function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('pragma user_version').get()
  return toNumber(row?.['user_version']) ?? 0
}

/** 写 `pragma user_version`。**必须在迁移事务内调用**，以便与 DDL 一起提交或回滚。 */
export function setUserVersion(db: DatabaseSync, version: number): void {
  db.exec(`pragma user_version = ${String(version)}`)
}

/** 读 `pragma journal_mode` 的当前值（诊断用）。 */
export function readJournalMode(db: DatabaseSync): string {
  const row = db.prepare('pragma journal_mode').get()
  return toStringValue(row?.['journal_mode']) ?? 'unknown'
}

/** 表是否存在（迁移与诊断用）。 */
export function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(`select 1 as ok from sqlite_master where type = 'table' and name = ? limit 1`)
    .get(table)
  return toNumber(row?.['ok']) === 1
}

/**
 * 校验 FTS5 索引与正文表一致。
 *
 * external content 形态下这是唯一能发现"索引漂移"的手段；失败时应 `rebuildFtsIndex()`。
 * 依据：设计文档 §3.3；`integrity-check` 与 `rebuild` 均已实测可用。
 *
 * **必须用可写连接调用**：`integrity-check` 本质是往 FTS5 虚表 insert 一条命令，
 * 只读连接会直接报 `attempt to write a readonly database`（实测）。启动自检与迁移后自检
 * 都发生在可写连接上，正常路径不受影响；面板等只读路径不要调它。
 *
 * @param db 可写连接。
 * @throws {MemoryStorageIntegrityError} 索引与正文不一致，或 `memory_fts` 不存在。
 */
export function assertFtsIntegrity(db: DatabaseSync): void {
  if (!tableExists(db, 'memory_fts')) {
    throw new MemoryStorageIntegrityError('memory_fts table is missing')
  }
  try {
    db.exec(`insert into memory_fts(memory_fts) values('integrity-check')`)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new MemoryStorageIntegrityError(detail)
  }
}

/**
 * 重建 FTS 索引。
 *
 * 必须可用的场景：备份恢复后、`search_seg` 被迁移改过之后、`integrity-check` 报错之后。
 * **这正是选择 external content 而非 contentless 的唯一决定性理由** ——
 * 两种 contentless 形态都不支持 `rebuild`，索引一旦漂移就没有修复手段。
 */
export function rebuildFtsIndex(db: DatabaseSync): void {
  if (!tableExists(db, 'memory_fts')) {
    throw new MemoryStorageIntegrityError('memory_fts table is missing')
  }
  db.exec(`insert into memory_fts(memory_fts) values('rebuild')`)
}

/**
 * 把 WAL 归并回主库并截断，控制 `-wal` 文件增长。
 *
 * 建议在启动完成后、以及每 N 分钟调用一次（设计文档 §13.3 标为【待验证】，
 * 实现中先按显式调用处理，不做后台定时器）。
 */
export function checkpointWal(db: DatabaseSync): void {
  db.exec('pragma wal_checkpoint(TRUNCATE)')
}
