import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { DatedCreativeWork } from './creative-runs.ts'
import { validSandboxPath, validSandboxProject, type SandboxSource } from './workspace/source.ts'
import { writeBytesAtomic, type WorkspaceFsGuard } from './workspace-fs-guard.ts'

const kinds = {
  fiction: ['小说', 'txt'],
  essay: ['文章随笔', 'txt'],
  cultivation: ['修炼笔记', 'txt'],
  script: ['脚本工具', 'mjs'],
  game: ['游戏', 'html'],
} as const satisfies Record<DatedCreativeWork['artifactKind'], readonly [string, string]>
const datePattern = /^\d{4}-\d{2}-\d{2}$/u
const personaPattern = /^[A-Za-z0-9_-]{1,64}$/u
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const key = (id: string) => digest(id).slice(0, 12)
function label(text: string): string {
  const clean = text.normalize('NFC').replace(/[\p{C}<>:"/\\|?*]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  return Array.from(clean).slice(0, 18).join('').replace(/[. ]+$/u, '')
}

function workPath(identity: string, work: DatedCreativeWork): string {
  const [category, ext] = kinds[work.artifactKind]
  const date = datePattern.test(work.dateKey) ? work.dateKey : '未标日期'
  const chapter = '第' + String(work.chapter) + (work.artifactKind === 'fiction' ? '章' : '期')
  const revision = work.revision === undefined ? '原稿' : '修订' + String(work.revision)
  const name = [date, label(work.projectTitle), chapter, label(work.title), revision, key(work.workId)].filter(Boolean).join(' ')
  return ['creations', category, key(identity), name + '.' + ext].join('/')
}
function diaryPath(persona: string, date: string): string {
  return 'diaries/' + (personaPattern.test(persona) ? key(persona) : 'legacy') + '/' + date + '.txt'
}

interface ArchiveOptions {
  readonly db: DatabaseSync
  readonly dataDir: string
  readonly guard: WorkspaceFsGuard
  readonly works: (identity: string) => Iterable<DatedCreativeWork>
  readonly sources?: () => Iterable<SandboxSource>
}

function programPath(identity: string, relativePath: string) {
  const [project, ...parts] = relativePath.split('/')
  if (!identity || !project || !validSandboxProject(project) || !validSandboxPath(parts.join('/'))) throw new Error('无效程序路径')
  return 'creations/沙箱程序/' + key(identity) + '/' + relativePath
}

/** The administrative panel can inspect all scopes. In a conversation only the
 * currently active character and world may enumerate or read managed files. */
export function archiveVisibleTo(persona: string, identity: string) {
  const diary = personaPattern.test(persona) ? key(persona) : 'legacy'
  const world = key(identity)
  return (root: string, path: string) => {
    if (root !== 'work') return true
    const [folder, sub, scope] = path.toLowerCase().split('/')
    if (folder === 'diaries') return sub === undefined || sub === diary
    if (folder === 'creations') return scope === undefined || scope === world
    return true
  }
}

/** Rebuildable mirrors. Keep hashes, never a second copy of private text, in the ledger.
 * Don't register these as temporary downloads or as shareable attachments. */
export function createWorkArchive({ db, dataDir, guard, works, sources }: ArchiveOptions) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_work_archive (path_hash TEXT PRIMARY KEY, content_hash TEXT NOT NULL)')
  const previous = db.prepare('SELECT content_hash FROM companion_work_archive WHERE path_hash = ?')
  const remember = db.prepare('INSERT OR REPLACE INTO companion_work_archive (path_hash, content_hash) VALUES (?, ?)')
  const pending = new Map<string, string>()
  function status() {
    const issue = pending.values().next().value
    return { pending: pending.size, ...(issue ? { issue } : {}) }
  }

  // The batch never yields. Take the expensive full quota snapshot once, lazily
  // on the first change, and account for each successful atomic replacement.
  function batch() {
    let remaining: number | undefined
    return (path: string, source: () => Buffer) => {
      try {
        const resolved = guard.resolveSafePath('work', path)
        if (!resolved.ok) return void pending.set(path, resolved.reason)
        const target = resolved.fullPath
        const pathHash = digest(target)
        const bytes = source()
        const hash = digest(bytes)
        const old = lstatSync(target, { throwIfNoEntry: false })
        if (old && (!old.isFile() || old.nlink > 1 || old.size > 16 * 1024 * 1024)) {
          return void pending.set(path, '归档位置已有其他文件或链接，请移走冲突项后重试')
        }
        const actual = old ? digest(readFileSync(target)) : undefined
        const known = previous.get(pathHash)?.['content_hash']
        if (actual !== hash) {
          if (actual && actual !== known) return void pending.set(path, '同名文件已在外部修改，已保留原件，请移走冲突文件后重试')
          if (remaining === undefined) {
            const usage = guard.usage(0)
            remaining = usage.limitBytes - usage.totalBytes
          }
          const delta = bytes.length - (old?.size ?? 0)
          if (delta > remaining) return void pending.set(path, '空间不足，请释放空间或调高配额后重试')
          writeBytesAtomic(target, bytes)
          remaining -= delta
          guard.recordAudit({ action: 'archive', root: 'work', target: path, outcome: 'ok', bytesDelta: delta })
        }
        if (known !== hash) remember.run(pathHash, hash)
        pending.delete(path)
      } catch {
        pending.set(path, '归档读写失败，请检查工作区和原文件权限')
      }
    }
  }

  function reconcile() {
    pending.clear()
    const save = batch()
    try {
      const identities = db.prepare('SELECT DISTINCT identity FROM companion_creative_run WHERE chapter IS NOT NULL UNION SELECT identity FROM companion_creative_revision').all()
      for (const row of identities) {
        const id = String(row['identity'])
        for (const work of works(id)) save(workPath(id, work), () => Buffer.from(work.body))
      }
    } catch { pending.set('creations', '创作库读取失败，原始作品已保留') }
    try {
      for (const source of sources?.() ?? []) {
        save(programPath(source.identity, source.relativePath), () => Buffer.from(source.content))
      }
    } catch { pending.set('programs', '沙箱源码读取失败，原始程序已保留') }
    const diaryRoot = join(dataDir, 'diary')
    function readFolder(id: string, dir: string) {
      for (const file of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (file.isFile() && /^\d{4}-\d{2}-\d{2}\.txt$/u.test(file.name)) {
          save(diaryPath(id, file.name.slice(0, 10)), () => readFileSync(join(dir, file.name)))
        } else if (!id && file.isDirectory() && personaPattern.test(file.name)) {
          try { readFolder(file.name, join(dir, file.name)) }
          catch { pending.set('diaries/' + key(file.name), '部分日记目录无法读取') }
        }
      }
    }
    try {
      const root = lstatSync(diaryRoot, { throwIfNoEntry: false })
      if (root?.isDirectory()) readFolder('', diaryRoot)
      else if (root) pending.set('diaries', '原日记目录不是普通目录')
    } catch { pending.set('diaries', '原日记目录无法读取') }
    return status()
  }

  return {
    status, reconcile,
    saveProgram(identity: string, relativePath: string, content: string) {
      batch()(programPath(identity, relativePath), () => Buffer.from(content))
    },
    saveWork(identity: string, work: DatedCreativeWork) {
      batch()(workPath(identity, work), () => Buffer.from(work.body))
    },
    saveDiary(persona: string, date: string, text: string) {
      if (datePattern.test(date)) batch()(diaryPath(persona, date), () => Buffer.from(text))
    },
  }
}
