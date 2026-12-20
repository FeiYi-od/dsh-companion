/**
 * 面板 API · 原生表情双端联动与存储配额/工作区管理
 *
 * 覆盖 10 个新端点（`storage/policy/*`、`workspace/*`、`stickers/native/*`）
 * 以及旧版局部表情兼容端点（`stickers/list|remove|upload|read|send`）。
 */

import type {
  EmojiPolicy,
  LogicalStickerRecord,
  LogicalStickerWithBindings,
  NativeStickerPlatform,
  NativeStickerSource,
  PlatformStickerBinding,
  PlatformStickerSyncState,
} from '../../src/contracts/native-sticker.ts'
import type {
  DownloadAssetPurpose,
  WorkspaceAuditEntry,
  WorkspaceFileEntry,
  WorkspaceRootKind,
  WorkspaceStoragePolicy,
  WorkspaceStorageUsage,
} from '../../src/contracts/workspace-storage.ts'
import { call, type AnyTransport } from './transport.ts'

export type {
  DownloadAssetPurpose,
  EmojiPolicy,
  LogicalStickerRecord,
  LogicalStickerWithBindings,
  NativeStickerPlatform,
  NativeStickerSource,
  PlatformStickerBinding,
  PlatformStickerSyncState,
  WorkspaceAuditEntry,
  WorkspaceFileEntry,
  WorkspaceRootKind,
  WorkspaceStoragePolicy,
  WorkspaceStorageUsage,
}

export interface PlatformBindingStats {
  readonly synced: number
  readonly pendingSync: number
  readonly deletedRemote: number
  readonly failed: number
}

export interface NativeStickerStats {
  readonly totalLogical: number
  readonly qq: PlatformBindingStats
  readonly wechat: PlatformBindingStats
  readonly bySource: Readonly<Record<string, number>>
}

export interface StoragePolicySnapshot {
  readonly policy: WorkspaceStoragePolicy
  readonly usage: WorkspaceStorageUsage
}

export interface WorkspaceFilesResponse {
  readonly root: WorkspaceRootKind
  readonly dir: string
  readonly entries: readonly WorkspaceFileEntry[]
}

export interface WorkspaceRemoveResult {
  readonly ok: boolean
  readonly relativePath: string
  readonly freedBytes: number
  readonly usage: WorkspaceStorageUsage
}

export interface WorkspaceAuditResponse {
  readonly entries: readonly WorkspaceAuditEntry[]
}

/**
 * 单个文件的内容（m113，`workspace/read`）。
 *
 * 服务端两条分支：
 *   · `ok: true`  —— `content` 是抽出来的正文（文本原样，PDF/docx 抽文本），
 *                    `bytes` 是**磁盘上**的大小，`truncated` 表示只给了前一段；
 *   · `ok: false` —— `reason` 是给人看的中文原因（文件不存在、二进制读不了、
 *                    PDF 解析器没装……），面板原样展示，不当成异常。
 *
 * 非 owner 会话拿不到这个端点（403 `FORBIDDEN_SCOPE`），那走的是 reject
 * 而不是 `ok: false` —— 调用方两边都得接住。
 */
export type WorkspaceReadResponse =
  | {
      readonly ok: true
      readonly content: string
      readonly bytes: number
      readonly truncated: boolean
    }
  | { readonly ok: false; readonly reason: string }

export interface PlatformSyncResult {
  readonly ok: boolean
  readonly platform: NativeStickerPlatform
  readonly importedFromRemote: number
  readonly syncedPending: number
  readonly markedDeletedRemote: number
  readonly errors: readonly string[]
  readonly reason?: string
}

export interface NativeStickersListResponse {
  readonly stats: NativeStickerStats
  readonly items: readonly LogicalStickerWithBindings[]
}

export interface NativeStickersSyncResponse {
  readonly ok: boolean
  readonly results: readonly PlatformSyncResult[]
  readonly stats: NativeStickerStats
}

export type NativeStickersUploadResponse =
  | {
      readonly ok: true
      readonly logicalId: string
      readonly deduped: boolean
      readonly shortDesc: string
      readonly platformResults: Readonly<Record<string, PlatformStickerSyncState>>
    }
  | { readonly ok: false; readonly reason: string }

export type NativeStickersAcquireResponse =
  | {
      readonly ok: true
      readonly logicalId: string
      readonly deduped: boolean
      readonly cleanedTempFile: boolean
      readonly shortDesc: string
      readonly platformResults: Readonly<Record<string, PlatformStickerSyncState>>
    }
  | { readonly ok: false; readonly reason: string }

