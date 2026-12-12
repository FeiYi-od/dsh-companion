import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { WorkspaceStoragePolicy } from '../../src/contracts/workspace-storage.ts'
import {
  DEFAULT_MAX_STORAGE_GB,
  GB_BYTES,
  MAX_STORAGE_GB,
  MIN_STORAGE_GB,
  createStoragePolicyStore,
} from '../../src/host/dsh/storage-policy.ts'
import { classifyInboundSavedFile, saveQqAttachment } from '../../src/host/dsh/qq-attachment-storage.ts'
import { createNovelReader } from '../../src/host/dsh/novel-reader.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'
import { MIGRATION_007_SQL } from '../../src/infrastructure/migrations/007-native-stickers-and-assets.ts'

async function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ws-guard-'))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('createStoragePolicyStore 支持默认策略、合法自定义路径持久化与越界校验', () =>
  withTempDir((dir) => {
    const dataDir = join(dir, 'data')
    const store = createStoragePolicyStore(dataDir)
    const initial = store.get()

    assert.equal(initial.downloadDir, join(dataDir, 'downloads'))
    assert.equal(initial.workDir, join(dataDir, 'workspace'))
    assert.equal(initial.maxStorageGb, DEFAULT_MAX_STORAGE_GB)
    assert.equal(initial.softWarnRatio, 0.8)
    assert.equal(initial.deleteStickerImportAfterSync, true)
    assert.equal(initial.dualSyncStickers, true)
    assert.equal(initial.allowAutonomousAcquire, true)
    assert.equal(initial.dailyAcquireLimit, 12)
    assert.equal(initial.emojiPolicy, 'restrained')

    // 校验非法更新
    assert.equal(store.update({ downloadDir: '' }).ok, false)
    assert.equal(store.update({ downloadDir: 'relative/downloads' }).ok, false)
    assert.equal(store.update({ downloadDir: dataDir }).ok, false)
    assert.equal(store.update({ workDir: dataDir }).ok, false)
    assert.equal(store.update({ maxStorageGb: MIN_STORAGE_GB - 0.01 }).ok, false)
    assert.equal(store.update({ maxStorageGb: MAX_STORAGE_GB + 1 }).ok, false)
    assert.equal(store.update({ softWarnRatio: 0.49 }).ok, false)
    assert.equal(store.update({ softWarnRatio: 0.99 }).ok, false)
    assert.equal(store.update({ dailyAcquireLimit: -1 }).ok, false)
    assert.equal(store.update({ dailyAcquireLimit: 101 }).ok, false)

    const customDownload = join(dir, 'custom-downloads')
    const customWork = join(dir, 'custom-workspace')
    assert.equal(store.update({ downloadDir: customDownload, workDir: customDownload }).ok, false)

    const updated = store.update({
      downloadDir: customDownload,
      workDir: customWork,
      maxStorageGb: 12.5,
      softWarnRatio: 0.85,
      dailyAcquireLimit: 20,
      emojiPolicy: 'strict',
    })
    assert.equal(updated.ok, true)

    // 重建 store 读取持久化文件
    const reloaded = createStoragePolicyStore(dataDir).get()
    assert.equal(reloaded.downloadDir, customDownload)
    assert.equal(reloaded.workDir, customWork)
    assert.equal(reloaded.maxStorageGb, 12.5)
    assert.equal(reloaded.softWarnRatio, 0.85)
    assert.equal(reloaded.dailyAcquireLimit, 20)
    assert.equal(reloaded.emojiPolicy, 'strict')
  }),
)

