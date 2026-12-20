/**
 * 宿主沙箱文件守卫 · 自定义下载区与工作区目录访问控制 + GB 级空间配额 + 审计台账。
 *
 * 边界与安全语义：
 * - 所有读写删改必须落在 `downloadDir`（`download`）或 `workDir`（`work`）之内；
 * - 严格拒绝 `..` 路径穿越、绝对路径以及任何经 `realpathSync` 解析后逃逸出沙箱根目录的符号链接；
 * - 严禁删除沙箱根目录自身；
 * - 写入前必须通过 `assertQuota`，达到/超出 `limitBytes` 时返回明确中文拒绝理由，引导 Agent 先删旧文件释放空间；
 * - 同步维护 `download_asset_manifest` 与 `workspace_audit_log`。
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  closeSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  DownloadAssetPurpose,
  DownloadAssetRecord,
  WorkspaceAuditEntry,
  WorkspaceFileEntry,
  WorkspaceRootKind,
  WorkspaceStoragePolicy,
  WorkspaceStorageUsage,
} from '../../contracts/workspace-storage.ts'
import { decodeChatText, extractChatDocument, MAX_INPUT_BYTES } from '../../core/format/chat-document.ts'
import { GB_BYTES } from './storage-policy.ts'
import { WORKSPACE_FILE_CATEGORIES, workspaceFileType, type WorkspaceFileCategory, type WorkspacePreviewKind } from './workspace-file-types.ts'

export interface WorkspaceFsGuardDeps {
  readonly getPolicy: () => WorkspaceStoragePolicy
  readonly db?: DatabaseSync
  readonly now?: () => number
}

export type SafePathResult =
  | { readonly ok: true; readonly fullPath: string; readonly relativePath: string }
  | { readonly ok: false; readonly reason: string }

export type QuotaCheckResult =
  | { readonly ok: true; readonly usage: WorkspaceStorageUsage }
  | { readonly ok: false; readonly reason: string; readonly usage: WorkspaceStorageUsage }

export type WorkspaceListResult =
  | { readonly ok: true; readonly entries: readonly WorkspaceFileEntry[] }
  | { readonly ok: false; readonly reason: string }

export type WorkspaceReadTextResult =
  | { readonly ok: true; readonly content: string; readonly bytes: number; readonly truncated: boolean; readonly nextOffset?: number }
  | { readonly ok: false; readonly reason: string }

export interface WorkspaceOverviewOptions {
  readonly root?: WorkspaceRootKind | 'all'
  readonly category?: WorkspaceFileCategory
  readonly q?: string
  readonly limit?: number
}

export interface WorkspaceOverviewFile extends Omit<WorkspaceFileEntry, 'kind'> {
  readonly name: string
  readonly ext: string
  readonly category: WorkspaceFileCategory
  readonly mimeType: string
  readonly previewable: WorkspacePreviewKind
}

export interface WorkspaceOverview {
  readonly archive?: { readonly pending: number; readonly issue?: string }
  readonly policy: WorkspaceStoragePolicy
  readonly usage: WorkspaceStorageUsage
  readonly categories: readonly { readonly id: WorkspaceFileCategory; readonly label: string; readonly count: number; readonly bytes: number }[]
  readonly files: readonly WorkspaceOverviewFile[]
  readonly scanTruncated: boolean
}

export type WorkspaceOpenFileResult =
  | { readonly ok: true; readonly file: FileHandle; readonly name: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: string }

export interface WorkspaceWriteInput {
  readonly root: WorkspaceRootKind
  readonly relativePath: string
  readonly content: string | Uint8Array
  readonly purpose?: DownloadAssetPurpose
  readonly sourceUrl?: string
  readonly note?: string
}

export type WorkspaceWriteResult =
  | {
      readonly ok: true
      readonly fullPath: string
      readonly relativePath: string
      readonly bytes: number
      readonly md5: string
      readonly assetId: string
      readonly usage: WorkspaceStorageUsage
    }
  | { readonly ok: false; readonly reason: string; readonly usage?: WorkspaceStorageUsage }

export type WorkspaceRenameResult =
  | { readonly ok: true; readonly from: string; readonly to: string }
  | { readonly ok: false; readonly reason: string }

export type WorkspaceRemoveResult =
  | { readonly ok: true; readonly relativePath: string; readonly freedBytes: number; readonly usage: WorkspaceStorageUsage }
  | { readonly ok: false; readonly reason: string }

export interface RegisterAssetInput {
  readonly assetId?: string
  readonly root: WorkspaceRootKind
  readonly relativePath: string
  readonly purpose: DownloadAssetPurpose
  readonly sourceUrl?: string
  readonly bytes: number
  readonly md5?: string
  readonly logicalStickerId?: string
  readonly note?: string
  readonly status?: 'active' | 'cleaned' | 'deleted'
  readonly createdAt?: number
  readonly lastUsedAt?: number
}

export type MarkAssetCleanedTarget =
  | string
  | {
      readonly root: WorkspaceRootKind
      readonly relativePath: string
      readonly logicalStickerId?: string
    }

export interface ListAssetsFilter {
  readonly root?: WorkspaceRootKind
  readonly purpose?: DownloadAssetPurpose
  readonly status?: 'active' | 'cleaned' | 'deleted'
}

export interface RecordAuditInput {
  readonly action: string
  readonly root?: WorkspaceRootKind
  readonly target: string
  readonly outcome: 'ok' | 'denied' | 'failed'
  readonly bytesDelta?: number
  readonly detail?: string
  readonly at?: number
}

type Visibility = (root: WorkspaceRootKind, path: string) => boolean
export interface WorkspaceFsGuard {
  resolveSafePath(root: WorkspaceRootKind, relativePath: string): SafePathResult
  ensureRoots(): void
  usage(topN?: number): WorkspaceStorageUsage
  overview(options?: WorkspaceOverviewOptions): WorkspaceOverview
  openFile(root: WorkspaceRootKind, relativePath: string): Promise<WorkspaceOpenFileResult>
  assertQuota(additionalBytes: number): QuotaCheckResult
  list(root: WorkspaceRootKind, relativeDir?: string, limit?: number, visible?: Visibility): WorkspaceListResult
  find(query: string, limit?: number, visible?: Visibility): readonly WorkspaceFileEntry[]
  readText(root: WorkspaceRootKind, relativePath: string, maxBytes?: number, offsetBytes?: number, visible?: Visibility): Promise<WorkspaceReadTextResult>
  writeFile(input: WorkspaceWriteInput): WorkspaceWriteResult
  rename(root: WorkspaceRootKind, fromRel: string, toRel: string): WorkspaceRenameResult
  remove(root: WorkspaceRootKind, relativePath: string, reason?: string): WorkspaceRemoveResult
  registerAsset(record: RegisterAssetInput): DownloadAssetRecord
  markAssetCleaned(assetIdOrRelPath: MarkAssetCleanedTarget): { readonly ok: true; readonly updated: number }
  listAssets(filter?: ListAssetsFilter): readonly DownloadAssetRecord[]
  recordAudit(entry: RecordAuditInput): WorkspaceAuditEntry
  listAudit(limit?: number): readonly WorkspaceAuditEntry[]
}

const ENSURE_TABLES_SQL = `
create table if not exists download_asset_manifest (
  asset_id           text primary key,
  root               text not null,
  relative_path      text not null,
  purpose            text not null,
  source_url         text,
  bytes              integer not null default 0,
  md5                text,
  logical_sticker_id text,
  note               text,
  status             text not null default 'active',
  created_at         integer not null,
  last_used_at       integer not null,
  check (root in ('download','work')),
  check (purpose in ('sticker_import','share_asset','workspace_temp')),
  check (status in ('active','cleaned','deleted'))
);
create index if not exists idx_download_asset_status on download_asset_manifest(root, status, purpose);
create index if not exists idx_download_asset_path on download_asset_manifest(root, relative_path);
create table if not exists workspace_audit_log (
  id          integer primary key autoincrement,
  action      text not null,
  root        text,
  target      text not null,
  outcome     text not null,
  bytes_delta integer,
  detail      text,
  at          integer not null,
  check (outcome in ('ok','denied','failed'))
);
create index if not exists idx_workspace_audit_at on workspace_audit_log(at desc);
`

function isInsideRoot(candidateReal: string, rootReal: string): boolean {
  const normCandidate = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
  const rel = relative(normRoot, normCandidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function resolveCanonicalRoot(rootRaw: string): string {
  const abs = resolve(rootRaw)
  if (existsSync(abs)) {
    return realpathSync(abs)
  }
  const trailing: string[] = []
  let cur = abs
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    trailing.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ''))
    cur = parent
  }
  return join(realpathSync(cur), ...trailing)
}

function normalizeRelPosix(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')
    .join('/')
}

export function writeBytesAtomic(filePath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, bytes, { flag: 'wx', mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      /* 忽略临时文件清理失败 */
    }
    throw error
  }
}

