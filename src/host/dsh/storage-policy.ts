/**
 * 宿主存储策略配置（`data/storage-policy.json`）。
 *
 * 管理自定义下载区（`downloadDir`）、Agent 自主工作区（`workDir`）、GB 级空间配额、
 * 表情包双端同步开关与 Emoji 克制策略档位。
 */
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { EMOJI_POLICIES, type EmojiPolicy } from '../../contracts/native-sticker.ts'
import type { WorkspaceStoragePolicy } from '../../contracts/workspace-storage.ts'

/** 默认存储上限（GB）。 */
export const DEFAULT_MAX_STORAGE_GB = 2

/** 最小允许存储上限（GB）。 */
export const MIN_STORAGE_GB = 0.1

/** 最大允许存储上限（GB）。 */
export const MAX_STORAGE_GB = 500

/** 1 GiB 字节数。 */
export const GB_BYTES = 1024 ** 3

const MIN_SOFT_WARN_RATIO = 0.5
const MAX_SOFT_WARN_RATIO = 0.98
const MIN_DAILY_ACQUIRE_LIMIT = 0
const MAX_DAILY_ACQUIRE_LIMIT = 100

export type StoragePolicyUpdateResult =
  | { readonly ok: true; readonly policy: WorkspaceStoragePolicy }
  | { readonly ok: false; readonly reason: string }

export interface StoragePolicyStore {
  readonly policyPath: string
  get(): WorkspaceStoragePolicy
  update(patch: Partial<WorkspaceStoragePolicy>): StoragePolicyUpdateResult
}

function normalizeForCompare(target: string): string {
  const resolved = resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSamePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b)
}

function buildDefaultPolicy(dataDir: string): WorkspaceStoragePolicy {
  const root = resolve(dataDir)
  return {
    downloadDir: join(root, 'downloads'),
    workDir: join(root, 'workspace'),
    maxStorageGb: DEFAULT_MAX_STORAGE_GB,
    softWarnRatio: 0.8,
    deleteStickerImportAfterSync: true,
    dualSyncStickers: true,
    allowAutonomousAcquire: true,
    dailyAcquireLimit: 12,
    emojiPolicy: 'restrained',
  }
}

function validateDir(
  value: unknown,
  label: string,
  dataDirResolved: string
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { ok: false, reason: `${label}不能为空` }
  }
  const trimmed = value.trim()
  if (!isAbsolute(trimmed)) {
    return { ok: false, reason: `${label}必须为绝对路径：${trimmed}` }
  }
  const resolved = resolve(trimmed)
  if (isSamePath(resolved, dataDirResolved)) {
    return { ok: false, reason: `${label}不能直接指向插件数据根目录` }
  }
  if (dirname(resolved) === resolved) {
    return { ok: false, reason: `${label}不能指向磁盘或系统根目录` }
  }
  return { ok: true, path: resolved }
}

function isEmojiPolicy(value: unknown): value is EmojiPolicy {
  return typeof value === 'string' && (EMOJI_POLICIES as readonly string[]).includes(value)
}

