/**
 * DSH 宿主层 · 原生表情包双端联动同步总控
 *
 * 作用域：装配 `createNativeStickerIndex`、`createStickerIngestCoordinator`、
 * 受控 `downloadDir` 物理清理、防 SSRF 远程云图内存拉取与 `sticker_delivery` 投递台账。
 */

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  NATIVE_STICKER_PLATFORMS,
  type NativeStickerPlatform,
  type NativeStickerPort,
  type NativeStickerSource,
} from '../../contracts/native-sticker.ts'
import type { WorkspaceStoragePolicy } from '../../contracts/workspace-storage.ts'
import {
  createNativeStickerIndex,
  type SearchPlatformStickerOptions,
} from '../../core/expression/sticker-index.ts'
import {
  createStickerIngestCoordinator,
  type PlatformSyncResult,
  type SendLogicalStickerInput,
  type StickerDeliveryLedgerPort,
  type StickerIngestInput,
  type StickerIngestResult,
  type StickerRemoteBytesResult,
  type StickerRemoteFetcherPort,
  type StickerTaggerPort,
} from '../../core/expression/sticker-ingest.ts'
import {
  createStickerDownloader,
  DEFAULT_STICKER_DOWNLOAD_MAX_BYTES,
  DEFAULT_STICKER_DOWNLOAD_TIMEOUT_MS,
  detectImageMime,
  isSafePublicHttpUrl,
  type StickerDownloadWriter,
} from './sticker-downloader.ts'
import type { WorkspaceFsGuard } from './workspace-fs-guard.ts'

/** 兼容原先只接收清理通知的宿主。新增的本地留存必须接入工作区守卫。 */
export interface StickerStorageGuardPort {
  markAssetCleaned(relativePath: string, logicalStickerId?: string): Promise<void> | void
  recordAudit?(entry: {
    readonly action: string
    readonly root?: 'download' | 'work'
    readonly target: string
    readonly outcome: 'ok' | 'denied' | 'failed'
    readonly detail?: string
  }): Promise<void> | void
}

export interface StickerDualSyncDeps {
  readonly db: DatabaseSync
  readonly policy: () => Pick<WorkspaceStoragePolicy, 'downloadDir' | 'deleteStickerImportAfterSync' | 'dualSyncStickers'>
  readonly ports:
    | Partial<Record<NativeStickerPlatform, NativeStickerPort>>
    | (() => Partial<Record<NativeStickerPlatform, NativeStickerPort>>)
  readonly tagger: StickerTaggerPort
  readonly downloader?: ReturnType<typeof createStickerDownloader>
  readonly workspaceGuard?: Pick<
    WorkspaceFsGuard, 'writeFile' | 'listAssets' | 'resolveSafePath' | 'remove' | 'markAssetCleaned'
  >
  readonly guard?: StickerStorageGuardPort
  readonly fetchRemoteBytes?: StickerRemoteFetcherPort
  readonly fetchImpl?: typeof fetch
  readonly chatCooldownMs?: number
  readonly repeatCooldownMs?: number
  readonly now?: () => number
}

function createSqliteDeliveryLedger(db: DatabaseSync): StickerDeliveryLedgerPort {
  return {
    hasIdemKey(idemKey) {
      return db.prepare('select 1 from sticker_delivery where idem_key = ? limit 1').get(idemKey) !== undefined
    },
    hasRecentSticker(stickerId, conversationId, sinceAt) {
      return (
        db
          .prepare(
            `select 1 from sticker_delivery
              where sticker_id = ? and conversation_id = ? and at >= ? and status in ('sent', 'uncertain')
              limit 1`,
          )
          .get(stickerId, conversationId, sinceAt) !== undefined
      )
    },
    hasRecentConversationDelivery(conversationId, sinceAt) {
      return (
        db
          .prepare(
            `select 1 from sticker_delivery
              where scope = 'native-outbound' and conversation_id = ? and at >= ? and status in ('sent', 'uncertain')
              limit 1`,
          )
          .get(conversationId, sinceAt) !== undefined
      )
    },
    reserveDelivery(input) {
      db.prepare(
        `insert into sticker_delivery (sticker_id, scope, conversation_id, status, idem_key, at)
         values (?, ?, ?, 'uncertain', ?, ?)`,
      ).run(input.stickerId, input.scope, input.conversationId, input.idemKey, input.at)
    },
    finalizeDelivery(input) {
      db.prepare('update sticker_delivery set status = ?, reason_code = ? where idem_key = ?').run(
        input.status,
        input.reasonCode ?? null,
        input.idemKey,
      )
    },
  }
}

