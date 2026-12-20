import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { createCreativeRuns, type DatedCreativeWork } from '../../src/host/dsh/creative-runs.ts'
import { createDiaryStore } from '../../src/host/dsh/diary-store.ts'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'
import { archiveVisibleTo, createWorkArchive } from '../../src/host/dsh/work-archive.ts'

const identity = JSON.stringify({ personaId: 'c1', worldId: 'w1' })
const visible = archiveVisibleTo('c1', identity)
const date = '2026-12-20'
function make(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'work-archive-'))
  const db = new DatabaseSync(':memory:')
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const policy = createStoragePolicyStore(dataDir)
  let max: number | undefined
  const guard = createWorkspaceFsGuard({ db, getPolicy: () => {
    const p = policy.get()
    return { ...p, maxStorageGb: max ?? p.maxStorageGb }
  } })
  guard.ensureRoots()
  const runs = createCreativeRuns(db, {
    now: () => Date.parse(date),
    async write() { return { ok: true as const, body: '# 海边\n\n潮汐的声音。', model: 'test' } },
    onSaved: (id, work) => archive.saveWork(id, work),
  })
  const archive = createWorkArchive({ db, dataDir, guard, works: id => runs.archiveWorks(id) })
  return { db, dataDir, guard, policy, runs, archive, limit: (value?: number) => { max = value } }
}

test('五种创作保留可读正文、源码与修订，同题不同身份不混用', async t => {
  const { guard, archive, policy } = make(t)
  const sample: DatedCreativeWork = {
    artifactKind: 'fiction', title: '书稿/../*', workId: '001', projectTitle: '海边', projectId: 'book',
    chapter: 1, blockId: 'morning', body: '第一章\n潮汐🐳', createdAt: date, dateKey: date,
  }
  for (const artifactKind of ['fiction','essay','cultivation','script','game'] as const) {
    archive.saveWork(identity, { ...sample, artifactKind, filename: '../../a.exe' })
  }
  archive.saveWork(identity, { ...sample, body: '修订稿', revision: 2 })
  archive.saveWork('other', { ...sample, body: '另一个世界' })
  archive.saveProgram(identity, 'demo/index.js', 'let n=1')
  archive.saveProgram(identity, 'demo/index.js', 'let n=2')
  assert.equal(guard.find('海边').length, 7)
  assert.equal(guard.find('海边', 20, visible).length, 6)
  assert.equal(guard.find('自主创作', 20, visible).length, 7)
  const outsider = guard.find('小说').find(f => !visible(f.root, f.relativePath))!
  assert.equal((await guard.readText('work', outsider.relativePath, 100, 0, visible)).ok, false)
  assert.equal(guard.list('work', dirname(outsider.relativePath), 20, visible).ok, false)
  assert.equal(guard.overview().categories.find(c => c.id === 'creations')?.count, 8)
  for (const ext of ['.html', '.mjs', '.txt']) {
    const file = guard.find('原稿 ' + ext, 20, visible)[0]!
    assert.equal(readFileSync(join(policy.get().workDir, file.relativePath), 'utf8'), sample.body)
  }
  assert.equal(readFileSync(join(policy.get().workDir, guard.find('index.js')[0]!.relativePath), 'utf8'), 'let n=2')
})

test('实时保存和历史补录使用同一路径，配额恢复和换目录可补齐，外部修改不被静默覆盖', async t => {
  const { dataDir, guard, policy, runs, archive, limit } = make(t)
  const diary = createDiaryStore(dataDir, 'c1', (day, text) => archive.saveDiary('c1', day, text))
  const entry = { date, dayNumber: 1, weather: '晴', writtenAt: '21:00', generatedAt: date+'T21:00:00Z', body: '潮汐' }
  await diary.begin(date)
  await diary.write(entry, { exclusive: true })
  assert.equal(guard.find('日记').length, 1)
  const old = policy.get().workDir
  const file = join(old, guard.find('日记')[0]!.relativePath)
  assert.equal(readFileSync(file, 'utf8'), await diary.read(date))
  const input = {
    identity, dateKey: date, blockId: 'draft', nowMs: Date.parse(date),
    project: { projectId: 'test', title: '海边', format: '短篇', purpose: '练习', outline: [], sessionsPerWeek: 2, sessionMinutes: 30 },
  }
  limit(1e-9)
  assert.equal((await runs.run(input)).state, 'written')
  assert.equal(archive.status().pending, 1)
  assert.equal(guard.find('海边').length, 0)
  limit()
  assert.equal(archive.reconcile().pending, 0)
  const started = runs.start({ ...input, blockId: 'revision' }, { mode: 'continue' })
  assert.equal(started.state, 'running')
  assert.equal((await started.completion)?.status, 'succeeded')
  assert.equal(guard.find('海边').length, 2)
  const before = guard.listAudit().length
  assert.equal(archive.reconcile().pending, 0)
  assert.equal(guard.listAudit().length, before)
  writeFileSync(file, 'edited')
  assert.equal(archive.reconcile().pending, 1)
  assert.equal(readFileSync(file, 'utf8'), 'edited')
  assert.equal(policy.update({ workDir: join(dataDir, 'new-work') }).ok, true)
  assert.equal(archive.reconcile().pending, 0)
  assert.equal(guard.overview().files.length, 3)
  assert.equal(guard.find('修订').length, 1)
  assert.equal(guard.find('日记', 20, visible).length, 1)
  assert.equal(readFileSync(file, 'utf8'), 'edited')
  assert.equal(policy.update({ downloadDir: join(policy.get().workDir, 'diaries') }).ok, false)
  assert.equal(policy.update({ workDir: file }).ok, false)
  assert.equal(guard.overview().files.length, 3)
})

test('不跟随工作区内部符号链接写日记，不接收夹带索引或无关文件', t => {
  const { guard, dataDir, policy, archive } = make(t)
  const source = join(dataDir, 'diary', 'c1')
  mkdirSync(source, { recursive: true })
  for (const name of [date + '.txt', 'index.json', 'other.txt']) writeFileSync(join(source, name), 'sample')
  const work = policy.get().workDir
  const folder = join(work, 'other')
  mkdirSync(folder)
  symlinkSync(folder, join(work, 'diaries'), 'junction')
  assert.equal(archive.reconcile().pending, 1)
  assert.equal(guard.find('').length, 0)
  assert.equal(existsSync(join(folder, date + '.txt')), false)
})
