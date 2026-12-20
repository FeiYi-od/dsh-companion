/**
 * 原生表情包入库、双端联动与防刷屏发送编排（纯核心层）
 *
 * 作用域：
 * - 按 `contentMd5` 幂等复用语义卡，过滤低人设契合度素材（`personaFit < 0.35`）；
 * - 按 `dualSyncStickers` 策略向 QQ / 微信在线端口入库，离线端登记 `pending_sync`；
 * - 严格执行临时原图生命周期：`sticker_import` 入库后立即清理，`share_asset` 永久留存；
 * - 反向同步云端手工收藏表情（自动打标并镜像到另一端）与远端已删除表情标记；
 * - 离线端上线后通过另一端云端 `remoteUrl` 内存直传补同步，不在本地囤图；
 * - 带幂等锁、90s 会话冷却、6h 同表情防复读与撤回二次检查的原生发送。
 *
 * 架构边界：本文件位于 `src/core/expression/`，仅依赖 `src/contracts/` 与纯端口接口，
 * 文件与宿主能力通过端口注入。
 */

import { createHash } from 'node:crypto'
import {
  NATIVE_STICKER_PLATFORMS,
  type NativeStickerPlatform,
  type NativeStickerPort,
  type NativeStickerSendStatus,
  type NativeStickerSource,
  type PlatformStickerBinding,
} from '../../contracts/native-sticker.ts'
import type { NativeStickerIndex } from './sticker-index.ts'

export const MIN_STICKER_PERSONA_FIT = 0.35
export const DEFAULT_CHAT_COOLDOWN_MS = 90_000
export const DEFAULT_REPEAT_COOLDOWN_MS = 6 * 3_600_000

export interface StickerSemanticDraftLike {
  readonly literal: string
  readonly shortDesc: string
  readonly emotions: readonly string[]
  readonly intents: readonly string[]
  readonly scenes: readonly string[]
  readonly avoidWhen: readonly string[]
  readonly aggression: number
  readonly personaFit: number
}

export interface StickerTaggerPort {
  tagImage(input: {
    readonly bytes: Uint8Array
    readonly mime: string
    readonly hintText?: string
    readonly fileName?: string
  }): Promise<StickerSemanticDraftLike>
}

export type StickerRemoteBytesResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly mime: string }
  | { readonly ok: false; readonly reason: string }

export type StickerRemoteFetcherPort = (url: string) => Promise<StickerRemoteBytesResult>

export interface StickerTempCleanerPort {
  resolvePortFilePath(relativePath: string): string
  /** 返回 false 表示原图已变化或无法安全清理。 */
  removeTempFile(relativePath: string, bytes: Uint8Array): Promise<boolean | void> | boolean | void
  markAssetCleaned?(relativePath: string, logicalStickerId?: string): Promise<void> | void
}

export interface StickerDeliveryLedgerPort {
  hasIdemKey(idemKey: string): boolean
  hasRecentSticker(stickerId: string, conversationId: string, sinceAt: number): boolean
  hasRecentConversationDelivery(conversationId: string, sinceAt: number): boolean
  reserveDelivery(input: {
    readonly stickerId: string
    readonly scope: string
    readonly conversationId: string
    readonly idemKey: string
    readonly at: number
  }): void
  finalizeDelivery(input: {
    readonly idemKey: string
    readonly status: NativeStickerSendStatus
    readonly reasonCode?: string
  }): void
}

export interface StickerIngestPolicySnapshot {
  readonly deleteStickerImportAfterSync: boolean
  readonly dualSyncStickers: boolean
}

export interface StickerIngestInput {
  readonly bytes: Uint8Array
  readonly mime: string
  readonly ext: 'png' | 'jpg' | 'gif' | 'webp'
  readonly purpose: 'sticker_import' | 'share_asset'
  readonly source: NativeStickerSource
  readonly sourceUrl?: string
  readonly hintText?: string
  readonly fileName?: string
  readonly targetPlatforms?: readonly NativeStickerPlatform[]
  readonly tempRelativePath?: string
}

export type StickerIngestResult =
  | {
      readonly ok: true
      readonly logicalId: string
      readonly contentMd5: string
      readonly reusedExisting: boolean
      readonly cleanedTempFile: boolean
      readonly bindings: readonly PlatformStickerBinding[]
    }
  | {
      readonly ok: false
      readonly rejected?: boolean
      readonly cleanedTempFile: boolean
      readonly reason: string
    }

