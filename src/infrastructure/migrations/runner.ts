/**
 * 基础设施 · 迁移执行器（备份 → 事务 → 失败回滚 → 从备份恢复）
 *
 * 依据：`docs/memory-provider-and-ui.md` §7.5（§13.3 数据迁移）。
 *
 * 流程（不可调换顺序）：
 * 1. 读 `pragma user_version` 与 `sqlite_master`，确定当前版本；
 * 2. 有待执行迁移 → **先备份整库**（`node:sqlite` 的 `backup()`，实测 39.3MB/92ms）；
 * 3. 逐个迁移：`begin` → 执行 DDL → 写 `schema_migration` → 写 `user_version` → `commit`；
 *    任一步抛错 → `rollback` → 关闭连接 → 从备份覆盖 → 抛 `MigrationError(restored: true)`；
 * 4. 全部成功后跑 `integrity-check` + `rebuild`（动过 `search_seg`/FTS schema 时必需）；
 * 5. 输出可观察结果（`MigrationResult`），供面板「故障恢复」验收使用。
 *
 * 作用域：**唯一**允许执行 DDL 的地方。业务代码不得 exec 迁移 SQL。
 * 失败语义：绝不"半成功"。失败即整库回到迁移前状态，并把状态写进 `schema_migration.status='failed'`
 *           （若该表已存在）；不可逆迁移的失败意味着该次迁移之后的所有写入都会丢，必须在日志里喊出来。
 * 超时行为：`backup()` 是异步且可能较慢（大库可达秒级），不做硬超时；由调用方决定是否加外层超时。
 */
import { backup } from 'node:sqlite'
import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { openMemoryDatabase, readUserVersion, setUserVersion, tableExists, assertFtsIntegrity, rebuildFtsIndex } from '../storage/db.ts'
import { MIGRATIONS, highestVersion, pendingMigrations } from './index.ts'
import type { Migration } from './index.ts'

/** 单次迁移的执行记录。 */
export interface AppliedMigrationRecord {
  readonly version: number
  readonly name: string
  readonly durationMs: number
}

/** 迁移结果（成功路径）。 */
export interface MigrationResult {
  /** 迁移前的 schema 版本。 */
  readonly fromVersion: number
  /** 迁移后的 schema 版本（无待执行迁移时等于 `fromVersion`）。 */
  readonly toVersion: number
  /** 本次实际执行的迁移，按 version 升序；无待执行时为空数组。 */
  readonly applied: readonly AppliedMigrationRecord[]
  /** 是否因为没有待执行迁移而直接跳过（`applied` 为空时为 `true`）。 */
  readonly skipped: boolean
  /** 迁移前备份的路径；`skipped` 时为 `null`。 */
  readonly backupPath: string | null
  /** 是否已从备份恢复（失败路径才会 `true`，成功恒为 `false`）。 */
  readonly restoredFromBackup: boolean
  /** 迁移后 `integrity-check` 是否通过；`skipped` 时为 `null`。 */
  readonly integrityOk: boolean | null
}

/** 迁移失败（已尽力恢复）。 */
export class MigrationError extends Error {
  /** 失败的迁移版本。 */
  readonly version: number
  /** 是否已从备份恢复成功。 */
  readonly restored: boolean
  /** 备份文件路径（未备份成功时为 `null`）。 */
  readonly backupPath: string | null
  /** 该迁移是否不可逆（`true` ⇒ 恢复会丢掉迁移后的全部写入）。 */
  readonly irreversible: boolean

  constructor(params: {
    readonly version: number
    readonly restored: boolean
    readonly backupPath: string | null
    readonly irreversible: boolean
    readonly cause: unknown
  }) {
    const causeMessage = params.cause instanceof Error ? params.cause.message : String(params.cause)
    super(
      `migration v${String(params.version)} failed: ${causeMessage}` +
        (params.restored
          ? ` [restored from ${params.backupPath ?? 'unknown'}]`
          : ' [RESTORE FAILED — database may be inconsistent]'),
    )
    this.name = 'MigrationError'
    this.version = params.version
    this.restored = params.restored
    this.backupPath = params.backupPath
    this.irreversible = params.irreversible
  }
}