function computeBytesRecursive(targetPath: string): number {
  const st = lstatSync(targetPath)
  if (st.isSymbolicLink()) return 0
  if (st.isFile()) return st.size
  if (!st.isDirectory()) return 0
  let sum = 0
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    sum += computeBytesRecursive(join(targetPath, entry.name))
  }
  return sum
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function mapAssetRow(row: Record<string, unknown>): DownloadAssetRecord {
  const sourceUrl = typeof row.source_url === 'string' ? row.source_url : undefined
  const md5 = typeof row.md5 === 'string' ? row.md5 : undefined
  const logicalStickerId = typeof row.logical_sticker_id === 'string' ? row.logical_sticker_id : undefined
  const note = typeof row.note === 'string' ? row.note : undefined
  return {
    assetId: String(row.asset_id),
    root: row.root === 'work' ? 'work' : 'download',
    relativePath: String(row.relative_path),
    purpose:
      row.purpose === 'sticker_import' || row.purpose === 'share_asset' || row.purpose === 'workspace_temp'
        ? row.purpose
        : 'share_asset',
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
    bytes: Number(row.bytes ?? 0),
    ...(md5 === undefined ? {} : { md5 }),
    ...(logicalStickerId === undefined ? {} : { logicalStickerId }),
    ...(note === undefined ? {} : { note }),
    status: row.status === 'cleaned' || row.status === 'deleted' ? row.status : 'active',
    createdAt: Number(row.created_at ?? 0),
    lastUsedAt: Number(row.last_used_at ?? 0),
  }
}

function mapAuditRow(row: Record<string, unknown>): WorkspaceAuditEntry {
  const root = row.root === 'download' || row.root === 'work' ? row.root : undefined
  const bytesDelta = typeof row.bytes_delta === 'number' ? row.bytes_delta : undefined
  const detail = typeof row.detail === 'string' ? row.detail : undefined
  return {
    id: Number(row.id),
    action: String(row.action),
    ...(root === undefined ? {} : { root }),
    target: String(row.target),
    outcome: row.outcome === 'denied' || row.outcome === 'failed' ? row.outcome : 'ok',
    ...(bytesDelta === undefined ? {} : { bytesDelta }),
    ...(detail === undefined ? {} : { detail }),
    at: Number(row.at),
  }
}