function coercePersistedPolicy(raw: unknown, defaults: WorkspaceStoragePolicy, dataDirResolved: string): WorkspaceStoragePolicy {
  if (typeof raw !== 'object' || raw === null) return defaults
  const rec = raw as Record<string, unknown>

  const downloadCheck = validateDir(rec.downloadDir, '下载目录', dataDirResolved)
  const workCheck = validateDir(rec.workDir, '工作区目录', dataDirResolved)
  const downloadDir = downloadCheck.ok ? downloadCheck.path : defaults.downloadDir
  const workDir = workCheck.ok && !isSamePath(workCheck.path, downloadDir) ? workCheck.path : defaults.workDir

  const maxStorageGb =
    typeof rec.maxStorageGb === 'number' &&
    Number.isFinite(rec.maxStorageGb) &&
    rec.maxStorageGb >= MIN_STORAGE_GB &&
    rec.maxStorageGb <= MAX_STORAGE_GB
      ? rec.maxStorageGb
      : defaults.maxStorageGb

  const softWarnRatio =
    typeof rec.softWarnRatio === 'number' &&
    Number.isFinite(rec.softWarnRatio) &&
    rec.softWarnRatio >= MIN_SOFT_WARN_RATIO &&
    rec.softWarnRatio <= MAX_SOFT_WARN_RATIO
      ? rec.softWarnRatio
      : defaults.softWarnRatio

  const dailyAcquireLimit =
    typeof rec.dailyAcquireLimit === 'number' &&
    Number.isInteger(rec.dailyAcquireLimit) &&
    rec.dailyAcquireLimit >= MIN_DAILY_ACQUIRE_LIMIT &&
    rec.dailyAcquireLimit <= MAX_DAILY_ACQUIRE_LIMIT
      ? rec.dailyAcquireLimit
      : defaults.dailyAcquireLimit

  return {
    downloadDir,
    workDir,
    maxStorageGb,
    softWarnRatio,
    deleteStickerImportAfterSync:
      typeof rec.deleteStickerImportAfterSync === 'boolean'
        ? rec.deleteStickerImportAfterSync
        : defaults.deleteStickerImportAfterSync,
    dualSyncStickers: typeof rec.dualSyncStickers === 'boolean' ? rec.dualSyncStickers : defaults.dualSyncStickers,
    allowAutonomousAcquire:
      typeof rec.allowAutonomousAcquire === 'boolean' ? rec.allowAutonomousAcquire : defaults.allowAutonomousAcquire,
    dailyAcquireLimit,
    emojiPolicy: isEmojiPolicy(rec.emojiPolicy) ? rec.emojiPolicy : defaults.emojiPolicy,
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tmpPath, 0o600)
    } catch {
      /* Windows 等平台可能不支持 POSIX mode 位 */
    }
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