export interface MigrationRunnerOptions {
  /** 数据库文件路径。 */
  readonly dbPath: string
  /** 备份目录（不存在会自动创建）。 */
  readonly backupDir: string
  /**
   * 迁移清单覆盖（**仅供测试与故障演练**）。
   *
   * 缺省用 `MIGRATIONS`。生产路径不得传它 —— 它存在的唯一理由是让「迁移失败 → 从备份恢复」
   * 这条验收要求能被真实测出来（设计文档 §7.5 / §14 故障恢复组），而不是靠读代码相信。
   */
  readonly migrations?: readonly Migration[]
  /** 时间源（毫秒），便于测试注入。 */
  readonly now?: () => number
  /** 日志回调（默认静默）；用于把迁移过程写进运行日志。 */
  readonly log?: (message: string) => void
}

/** 迁移 SQL 的指纹，用于发现"已发布迁移被改写"。 */
function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex')
}

/** 备份文件名：`mem-pre-v<from>-<timestamp>.db`。 */
function backupFileName(fromVersion: number, timestamp: number): string {
  return `mem-pre-v${String(fromVersion)}-${String(timestamp)}.db`
}

/**
 * WAL 的伴生文件必须一起清掉。
 *
 * 只覆盖主库而留着旧的 `-wal` / `-shm`，SQLite 下次打开会把旧 WAL 重放到新主库上，
 * 恢复等于白做（甚至会拼出更糟的中间态）。
 */
function removeWalSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const path = `${dbPath}${suffix}`
    if (existsSync(path)) rmSync(path, { force: true })
  }
}

/**
 * 把备份恢复到主库。
 *
 * 三个必须做对的细节：
 * 1. **先写临时文件再改名**：`copyFileSync` 直接覆盖目标不是原子的，
 *    拷到一半失败会把主库截断成半个文件 —— 那比重启失败还糟。
 * 2. **改名前清掉 WAL 伴生文件**：留着旧 `-wal`，SQLite 下次打开会把它重放到新主库上，
 *    恢复等于白做。
 * 3. **短暂重试**：Windows 上杀毒软件、文件索引器、未关闭的连接都会瞬时占住句柄（实测 EPERM）。
 *    因此重试若干次而不是一次失败就放弃。
 *
 * 注意：**其他仍打开的连接会一直挡住改名**。迁移属于启动期操作，调用方必须在迁移前
 * 关闭自己的连接；若仍有别的连接持锁，本函数会返回 `false`，由调用方按"恢复失败"处理
 * （`MigrationError.restored === false`，日志里会明确喊出来），不要当成成功。
 *
 * @returns 是否恢复成功。
 */
async function restoreFromBackup(backupPath: string, dbPath: string): Promise<boolean> {
  const stagingPath = `${dbPath}.restore-tmp`
  const maxAttempts = 5

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      copyFileSync(backupPath, stagingPath)
      removeWalSidecars(dbPath)
      renameSync(stagingPath, dbPath)
      return true
    } catch {
      // 清掉可能残留的半成品临时文件，再退避重试。
      if (existsSync(stagingPath)) rmSync(stagingPath, { force: true })
      if (attempt < maxAttempts) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50 * attempt)
        })
      }
    }
  }
  return false
}

/**
 * 执行所有待完成的迁移。
 *
 * @throws {MigrationError} 任一迁移失败；`restored` 表示是否已回到迁移前状态。
 */