/** 创建沙箱文件系统守卫实例（支持可选 SQLite 持久化或纯内存台账模式）。 */
export function createWorkspaceFsGuard(deps: WorkspaceFsGuardDeps): WorkspaceFsGuard {
  const now = deps.now ?? Date.now
  const db = deps.db
  if (db !== undefined) {
    db.exec(ENSURE_TABLES_SQL)
  }

  // 无 db 时的内存后备台账
  const memoryAssets: DownloadAssetRecord[] = []
  const memoryAudits: WorkspaceAuditEntry[] = []
  let memoryAuditSeq = 1

  function rootDirFor(root: WorkspaceRootKind): string {
    const policy = deps.getPolicy()
    return resolve(root === 'download' ? policy.downloadDir : policy.workDir)
  }

  function resolveSafePath(root: WorkspaceRootKind, relativePath: string): SafePathResult {
    if (root !== 'download' && root !== 'work') {
      return { ok: false, reason: `未知的沙箱根目录槽位：${String(root)}` }
    }
    if (typeof relativePath !== 'string' || relativePath.includes('\0')) {
      return { ok: false, reason: '目标路径格式无效' }
    }
    if (
      isAbsolute(relativePath) ||
      relativePath.startsWith('/') ||
      relativePath.startsWith('\\') ||
      /^[a-zA-Z]:/.test(relativePath)
    ) {
      return { ok: false, reason: `禁止使用绝对路径访问沙箱：${relativePath}` }
    }

    const rawSegments = relativePath.split(/[/\\]+/)
    const cleanSegments: string[] = []
    for (const seg of rawSegments) {
      if (seg === '' || seg === '.') continue
      if (seg === '..') {
        return { ok: false, reason: `检测到路径穿越（..），已拒绝访问：${relativePath}` }
      }
      if (process.platform === 'win32' && /[:]|[. ]$|^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])(?:\.|$)/iu.test(seg)) {
        return { ok: false, reason: '目标路径格式无效' }
      }
      cleanSegments.push(seg)
    }

    const rootRaw = rootDirFor(root)
    const rootReal = resolveCanonicalRoot(rootRaw)
    const fullPath = cleanSegments.length === 0 ? rootRaw : join(rootRaw, ...cleanSegments)
    const normalizedRel = cleanSegments.join('/')

    if (existsSync(rootRaw)) {
      let cur = rootRaw
      for (const seg of cleanSegments) {
        cur = join(cur, seg)
        let st
        try {
          st = lstatSync(cur)
        } catch (err) {
          const code = (err as { code?: string }).code
          if (code === 'ENOENT') break
          return { ok: false, reason: `路径状态检查失败：${normalizedRel}` }
        }
        if (st.isSymbolicLink()) {
          try {
            const realCur = realpathSync(cur)
            if (managed(root, normalizedRel) || managed(root, normalizeRelPosix(relative(rootReal, realCur)))) {
              return { ok: false, reason: '归档目录禁止通过符号链接访问' }
            }
            if (!isInsideRoot(realCur, rootReal)) {
              return { ok: false, reason: `检测到符号链接越界，已拒绝访问：${normalizedRel}` }
            }
          } catch {
            return { ok: false, reason: `检测到无效或悬空符号链接，已拒绝访问：${normalizedRel}` }
          }
        } else {
          try {
            const realCur = realpathSync(cur)
            if (!isInsideRoot(realCur, rootReal)) {
              return { ok: false, reason: `检测到路径解析越界，已拒绝访问：${normalizedRel}` }
            }
          } catch {
            return { ok: false, reason: `路径真实位置解析失败：${normalizedRel}` }
          }
        }
      }
    }

    return { ok: true, fullPath, relativePath: normalizedRel }
  }

  function ensureRoots(): void {
    const policy = deps.getPolicy()
    mkdirSync(resolve(policy.downloadDir), { recursive: true })
    mkdirSync(resolve(policy.workDir), { recursive: true })
  }

  function activeAssetMetaMap(): Map<string, { readonly purpose: DownloadAssetPurpose; readonly note?: string }> {
    const map = new Map<string, { readonly purpose: DownloadAssetPurpose; readonly note?: string }>()
    for (const asset of listAssets({ status: 'active' })) {
      const key = `${asset.root}:${asset.relativePath}`
      if (!map.has(key)) {
        map.set(key, {
          purpose: asset.purpose,
          ...(asset.note === undefined ? {} : { note: asset.note }),
        })
      }
    }
    return map
  }

  function scanRootFiles(
    root: WorkspaceRootKind,
    rootDir: string,
    metaMap: ReadonlyMap<string, { readonly purpose: DownloadAssetPurpose; readonly note?: string }>,
    outFiles: WorkspaceFileEntry[],
    budget = { remaining: Infinity, truncated: false },
  ): number {
    let rootReal: string
    try {
      if (!lstatSync(rootDir).isDirectory()) return 0
      rootReal = realpathSync(rootDir)
    } catch {
      return 0
    }

    let total = 0
    const stack: Array<{ readonly dir: string; readonly relPrefix: string }> = [{ dir: rootDir, relPrefix: '' }]
    while (stack.length > 0) {
      const current = stack.pop()!
      try {
        if (!lstatSync(current.dir).isDirectory() || !isInsideRoot(realpathSync(current.dir), rootReal)) continue
        const directory = opendirSync(current.dir)
        try {
          let entry
          while ((entry = directory.readSync()) !== null) {
            if (budget.remaining === 0) {
              budget.truncated = true
              return total
            }
            budget.remaining -= 1
            if (entry.isSymbolicLink()) continue
            const full = join(current.dir, entry.name)
            const rel = current.relPrefix === '' ? entry.name : current.relPrefix + '/' + entry.name
            if (entry.isDirectory()) {
              stack.push({ dir: full, relPrefix: rel })
            } else if (entry.isFile()) {
              try {
                const st = lstatSync(full)
                if (!st.isFile()) continue
                total += st.size
                const meta = metaMap.get(root + ':' + rel)
                outFiles.push({
                  root, relativePath: rel, kind: 'file', bytes: st.size,
                  modifiedAt: new Date(st.mtimeMs).toISOString(),
                  ...(meta === undefined ? {} : { purpose: meta.purpose }),
                  ...(meta?.note === undefined ? {} : { note: meta.note }),
                })
              } catch {
                /* 忽略并发删除的文件 */
              }
            }
          }
        } finally {
          directory.closeSync()
        }
      } catch {
        /* 忽略无法读取的目录 */
      }
    }
    return total
  }

  function matches(entry: Omit<WorkspaceFileEntry, 'kind'>, query: string): boolean {
    const alias = entry.root !== 'work' ? '' : entry.relativePath.startsWith('diaries/') ? '日记'
      : entry.relativePath.startsWith('creations/') ? '自主创作 作品' : ''
    const key = [entry.relativePath, alias, entry.note].join(' ').toLowerCase()
    return query.toLowerCase().trim().split(/\s+/u).every(term => key.includes(term))
  }

  function find(query: string, limit = 30, visible?: Visibility): readonly WorkspaceFileEntry[] {
    const files: WorkspaceFileEntry[] = []
    const meta = activeAssetMetaMap()
    for (const root of ['work', 'download'] as const) scanRootFiles(root, rootDirFor(root), meta, files)
    return files.filter(entry => (!visible || visible(entry.root, entry.relativePath)) && matches(entry, query))
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || b.relativePath.localeCompare(a.relativePath))
      .slice(0, Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 30)
  }

  function usage(topN = 10): WorkspaceStorageUsage {
    const policy = deps.getPolicy()
    const metaMap = activeAssetMetaMap()
    const allFiles: WorkspaceFileEntry[] = []
    const downloadBytes = scanRootFiles('download', resolve(policy.downloadDir), metaMap, allFiles)
    const workBytes = scanRootFiles('work', resolve(policy.workDir), metaMap, allFiles)
    return summarizeUsage(policy, allFiles, downloadBytes, workBytes, topN)
  }

  function summarizeUsage(
    policy: WorkspaceStoragePolicy,
    allFiles: readonly WorkspaceFileEntry[],
    downloadBytes: number,
    workBytes: number,
    topN: number,
  ): WorkspaceStorageUsage {
    const totalBytes = downloadBytes + workBytes
    const limitGb = policy.maxStorageGb
    const limitBytes = Math.max(1, Math.round(limitGb * GB_BYTES))
    const ratio = totalBytes / limitBytes
    const limitCount = Math.max(0, Math.floor(topN))
    const largestFiles = [...allFiles]
      .sort((a, b) => b.bytes - a.bytes || a.relativePath.localeCompare(b.relativePath))
      .slice(0, limitCount)

    return {
      downloadBytes,
      workBytes,
      totalBytes,
      limitBytes,
      limitGb,
      ratio,
      softWarning: ratio >= policy.softWarnRatio,
      hardExceeded: ratio >= 1,
      fileCount: allFiles.length,
      largestFiles,
    }
  }

  function overview(options: WorkspaceOverviewOptions = {}): WorkspaceOverview {
    const policy = deps.getPolicy()
    const metaMap = activeAssetMetaMap()
    const scanned: WorkspaceFileEntry[] = []
    // Keep download scans bounded. Work archives must remain searchable even
    // when more than 1,000 entries have accumulated across years and projects.
    const downloadBudget = { remaining: 1000, truncated: false }
    const workBudget = { remaining: Infinity, truncated: false }
    const downloadBytes = scanRootFiles('download', resolve(policy.downloadDir), metaMap, scanned, downloadBudget)
    const workBytes = scanRootFiles('work', resolve(policy.workDir), metaMap, scanned, workBudget)
    const scanTruncated = downloadBudget.truncated || workBudget.truncated
    const storageUsage = scanTruncated ? usage(10) : summarizeUsage(policy, scanned, downloadBytes, workBytes, 10)
    const categories = WORKSPACE_FILE_CATEGORIES.map((category) => ({ ...category, count: 0, bytes: 0 }))
    const byCategory = new Map<string, (typeof categories)[number]>(categories.map((category) => [category.id, category]))
    const q = options.q?.trim().toLowerCase() ?? ''
    const files: WorkspaceOverviewFile[] = []
    for (const { kind: _kind, ...entry } of scanned) {
      const name = basename(entry.relativePath)
      const ext = extname(name).toLowerCase()
      const type = workspaceFileType(ext)
      const slash = entry.relativePath.indexOf('/')
      const prefixed = slash < 0 ? undefined : byCategory.get(entry.relativePath.slice(0, slash))
      const archiveFolder = prefixed?.id === 'creations' || prefixed?.id === 'diaries'
      const category = (archiveFolder && entry.root !== 'work' ? undefined : prefixed) ?? byCategory.get(type.category)!
      category.count += 1
      category.bytes += entry.bytes
      if (options.root !== undefined && options.root !== 'all' && entry.root !== options.root) continue
      if (options.category !== undefined && options.category !== category.id) continue
      if (q && !matches(entry, q)) continue
      files.push({ ...entry, name, ext, category: category.id, mimeType: type.mimeType, previewable: type.previewable })
    }
    const limit = options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(500, Math.floor(options.limit))) : 200
    files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) ||
      a.root.localeCompare(b.root) || a.relativePath.localeCompare(b.relativePath))
    return { policy, usage: storageUsage, categories, files: files.slice(0, limit), scanTruncated }
  }

  async function openFile(root: WorkspaceRootKind, relativePath: string): Promise<WorkspaceOpenFileResult> {
    const resolved = resolveSafePath(root, relativePath)
    if (!resolved.ok) return resolved
    const unavailable = { ok: false, reason: '目标不是可读取的常规文件或已不存在' } as const
    let handle: FileHandle | undefined
    let handedOff = false
    try {
      if (resolved.relativePath === '' || !lstatSync(resolved.fullPath).isFile()) return unavailable
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      handle = await open(resolved.fullPath, flags)
      const stat = await handle.stat()
      const confirmed = resolveSafePath(root, relativePath)
      if (!stat.isFile() || !confirmed.ok) return unavailable
      const current = lstatSync(confirmed.fullPath)
      if (!current.isFile() || stat.dev !== current.dev || stat.ino !== current.ino) return unavailable
      handedOff = true
      return { ok: true, file: handle, name: basename(resolved.relativePath), bytes: stat.size }
    } catch {
      return unavailable
    } finally {
      if (!handedOff) await handle?.close()
    }
  }

  function assertQuota(additionalBytes: number): QuotaCheckResult {
    const current = usage()
    const add = Math.max(0, additionalBytes)
    if (current.totalBytes + add > current.limitBytes) {
      return {
        ok: false,
        reason: `空间配额已超出（已用 ${formatMb(current.totalBytes)}，新增 ${formatMb(add)} 后将超过上限 ${formatMb(current.limitBytes)}），请先删除下载区或工作区中的旧文件以释放空间后再试`,
        usage: current,
      }
    }
    return { ok: true, usage: current }
  }

  function list(root: WorkspaceRootKind, relativeDir = '', limit = 200, visible?: Visibility): WorkspaceListResult {
    const resolved = resolveSafePath(root, relativeDir)
    if (!resolved.ok) return resolved
    if (visible && !visible(root, resolved.relativePath)) return { ok: false, reason: '该归档不属于当前角色或世界' }

    if (!existsSync(resolved.fullPath)) {
      if (resolved.relativePath === '') return { ok: true, entries: [] }
      return { ok: false, reason: `目标目录不存在：${resolved.relativePath}` }
    }

    const st = lstatSync(resolved.fullPath)
    if (!st.isDirectory()) {
      return { ok: false, reason: `目标路径不是目录：${resolved.relativePath}` }
    }

    const metaMap = activeAssetMetaMap()
    const dirEntries = readdirSync(resolved.fullPath, { withFileTypes: true })
    const items: WorkspaceFileEntry[] = []
    for (const entry of dirEntries) {
      if (entry.isSymbolicLink()) continue
      const full = join(resolved.fullPath, entry.name)
      const rel = resolved.relativePath === '' ? entry.name : `${resolved.relativePath}/${entry.name}`
      try {
        if (visible && !visible(root, rel)) continue
        const childStat = statSync(full)
        const isDir = entry.isDirectory()
        const meta = isDir ? undefined : metaMap.get(`${root}:${rel}`)
        items.push({
          root,
          relativePath: rel,
          kind: isDir ? 'dir' : 'file',
          bytes: isDir ? 0 : childStat.size,
          modifiedAt: new Date(childStat.mtimeMs).toISOString(),
          ...(meta === undefined ? {} : { purpose: meta.purpose }),
          ...(meta?.note === undefined ? {} : { note: meta.note }),
        })
      } catch {
        /* 忽略不可读或并发删除的条目 */
      }
    }

    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.relativePath.localeCompare(b.relativePath)
    })

    const maxItems = Math.max(0, Math.floor(limit))
    return { ok: true, entries: items.slice(0, maxItems) }
  }

  async function readText(root: WorkspaceRootKind, relativePath: string, maxBytes = 256 * 1024, offsetBytes = 0, visible?: Visibility): Promise<WorkspaceReadTextResult> {
    const resolved = resolveSafePath(root, relativePath)
    if (!resolved.ok) return resolved
    if (visible && !visible(root, resolved.relativePath)) return { ok: false, reason: '该归档不属于当前角色或世界' }
    if (resolved.relativePath === '') {
      return { ok: false, reason: '请指定要读取的文件相对路径' }
    }
    if (!existsSync(resolved.fullPath)) {
      return { ok: false, reason: `文件不存在：${resolved.relativePath}` }
    }
    const st = lstatSync(resolved.fullPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, reason: `目标不是可读取的常规文件：${resolved.relativePath}` }
    }

    const extension = extname(resolved.relativePath).toLowerCase()
    const isDocument = extension === '.pdf' || extension === '.docx'
    if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0 || offsetBytes > st.size || (isDocument && offsetBytes !== 0)) {
      return { ok: false, reason: '请使用上次读取返回的 nextOffset 续读 UTF-8 文本' }
    }
    if (isDocument && st.size > MAX_INPUT_BYTES) return { ok: false, reason: '超过 32 MiB 上限' }

    const cap = Number.isFinite(maxBytes) ? Math.max(1, Math.min(MAX_INPUT_BYTES, Math.floor(maxBytes))) : 256 * 1024
    const toRead = isDocument ? st.size : Math.min(st.size - offsetBytes, cap)
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    const fd = openSync(resolved.fullPath, 'r')
    try {
      while (offset < toRead) {
        const readLen = readSync(fd, buf, offset, toRead - offset, offsetBytes + offset)
        if (readLen === 0) break
        offset += readLen
      }
    } finally {
      closeSync(fd)
    }

    const bytes = buf.subarray(0, offset)
    if (isDocument) {
      const result = await extractChatDocument({ name: resolved.relativePath, bytes })
      if (result.status === 'empty') return { ok: true, content: '', bytes: st.size, truncated: false }
      if (result.status !== 'ok') {
        return { ok: false, reason: result.status === 'pdf-unavailable' ? 'PDF 解析器暂不可用或读取超时' : '无法提取文档正文' }
      }
      return { ok: true, content: result.text, bytes: st.size, truncated: result.truncated }
    }

    const truncated = st.size > offsetBytes + offset
    const content = decodeChatText(bytes, truncated)
    if (content === undefined) return { ok: false, reason: '无法读取文本编码或不支持此文件格式' }
    // A UTF-8 stream decoder buffers any incomplete final character. Resume at
    // that character, counting any leading BOM only on the very first page.
    if (offsetBytes || truncated) {
      try {
        const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: truncated })
        const nextOffset = offsetBytes + Buffer.byteLength(decoded)
        if (truncated && nextOffset === offsetBytes) return { ok: false, reason: '请增大 maxBytes，至少容纳一个完整字符' }
        return { ok: true, content: offsetBytes ? decoded : content, bytes: st.size, truncated, ...(truncated ? { nextOffset } : {}) }
      } catch {
        if (offsetBytes) return { ok: false, reason: '续读位置不是有效的 UTF-8 文本边界' }
      }
    }
    return { ok: true, content, bytes: st.size, truncated }
  }

  function registerAsset(record: RegisterAssetInput): DownloadAssetRecord {
    const ts = now()
    const normalizedRel = normalizeRelPosix(record.relativePath)
    const asset: DownloadAssetRecord = {
      assetId: record.assetId ?? `asset-${randomBytes(6).toString('hex')}`,
      root: record.root,
      relativePath: normalizedRel,
      purpose: record.purpose,
      ...(record.sourceUrl === undefined ? {} : { sourceUrl: record.sourceUrl }),
      bytes: record.bytes,
      ...(record.md5 === undefined ? {} : { md5: record.md5 }),
      ...(record.logicalStickerId === undefined ? {} : { logicalStickerId: record.logicalStickerId }),
      ...(record.note === undefined ? {} : { note: record.note }),
      status: record.status ?? 'active',
      createdAt: record.createdAt ?? ts,
      lastUsedAt: record.lastUsedAt ?? ts,
    }

    if (db !== undefined) {
      db.prepare(
        `insert into download_asset_manifest (
          asset_id, root, relative_path, purpose, source_url, bytes, md5,
          logical_sticker_id, note, status, created_at, last_used_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(asset_id) do update set
          root = excluded.root,
          relative_path = excluded.relative_path,
          purpose = excluded.purpose,
          source_url = excluded.source_url,
          bytes = excluded.bytes,
          md5 = excluded.md5,
          logical_sticker_id = coalesce(excluded.logical_sticker_id, download_asset_manifest.logical_sticker_id),
          note = excluded.note,
          status = excluded.status,
          last_used_at = excluded.last_used_at`
      ).run(
        asset.assetId,
        asset.root,
        asset.relativePath,
        asset.purpose,
        asset.sourceUrl ?? null,
        asset.bytes,
        asset.md5 ?? null,
        asset.logicalStickerId ?? null,
        asset.note ?? null,
        asset.status,
        asset.createdAt,
        asset.lastUsedAt
      )
    } else {
      const idx = memoryAssets.findIndex((item) => item.assetId === asset.assetId)
      if (idx >= 0) memoryAssets[idx] = asset
      else memoryAssets.push(asset)
    }

    return asset
  }

  function markAssetCleaned(assetIdOrRelPath: MarkAssetCleanedTarget): { readonly ok: true; readonly updated: number } {
    const ts = now()
    if (typeof assetIdOrRelPath === 'string') {
      if (db !== undefined) {
        const res = db
          .prepare(`update download_asset_manifest set status = 'cleaned', last_used_at = ? where asset_id = ?`)
          .run(ts, assetIdOrRelPath)
        return { ok: true, updated: Number(res.changes ?? 0) }
      }
      let updated = 0
      for (let i = 0; i < memoryAssets.length; i += 1) {
        const item = memoryAssets[i]!
        if (item.assetId === assetIdOrRelPath) {
          memoryAssets[i] = { ...item, status: 'cleaned', lastUsedAt: ts }
          updated += 1
        }
      }
      return { ok: true, updated }
    }

    const rel = normalizeRelPosix(assetIdOrRelPath.relativePath)
    if (db !== undefined) {
      const res =
        assetIdOrRelPath.logicalStickerId !== undefined
          ? db
              .prepare(
                `update download_asset_manifest
                 set status = 'cleaned', logical_sticker_id = ?, last_used_at = ?
                 where root = ? and relative_path = ?`
              )
              .run(assetIdOrRelPath.logicalStickerId, ts, assetIdOrRelPath.root, rel)
          : db
              .prepare(
                `update download_asset_manifest
                 set status = 'cleaned', last_used_at = ?
                 where root = ? and relative_path = ?`
              )
              .run(ts, assetIdOrRelPath.root, rel)
      return { ok: true, updated: Number(res.changes ?? 0) }
    }

    let updated = 0
    for (let i = 0; i < memoryAssets.length; i += 1) {
      const item = memoryAssets[i]!
      if (item.root === assetIdOrRelPath.root && item.relativePath === rel) {
        memoryAssets[i] = {
          ...item,
          status: 'cleaned',
          lastUsedAt: ts,
          ...(assetIdOrRelPath.logicalStickerId === undefined
            ? {}
            : { logicalStickerId: assetIdOrRelPath.logicalStickerId }),
        }
        updated += 1
      }
    }
    return { ok: true, updated }
  }

  function listAssets(filter: ListAssetsFilter = {}): readonly DownloadAssetRecord[] {
    if (db !== undefined) {
      const clauses: string[] = []
      const params: Array<string> = []
      if (filter.root !== undefined) {
        clauses.push('root = ?')
        params.push(filter.root)
      }
      if (filter.purpose !== undefined) {
        clauses.push('purpose = ?')
        params.push(filter.purpose)
      }
      if (filter.status !== undefined) {
        clauses.push('status = ?')
        params.push(filter.status)
      }
      const whereSql = clauses.length === 0 ? '' : `where ${clauses.join(' and ')}`
      const rows = db
        .prepare(`select * from download_asset_manifest ${whereSql} order by last_used_at desc, created_at desc`)
        .all(...params) as Array<Record<string, unknown>>
      return rows.map(mapAssetRow)
    }

    return memoryAssets
      .filter((item) => {
        if (filter.root !== undefined && item.root !== filter.root) return false
        if (filter.purpose !== undefined && item.purpose !== filter.purpose) return false
        if (filter.status !== undefined && item.status !== filter.status) return false
        return true
      })
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.createdAt - a.createdAt)
  }

  function recordAudit(entry: RecordAuditInput): WorkspaceAuditEntry {
    const at = entry.at ?? now()
    if (db !== undefined) {
      const res = db
        .prepare(
          `insert into workspace_audit_log (action, root, target, outcome, bytes_delta, detail, at)
           values (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.action,
          entry.root ?? null,
          entry.target,
          entry.outcome,
          entry.bytesDelta ?? null,
          entry.detail ?? null,
          at
        )
      return {
        id: Number(res.lastInsertRowid),
        action: entry.action,
        ...(entry.root === undefined ? {} : { root: entry.root }),
        target: entry.target,
        outcome: entry.outcome,
        ...(entry.bytesDelta === undefined ? {} : { bytesDelta: entry.bytesDelta }),
        ...(entry.detail === undefined ? {} : { detail: entry.detail }),
        at,
      }
    }

    const created: WorkspaceAuditEntry = {
      id: memoryAuditSeq++,
      action: entry.action,
      ...(entry.root === undefined ? {} : { root: entry.root }),
      target: entry.target,
      outcome: entry.outcome,
      ...(entry.bytesDelta === undefined ? {} : { bytesDelta: entry.bytesDelta }),
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
      at,
    }
    memoryAudits.push(created)
    return created
  }

  function listAudit(limit = 100): readonly WorkspaceAuditEntry[] {
    const cap = Math.max(1, Math.min(1000, Math.floor(limit)))
    if (db !== undefined) {
      const rows = db
        .prepare(`select * from workspace_audit_log order by at desc, id desc limit ?`)
        .all(cap) as Array<Record<string, unknown>>
      return rows.map(mapAuditRow)
    }
    return [...memoryAudits].sort((a, b) => b.at - a.at || b.id - a.id).slice(0, cap)
  }

  function managed(root: WorkspaceRootKind, path: string): boolean {
    return root === 'work' && /^(?:creations|diaries)(?:\/|$)/iu.test(path)
  }
  const protectedFile = { ok: false, reason: '自主创作和日记为只读归档，请另存副本编辑' } as const

  function writeFile(input: WorkspaceWriteInput): WorkspaceWriteResult {
    const resolved = resolveSafePath(input.root, input.relativePath)
    if (!resolved.ok) {
      recordAudit({
        action: 'write',
        root: input.root,
        target: input.relativePath,
        outcome: 'denied',
        detail: resolved.reason,
      })
      return resolved
    }
    if (resolved.relativePath === '') {
      const reason = '目标文件路径不能为空'
      recordAudit({ action: 'write', root: input.root, target: '.', outcome: 'denied', detail: reason })
      return { ok: false, reason }
    }

    if (managed(input.root, resolved.relativePath)) return protectedFile
    let existingBytes = 0
    if (existsSync(resolved.fullPath)) {
      const st = lstatSync(resolved.fullPath)
      if (st.isDirectory()) {
        const reason = `目标路径是目录，无法覆盖写入文件：${resolved.relativePath}`
        recordAudit({
          action: 'write',
          root: input.root,
          target: resolved.relativePath,
          outcome: 'denied',
          detail: reason,
        })
        return { ok: false, reason }
      }
      if (st.isFile()) existingBytes = st.size
    }

    const bytes = typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : Buffer.from(input.content)
    const additionalBytes = Math.max(0, bytes.byteLength - existingBytes)
    const quota = assertQuota(additionalBytes)
    if (!quota.ok) {
      recordAudit({
        action: 'write',
        root: input.root,
        target: resolved.relativePath,
        outcome: 'denied',
        detail: quota.reason,
      })
      return { ok: false, reason: quota.reason, usage: quota.usage }
    }

    writeBytesAtomic(resolved.fullPath, bytes)
    const md5 = createHash('md5').update(bytes).digest('hex')
    const purpose: DownloadAssetPurpose =
      input.purpose ?? (input.root === 'download' ? 'share_asset' : 'workspace_temp')

    const existingAsset = listAssets({ root: input.root, status: 'active' }).find(
      (item) => item.relativePath === resolved.relativePath
    )
    const registered = registerAsset({
      ...(existingAsset === undefined ? {} : { assetId: existingAsset.assetId, createdAt: existingAsset.createdAt }),
      root: input.root,
      relativePath: resolved.relativePath,
      purpose,
      ...(input.sourceUrl === undefined ? {} : { sourceUrl: input.sourceUrl }),
      bytes: bytes.byteLength,
      md5,
      ...(input.note === undefined ? {} : { note: input.note }),
      status: 'active',
    })

    recordAudit({
      action: 'write',
      root: input.root,
      target: resolved.relativePath,
      outcome: 'ok',
      bytesDelta: bytes.byteLength - existingBytes,
      ...(input.note === undefined ? {} : { detail: input.note }),
    })

    return {
      ok: true,
      fullPath: resolved.fullPath,
      relativePath: resolved.relativePath,
      bytes: bytes.byteLength,
      md5,
      assetId: registered.assetId,
      usage: usage(),
    }
  }

  function rename(root: WorkspaceRootKind, fromRel: string, toRel: string): WorkspaceRenameResult {
    const fromResolved = resolveSafePath(root, fromRel)
    if (!fromResolved.ok) {
      recordAudit({ action: 'rename', root, target: `${fromRel} -> ${toRel}`, outcome: 'denied', detail: fromResolved.reason })
      return fromResolved
    }
    const toResolved = resolveSafePath(root, toRel)
    if (!toResolved.ok) {
      recordAudit({ action: 'rename', root, target: `${fromRel} -> ${toRel}`, outcome: 'denied', detail: toResolved.reason })
      return toResolved
    }
    if (managed(root, fromResolved.relativePath) || managed(root, toResolved.relativePath)) return protectedFile
    if (fromResolved.relativePath === '' || toResolved.relativePath === '') {
      const reason = '重命名源路径与目标路径均不能为空'
      recordAudit({ action: 'rename', root, target: `${fromRel} -> ${toRel}`, outcome: 'denied', detail: reason })
      return { ok: false, reason }
    }
    if (!existsSync(fromResolved.fullPath)) {
      const reason = `源文件或目录不存在：${fromResolved.relativePath}`
      recordAudit({ action: 'rename', root, target: fromResolved.relativePath, outcome: 'failed', detail: reason })
      return { ok: false, reason }
    }
    const st = lstatSync(fromResolved.fullPath)
    if (st.isSymbolicLink()) {
      const reason = `禁止重命名符号链接：${fromResolved.relativePath}`
      recordAudit({ action: 'rename', root, target: fromResolved.relativePath, outcome: 'denied', detail: reason })
      return { ok: false, reason }
    }

    mkdirSync(dirname(toResolved.fullPath), { recursive: true })
    renameSync(fromResolved.fullPath, toResolved.fullPath)

    const ts = now()
    if (db !== undefined) {
      db.prepare(
        `update download_asset_manifest
         set relative_path = ?, last_used_at = ?
         where root = ? and relative_path = ? and status = 'active'`
      ).run(toResolved.relativePath, ts, root, fromResolved.relativePath)

      const prefix = `${fromResolved.relativePath}/`
      const childRows = db
        .prepare(
          `select asset_id, relative_path from download_asset_manifest
           where root = ? and relative_path like ? and status = 'active'`
        )
        .all(root, `${prefix}%`) as Array<{ asset_id: string; relative_path: string }>
      const updateChild = db.prepare(
        `update download_asset_manifest set relative_path = ?, last_used_at = ? where asset_id = ?`
      )
      for (const row of childRows) {
        const nextRel = `${toResolved.relativePath}/${row.relative_path.slice(prefix.length)}`
        updateChild.run(nextRel, ts, row.asset_id)
      }
    } else {
      const prefix = `${fromResolved.relativePath}/`
      for (let i = 0; i < memoryAssets.length; i += 1) {
        const item = memoryAssets[i]!
        if (item.root !== root || item.status !== 'active') continue
        if (item.relativePath === fromResolved.relativePath) {
          memoryAssets[i] = { ...item, relativePath: toResolved.relativePath, lastUsedAt: ts }
        } else if (item.relativePath.startsWith(prefix)) {
          memoryAssets[i] = {
            ...item,
            relativePath: `${toResolved.relativePath}/${item.relativePath.slice(prefix.length)}`,
            lastUsedAt: ts,
          }
        }
      }
    }

    recordAudit({
      action: 'rename',
      root,
      target: `${fromResolved.relativePath} -> ${toResolved.relativePath}`,
      outcome: 'ok',
    })

    return { ok: true, from: fromResolved.relativePath, to: toResolved.relativePath }
  }

  function remove(root: WorkspaceRootKind, relativePath: string, reason?: string): WorkspaceRemoveResult {
    const resolved = resolveSafePath(root, relativePath)
    if (!resolved.ok) {
      recordAudit({
        action: 'delete',
        root,
        target: relativePath,
        outcome: 'denied',
        detail: resolved.reason,
      })
      return resolved
    }
    if (resolved.relativePath === '') {
      const msg = '禁止删除沙箱根目录自身'
      recordAudit({ action: 'delete', root, target: '.', outcome: 'denied', detail: msg })
      return { ok: false, reason: msg }
    }
    if (!existsSync(resolved.fullPath)) {
      const msg = `目标文件或目录不存在：${resolved.relativePath}`
      recordAudit({ action: 'delete', root, target: resolved.relativePath, outcome: 'failed', detail: msg })
      return { ok: false, reason: msg }
    }

    if (managed(root, resolved.relativePath)) return protectedFile
    const freedBytes = computeBytesRecursive(resolved.fullPath)
    rmSync(resolved.fullPath, { recursive: true, force: false })

    const ts = now()
    const prefix = `${resolved.relativePath}/`
    if (db !== undefined) {
      db.prepare(
        `update download_asset_manifest
         set status = 'deleted', last_used_at = ?
         where root = ? and status = 'active' and (relative_path = ? or relative_path like ?)`
      ).run(ts, root, resolved.relativePath, `${prefix}%`)
    } else {
      for (let i = 0; i < memoryAssets.length; i += 1) {
        const item = memoryAssets[i]!
        if (
          item.root === root &&
          item.status === 'active' &&
          (item.relativePath === resolved.relativePath || item.relativePath.startsWith(prefix))
        ) {
          memoryAssets[i] = { ...item, status: 'deleted', lastUsedAt: ts }
        }
      }
    }

    recordAudit({
      action: 'delete',
      root,
      target: resolved.relativePath,
      outcome: 'ok',
      bytesDelta: -freedBytes,
      detail: reason ?? `释放 ${freedBytes} 字节`,
    })

    return {
      ok: true,
      relativePath: resolved.relativePath,
      freedBytes,
      usage: usage(),
    }
  }

  return {
    resolveSafePath,
    ensureRoots,
    usage,
    overview,
    openFile,
    assertQuota,
    list,
    find,
    readText,
    writeFile,
    rename,
    remove,
    registerAsset,
    markAssetCleaned,
    listAssets,
    recordAudit,
    listAudit,
  }
}