function createMemorySafeRemoteFetcher(fetchImpl: typeof fetch): StickerRemoteFetcherPort {
  return async (rawUrl: string): Promise<StickerRemoteBytesResult> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DEFAULT_STICKER_DOWNLOAD_TIMEOUT_MS)
    try {
      let currentUrl = rawUrl
      let response: Response | undefined
      for (let hop = 0; hop <= 3; hop += 1) {
        const safe = isSafePublicHttpUrl(currentUrl)
        if (!safe.ok) return { ok: false, reason: safe.reason }

        response = await fetchImpl(safe.url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { accept: 'image/png,image/jpeg,image/gif,image/webp,image/*;q=0.8' },
        })
        if (![301, 302, 303, 307, 308].includes(response.status)) break
        const location = response.headers.get('location')
        await response.body?.cancel()
        if (location === null || hop >= 3) {
          return { ok: false, reason: '云端图片重定向次数超限' }
        }
        currentUrl = new URL(location, safe.url).toString()
        response = undefined
      }

      if (response === undefined || !response.ok) {
        return { ok: false, reason: `拉取云端图片失败（HTTP ${String(response?.status ?? 0)}）` }
      }
      const declared = Number(response.headers.get('content-length') ?? '')
      if (Number.isFinite(declared) && declared > DEFAULT_STICKER_DOWNLOAD_MAX_BYTES) {
        await response.body?.cancel()
        return { ok: false, reason: '云端图片体积超过 4 MiB 上限' }
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength === 0 || bytes.byteLength > DEFAULT_STICKER_DOWNLOAD_MAX_BYTES) {
        return { ok: false, reason: bytes.byteLength === 0 ? '云端图片内容为空' : '云端图片体积超过 4 MiB 上限' }
      }
      const detected = detectImageMime(bytes)
      if (detected === undefined) {
        return { ok: false, reason: '云端返回内容不是有效的图片格式' }
      }
      return { ok: true, bytes, mime: detected.mime }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : '云端图片拉取异常' }
    } finally {
      clearTimeout(timer)
    }
  }
}

function matchesOriginal(fullPath: string, bytes: Uint8Array): boolean {
  const stat = lstatSync(fullPath, { throwIfNoEntry: false })
  return stat?.isFile() === true && stat.size === bytes.byteLength && readFileSync(fullPath).equals(bytes)
}