export interface NativeStickersRemoveResponse {
  readonly ok: boolean
  readonly removed: boolean
  readonly reason?: string
}

export interface LegacyStickerItem {
  readonly stickerId: string
  readonly emotion: string
  readonly file: string
  readonly tags: readonly string[]
  readonly source?: string
  readonly addedBy?: string
  readonly addedAt?: string
  readonly note?: string
  readonly bytes?: number
}

/** 随当前人设提供的只读表情，不计入上传库的数量和情绪统计。 */
export interface BundledStickerItem {
  readonly stickerId: string
  readonly literal: string
  readonly category: string
  readonly scenes: readonly string[]
  readonly aggression: number
  readonly filename: string
}

export interface LegacyStickerList {
  readonly root?: string
  readonly total: number
  readonly byEmotion: Readonly<Record<string, number>>
  readonly byAddedBy: Readonly<Record<string, number>>
  readonly items: readonly LegacyStickerItem[]
  readonly bundled?: readonly BundledStickerItem[]
}

const EMPTY_PLATFORM_STATS: PlatformBindingStats = {
  synced: 0,
  pendingSync: 0,
  deletedRemote: 0,
  failed: 0,
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function normalizePlatformStats(raw: unknown, flatSynced: unknown, flatPending: unknown): PlatformBindingStats {
  if (typeof raw === 'object' && raw !== null) {
    const rec = raw as Record<string, unknown>
    return {
      synced: asCount(rec['synced']),
      pendingSync: asCount(rec['pendingSync']),
      deletedRemote: asCount(rec['deletedRemote']),
      failed: asCount(rec['failed']),
    }
  }
  if (flatSynced !== undefined || flatPending !== undefined) {
    return {
      synced: asCount(flatSynced),
      pendingSync: asCount(flatPending),
      deletedRemote: 0,
      failed: 0,
    }
  }
  return EMPTY_PLATFORM_STATS
}

/** 兼容服务端 `NativeStickerStats` 与未装配兜底扁平统计对象。 */
export function normalizeNativeStats(raw: unknown): NativeStickerStats {
  if (typeof raw !== 'object' || raw === null) {
    return { totalLogical: 0, qq: EMPTY_PLATFORM_STATS, wechat: EMPTY_PLATFORM_STATS, bySource: {} }
  }
  const rec = raw as Record<string, unknown>
  const totalLogical = rec['totalLogical'] !== undefined ? asCount(rec['totalLogical']) : asCount(rec['logicalCount'])
  const rawBySource = typeof rec['bySource'] === 'object' && rec['bySource'] !== null ? (rec['bySource'] as Record<string, unknown>) : {}
  const bySource: Record<string, number> = {}
  for (const [key, val] of Object.entries(rawBySource)) {
    bySource[key] = asCount(val)
  }
  return {
    totalLogical,
    qq: normalizePlatformStats(rec['qq'], rec['qqSynced'], rec['qqPending']),
    wechat: normalizePlatformStats(rec['wechat'], rec['wechatSynced'], rec['wechatPending']),
    bySource,
  }
}

export async function getStoragePolicy(transport: AnyTransport): Promise<StoragePolicySnapshot> {
  return call<StoragePolicySnapshot>(transport, 'storagePolicyGet')
}

export async function saveStoragePolicy(
  transport: AnyTransport,
  patch: Partial<WorkspaceStoragePolicy>,
): Promise<StoragePolicySnapshot> {
  return call<StoragePolicySnapshot>(transport, 'storagePolicySave', patch)
}

export async function listWorkspaceFiles(
  transport: AnyTransport,
  input: { readonly root: WorkspaceRootKind; readonly dir?: string; readonly limit?: number },
): Promise<WorkspaceFilesResponse> {
  return call<WorkspaceFilesResponse>(transport, 'workspaceFiles', undefined, {
    root: input.root,
    ...(input.dir === undefined ? {} : { dir: input.dir }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  })
}

export async function removeWorkspaceFile(
  transport: AnyTransport,
  input: { readonly root: WorkspaceRootKind; readonly relativePath: string; readonly reason?: string },
): Promise<WorkspaceRemoveResult> {
  return call<WorkspaceRemoveResult>(transport, 'workspaceRemove', {
    root: input.root,
    relativePath: input.relativePath,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  })
}

export async function listWorkspaceAudit(
  transport: AnyTransport,
  limit = 40,
): Promise<WorkspaceAuditResponse> {
  return call<WorkspaceAuditResponse>(transport, 'workspaceAudit', undefined, { limit })
}

/**
 * 在面板里读一个工作区文件的正文（m113）。
 *
 * 路径是**相对根目录**的（跟文件列表里 `relativePath` 同一口径），
 * 服务端自己拼根、自己防穿越 —— 这里不做任何路径加工。
 *
 * 只读：失败有两种，`ok: false` 是"读不了"（正常业务分支），
 * reject 是"没权限/网络挂了"（非 owner 会话的 403 走这条）。
 */
export async function readWorkspaceFile(
  transport: AnyTransport,
  input: { readonly root: WorkspaceRootKind; readonly path: string },
): Promise<WorkspaceReadResponse> {
  return call<WorkspaceReadResponse>(transport, 'workspaceRead', undefined, {
    root: input.root,
    path: input.path,
  })
}

export async function listNativeStickers(
  transport: AnyTransport,
  input?: { readonly platform?: NativeStickerPlatform; readonly limit?: number },
): Promise<NativeStickersListResponse> {
  const raw = await call<
    { readonly stats?: unknown; readonly items?: readonly LogicalStickerWithBindings[] } | undefined
  >(transport, 'stickersNativeList', undefined, {
    ...(input?.platform === undefined ? {} : { platform: input.platform }),
    ...(input?.limit === undefined ? {} : { limit: input.limit }),
  })
  return {
    stats: normalizeNativeStats(raw?.stats),
    items: Array.isArray(raw?.items) ? raw.items : [],
  }
}

export async function syncNativeStickers(
  transport: AnyTransport,
  platform: NativeStickerPlatform | 'all' = 'all',
): Promise<NativeStickersSyncResponse> {
  const raw = await call<
    | {
        readonly ok?: boolean
        readonly results?: readonly PlatformSyncResult[]
        readonly stats?: unknown
      }
    | undefined
  >(transport, 'stickersNativeSync', { platform })
  return {
    ok: raw?.ok === true,
    results: Array.isArray(raw?.results) ? raw.results : [],
    stats: normalizeNativeStats(raw?.stats),
  }
}

export async function uploadNativeSticker(
  transport: AnyTransport,
  input: {
    readonly dataBase64: string
    readonly fileName?: string
    readonly hintText?: string
    readonly purpose?: Extract<DownloadAssetPurpose, 'sticker_import' | 'share_asset'>
  },
): Promise<NativeStickersUploadResponse> {
  return call<NativeStickersUploadResponse>(transport, 'stickersNativeUpload', {
    dataBase64: input.dataBase64,
    ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
    ...(input.hintText === undefined ? {} : { hintText: input.hintText }),
    ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
  })
}

export async function acquireNativeSticker(
  transport: AnyTransport,
  input: {
    readonly url: string
    readonly purpose?: Extract<DownloadAssetPurpose, 'sticker_import' | 'share_asset'>
    readonly hintText?: string
  },
): Promise<NativeStickersAcquireResponse> {
  return call<NativeStickersAcquireResponse>(transport, 'stickersNativeAcquire', {
    url: input.url,
    ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
    ...(input.hintText === undefined ? {} : { hintText: input.hintText }),
  })
}

export async function removeNativeSticker(
  transport: AnyTransport,
  input: { readonly logicalId: string; readonly removeRemote?: boolean },
): Promise<NativeStickersRemoveResponse> {
  return call<NativeStickersRemoveResponse>(transport, 'stickersNativeRemove', {
    logicalId: input.logicalId,
    ...(input.removeRemote === undefined ? {} : { removeRemote: input.removeRemote }),
  })
}

export async function listLegacyStickers(transport: AnyTransport): Promise<LegacyStickerList> {
  return call<LegacyStickerList>(transport, 'stickersList')
}

export async function removeLegacySticker(
  transport: AnyTransport,
  stickerId: string,
): Promise<{ readonly ok?: boolean; readonly reason?: string }> {
  return call<{ readonly ok?: boolean; readonly reason?: string }>(transport, 'stickersRemove', { stickerId })
}

export async function readLegacySticker(
  transport: AnyTransport,
  stickerId: string,
): Promise<{ readonly ok?: boolean; readonly dataBase64?: string }> {
  return call<{ readonly ok?: boolean; readonly dataBase64?: string }>(transport, 'stickersRead', undefined, { stickerId })
}

export async function uploadLegacySticker(
  transport: AnyTransport,
  input: {
    readonly emotion: string
    readonly dataBase64: string
    readonly ext: string
    readonly tags: readonly string[]
    readonly note?: string
  },
): Promise<{ readonly ok?: boolean; readonly reason?: string }> {
  return call<{ readonly ok?: boolean; readonly reason?: string }>(transport, 'stickersUpload', input)
}

export async function sendLegacySticker(
  transport: AnyTransport,
  input: { readonly stickerId?: string; readonly emotion?: string },
): Promise<{ readonly ok?: boolean; readonly reason?: string }> {
  return call<{ readonly ok?: boolean; readonly reason?: string }>(transport, 'stickersSend', input)
}

export interface StickersPanelApi {
  readonly storagePolicyGet: () => Promise<StoragePolicySnapshot>
  readonly storagePolicySave: (patch: Partial<WorkspaceStoragePolicy>) => Promise<StoragePolicySnapshot>
  readonly workspaceFiles: (input: {
    readonly root: WorkspaceRootKind
    readonly dir?: string
    readonly limit?: number
  }) => Promise<WorkspaceFilesResponse>
  readonly workspaceRemove: (input: {
    readonly root: WorkspaceRootKind
    readonly relativePath: string
    readonly reason?: string
  }) => Promise<WorkspaceRemoveResult>
  readonly workspaceAudit: (limit?: number) => Promise<WorkspaceAuditResponse>
  readonly workspaceRead: (input: {
    readonly root: WorkspaceRootKind
    readonly path: string
  }) => Promise<WorkspaceReadResponse>
  readonly nativeList: (input?: {
    readonly platform?: NativeStickerPlatform
    readonly limit?: number
  }) => Promise<NativeStickersListResponse>
  readonly nativeSync: (platform?: NativeStickerPlatform | 'all') => Promise<NativeStickersSyncResponse>
  readonly nativeUpload: (input: {
    readonly dataBase64: string
    readonly fileName?: string
    readonly hintText?: string
    readonly purpose?: Extract<DownloadAssetPurpose, 'sticker_import' | 'share_asset'>
  }) => Promise<NativeStickersUploadResponse>
  readonly nativeAcquire: (input: {
    readonly url: string
    readonly purpose?: Extract<DownloadAssetPurpose, 'sticker_import' | 'share_asset'>
    readonly hintText?: string
  }) => Promise<NativeStickersAcquireResponse>
  readonly nativeRemove: (input: {
    readonly logicalId: string
    readonly removeRemote?: boolean
  }) => Promise<NativeStickersRemoveResponse>
  readonly legacyList: () => Promise<LegacyStickerList>
  readonly legacyRemove: (stickerId: string) => Promise<{ readonly ok?: boolean; readonly reason?: string }>
  readonly legacyRead: (stickerId: string) => Promise<{ readonly ok?: boolean; readonly dataBase64?: string }>
  readonly legacyUpload: (input: {
    readonly emotion: string
    readonly dataBase64: string
    readonly ext: string
    readonly tags: readonly string[]
    readonly note?: string
  }) => Promise<{ readonly ok?: boolean; readonly reason?: string }>
  readonly legacySend: (input: {
    readonly stickerId?: string
    readonly emotion?: string
  }) => Promise<{ readonly ok?: boolean; readonly reason?: string }>
}

export function createStickersApi(transport: AnyTransport): StickersPanelApi {
  return {
    storagePolicyGet: () => getStoragePolicy(transport),
    storagePolicySave: (patch) => saveStoragePolicy(transport, patch),
    workspaceFiles: (input) => listWorkspaceFiles(transport, input),
    workspaceRemove: (input) => removeWorkspaceFile(transport, input),
    workspaceAudit: (limit) => listWorkspaceAudit(transport, limit),
    workspaceRead: (input) => readWorkspaceFile(transport, input),
    nativeList: (input) => listNativeStickers(transport, input),
    nativeSync: (platform) => syncNativeStickers(transport, platform),
    nativeUpload: (input) => uploadNativeSticker(transport, input),
    nativeAcquire: (input) => acquireNativeSticker(transport, input),
    nativeRemove: (input) => removeNativeSticker(transport, input),
    legacyList: () => listLegacyStickers(transport),
    legacyRemove: (stickerId) => removeLegacySticker(transport, stickerId),
    legacyRead: (stickerId) => readLegacySticker(transport, stickerId),
    legacyUpload: (input) => uploadLegacySticker(transport, input),
    legacySend: (input) => sendLegacySticker(transport, input),
  }
}