export interface PlatformSyncResult {
  readonly ok: boolean
  readonly platform: NativeStickerPlatform
  readonly importedFromRemote: number
  readonly syncedPending: number
  readonly markedDeletedRemote: number
  readonly errors: readonly string[]
  readonly reason?: string
}

export interface SendLogicalStickerInput {
  readonly logicalId: string
  readonly platform: NativeStickerPlatform
  readonly conversationId: string
  readonly callId: string
  readonly replyTo?: string
  readonly isActive: () => boolean
}

export type SendLogicalStickerResult =
  | { readonly ok: true; readonly status: 'sent'; readonly messageId?: string }
  | { readonly ok: false; readonly status: NativeStickerSendStatus; readonly reason: string }

export interface StickerIngestCoordinatorDeps {
  readonly index: NativeStickerIndex
  readonly tagger: StickerTaggerPort
  readonly policy: () => StickerIngestPolicySnapshot
  readonly getPort: (platform: NativeStickerPlatform) => NativeStickerPort | undefined
  readonly fetchRemoteBytes: StickerRemoteFetcherPort
  readonly tempCleaner: StickerTempCleanerPort
  readonly deliveryLedger: StickerDeliveryLedgerPort
  readonly chatCooldownMs?: number
  readonly repeatCooldownMs?: number
  readonly now?: () => number
}

function uniquePlatforms(platforms: readonly NativeStickerPlatform[]): readonly NativeStickerPlatform[] {
  return [...new Set(platforms)]
}

function hasRemoteBinding(binding: PlatformStickerBinding): boolean {
  return binding.syncState === 'synced' && binding.remoteEmojiId.trim() !== ''
}

