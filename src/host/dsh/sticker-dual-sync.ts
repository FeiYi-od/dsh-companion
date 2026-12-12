/**
 * DSH 宿主层 · 原生表情包双端联动同步总控
 *
 * 作用域：装配 `createNativeStickerIndex`、`createStickerIngestCoordinator`、
 * 受控 `downloadDir` 物理清理、防 SSRF 远程云图内存拉取与 `sticker_delivery` 投递台账。
 */

import { rmSync } from 'node:fs'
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
} from './sticker-downloader.ts'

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

/** 创建 QQ / 微信原生表情包双端联动同步引擎。 */
export function createStickerDualSync(deps: StickerDualSyncDeps) {
  const now = deps.now ?? (() => Date.now())
  const index = createNativeStickerIndex({ db: deps.db, now })
  const fetchImpl = deps.fetchImpl ?? fetch
  const downloader =
    deps.downloader ??
    createStickerDownloader({
      downloadDir: () => deps.policy().downloadDir,
      fetchImpl,
    })

  const getPort = (platform: NativeStickerPlatform): NativeStickerPort | undefined => {
    const map = typeof deps.ports === 'function' ? deps.ports() : deps.ports
    return map[platform]
  }

  const resolveInsideDownloadDir = (relativePath: string): string => {
    const baseDir = resolve(deps.policy().downloadDir)
    const target = resolve(baseDir, relativePath)
    const rel = relative(baseDir, target)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`非法下载区路径: ${relativePath}`)
    }
    return target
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
      removeTempFile(relativePath) {
        const fullPath = resolveInsideDownloadDir(relativePath)
        rmSync(fullPath, { force: true })
      },
      async markAssetCleaned(relativePath, logicalStickerId) {
        await deps.guard?.markAssetCleaned(relativePath, logicalStickerId)
      },
    },
    deliveryLedger: createSqliteDeliveryLedger(deps.db),
    ...(deps.chatCooldownMs === undefined ? {} : { chatCooldownMs: deps.chatCooldownMs }),
    ...(deps.repeatCooldownMs === undefined ? {} : { repeatCooldownMs: deps.repeatCooldownMs }),
    now,
  })

  return {
    index,

    ingestImage(input: StickerIngestInput) {
      return coordinator.ingestImage(input)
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
