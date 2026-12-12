import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import type {
  NativeStickerPort,
  RemoteCustomSticker,
} from '../../src/contracts/native-sticker.ts'
import { MIGRATIONS } from '../../src/infrastructure/migrations/index.ts'
import { createWechatCustomStickerPort } from '../../src/channels/wechat/custom-sticker-port.ts'
import { createStickerDualSync } from '../../src/host/dsh/sticker-dual-sync.ts'
import { createStickerVisionTagger } from '../../src/host/dsh/sticker-vision-tagger.ts'

const GIF_CAT = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00])
const PNG_STAR = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02])

function setupDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec('pragma foreign_keys = on;')
  for (const migration of MIGRATIONS) {
    db.exec(migration.sql)
  }
  return db
}

function makeMockPort(options: {
  readonly platform: 'qq' | 'wechat'
  readonly accountId: string
  readonly getOnline: () => boolean
  readonly remoteItems?: RemoteCustomSticker[]
  readonly sendOutcome?: 'sent' | 'uncertain'
}): NativeStickerPort & {
  readonly added: Uint8Array[]
  readonly sent: Array<{ conversationId: string; remoteEmojiId: string }>
  readonly removed: string[]
  readonly items: RemoteCustomSticker[]
} {
  const added: Uint8Array[] = []
  const sent: Array<{ conversationId: string; remoteEmojiId: string }> = []
  const removed: string[] = []
  const items: RemoteCustomSticker[] = [...(options.remoteItems ?? [])]
  let seq = 1

  return {
    platform: options.platform,
    added,
    sent,
    removed,
    items,
    accountId: () => (options.getOnline() ? options.accountId : ''),
    isOnline: () => options.getOnline(),
    capabilities: () => ({
      canList: true,
      canAdd: true,
      canModifyDesc: options.platform === 'qq',
      canSendNative: true,
      canDelete: true,
    }),
    async list() {
      if (!options.getOnline()) return { ok: false, reason: 'offline' }
      return { ok: true, items: [...items] }
    },
    async add(input) {
      if (!options.getOnline()) return { ok: false, reason: 'offline' }
      const bytes = input.bytes ?? new Uint8Array([1, 2, 3])
      added.push(bytes)
      const remoteEmojiId = `${options.platform}-emoji-${String(seq++)}`
      const url = options.platform === 'qq' ? `https://qq-cdn.example.com/${remoteEmojiId}.gif` : undefined
      items.push({
        remoteEmojiId,
        length: bytes.byteLength,
        ...(url === undefined ? {} : { url }),
        ...(input.desc === undefined ? {} : { desc: input.desc }),
      })
      return {
        ok: true,
        remoteEmojiId,
        length: bytes.byteLength,
        ...(url === undefined ? {} : { url }),
      }
    },
    async send(input) {
      if (!options.getOnline()) return { status: 'failed', reason: 'offline' }
      sent.push({ conversationId: input.conversationId, remoteEmojiId: input.remoteEmojiId })
      if (options.sendOutcome === 'uncertain') {
        return { status: 'uncertain', reason: 'timeout' }
      }
      return { status: 'sent', messageId: `${options.platform}-msg-1` }
    },
    async remove(remoteEmojiId) {
      if (!options.getOnline()) return { ok: false, reason: 'offline' }
      removed.push(remoteEmojiId)
      const idx = items.findIndex((item) => item.remoteEmojiId === remoteEmojiId)
      if (idx >= 0) items.splice(idx, 1)
      return { ok: true }
    },
  }
}