/** 创建插件存储策略持久化管理器（管理 `storage-policy.json`）。 */
export function createStoragePolicyStore(dataDir: string): StoragePolicyStore {
  const dataDirResolved = resolve(dataDir)
  const policyPath = join(dataDirResolved, 'storage-policy.json')
  const defaults = buildDefaultPolicy(dataDirResolved)

  function get(): WorkspaceStoragePolicy {
    if (!existsSync(policyPath)) return defaults
    try {
      const raw = JSON.parse(readFileSync(policyPath, 'utf8')) as unknown
      return coercePersistedPolicy(raw, defaults, dataDirResolved)
    } catch {
      return defaults
    }
  }

  function update(patch: Partial<WorkspaceStoragePolicy>): StoragePolicyUpdateResult {
    const current = get()

    let nextDownloadDir = current.downloadDir
    if (patch.downloadDir !== undefined) {
      const check = validateDir(patch.downloadDir, '下载目录', dataDirResolved)
      if (!check.ok) return check
      nextDownloadDir = check.path
    }

    let nextWorkDir = current.workDir
    if (patch.workDir !== undefined) {
      const check = validateDir(patch.workDir, '工作区目录', dataDirResolved)
      if (!check.ok) return check
      nextWorkDir = check.path
    }

    if (isSamePath(nextDownloadDir, nextWorkDir)) {
      return { ok: false, reason: '下载目录与工作区目录不能指向同一路径' }
    }

    let nextMaxStorageGb = current.maxStorageGb
    if (patch.maxStorageGb !== undefined) {
      if (
        typeof patch.maxStorageGb !== 'number' ||
        !Number.isFinite(patch.maxStorageGb) ||
        patch.maxStorageGb < MIN_STORAGE_GB ||
        patch.maxStorageGb > MAX_STORAGE_GB
      ) {
        return {
          ok: false,
          reason: `空间配额 maxStorageGb 必须在 ${MIN_STORAGE_GB}–${MAX_STORAGE_GB} GB 之间`,
        }
      }
      nextMaxStorageGb = patch.maxStorageGb
    }

    let nextSoftWarnRatio = current.softWarnRatio
    if (patch.softWarnRatio !== undefined) {
      if (
        typeof patch.softWarnRatio !== 'number' ||
        !Number.isFinite(patch.softWarnRatio) ||
        patch.softWarnRatio < MIN_SOFT_WARN_RATIO ||
        patch.softWarnRatio > MAX_SOFT_WARN_RATIO
      ) {
        return {
          ok: false,
          reason: `软预警比例 softWarnRatio 必须在 ${MIN_SOFT_WARN_RATIO}–${MAX_SOFT_WARN_RATIO} 之间`,
        }
      }
      nextSoftWarnRatio = patch.softWarnRatio
    }

    let nextDailyAcquireLimit = current.dailyAcquireLimit
    if (patch.dailyAcquireLimit !== undefined) {
      if (
        typeof patch.dailyAcquireLimit !== 'number' ||
        !Number.isInteger(patch.dailyAcquireLimit) ||
        patch.dailyAcquireLimit < MIN_DAILY_ACQUIRE_LIMIT ||
        patch.dailyAcquireLimit > MAX_DAILY_ACQUIRE_LIMIT
      ) {
        return {
          ok: false,
          reason: `单日采买上限 dailyAcquireLimit 必须为 ${MIN_DAILY_ACQUIRE_LIMIT}–${MAX_DAILY_ACQUIRE_LIMIT} 的整数`,
        }
      }
      nextDailyAcquireLimit = patch.dailyAcquireLimit
    }

    if (patch.deleteStickerImportAfterSync !== undefined && typeof patch.deleteStickerImportAfterSync !== 'boolean') {
      return { ok: false, reason: 'deleteStickerImportAfterSync 必须为布尔值' }
    }
    if (patch.dualSyncStickers !== undefined && typeof patch.dualSyncStickers !== 'boolean') {
      return { ok: false, reason: 'dualSyncStickers 必须为布尔值' }
    }
    if (patch.allowAutonomousAcquire !== undefined && typeof patch.allowAutonomousAcquire !== 'boolean') {
      return { ok: false, reason: 'allowAutonomousAcquire 必须为布尔值' }
    }
    if (patch.emojiPolicy !== undefined && !isEmojiPolicy(patch.emojiPolicy)) {
      return { ok: false, reason: `无效的 emojiPolicy：${String(patch.emojiPolicy)}` }
    }

    const next: WorkspaceStoragePolicy = {
      downloadDir: nextDownloadDir,
      workDir: nextWorkDir,
      maxStorageGb: nextMaxStorageGb,
      softWarnRatio: nextSoftWarnRatio,
      deleteStickerImportAfterSync: patch.deleteStickerImportAfterSync ?? current.deleteStickerImportAfterSync,
      dualSyncStickers: patch.dualSyncStickers ?? current.dualSyncStickers,
      allowAutonomousAcquire: patch.allowAutonomousAcquire ?? current.allowAutonomousAcquire,
      dailyAcquireLimit: nextDailyAcquireLimit,
      emojiPolicy: patch.emojiPolicy ?? current.emojiPolicy,
    }

    // Validate the proposed roots before committing. A failed move must leave
    // the working policy intact and must not expose the archive via download.
    try {
      for (const dir of [nextDownloadDir, nextWorkDir]) {
        mkdirSync(dir, { recursive: true })
        if (!lstatSync(dir).isDirectory()) return { ok: false, reason: '请选择普通目录' }
        accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK)
      }
      const download = normalizeForCompare(realpathSync(nextDownloadDir)) + sep
      const work = normalizeForCompare(realpathSync(nextWorkDir)) + sep
      if (download.startsWith(work) || work.startsWith(download)) return { ok: false, reason: '下载区与工作区不能相互包含' }
    } catch {
      return { ok: false, reason: '目录无法创建或读写，原存储配置已保留' }
    }
    writeJsonAtomic(policyPath, next)
    return { ok: true, policy: next }
  }

  return { policyPath, get, update }
}
