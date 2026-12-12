/**
 * 表情包、存储策略与工作区 API 逻辑单测
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createStickersApi, normalizeNativeStats } from '../../client/api/stickers.ts'

test('normalizeNativeStats：兼容完整 NativeStickerStats 与未装配兜底扁平统计', () => {
  const full = normalizeNativeStats({
    totalLogical: 12,
    qq: { synced: 10, pendingSync: 2, deletedRemote: 0, failed: 1 },
    wechat: { synced: 8, pendingSync: 4, deletedRemote: 1, failed: 0 },
    bySource: { user_sync: 9, web_acquire: 3 },
  })
  assert.equal(full.totalLogical, 12)
  assert.equal(full.qq.synced, 10)
  assert.equal(full.qq.pendingSync, 2)
  assert.equal(full.qq.failed, 1)
  assert.equal(full.wechat.synced, 8)
  assert.equal(full.wechat.deletedRemote, 1)
  assert.equal(full.bySource['web_acquire'], 3)

  const fallback = normalizeNativeStats({
    logicalCount: 5,
    qqSynced: 3,
    qqPending: 2,
    wechatSynced: 1,
    wechatPending: 4,
  })
  assert.equal(fallback.totalLogical, 5)
  assert.equal(fallback.qq.synced, 3)
  assert.equal(fallback.qq.pendingSync, 2)
  assert.equal(fallback.wechat.synced, 1)
  assert.equal(fallback.wechat.pendingSync, 4)
})

test('createStickersApi：11 个新路由的 path、payload 与 query 透传完整', async () => {
  const calls = []
  const transport = {
    kind: 'ipc',
    nonce: () => 'test-nonce',
    invoke: async (path, payload, query) => {
      calls.push({ path, payload, query })
      if (path === 'storage/policy/get' || path === 'storage/policy/save') {
        return {
          data: {
            policy: {
              downloadDir: '/tmp/dl',
              workDir: '/tmp/wk',
              maxStorageGb: 5,
              softWarnRatio: 0.8,
              deleteStickerImportAfterSync: true,
              dualSyncStickers: true,
              allowAutonomousAcquire: true,
              dailyAcquireLimit: 12,
              emojiPolicy: 'restrained',
            },
            usage: {
              downloadBytes: 100,
              workBytes: 200,
              totalBytes: 300,
              limitBytes: 5 * 1024 * 1024 * 1024,
              limitGb: 5,
              ratio: 0.001,
              softWarning: false,
              hardExceeded: false,
              fileCount: 2,
              largestFiles: [],
            },
          },
        }
      }
      if (path === 'workspace/files') {
        return { data: { root: 'download', dir: '', entries: [] } }
      }
      if (path === 'workspace/remove') {
        return { data: { ok: true, relativePath: 'a.png', freedBytes: 100, usage: { totalBytes: 0 } } }
      }
      if (path === 'workspace/audit') {
        return { data: { entries: [] } }
      }
      if (path === 'workspace/read') {
        return { data: { ok: true, content: '# 标题', bytes: 9, truncated: false } }
      }
      if (path === 'stickers/native/list') {
        return { data: { stats: { logicalCount: 1, qqSynced: 1, qqPending: 0, wechatSynced: 0, wechatPending: 1 }, items: [] } }
      }
      if (path === 'stickers/native/sync') {
        return { data: { ok: true, results: [], stats: { totalLogical: 1, qq: { synced: 1, pendingSync: 0, deletedRemote: 0, failed: 0 }, wechat: { synced: 1, pendingSync: 0, deletedRemote: 0, failed: 0 }, bySource: {} } } }
      }
      if (path === 'stickers/native/upload' || path === 'stickers/native/acquire') {
        return { data: { ok: true, logicalId: 'ls-001122334455', deduped: false, cleanedTempFile: true, shortDesc: '白猫', platformResults: { qq: 'synced' } } }
      }
      if (path === 'stickers/native/remove') {
        return { data: { ok: true, removed: true } }
      }
      return { data: {} }
    },
  }

  const api = createStickersApi(transport)
  await api.storagePolicyGet()
  await api.storagePolicySave({ maxStorageGb: 10, emojiPolicy: 'strict' })
  await api.workspaceFiles({ root: 'work', dir: 'sub', limit: 50 })
  await api.workspaceRemove({ root: 'download', relativePath: 'a.png', reason: '清理' })
  await api.workspaceAudit(25)
  const read = await api.workspaceRead({ root: 'download', path: 'documents/note.md' })
  assert.equal(read.ok, true)
  assert.equal(read.content, '# 标题')
  assert.equal(read.bytes, 9)
  assert.equal(read.truncated, false)
  const listed = await api.nativeList({ platform: 'qq', limit: 100 })
  assert.equal(listed.stats.totalLogical, 1)
  assert.equal(listed.stats.qq.synced, 1)
  const synced = await api.nativeSync('all')
  assert.equal(synced.ok, true)
  await api.nativeUpload({ dataBase64: 'AAAA', fileName: 'cat.png', hintText: '白猫', purpose: 'sticker_import' })
  await api.nativeAcquire({ url: 'https://example.com/cat.png', purpose: 'share_asset', hintText: '猫' })
  await api.nativeRemove({ logicalId: 'ls-001122334455', removeRemote: true })

  assert.deepEqual(
    calls.map((c) => c.path),
    [
      'storage/policy/get',
      'storage/policy/save',
      'workspace/files',
      'workspace/remove',
      'workspace/audit',
      'workspace/read',
      'stickers/native/list',
      'stickers/native/sync',
      'stickers/native/upload',
      'stickers/native/acquire',
      'stickers/native/remove',
    ],
  )
  assert.deepEqual(calls[2].query, { root: 'work', dir: 'sub', limit: 50 })
  assert.deepEqual(calls[5].query, { root: 'download', path: 'documents/note.md' })
  assert.deepEqual(calls[6].query, { platform: 'qq', limit: 100 })
  assert.deepEqual(calls[10].payload, { logicalId: 'ls-001122334455', removeRemote: true })
})