test('resolveSafePath 与 remove 拦截路径穿越、绝对路径、符号链接逃逸与删根目录', () =>
  withTempDir(async (dir) => {
    const dataDir = join(dir, 'data')
    const outsideDir = join(dir, 'outside')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret-data', 'utf8')

    const store = createStoragePolicyStore(dataDir)
    const guard = createWorkspaceFsGuard({ getPolicy: () => store.get() })
    guard.ensureRoots()

    // 路径穿越与绝对路径拦截
    assert.equal(guard.resolveSafePath('download', '../outside/secret.txt').ok, false)
    assert.equal((await guard.readText('download', '../outside/secret.txt')).ok, false)
    assert.equal(guard.resolveSafePath('work', 'sub/../../outside/secret.txt').ok, false)
    assert.equal(guard.resolveSafePath('download', outsideDir).ok, false)
    assert.equal(guard.resolveSafePath('download', '/etc/passwd').ok, false)
    assert.equal(guard.resolveSafePath('download', 'C:\\Windows\\win.ini').ok, false)

    // 符号链接 / 目录联接逃逸拦截
    const policy = store.get()
    const linkPath = join(policy.downloadDir, 'escape-link')
    let symlinkCreated = false
    try {
      symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      const escaped = guard.resolveSafePath('download', 'escape-link/secret.txt')
      assert.equal(escaped.ok, false)
      assert.equal((await guard.readText('download', 'escape-link/secret.txt')).ok, false)
      assert.equal((await guard.openFile('download', 'escape-link/secret.txt')).ok, false)
      assert.equal(guard.overview().files.some((file) => file.relativePath.startsWith('escape-link/')), false)
      const writeEscape = guard.writeFile({
        root: 'download',
        relativePath: 'escape-link/pwn.txt',
        content: 'nope',
      })
      assert.equal(writeEscape.ok, false)
    }

    // 严禁删除根目录自身
    assert.equal(guard.remove('download', '').ok, false)
    assert.equal(guard.remove('work', '.').ok, false)
    assert.equal(guard.remove('download', './').ok, false)
  }),
)

test('GB 配额 80% 软预警、100% 硬拦写与 Agent 自主删文件腾空间后恢复写入', async () => {
  await withTempDir(async (dir) => {
    const db = new DatabaseSync(':memory:')
    db.exec(MIGRATION_007_SQL)

    const downloadDir = join(dir, 'dl')
    const workDir = join(dir, 'wk')
    let nowMs = 1_700_000_000_000
    const policy: WorkspaceStoragePolicy = {
      downloadDir,
      workDir,
      maxStorageGb: 1000 / GB_BYTES, // 精确设置为 1000 字节配额用于快速单测
      softWarnRatio: 0.8,
      deleteStickerImportAfterSync: true,
      dualSyncStickers: true,
      allowAutonomousAcquire: true,
      dailyAcquireLimit: 12,
      emojiPolicy: 'restrained',
    }
    const guard = createWorkspaceFsGuard({
      getPolicy: () => policy,
      db,
      now: () => (nowMs += 100),
    })
    guard.ensureRoots()

    // 写入 850 字节 -> 触发 80% 软预警但未超硬上限
    const w1 = guard.writeFile({
      root: 'download',
      relativePath: 'archive/big.bin',
      content: Buffer.alloc(850, 0x61),
      purpose: 'share_asset',
      note: '待分享的大图包',
    })
    assert.equal(w1.ok, true)
    const u1 = guard.usage()
    assert.equal(u1.totalBytes, 850)
    assert.equal(u1.softWarning, true)
    assert.equal(u1.hardExceeded, false)
    assert.equal(u1.largestFiles[0]?.relativePath, 'archive/big.bin')
    assert.equal(u1.largestFiles[0]?.purpose, 'share_asset')
    assert.equal(u1.largestFiles[0]?.note, '待分享的大图包')

    // 尝试再写入 200 字节 -> 超出 1000 字节硬上限，返回明确中文拒绝理由
    const qDeny = guard.assertQuota(200)
    assert.equal(qDeny.ok, false)
    assert.match(qDeny.reason, /删除.*释放空间/)

    const wDeny = guard.writeFile({
      root: 'work',
      relativePath: 'notes/new.txt',
      content: Buffer.alloc(200, 0x62),
      purpose: 'workspace_temp',
    })
    assert.equal(wDeny.ok, false)
    assert.match(wDeny.reason, /配额/)

    // Agent 自主删除旧文件释放空间
    const rmRes = guard.remove('download', 'archive/big.bin', '配额紧张清理旧文件')
    assert.equal(rmRes.ok, true)
    if (rmRes.ok) {
      assert.equal(rmRes.freedBytes, 850)
      assert.equal(rmRes.usage.totalBytes, 0)
      assert.equal(rmRes.usage.softWarning, false)
    }

    // 释放空间后写入恢复成功
    const wRecover = guard.writeFile({
      root: 'work',
      relativePath: 'notes/new.txt',
      content: 'hello workspace',
      purpose: 'workspace_temp',
      note: '整理笔记',
    })
    assert.equal(wRecover.ok, true)
    const readRes = await guard.readText('work', 'notes/new.txt', 5)
    assert.equal(readRes.ok, true)
    if (readRes.ok) {
      assert.equal(readRes.content, 'hello')
      assert.equal(readRes.truncated, true)
    }

    // rename 同步清单路径与 list 查询
    const ren = guard.rename('work', 'notes/new.txt', 'notes/renamed.txt')
    assert.equal(ren.ok, true)
    const listed = guard.list('work', 'notes')
    assert.equal(listed.ok, true)
    if (listed.ok) {
      assert.equal(listed.entries.length, 1)
      assert.equal(listed.entries[0]?.relativePath, 'notes/renamed.txt')
    }
    assert.equal(readFileSync(join(workDir, 'notes', 'renamed.txt'), 'utf8'), 'hello workspace')

    // 允许删除非空子目录
    const rmDir = guard.remove('work', 'notes', '清理工作目录')
    assert.equal(rmDir.ok, true)
    assert.equal(guard.usage().totalBytes, 0)
  })
})

