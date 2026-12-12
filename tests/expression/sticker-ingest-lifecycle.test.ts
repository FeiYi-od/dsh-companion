import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import type { NativeStickerPort } from '../../src/contracts/native-sticker.ts'
import { MIGRATIONS } from '../../src/infrastructure/migrations/index.ts'
import {
  createStickerDownloader,
  detectImageMime,
  isSafePublicHttpUrl,
} from '../../src/host/dsh/sticker-downloader.ts'
import { createStickerDualSync } from '../../src/host/dsh/sticker-dual-sync.ts'
import { createStickerVisionTagger } from '../../src/host/dsh/sticker-vision-tagger.ts'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10, 0x20])
const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00])
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])

function setupDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec('pragma foreign_keys = on;')
  for (const migration of MIGRATIONS) {
    db.exec(migration.sql)
  }
  return db
}

function makeOnlineQqPort(): NativeStickerPort {
  let seq = 1
  return {
    platform: 'qq',
    accountId: () => '10001',
    isOnline: () => true,
    capabilities: () => ({
      canList: true,
      canAdd: true,
      canModifyDesc: true,
      canSendNative: true,
      canDelete: true,
    }),
    async list() {
      return { ok: true, items: [] }
    },
    async add(input) {
      return {
        ok: true,
        remoteEmojiId: `qq-e-${String(seq++)}`,
        url: 'https://qq-cdn.example.com/item.png',
        length: input.bytes?.byteLength ?? 10,
      }
    },
    async send() {
      return { status: 'sent', messageId: '1' }
    },
  }
}

test('detectImageMime identifies PNG/JPG/GIF/WebP and rejects non-images', () => {
  assert.deepEqual(detectImageMime(PNG_BYTES), { mime: 'image/png', ext: 'png' })
  assert.deepEqual(detectImageMime(JPG_BYTES), { mime: 'image/jpeg', ext: 'jpg' })
  assert.deepEqual(detectImageMime(GIF_BYTES), { mime: 'image/gif', ext: 'gif' })
  assert.deepEqual(detectImageMime(WEBP_BYTES), { mime: 'image/webp', ext: 'webp' })
  assert.equal(detectImageMime(new TextEncoder().encode('<html>not an image</html>')), undefined)
})

test('isSafePublicHttpUrl blocks loopback, private subnets, link-local, ULA, and non-http schemes', async (t) => {
  const blocked = [
    'http://127.0.0.1/a.png',
    'http://localhost:8080/a.png',
    ['http://', '10', '.0.0.5/a.png'].join(''),
    ['http://', '172', '.16.8.1/a.png'].join(''),
    ['http://', '172', '.31.255.254/a.png'].join(''),
    ['http://', '192', '.168.1.10/a.png'].join(''),
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/a.png',
    'http://[fc00::1]/a.png',
    'http://[fe80::1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://0.0.0.0/a.png',
    'file:///etc/passwd',
    'ftp://example.com/a.png',
  ]
  for (const url of blocked) {
    assert.equal(isSafePublicHttpUrl(url).ok, false, `expected blocked: ${url}`)
  }

  assert.equal(isSafePublicHttpUrl('https://cdn.example.com/stickers/cat.png').ok, true)

  // 重定向跳转到内网地址也必须被拦截
  const dir = mkdtempSync(join(tmpdir(), 'ssrf-redirect-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const downloader = createStickerDownloader({
    downloadDir: dir,
    async fetchImpl() {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1:6722/secret.png' },
      })
    },
  })
  const dl = await downloader.download({
    url: 'https://cdn.example.com/redirect.png',
    purpose: 'sticker_import',
  })
  assert.equal(dl.ok, false)
})