test('both platforms online share one semantic card and reuse by MD5 without re-tagging', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dual-sync-both-'))
  const db = setupDb()
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  let visionCalls = 0
  const tagger = createStickerVisionTagger({
    async describeWithVision() {
      visionCalls += 1
      return JSON.stringify({
        literal: '一只团子猫挥爪打招呼',
        shortDesc: '团子猫打招呼',
        emotions: ['开心', '软萌'],
        intents: ['打招呼'],
        scenes: ['对话开始', '日常闲聊'],
        avoidWhen: ['严肃报错'],
        aggression: 0.05,
        personaFit: 0.9,
      })
    },
  })

  const qqPort = makeMockPort({ platform: 'qq', accountId: '10001', getOnline: () => true })
  const wechatPort = makeMockPort({ platform: 'wechat', accountId: 'wxid_bot01', getOnline: () => true })

  const engine = createStickerDualSync({
    db,
    policy: () => ({
      downloadDir: dir,
      deleteStickerImportAfterSync: true,
      dualSyncStickers: true,
    }),
    ports: { qq: qqPort, wechat: wechatPort },
    tagger,
  })

  const first = await engine.ingestImage({
    bytes: GIF_CAT,
    mime: 'image/gif',
    ext: 'gif',
    purpose: 'sticker_import',
    source: 'web_acquire',
    hintText: '小猫挥爪',
  })
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.reusedExisting, false)
  assert.equal(visionCalls, 1)
  assert.equal(first.bindings.length, 2)
  assert.ok(first.bindings.every((b) => b.syncState === 'synced'))

  // 同一张图再次入库：复用语义卡，不再调视觉模型
  const second = await engine.ingestImage({
    bytes: GIF_CAT,
    mime: 'image/gif',
    ext: 'gif',
    purpose: 'sticker_import',
    source: 'chat_collect',
  })
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.reusedExisting, true)
  assert.equal(second.logicalId, first.logicalId)
  assert.equal(visionCalls, 1)

  const stats = engine.stats()
  assert.equal(stats.totalLogical, 1)
  assert.equal(stats.qq.synced, 1)
  assert.equal(stats.wechat.synced, 1)

  const qqHits = engine.searchForPlatform('打招呼', { platform: 'qq', limit: 5 })
  const wxHits = engine.searchForPlatform('打招呼', { platform: 'wechat', limit: 5 })
  assert.equal(qqHits.length, 1)
  assert.equal(wxHits.length, 1)
  assert.equal(qqHits[0]?.logicalId, first.logicalId)
  assert.equal(wxHits[0]?.binding.remoteEmojiId, 'wechat-emoji-1')
})

test('offline platform records pending_sync and catches up from QQ remoteUrl without local original file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dual-sync-pending-'))
  const db = setupDb()
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  let wechatOnline = false
  const qqPort = makeMockPort({ platform: 'qq', accountId: '10001', getOnline: () => true })
  const wechatPort = makeMockPort({ platform: 'wechat', accountId: 'wxid_bot01', getOnline: () => wechatOnline })

  let fetchedUrl = ''
  const engine = createStickerDualSync({
    db,
    policy: () => ({
      downloadDir: dir,
      deleteStickerImportAfterSync: true,
      dualSyncStickers: true,
    }),
    ports: { qq: qqPort, wechat: wechatPort },
    tagger: createStickerVisionTagger(),
    async fetchRemoteBytes(url) {
      fetchedUrl = url
      return { ok: true, bytes: GIF_CAT, mime: 'image/gif' }
    },
  })

  const ingested = await engine.ingestImage({
    bytes: GIF_CAT,
    mime: 'image/gif',
    ext: 'gif',
    purpose: 'sticker_import',
    source: 'web_acquire',
    hintText: '小猫抱抱',
  })
  assert.equal(ingested.ok, true)
  if (!ingested.ok) return

  assert.equal(engine.stats().qq.synced, 1)
  assert.equal(engine.stats().wechat.pendingSync, 1)
  assert.equal(wechatPort.added.length, 0)

  // 微信上线后，通过 QQ 云端 URL 补同步（零本地原图）
  wechatOnline = true
  const syncRes = await engine.syncPlatform('wechat')
  assert.equal(syncRes.ok, true)
  assert.equal(syncRes.syncedPending, 1)
  assert.equal(fetchedUrl, 'https://qq-cdn.example.com/qq-emoji-1.gif')
  assert.equal(wechatPort.added.length, 1)
  assert.equal(engine.stats().wechat.pendingSync, 0)
  assert.equal(engine.stats().wechat.synced, 1)
})