/** 创建原生表情包入库、双端同步与安全发送编排器。 */
export function createStickerIngestCoordinator(deps: StickerIngestCoordinatorDeps) {
  const now = deps.now ?? (() => Date.now())
  const chatCooldownMs = deps.chatCooldownMs ?? DEFAULT_CHAT_COOLDOWN_MS
  const repeatCooldownMs = deps.repeatCooldownMs ?? DEFAULT_REPEAT_COOLDOWN_MS
  const busyChats = new Set<string>()
  const ingests = new Map<string, Promise<StickerIngestResult>>()

  const cleanupImportTempFile = async (
    input: StickerIngestInput,
    logicalId?: string,
  ): Promise<boolean> => {
    const { purpose, tempRelativePath } = input
    if (purpose !== 'sticker_import' || !deps.policy().deleteStickerImportAfterSync) return false
    if (tempRelativePath === undefined || tempRelativePath === '') return false
    const removed = await deps.tempCleaner.removeTempFile(tempRelativePath, input.bytes)
    if (removed === false) return false
    await deps.tempCleaner.markAssetCleaned?.(tempRelativePath, logicalId)
    return true
  }

  const resolveTargetPlatforms = (requested?: readonly NativeStickerPlatform[]): readonly NativeStickerPlatform[] => {
    const { dualSyncStickers } = deps.policy()
    if (requested !== undefined && requested.length > 0) {
      return dualSyncStickers ? uniquePlatforms(requested) : [requested[0]!]
    }
    if (dualSyncStickers) {
      return NATIVE_STICKER_PLATFORMS
    }
    for (const platform of NATIVE_STICKER_PLATFORMS) {
      const port = deps.getPort(platform)
      if (port !== undefined && port.isOnline()) return [platform]
    }
    return ['qq']
  }

  const syncSinglePlatformToPort = async (
    logicalId: string,
    shortDesc: string,
    contentMd5: string,
    ext: string,
    bytes: Uint8Array,
    platform: NativeStickerPlatform,
    filePathForPort: string,
  ): Promise<void> => {
    const port = deps.getPort(platform)
    const accountId = port?.accountId() ?? ''
    const existing = deps.index.get(logicalId)
    const alreadySynced = existing?.bindings.some(
      (b) => b.platform === platform && hasRemoteBinding(b) && (accountId === '' || b.accountId === accountId),
    )
    if (alreadySynced) return

    if (port === undefined || !port.isOnline()) {
      deps.index.upsertBinding({
        logicalId,
        platform,
        accountId,
        remoteEmojiId: '',
        syncState: 'pending_sync',
        lastError: `${platform} 通道未在线，待上线后补同步`,
      })
      return
    }

    const addRes = await port.add({
      filePath: filePathForPort || `sticker-${contentMd5.slice(0, 12)}.${ext}`,
      bytes,
      desc: shortDesc,
    })

    if (addRes.ok && addRes.remoteEmojiId.trim() !== '') {
      deps.index.upsertBinding({
        logicalId,
        platform,
        accountId,
        remoteEmojiId: addRes.remoteEmojiId,
        ...(addRes.length === undefined ? {} : { remoteLength: addRes.length }),
        ...(addRes.url === undefined ? {} : { remoteUrl: addRes.url }),
        syncState: 'synced',
      })
      // 离线时账号未知。重新导入成功后移除占位，避免上线补同步再次上传。
      if (accountId !== '' && existing?.bindings.some(
        (b) => b.platform === platform && b.accountId === '' && b.syncState === 'pending_sync',
      )) {
        deps.index.removeBinding(logicalId, platform, '')
      }
    } else {
      deps.index.upsertBinding({
        logicalId,
        platform,
        accountId,
        remoteEmojiId: '',
        syncState: 'failed',
        lastError: addRes.ok ? '平台未返回有效的表情 ID' : addRes.reason,
      })
    }
  }

  async function ingestOne(input: StickerIngestInput, md5: string): Promise<StickerIngestResult> {
    let filePathForPort = `sticker-${md5.slice(0, 12)}.${input.ext}`
    if (input.tempRelativePath) {
      try {
        filePathForPort = deps.tempCleaner.resolvePortFilePath(input.tempRelativePath)
      } catch {
        return { ok: false, cleanedTempFile: false, reason: '无法安全访问下载区原图' }
      }
    }
    const existing = deps.index.findByMd5(md5)
    let reusedExisting = false
    let logicalId: string
    let shortDesc: string

    if (existing !== undefined) {
      reusedExisting = true
      logicalId = existing.sticker.logicalId
      shortDesc = existing.sticker.shortDesc
    } else {
      const draft = await deps.tagger.tagImage({
        bytes: input.bytes,
        mime: input.mime,
        ...(input.hintText === undefined ? {} : { hintText: input.hintText }),
        ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
      })

      if (draft.personaFit < MIN_STICKER_PERSONA_FIT) {
        // 兼容拒收时丢弃临时素材的行为，同样尊重保留原图的开关。
        const cleaned = await cleanupImportTempFile(input)
        return {
          ok: false,
          rejected: true,
          cleanedTempFile: cleaned,
          reason: `人设契合度过低（${draft.personaFit.toFixed(2)} < ${String(MIN_STICKER_PERSONA_FIT)}），已拒绝收录`,
        }
      }

      const record = deps.index.upsertLogicalSticker({
        contentMd5: md5,
        literal: draft.literal,
        shortDesc: draft.shortDesc,
        emotions: draft.emotions,
        intents: draft.intents,
        scenes: draft.scenes,
        avoidWhen: draft.avoidWhen,
        aggression: draft.aggression,
        personaFit: draft.personaFit,
        source: input.source,
        ...(input.sourceUrl === undefined ? {} : { sourceUrl: input.sourceUrl }),
      })
      logicalId = record.logicalId
      shortDesc = record.shortDesc
    }

    const targets = resolveTargetPlatforms(input.targetPlatforms)
    for (const platform of targets) {
      await syncSinglePlatformToPort(logicalId, shortDesc, md5, input.ext, input.bytes, platform, filePathForPort)
    }

    const bindings = deps.index.get(logicalId)?.bindings ?? []
    const confirmed = bindings.some(
      (b) => targets.includes(b.platform) && hasRemoteBinding(b) &&
        b.accountId === (deps.getPort(b.platform)?.accountId() ?? ''),
    )
    const cleanedTempFile = confirmed && (await cleanupImportTempFile(input, logicalId))

    return {
      ok: true,
      logicalId,
      contentMd5: md5,
      reusedExisting,
      cleanedTempFile,
      bindings,
    }
  }

  return {
    async ingestImage(input: StickerIngestInput): Promise<StickerIngestResult> {
      const md5 = createHash('md5').update(input.bytes).digest('hex')
      // 仅串行处理同一内容。每次仍按自己的用途、目标平台和临时路径处理。
      const run = () => ingestOne(input, md5)
      const task = (ingests.get(md5) ?? Promise.resolve()).then(run, run)
      ingests.set(md5, task)
      try {
        return await task
      } finally {
        if (ingests.get(md5) === task) ingests.delete(md5)
      }
    },

    async syncPlatform(platform: NativeStickerPlatform): Promise<PlatformSyncResult> {
      const port = deps.getPort(platform)
      if (port === undefined || !port.isOnline()) {
        return {
          ok: false,
          platform,
          importedFromRemote: 0,
          syncedPending: 0,
          markedDeletedRemote: 0,
          errors: [],
          reason: `${platform} 通道未在线`,
        }
      }

      const accountId = port.accountId()
      const errors: string[] = []
      let importedFromRemote = 0
      let syncedPending = 0
      let markedDeletedRemote = 0

      // 1) 反向同步：拉取云端列表，识别手机端新增与远端已删
      const listRes = await port.list()
      if (listRes.ok) {
        const remoteIdSet = new Set(listRes.items.map((item) => item.remoteEmojiId))
        const existingLocal = deps.index.listAll({ platform, limit: 2000 })
        const knownRemoteToLogical = new Map<string, string>()

        for (const entry of existingLocal) {
          for (const b of entry.bindings) {
            if (b.platform !== platform || b.accountId !== accountId) continue
            if (b.remoteEmojiId !== '') knownRemoteToLogical.set(b.remoteEmojiId, entry.sticker.logicalId)
            if (b.syncState === 'synced' && b.remoteEmojiId !== '' && !remoteIdSet.has(b.remoteEmojiId)) {
              deps.index.markDeletedRemote(platform, accountId, b.remoteEmojiId)
              markedDeletedRemote += 1
            }
          }
        }

        for (const item of listRes.items) {
          if (knownRemoteToLogical.has(item.remoteEmojiId)) continue

          // 先按 md5 匹配本地逻辑卡
          let matched = item.md5 !== undefined ? deps.index.findByMd5(item.md5) : undefined
          let fetchedBytes: Uint8Array | undefined
          let fetchedMime: string | undefined

          if (matched === undefined && item.url !== undefined && item.url !== '') {
            const downloaded = await deps.fetchRemoteBytes(item.url)
            if (!downloaded.ok) {
              errors.push(`拉取云端表情 ${item.remoteEmojiId} 失败: ${downloaded.reason}`)
              continue
            }
            fetchedBytes = downloaded.bytes
            fetchedMime = downloaded.mime
            const md5 = item.md5?.toLowerCase() ?? createHash('md5').update(fetchedBytes).digest('hex')
            matched = deps.index.findByMd5(md5)

            if (matched === undefined) {
              const draft = await deps.tagger.tagImage({
                bytes: fetchedBytes,
                mime: fetchedMime,
                ...(item.desc === undefined ? {} : { hintText: item.desc }),
              })
              if (draft.personaFit < MIN_STICKER_PERSONA_FIT) {
                continue
              }
              const created = deps.index.upsertLogicalSticker({
                contentMd5: md5,
                literal: draft.literal,
                shortDesc: draft.shortDesc,
                emotions: draft.emotions,
                intents: draft.intents,
                scenes: draft.scenes,
                avoidWhen: draft.avoidWhen,
                aggression: draft.aggression,
                personaFit: draft.personaFit,
                source: 'user_sync',
              })
              matched = { sticker: created, bindings: [] }
              importedFromRemote += 1
            }
          }

          if (matched === undefined) continue

          deps.index.upsertBinding({
            logicalId: matched.sticker.logicalId,
            platform,
            accountId,
            remoteEmojiId: item.remoteEmojiId,
            ...(item.length !== undefined
              ? { remoteLength: item.length }
              : fetchedBytes !== undefined
                ? { remoteLength: fetchedBytes.byteLength }
                : {}),
            ...(item.url === undefined ? {} : { remoteUrl: item.url }),
            syncState: 'synced',
          })

          // 若启用双端联动，且对端尚未同步，趁字节还在内存中直接镜像（或为离线对端挂 pending_sync）
          if (deps.policy().dualSyncStickers) {
            for (const otherPlatform of NATIVE_STICKER_PLATFORMS) {
              if (otherPlatform === platform) continue
              const latest = deps.index.get(matched.sticker.logicalId)
              const hasOtherSynced = latest?.bindings.some(
                (b) => b.platform === otherPlatform && b.syncState === 'synced',
              )
              if (hasOtherSynced) continue

              const otherPort = deps.getPort(otherPlatform)
              const otherAccountId = otherPort?.accountId() ?? ''
              if (otherPort !== undefined && otherPort.isOnline()) {
                let mirrorBytes = fetchedBytes
                if (mirrorBytes === undefined && item.url !== undefined && item.url !== '') {
                  const downloaded = await deps.fetchRemoteBytes(item.url)
                  if (downloaded.ok) mirrorBytes = downloaded.bytes
                }
                if (mirrorBytes !== undefined) {
                  const addRes = await otherPort.add({
                    filePath: `mirror-${matched.sticker.contentMd5.slice(0, 12)}.gif`,
                    bytes: mirrorBytes,
                    desc: matched.sticker.shortDesc,
                  })
                  if (addRes.ok) {
                    deps.index.upsertBinding({
                      logicalId: matched.sticker.logicalId,
                      platform: otherPlatform,
                      accountId: otherAccountId,
                      remoteEmojiId: addRes.remoteEmojiId,
                      ...(addRes.length === undefined ? {} : { remoteLength: addRes.length }),
                      ...(addRes.url === undefined ? {} : { remoteUrl: addRes.url }),
                      syncState: 'synced',
                    })
                  } else {
                    deps.index.upsertBinding({
                      logicalId: matched.sticker.logicalId,
                      platform: otherPlatform,
                      accountId: otherAccountId,
                      remoteEmojiId: '',
                      syncState: 'failed',
                      lastError: addRes.reason,
                    })
                  }
                }
              } else {
                deps.index.upsertBinding({
                  logicalId: matched.sticker.logicalId,
                  platform: otherPlatform,
                  accountId: otherAccountId,
                  remoteEmojiId: '',
                  syncState: 'pending_sync',
                  lastError: `${otherPlatform} 通道未在线，待上线后补同步`,
                })
              }
            }
          }
        }
      } else {
        errors.push(`拉取 ${platform} 远端列表失败: ${listRes.reason}`)
      }

      // 2) 离线补同步：利用对端已同步绑定上的 remoteUrl 内存直传，全程不落本地磁盘
      const pendingEntries = deps.index.listPendingSync(platform)
      for (const entry of pendingEntries) {
        const pendingBinding = entry.bindings.find(
          (b) =>
            b.platform === platform &&
            b.syncState === 'pending_sync' &&
            (b.accountId === '' || b.accountId === accountId),
        )
        if (pendingBinding === undefined) continue

        const donor = entry.bindings.find(
          (b) => b.platform !== platform && b.syncState === 'synced' && b.remoteUrl !== undefined && b.remoteUrl !== '',
        )
        if (donor?.remoteUrl === undefined) continue

        const downloaded = await deps.fetchRemoteBytes(donor.remoteUrl)
        if (!downloaded.ok) {
          errors.push(`补同步 ${entry.sticker.logicalId} 拉取云端原图失败: ${downloaded.reason}`)
          continue
        }

        const addRes = await port.add({
          filePath: `sync-${entry.sticker.contentMd5.slice(0, 12)}.gif`,
          bytes: downloaded.bytes,
          desc: entry.sticker.shortDesc,
        })

        if (pendingBinding.accountId !== accountId) {
          deps.index.removeBinding(entry.sticker.logicalId, platform, pendingBinding.accountId)
        }

        if (addRes.ok) {
          deps.index.upsertBinding({
            logicalId: entry.sticker.logicalId,
            platform,
            accountId,
            remoteEmojiId: addRes.remoteEmojiId,
            ...(addRes.length === undefined ? {} : { remoteLength: addRes.length }),
            ...(addRes.url === undefined ? {} : { remoteUrl: addRes.url }),
            syncState: 'synced',
          })
          syncedPending += 1
        } else {
          deps.index.upsertBinding({
            logicalId: entry.sticker.logicalId,
            platform,
            accountId,
            remoteEmojiId: '',
            syncState: 'failed',
            lastError: addRes.reason,
          })
          errors.push(`补同步 ${entry.sticker.logicalId} 上传到 ${platform} 失败: ${addRes.reason}`)
        }
      }

      return {
        ok: true,
        platform,
        importedFromRemote,
        syncedPending,
        markedDeletedRemote,
        errors,
      }
    },

    async sendLogicalSticker(input: SendLogicalStickerInput): Promise<SendLogicalStickerResult> {
      if (!input.isActive()) {
        return { ok: false, status: 'failed', reason: '当前会话已取消或绑定已失效' }
      }
      const port = deps.getPort(input.platform)
      if (port === undefined || !port.isOnline()) {
        return { ok: false, status: 'failed', reason: `${input.platform} 通道未在线` }
      }
      if (busyChats.has(input.conversationId)) {
        return { ok: false, status: 'failed', reason: '当前会话正在发送表情，请勿重复发送' }
      }

      const at = now()
      const idemKey = `native-sticker:${input.platform}:${input.conversationId}:${input.callId}`
      let reserved = false
      busyChats.add(input.conversationId)

      try {
        if (deps.deliveryLedger.hasIdemKey(idemKey)) {
          return { ok: false, status: 'failed', reason: '这次表情调用已处理，请勿重复发送' }
        }
        const entry = deps.index.get(input.logicalId)
        if (entry === undefined) {
          return { ok: false, status: 'failed', reason: '逻辑表情不存在' }
        }
        const currentAccount = port.accountId()
        const binding =
          entry.bindings.find(
            (b) => b.platform === input.platform && b.syncState === 'synced' && b.accountId === currentAccount,
          ) ?? entry.bindings.find((b) => b.platform === input.platform && b.syncState === 'synced')
        if (binding === undefined || binding.remoteEmojiId === '') {
          return { ok: false, status: 'failed', reason: `该表情尚未同步到 ${input.platform}` }
        }

        if (deps.deliveryLedger.hasRecentSticker(input.logicalId, input.conversationId, at - repeatCooldownMs)) {
          return { ok: false, status: 'failed', reason: '同一张表情 6 小时内已在该会话发送过' }
        }
        if (deps.deliveryLedger.hasRecentConversationDelivery(input.conversationId, at - chatCooldownMs)) {
          return { ok: false, status: 'failed', reason: '当前会话刚发过表情，先继续聊会儿' }
        }

        // 发送前撤回状态二次检查
        if (!input.isActive()) {
          return { ok: false, status: 'failed', reason: '当前会话已取消或绑定已失效' }
        }

        deps.deliveryLedger.reserveDelivery({
          stickerId: input.logicalId,
          scope: 'native-outbound',
          conversationId: input.conversationId,
          idemKey,
          at,
        })
        reserved = true

        const sendRes = await port.send({
          conversationId: input.conversationId,
          remoteEmojiId: binding.remoteEmojiId,
          ...(binding.remoteUrl === undefined ? {} : { remoteUrl: binding.remoteUrl }),
          ...(binding.remoteLength === undefined ? {} : { remoteLength: binding.remoteLength }),
          ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
        })

        deps.deliveryLedger.finalizeDelivery({
          idemKey,
          status: sendRes.status,
          ...(sendRes.reason === undefined ? {} : { reasonCode: sendRes.reason.slice(0, 120) }),
        })

        if (sendRes.status === 'sent') {
          return {
            ok: true,
            status: 'sent',
            ...(sendRes.messageId === undefined ? {} : { messageId: sendRes.messageId }),
          }
        }
        return {
          ok: false,
          status: sendRes.status,
          reason:
            sendRes.reason ??
            (sendRes.status === 'uncertain' ? '投递状态不确定，禁止盲目重发' : '原生表情发送失败'),
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        return {
          ok: false,
          status: reserved ? 'uncertain' : 'failed',
          reason: reserved ? '投递结果无法确认，请勿重发' : `表情发送异常: ${msg}`,
        }
      } finally {
        busyChats.delete(input.conversationId)
      }
    },

    async deleteLogicalSticker(
      logicalId: string,
      removeRemote = false,
    ): Promise<{ readonly ok: boolean; readonly deletedRemoteCount: number; readonly reason?: string }> {
      const entry = deps.index.get(logicalId)
      if (entry === undefined) {
        return { ok: false, deletedRemoteCount: 0, reason: '逻辑表情不存在' }
      }

      let deletedRemoteCount = 0
      if (removeRemote) {
        for (const binding of entry.bindings) {
          if (binding.syncState !== 'synced' || binding.remoteEmojiId === '') continue
          const port = deps.getPort(binding.platform)
          if (port === undefined || !port.isOnline() || port.remove === undefined) continue
          const res = await port.remove(binding.remoteEmojiId)
          if (res.ok) deletedRemoteCount += 1
        }
      }

      const removed = deps.index.deleteLogical(logicalId)
      if (!removed) {
        return { ok: false, deletedRemoteCount, reason: '删除本地逻辑索引失败' }
      }
      return { ok: true, deletedRemoteCount }
    },
  }
}