test('sticker_import deletes temp file and calls guard.markAssetCleaned, while share_asset keeps file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sticker-lifecycle-'))
  const db = setupDb()
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const downloader = createStickerDownloader({
    downloadDir: dir,
    async fetchImpl(input) {
      const url = typeof input === 'string' ? input : input.toString()
      const bytes = url.includes('share') ? JPG_BYTES : PNG_BYTES
      return new Response(bytes, { status: 200 })
    },
  })

  const cleanedCalls: Array<{ readonly relativePath: string; readonly logicalStickerId: string | undefined }> = []
  const engine = createStickerDualSync({
    db,
    downloader,
    policy: () => ({
      downloadDir: dir,
      deleteStickerImportAfterSync: true,
      dualSyncStickers: false,
    }),
    ports: { qq: makeOnlineQqPort() },
    tagger: createStickerVisionTagger(),
    guard: {
      markAssetCleaned(relativePath, logicalStickerId) {
        cleanedCalls.push({ relativePath, logicalStickerId })
      },
    },
  })

  // 1) sticker_import: 下载 -> 入库 -> 立即删除临时文件 & markAssetCleaned
  const importRes = await engine.acquireFromUrl({
    url: 'https://cdn.example.com/import-cat.png',
    purpose: 'sticker_import',
    hintText: '小猫打招呼',
  })
  assert.equal(importRes.ok, true)
  if (!importRes.ok) return
  assert.equal(importRes.cleanedTempFile, true)
  assert.equal(cleanedCalls.length, 1)
  assert.equal(cleanedCalls[0]?.logicalStickerId, importRes.logicalId)
  assert.equal(readdirSync(dir).length, 0)

  // 2) share_asset: 下载 -> 保留在下载目录，绝不删除
  const shareDl = await downloader.download({
    url: 'https://cdn.example.com/share-photo.jpg',
    purpose: 'share_asset',
    fileNameHint: 'sunset-photo',
  })
  assert.equal(shareDl.ok, true)
  if (!shareDl.ok) return
  assert.equal(existsSync(shareDl.filePath), true)

  const shareIngest = await engine.ingestImage({
    bytes: shareDl.bytes,
    mime: shareDl.mime,
    ext: shareDl.ext,
    purpose: 'share_asset',
    source: 'web_acquire',
    sourceUrl: shareDl.sourceUrl,
    hintText: '夕阳风景',
    tempRelativePath: shareDl.relativePath,
  })
  assert.equal(shareIngest.ok, true)
  if (!shareIngest.ok) return
  assert.equal(shareIngest.cleanedTempFile, false)
  assert.equal(existsSync(shareDl.filePath), true)
  assert.equal(cleanedCalls.length, 1)
})

test('low personaFit (< 0.35) rejects ingest and immediately cleans up sticker_import temp file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sticker-low-fit-'))
  const db = setupDb()
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  mkdirSync(dir, { recursive: true })
  const tempRel = 'low-fit-temp.png'
  const tempFull = join(dir, tempRel)
  writeFileSync(tempFull, PNG_BYTES)

  const cleaned: string[] = []
  const engine = createStickerDualSync({
    db,
    policy: () => ({
      downloadDir: dir,
      deleteStickerImportAfterSync: true,
      dualSyncStickers: true,
    }),
    ports: { qq: makeOnlineQqPort() },
    tagger: createStickerVisionTagger({
      async describeWithVision() {
        return JSON.stringify({
          literal: '低俗广告图',
          shortDesc: '广告图',
          emotions: ['无'],
          intents: ['推广'],
          scenes: ['不适用'],
          avoidWhen: ['全部'],
          aggression: 0.9,
          personaFit: 0.15,
        })
      },
    }),
    guard: {
      markAssetCleaned(relativePath) {
        cleaned.push(relativePath)
      },
    },
  })

  const res = await engine.ingestImage({
    bytes: PNG_BYTES,
    mime: 'image/png',
    ext: 'png',
    purpose: 'sticker_import',
    source: 'web_acquire',
    tempRelativePath: tempRel,
  })

  assert.equal(res.ok, false)
  if (res.ok) return
  assert.equal(res.rejected, true)
  assert.equal(res.cleanedTempFile, true)
  assert.equal(existsSync(tempFull), false)
  assert.deepEqual(cleaned, [tempRel])
  assert.equal(engine.stats().totalLogical, 0)
})

test('normalizeForSticker passes through PNG when ffmpeg is unavailable without crashing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sticker-norm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const downloader = createStickerDownloader({
    downloadDir: dir,
    async execFileImpl() {
      const err = new Error('spawn ffmpeg ENOENT')
      throw err
    },
  })

  // 超出指定 maxBytes 触发转码尝试，缺 ffmpeg 时对 PNG 原样透传
  const pngPass = await downloader.normalizeForSticker({
    bytes: PNG_BYTES,
    ext: 'png',
    tempDir: dir,
    maxBytes: 4,
  })
  assert.equal(pngPass.ok, true)
  if (!pngPass.ok) return
  assert.equal(pngPass.converted, false)
  assert.deepEqual(pngPass.bytes, PNG_BYTES)
  assert.ok(pngPass.note.includes('ffmpeg'))

  // WebP 缺 ffmpeg 时返回明确结构化失败而不崩溃
  const webpRes = await downloader.normalizeForSticker({
    bytes: WEBP_BYTES,
    ext: 'webp',
    tempDir: dir,
  })
  assert.equal(webpRes.ok, false)
})