test('sticker_import 入库清理、share_asset 留存清单与 workspace_audit_log 审计台账', () =>
  withTempDir((dir) => {
    const db = new DatabaseSync(':memory:')
    db.exec(MIGRATION_007_SQL)

    const store = createStoragePolicyStore(join(dir, 'data'))
    let nowMs = 1_700_001_000_000
    const guard = createWorkspaceFsGuard({
      getPolicy: () => store.get(),
      db,
      now: () => (nowMs += 50),
    })
    guard.ensureRoots()

    const stickerWrite = guard.writeFile({
      root: 'download',
      relativePath: 'stickers/cat-wave.png',
      content: Buffer.from('fake-png-bytes'),
      purpose: 'sticker_import',
      sourceUrl: 'https://example.test/cat.png',
      note: '临时表情入库素材',
    })
    assert.equal(stickerWrite.ok, true)

    const shareWrite = guard.writeFile({
      root: 'download',
      relativePath: 'shares/wallpaper.jpg',
      content: Buffer.from('fake-jpg-bytes'),
      purpose: 'share_asset',
      note: '给好友发的高清壁纸',
    })
    assert.equal(shareWrite.ok, true)

    // 模拟表情包入库同步完成后标记 cleaned 并物理删除临时图
    const cleaned = guard.markAssetCleaned({
      root: 'download',
      relativePath: 'stickers/cat-wave.png',
      logicalStickerId: 'ls-aabbccddeeff',
    })
    assert.equal(cleaned.updated, 1)
    const removeTemp = guard.remove('download', 'stickers/cat-wave.png', '入库即删')
    assert.equal(removeTemp.ok, true)
    // 再次标 cleaned 以保留 cleaned 终态（模拟先删文件后标 cleaned 的顺序）
    guard.markAssetCleaned({
      root: 'download',
      relativePath: 'stickers/cat-wave.png',
      logicalStickerId: 'ls-aabbccddeeff',
    })

    const cleanedStickers = guard.listAssets({ purpose: 'sticker_import', status: 'cleaned' })
    assert.equal(cleanedStickers.length, 1)
    assert.equal(cleanedStickers[0]?.logicalStickerId, 'ls-aabbccddeeff')

    const activeShares = guard.listAssets({ purpose: 'share_asset', status: 'active' })
    assert.equal(activeShares.length, 1)
    assert.equal(activeShares[0]?.relativePath, 'shares/wallpaper.jpg')

    const audits = guard.listAudit(20)
    assert.ok(audits.some((a) => a.action === 'write' && a.outcome === 'ok' && a.target === 'stickers/cat-wave.png'))
    assert.ok(audits.some((a) => a.action === 'delete' && a.outcome === 'ok' && typeof a.bytesDelta === 'number' && a.bytesDelta < 0))
  }),
)