/** 创建 QQ / 微信原生表情包双端联动同步引擎。 */
export function createStickerDualSync(deps: StickerDualSyncDeps) {
  const now = deps.now ?? (() => Date.now())
  const index = createNativeStickerIndex({ db: deps.db, now })
  const workspace = deps.workspaceGuard
  const fetchImpl = deps.fetchImpl ?? fetch
  const downloader =
    deps.downloader ??
    createStickerDownloader({
      downloadDir: () => deps.policy().downloadDir,
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    })

  const getPort = (platform: NativeStickerPlatform): NativeStickerPort | undefined => {
    const map = typeof deps.ports === 'function' ? deps.ports() : deps.ports
    return map[platform]
  }

  const resolveInsideDownloadDir = (relativePath: string): string => {
    if (workspace !== undefined) {
      const safe = workspace.resolveSafePath('download', relativePath)
      if (!safe.ok) throw new Error(safe.reason)
      if (safe.relativePath === '') throw new Error('原图路径不能为空')
      return safe.fullPath
    }
    const baseDir = resolve(deps.policy().downloadDir)
    const target = resolve(baseDir, relativePath)
    if (isAbsolute(relativePath) || relativePath.split(/[/\\]/u).includes('..') || relativePath.includes(':')) {
      throw new Error('非法下载区路径')
    }
    const rel = relative(realpathSync(baseDir), realpathSync(target))
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`非法下载区路径: ${relativePath}`)
    }
    return target
  }

  const store: StickerDownloadWriter = ({ relativePath, bytes, md5, purpose }) => {
    if (workspace === undefined) return { ok: false, reason: '下载区文件守卫未接入，无法留存原图' }
    try {
      // 仅复用同用途且原图仍在的文件，避免重复采集堆积待同步原图，或误清理分享副本。
      for (const asset of workspace.listAssets({ root: 'download', purpose, status: 'active' })) {
        if (asset.md5 !== md5 || asset.bytes !== bytes.byteLength) continue
        const safe = workspace.resolveSafePath('download', asset.relativePath)
        if (safe.ok && matchesOriginal(safe.fullPath, bytes)) return safe
      }
      const target = workspace.resolveSafePath('download', relativePath)
      if (!target.ok) return target
      if (lstatSync(target.fullPath, { throwIfNoEntry: false }) !== undefined) {
        return { ok: false, reason: '下载区已有同名文件，未覆盖原文件' }
      }
      return workspace.writeFile({ root: 'download', relativePath, content: bytes, purpose })
    } catch {
      return { ok: false, reason: '无法写入贴图原图，请检查下载区路径及写入权限' }
    }
  }

  const coordinator = createStickerIngestCoordinator({
    index,
    tagger: deps.tagger,
    policy: () => {
      const p = deps.policy()
      return {
        deleteStickerImportAfterSync: p.deleteStickerImportAfterSync,
        dualSyncStickers: p.dualSyncStickers,
      }
    },
    getPort,
    fetchRemoteBytes: deps.fetchRemoteBytes ?? createMemorySafeRemoteFetcher(fetchImpl),
    tempCleaner: {
      resolvePortFilePath(relativePath) {
        return resolveInsideDownloadDir(relativePath)
      },
      removeTempFile(relativePath, bytes) {
        try {
          // 同步期间文件可能被替换，重新检查后仅清理本次导入的常规文件。
          if (workspace !== undefined) {
            const imports = workspace.listAssets({ root: 'download', purpose: 'sticker_import', status: 'active' })
            if (!imports.some((asset) => asset.relativePath === relativePath)) return false
          }
          const fullPath = resolveInsideDownloadDir(relativePath)
          if (!matchesOriginal(fullPath, bytes)) return false
          if (workspace !== undefined) return workspace.remove('download', relativePath, '清理表情导入临时原图').ok
          rmSync(fullPath)
          return true
        } catch {
          return false
        }
      },
      async markAssetCleaned(relativePath, logicalStickerId) {
        if (workspace !== undefined) {
          workspace.markAssetCleaned({ root: 'download', relativePath, logicalStickerId })
        } else {
          await deps.guard?.markAssetCleaned(relativePath, logicalStickerId)
        }
      },
    },
    deliveryLedger: createSqliteDeliveryLedger(deps.db),
    ...(deps.chatCooldownMs === undefined ? {} : { chatCooldownMs: deps.chatCooldownMs }),
    ...(deps.repeatCooldownMs === undefined ? {} : { repeatCooldownMs: deps.repeatCooldownMs }),
    now,
  })

  return {
    index,

    async ingestImage(input: StickerIngestInput): Promise<StickerIngestResult> {
      // 内置 GIF 等仅同步的直传始终走内存，已有下载路径的素材也不再复制。
      if (input.purpose !== 'share_asset' || input.tempRelativePath) return coordinator.ingestImage(input)
      if (input.bytes.byteLength > DEFAULT_STICKER_DOWNLOAD_MAX_BYTES) {
        return { ok: false, cleanedTempFile: false, reason: '图片超过 4 MiB 上限' }
      }
      const detected = detectImageMime(input.bytes)
      if (detected === undefined) {
        return { ok: false, cleanedTempFile: false, reason: '不支持的图片格式（仅支持 PNG / JPEG / GIF / WebP）' }
      }
      const md5 = createHash('md5').update(input.bytes).digest('hex')
      const stored = store({
        relativePath: `sticker-${md5}.${detected.ext}`,
        bytes: input.bytes,
        md5,
        purpose: input.purpose,
      })
      if (!stored.ok) return { ok: false, cleanedTempFile: false, reason: stored.reason }
      return coordinator.ingestImage({ ...input, ...detected, tempRelativePath: stored.relativePath })
    },

    async acquireFromUrl(input: {
      readonly url: string
      readonly purpose: 'sticker_import' | 'share_asset'
      readonly source?: NativeStickerSource
      readonly hintText?: string
      readonly targetPlatforms?: readonly NativeStickerPlatform[]
    }) {
      const dl = await downloader.download({
        url: input.url,
        purpose: input.purpose,
        ...(workspace === undefined ? {} : { store }),
      })
      if (!dl.ok) {
        return { ok: false as const, cleanedTempFile: false, reason: dl.reason }
      }
      return coordinator.ingestImage({
        bytes: dl.bytes,
        mime: dl.mime,
        ext: dl.ext,
        purpose: dl.purpose,
        source: input.source ?? 'web_acquire',
        sourceUrl: dl.sourceUrl,
        ...(input.hintText === undefined ? {} : { hintText: input.hintText }),
        fileName: dl.relativePath,
        ...(input.targetPlatforms === undefined ? {} : { targetPlatforms: input.targetPlatforms }),
        tempRelativePath: dl.relativePath,
      })
    },

    syncPlatform(platform: NativeStickerPlatform) {
      return coordinator.syncPlatform(platform)
    },

    async syncAll(): Promise<readonly PlatformSyncResult[]> {
      const results: PlatformSyncResult[] = []
      for (const platform of NATIVE_STICKER_PLATFORMS) {
        results.push(await coordinator.syncPlatform(platform))
      }
      return results
    },

    sendLogicalSticker(input: SendLogicalStickerInput) {
      return coordinator.sendLogicalSticker(input)
    },

    deleteLogicalSticker(logicalId: string, removeRemote = false) {
      return coordinator.deleteLogicalSticker(logicalId, removeRemote)
    },

    searchForPlatform(query: string, options: SearchPlatformStickerOptions) {
      return index.searchForPlatform(query, options)
    },

    stats() {
      return index.stats()
    },
  }
}
