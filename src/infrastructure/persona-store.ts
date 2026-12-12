/**
 * 人设文件仓库（P1-C）：`persona/original/` 是**当前生效版**，`persona/revisions/` 是归档。
 *
 * 为什么单独一层：core（`src/core/persona/edit.ts`）是纯函数、不碰 fs；
 * 读写的所有"物理细节"都在这里，于是：
 * - 换存储（比如以后放数据库）只改这一个文件；
 * - 冒烟里可以注入临时目录，不动真实人设。
 *
 * 原子写：先写 `*.tmp` 再 `rename`。直接覆盖写有"写到一半断电 → 人设变半截 JSON"的风险，
 * 而人设坏掉比数据坏掉更糟（她整个人格都会读不出来）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 一个归档版本。 */
export interface PersonaRevisionFile {
  readonly number: number
  readonly fileName: string
  readonly bytes: number
  readonly note?: string
  readonly updatedAt?: string
  readonly updatedBy?: string
}

export interface PersonaStore {
  /** 读当前生效版（`character.json`）。 */
  readCharacter(): Record<string, unknown> | undefined
  /** 读世界书当前版。 */
  readWorldbook(): Record<string, unknown> | undefined
  /** 原子写当前版。 */
  writeCharacter(value: Record<string, unknown>): void
  /** 原子写世界书。 */
  writeWorldbook(value: Record<string, unknown>): void
  /** 把一份内容归档成 `revisions/v<n>.character.json`（已存在则不覆盖）。 */
  archiveCharacter(revision: number, value: Record<string, unknown>): string
  /** 列出归档版本（按版本号倒序）。 */
  listRevisions(): readonly PersonaRevisionFile[]
  /** 读某个归档版本。 */
  readRevision(revision: number): Record<string, unknown> | undefined
}

export interface PersonaStoreOptions {
  /** `persona/original` 的绝对路径。 */
  readonly dir: string
  /** 归档目录；缺省 `<dir>/../revisions`（与 `original/` 平级）。 */
  readonly revisionsDir?: string
}

/** 归档文件名：`v5.character.json`。 */
export const revisionFileName = (revision: number): string => `v${String(revision)}.character.json`

export function createPersonaStore(options: PersonaStoreOptions): PersonaStore {
  const dir = options.dir
  const revisionsDir = options.revisionsDir ?? join(dir, '..', 'revisions')

  const readJson = (path: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }

  const writeAtomic = (path: string, value: Record<string, unknown>): void => {
    mkdirSync(join(path, '..'), { recursive: true })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmp, path)
  }

  return {
    readCharacter: () => readJson(join(dir, 'character.json')),
    readWorldbook: () => readJson(join(dir, 'worldbook.json')),

    writeCharacter: (value) => writeAtomic(join(dir, 'character.json'), value),
    writeWorldbook: (value) => writeAtomic(join(dir, 'worldbook.json'), value),

    archiveCharacter(revision, value) {
      mkdirSync(revisionsDir, { recursive: true })
      const path = join(revisionsDir, revisionFileName(revision))
      // **已归档的内容不覆盖**：同一版本号出现两份不同内容就是历史失真。
      if (!existsSync(path)) writeAtomic(path, value)
      return path
    },

    listRevisions() {
      if (!existsSync(revisionsDir)) return []
      return readdirSync(revisionsDir)
        .filter((name) => /^v\d+\.character\.json$/.test(name))
        .map((name) => {
          const revision = Number(name.slice(1, name.indexOf('.')))
          const path = join(revisionsDir, name)
          const parsed = readJson(path)
          const revisionMeta =
            parsed !== undefined && typeof parsed['revision'] === 'object' && parsed['revision'] !== null
              ? (parsed['revision'] as Record<string, unknown>)
              : {}
          let bytes = 0
          try {
            bytes = readFileSync(path).byteLength
          } catch {
            bytes = 0
          }
          return {
            number: revision,
            fileName: name,
            bytes,
            ...(typeof revisionMeta['note'] === 'string' ? { note: revisionMeta['note'] } : {}),
            ...(typeof revisionMeta['updatedAt'] === 'string' ? { updatedAt: revisionMeta['updatedAt'] } : {}),
            ...(typeof revisionMeta['updatedBy'] === 'string' ? { updatedBy: revisionMeta['updatedBy'] } : {}),
          }
        })
        .sort((a, b) => b.number - a.number)
    },

    readRevision: (revision) => readJson(join(revisionsDir, revisionFileName(revision))),
  }
}