export async function runMigrations(options: MigrationRunnerOptions): Promise<MigrationResult> {
  const now = options.now ?? (() => Date.now())
  const log = options.log ?? (() => undefined)
  const migrations = options.migrations ?? MIGRATIONS
  const targetVersion = highestVersion(migrations)

  mkdirSync(options.backupDir, { recursive: true })

  let db: DatabaseSync = openMemoryDatabase({ path: options.dbPath })
  const fromVersion = readUserVersion(db)

  // 先判"库比代码新"，后判"有没有待执行迁移"。
  // 顺序反了会出现：库是 v99、代码只到 v1 时 pending 为空 → 静默 skipped，
  // 旧代码照常往新库里写，把新字段写坏。这个顺序不能动。
  if (fromVersion > targetVersion) {
    db.close()
    throw new MigrationError({
      version: fromVersion,
      restored: false,
      backupPath: null,
      irreversible: false,
      cause: new Error(
        `database schema v${String(fromVersion)} is newer than code v${String(targetVersion)}; refusing to downgrade`,
      ),
    })
  }

  const pending = pendingMigrations(fromVersion, migrations)

  if (pending.length === 0) {
    db.close()
    return {
      fromVersion,
      toVersion: fromVersion,
      applied: [],
      skipped: true,
      backupPath: null,
      restoredFromBackup: false,
      integrityOk: null,
    }
  }

  // ── 备份（迁移前） ────────────────────────────────────────────────
  const timestamp = now()
  const backupPath = join(options.backupDir, backupFileName(fromVersion, timestamp))
  const backupStartedAt = now()
  await backup(db, backupPath, { rate: 500 })
  log(`migration backup written: ${backupPath} (${String(now() - backupStartedAt)}ms)`)

  const applied: AppliedMigrationRecord[] = []
  const isFreshInstall = fromVersion === 0

  for (const migration of pending) {
    const startedAt = now()
    try {
      db.exec('begin')
      db.exec(migration.sql)
      setUserVersion(db, migration.version)
      // schema_migration 由 001 自己创建：在同一个事务里、DDL 之后写，才能保证表已存在。
      const insert = db.prepare(
        `insert or replace into schema_migration
           (version, name, applied_at, duration_ms, checksum, backup_path, status)
         values (?, ?, ?, ?, ?, ?, 'applied')`,
      )
      insert.run(
        migration.version,
        migration.name,
        now(),
        now() - startedAt,
        checksumOf(migration.sql),
        backupPath,
      )
      db.exec('commit')
      applied.push({
        version: migration.version,
        name: migration.name,
        durationMs: now() - startedAt,
      })
      log(`migration v${String(migration.version)} ${migration.name} applied in ${String(now() - startedAt)}ms`)
    } catch (error) {
      // 先回滚本次事务，再关连接，最后整库恢复。
      try {
        db.exec('rollback')
      } catch {
        // 事务可能已因错误自动回滚；这里吞掉，继续做整库恢复。
      }

      // 尽力把失败状态写进 schema_migration（仅在表已存在时可能成功）。
      if (tableExists(db, 'schema_migration')) {
        try {
          db.prepare(
            `insert or replace into schema_migration
               (version, name, applied_at, duration_ms, checksum, backup_path, status)
             values (?, ?, ?, ?, ?, ?, 'failed')`,
          ).run(
            migration.version,
            migration.name,
            now(),
            now() - startedAt,
            checksumOf(migration.sql),
            backupPath,
          )
        } catch {
          // 记账失败不影响恢复流程。
        }
      }

      db.close()
      const restored = await restoreFromBackup(backupPath, options.dbPath)
      log(
        `migration v${String(migration.version)} FAILED: ` +
          `${error instanceof Error ? error.message : String(error)}; restored=${String(restored)}`,
      )
      throw new MigrationError({
        version: migration.version,
        restored,
        backupPath,
        irreversible: migration.irreversible,
        cause: error,
      })
    }
  }

  // ── 迁移后自检 ────────────────────────────────────────────────────
  let integrityOk = false
  try {
    if (isFreshInstall) {
      // 全新库：索引刚建，先 rebuild 一次保证 external content 与正文严格一致。
      rebuildFtsIndex(db)
    }
    assertFtsIntegrity(db)
    integrityOk = true
  } finally {
    db.close()
  }

  return {
    fromVersion,
    toVersion: targetVersion,
    applied,
    skipped: false,
    backupPath,
    restoredFromBackup: false,
    integrityOk,
  }
}

/**
 * 只读判定：当前库是否已是代码期望的版本（启动期快速路径）。
 *
 * 不打开写入连接、不做备份，仅回答"要不要跑迁移"。
 */
export function needsMigration(db: DatabaseSync): boolean {
  return readUserVersion(db) < highestVersion()
}

/** 暴露给测试与诊断：已注册的迁移清单（只读）。 */
export function registeredMigrations(): readonly Migration[] {
  return MIGRATIONS
}