test('QQ storage uses the configured directory, preserves collisions and keeps long documents off the shelf', () =>
  withTempDir((dir) => {
    const store = createStoragePolicyStore(join(dir, 'data'))
    const downloadDir = join(dir, 'custom-downloads')
    assert.ok(store.update({ downloadDir }).ok)
    const guard = createWorkspaceFsGuard({ getPolicy: () => store.get() })
    const db = new DatabaseSync(':memory:')
    const shelf = createNovelReader({ db, storageGuard: guard })
    try {
      const save = (name: string | undefined, bytes: Uint8Array) =>
        saveQqAttachment(guard, name, bytes, classifyInboundSavedFile(name, bytes))
      const short = Buffer.alloc(1024, 'a')
      const first = save('../folder\\../报告\u0001.txt', short)
      assert.ok(first.ok)
      assert.equal(first.relativePath, 'documents/报告.txt')
      assert.deepEqual(readFileSync(join(downloadDir, first.relativePath)), short)
      assert.deepEqual(save('报告.txt', short), first)
      const different = Buffer.alloc(1024, 'b')
      const collision = save('报告.txt', different)
      assert.ok(collision.ok)
      assert.match(collision.relativePath, /^documents\/报告-[0-9a-f]{8}\.txt$/u)
      assert.deepEqual(save('报告.txt', different), collision)
      assert.deepEqual(readFileSync(first.fullPath), short)
      assert.deepEqual(readFileSync(collision.fullPath), different)
      assert.equal(guard.listAssets({ purpose: 'share_asset' }).length, 2)

      const long = Buffer.alloc(100 * 1024, 'a')
      const savedDocument = save('long-notes.txt', long)
      assert.ok(savedDocument.ok)
      assert.equal(savedDocument.relativePath, 'documents/long-notes.txt')
      const savedNovel = save('《故事》.TXT', long)
      assert.ok(savedNovel.ok)
      assert.equal(savedNovel.relativePath, 'novels/《故事》.TXT')
      assert.deepEqual(save('《故事》.TXT', long), savedNovel)
      assert.deepEqual(shelf.scanLocalNovels('test-owner').map(({ localPath }) => localPath), [savedNovel.fullPath])

      const nameless = save(undefined, short)
      assert.ok(nameless.ok)
      assert.equal(nameless.relativePath, 'files/attachment.bin')
      const overQuota = createWorkspaceFsGuard({ getPolicy: () => ({ ...store.get(), maxStorageGb: 1 / GB_BYTES }) })
      const denied = saveQqAttachment(overQuota, 'another.txt', short, 'documents')
      assert.ok(!denied.ok)
      assert.match(denied.reason, /配额/u)
    } finally {
      shelf.dispose()
      db.close()
    }
  }),
)

test('workspace overview caps catalog scans without capping quota totals or starving the other root', () =>
  withTempDir((dir) => {
    const store = createStoragePolicyStore(join(dir, 'data'))
    const guard = createWorkspaceFsGuard({ getPolicy: () => store.get() })
    guard.ensureRoots()
    const policy = store.get()
    for (let index = 0; index < 1001; index += 1) {
      writeFileSync(join(policy.downloadDir, 'note-' + index + '.txt'), 'a')
    }
    writeFileSync(join(policy.workDir, 'one.txt'), 'bc')

    const overview = guard.overview({ root: 'work' })
    assert.equal(overview.scanTruncated, true)
    assert.equal(overview.usage.fileCount, 1002)
    assert.equal(overview.usage.totalBytes, 1003)
    assert.deepEqual(overview.categories[0], { id: 'documents', label: '文档', count: 1001, bytes: 1002 })
    assert.deepEqual(overview.files.map(({ relativePath }) => relativePath), ['one.txt'])
    assert.equal(guard.overview().files.length, 200)
    assert.equal(guard.overview({ limit: 1000 }).files.length, 500)
  }),
)
