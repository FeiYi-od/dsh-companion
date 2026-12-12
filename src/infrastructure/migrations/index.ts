/**
 * 基础设施 · 迁移注册表
 *
 * 作用域：迁移的唯一清单来源。新增 schema 变更**只能**追加新版本，不得修改已发布的迁移文本
 * （已发布迁移的 `checksum` 会被 runner 记入 `schema_migration`，改动即视为篡改）。
 *
 * 回滚限制（§13.3）：**forward-only**。破坏性迁移必须标 `irreversible: true`，
 * 其唯一的回滚手段是「从迁移前备份整库恢复」。
 */
import { INIT_MIGRATION_001_SQL } from './001-init.ts'
import { MIGRATION_002_SQL } from './002-change-log-trigger-scope.ts'
import { MIGRATION_003_SQL } from './003-change-log-watermark.ts'
import { MIGRATION_004_SQL } from './004-life-snapshot.ts'
import { MIGRATION_005_SQL } from './005-memory-reality-and-stickers.ts'
import { MIGRATION_006_SQL } from './006-person-identity.ts'
import { MIGRATION_007_SQL } from './007-native-stickers-and-assets.ts'

export interface Migration {
  /** 单调递增的版本号，对应 `pragma user_version`。 */
  readonly version: number
  /** 短名，进 `schema_migration.name`。 */
  readonly name: string
  /** DDL 全文（内联字符串，见 001-init.ts 顶部说明）。 */
  readonly sql: string
  /** 是否不可逆：`true` 表示回滚只能整库从备份恢复（会丢该迁移之后的所有写入）。 */
  readonly irreversible: boolean
}

/**
 * 全部迁移，**必须按 version 升序**。
 *
 * 001 是建库迁移，天然不可逆。
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'init', sql: INIT_MIGRATION_001_SQL, irreversible: true },
  { version: 2, name: 'change-log-trigger-scope', sql: MIGRATION_002_SQL, irreversible: false },
  { version: 3, name: 'change-log-watermark', sql: MIGRATION_003_SQL, irreversible: false },
  { version: 4, name: 'life-snapshot', sql: MIGRATION_004_SQL, irreversible: false },
  { version: 5, name: 'memory-reality-and-stickers', sql: MIGRATION_005_SQL, irreversible: false },
  { version: 6, name: 'person-identity', sql: MIGRATION_006_SQL, irreversible: true },
  { version: 7, name: 'native-stickers-and-assets', sql: MIGRATION_007_SQL, irreversible: false },
]

/**
 * 迁移记账表名（**单一来源**）。
 *
 * 为什么单独导出：这个名字曾经在迁移 DDL 与诊断脚本里**各写一次**，
 * 而 `portable-doctor` 写成了复数 `schema_migrations` —— 于是用户跑第一条命令就看到
 * 「❌ 引擎打不开数据库：no such table」，实际库完全正常（一个 `s` 的假警）。
 * 诊断工具报假警比功能 bug 更伤信任，所以表名只许从这里拿。
 *
 * 注意：`portable-doctor.mjs` 是**独立脚本**（要能脱离仓库/TS 运行），
 * 无法 import 这里的常量；它自带一份同名常量，并由 `deploy-check` 断言"两处一致"。
 */
export const MIGRATION_TABLE = 'schema_migration'

/** 当前代码期望的最高 schema 版本。 */
export const LATEST_SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (highest, migration) => (migration.version > highest ? migration.version : highest),
  0,
)

/** 取 version 大于 `current` 的待执行迁移，按 version 升序。 */
export function pendingMigrations(
  current: number,
  migrations: readonly Migration[] = MIGRATIONS,
): readonly Migration[] {
  return migrations
    .filter((migration) => migration.version > current)
    .sort((a, b) => a.version - b.version)
}

/** 一组迁移里的最高版本号（0 表示空集）。 */
export function highestVersion(migrations: readonly Migration[] = MIGRATIONS): number {
  return migrations.reduce(
    (highest, migration) => (migration.version > highest ? migration.version : highest),
    0,
  )
}