test('reverse sync imports phone-added favorite, mirrors to other platform, and marks deleted_remote when removed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dual-sync-reverse-'))
  const db = setupDb()
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const qqPort = makeMockPort({
    platform: 'qq',
    accountId: '10001',
    getOnline: () => true,
    remoteItems: [
      {
        remoteEmojiId: 'phone-added-1',
        url: 'https://qq-cdn.example.com/phone-star.png',
        desc: '星星点赞',
      },
    ],
  })
  const wechatPort = makeMockPort({ platform: 'wechat', accountId: 'wxid_bot01', getOnline: () => true })

  let clock = 1_000_000
  const engine = createStickerDualSync({
    db,
    now: () => clock,
    policy: () => ({
      downloadDir: dir,
      deleteStickerImportAfterSync: true,
      dualSyncStickers: true,
    }),
    ports: { qq: qqPort, wechat: wechatPort },
    tagger: createStickerVisionTagger(),
    async fetchRemoteBytes(url) {
      assert.equal(url, 'https://qq-cdn.example.com/phone-star.png')
      return { ok: true, bytes: PNG_STAR, mime: 'image/png' }
    },
  })

  const firstSync = await engine.syncPlatform('qq')
  assert.equal(firstSync.ok, true)
  assert.equal(firstSync.importedFromRemote, 1)
  assert.equal(wechatPort.added.length, 1)
  assert.equal(engine.stats().bySource['user_sync'], 1)

  const hits = engine.searchForPlatform('点赞', { platform: 'qq', limit: 5 })
  assert.equal(hits.length, 1)
  const logicalId = hits[0]!.logicalId

  // 测试发送冷却与防重复
  const send1 = await engine.sendLogicalSticker({
    logicalId,
    platform: 'qq',
    conversationId: 'ep-qq:private:20002',
    callId: 'c1',
    isActive: () => true,
  })
  assert.equal(send1.ok, true)

  // 同会话 90s 内再发被拒绝
  clock += 30_000
  const sendCooldown = await engine.sendLogicalSticker({
    logicalId,
    platform: 'qq',
    conversationId: 'ep-qq:private:20002',
    callId: 'c2',
    isActive: () => true,
  })
  assert.equal(sendCooldown.ok, false)

  // 6h 内同表情仍被过滤出检索
  clock += 120_000
  assert.equal(engine.searchForPlatform('点赞', { platform: 'qq', conversationId: 'ep-qq:private:20002' }).length, 0)

  // 手机端删除了该 QQ 收藏表情
  qqPort.items.length = 0
  const secondSync = await engine.syncPlatform('qq')
  assert.equal(secondSync.markedDeletedRemote, 1)
  assert.equal(engine.stats().qq.deletedRemote, 1)
  assert.equal(engine.stats().wechat.synced, 1)

  // 删除逻辑表情并同步删除远端微信表情
  const deleted = await engine.deleteLogicalSticker(logicalId, true)
  assert.equal(deleted.ok, true)
  assert.equal(deleted.deletedRemoteCount, 1)
  assert.equal(wechatPort.removed.length, 1)
  assert.equal(engine.stats().totalLogical, 0)
})

test('wechat custom sticker port reports offline reason, supports add/list/remove, and preserves uncertain on timeout', async () => {
  let online = false
  let mode: 'ok' | 'timeout' = 'ok'
  const port = createWechatCustomStickerPort({
    accountId: () => 'wxid_bot01',
    isOnline: () => online,
    async fetchImpl(input, init) {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/stickers/send') && mode === 'timeout') {
        const err = new Error('The operation timed out')
        err.name = 'TimeoutError'
        throw err
      }
      if (url.includes('/stickers?limit=')) {
        return new Response(
          JSON.stringify({ items: [{ remoteEmojiId: 'wx-md5-1', md5: 'wx-md5-1', length: 120 }] }),
          { status: 200 },
        )
      }
      if (url.endsWith('/stickers/add')) {
        assert.equal(init?.method, 'POST')
        return new Response(
          JSON.stringify({ remoteEmojiId: 'wx-md5-2', md5: 'wx-md5-2', length: 10 }),
          { status: 200 },
        )
      }
      if (url.endsWith('/stickers/send')) {
        return new Response(JSON.stringify({ ok: true, status: 'sent', messageId: 'wx-msg-9' }), { status: 200 })
      }
      if (url.endsWith('/stickers/delete')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    },
  })

  const offlineAdd = await port.add({ filePath: '/tmp/a.gif', bytes: GIF_CAT })
  assert.deepEqual(offlineAdd, { ok: false, reason: '微信通道未在线，表情待上线后补同步' })

  online = true
  const added = await port.add({ filePath: '/tmp/a.gif', bytes: GIF_CAT, desc: '小猫' })
  assert.equal(added.ok, true)
  const listed = await port.list(50)
  assert.equal(listed.ok, true)
  const sent = await port.send({ conversationId: 'wechat:dm:wxid_friend', remoteEmojiId: 'wx-md5-2', remoteLength: 10 })
  assert.deepEqual(sent, { status: 'sent', messageId: 'wx-msg-9' })

  mode = 'timeout'
  const uncertainSend = await port.send({ conversationId: 'wechat:dm:wxid_friend', remoteEmojiId: 'wx-md5-2', remoteLength: 10 })
  assert.equal(uncertainSend.status, 'uncertain')

  const removed = await port.remove?.('wx-md5-2')
  assert.deepEqual(removed, { ok: true })
})
