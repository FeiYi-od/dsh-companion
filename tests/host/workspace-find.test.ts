import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { WorkspaceFileEntry } from '../../src/contracts/workspace-storage.ts'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'

const novel = 'creations/小说/test.txt'
const diary = 'diaries/xxx/2026-01-02.txt'
const download = 'documents/inbox/test.txt'
const story = 'A中🚢BC中文🙂\nHello，海岸！🌊END'
const journal = '今天在岸边看见了一艘船。'

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-workspace-find-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const policy = createStoragePolicyStore(dir).get()
  const guard = createWorkspaceFsGuard({ getPolicy: () => policy })
  guard.ensureRoots()
  // 直接落盘，验证未登记到素材清单的文件也能被找到。
  for (const [root, path, text] of [
    [policy.workDir, novel, story],
    [policy.workDir, diary, journal],
    [policy.downloadDir, download, 'downloaded text'],
  ] as const) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, 'utf8')
  }
  return { guard, workDir: policy.workDir }
}

test('find 递归查找 work 和 download 的手工文件，保留根目录、相对路径和文件元数据', (t) => {
  const { guard } = workspace(t)
  const entries: readonly WorkspaceFileEntry[] = guard.find('.txt')
  assert.equal(entries.length, 3)
  const expected = new Map([
    ['work/' + novel, story],
    ['work/' + diary, journal],
    ['download/' + download, 'downloaded text'],
  ])
  for (const entry of entries) {
    const key = entry.root + '/' + entry.relativePath
    const text = expected.get(key)
    assert.ok(text, key)
    assert.equal(entry.kind, 'file')
    assert.equal(entry.bytes, Buffer.byteLength(text))
    assert.ok(Number.isFinite(Date.parse(entry.modifiedAt)))
    expected.delete(key)
  }
  assert.equal(expected.size, 0)
  assert.deepEqual(guard.find('小说').map(file => file.relativePath), [novel])
  assert.deepEqual(guard.find('日记').map(file => file.relativePath), [diary])
  assert.deepEqual(guard.find('diaries/').map(file => file.relativePath), [diary])
  const matches = guard.find('test.txt')
  assert.equal(matches.length, 2)
  const limited = guard.find('test.txt', 1)
  assert.equal(limited.length, 1)
  assert.ok(matches.some(file => file.relativePath === limited[0]?.relativePath))
})

test('readText 按 nextOffset 续读，跨页的中文和 emoji 能逐字还原', async (t) => {
  const { guard } = workspace(t)
  const total = Buffer.byteLength(story)
  const pages: string[] = []
  // 前两个 7 字节窗口分别切到 🚢 和 中 的 UTF-8 序列中间。
  const limit = 7
  let offset = 0
  while (offset < total) {
    const page = await guard.readText('work', novel, limit, offset)
    assert.equal(page.ok, true)
    const consumed = Buffer.byteLength(page.content)
    assert.ok(consumed > 0 && consumed <= limit)
    pages.push(page.content)
    const end = offset + consumed
    assert.equal(page.bytes, total)
    assert.equal(page.truncated, end < total)
    assert.equal(page.nextOffset, end < total ? end : undefined)
    if (page.nextOffset === undefined) break
    offset = page.nextOffset
  }
  assert.ok(pages.length > 2)
  assert.equal(pages.join(''), story)
})

test('readText 拒绝负数、小数、非有限值、越界和落在多字节字符内部的 offset', async (t) => {
  const { guard } = workspace(t)
  for (const offset of [-1, 0.5, NaN, Infinity, Buffer.byteLength(story) + 1, 2, 5]) {
    const result = await guard.readText('work', novel, 7, offset)
    assert.equal(result.ok, false, 'offsetBytes=' + String(offset))
  }
})

for (const [folder, path, original] of [['creations', novel, story], ['diaries', diary, journal]] as const) {
  test(`work/${folder} 保护文件和目录，禁止覆盖、新建、移入、移出和删除`, (t) => {
    const { guard, workDir } = workspace(t)
    const draft = 'notes/draft.txt'
    const target = folder + '/new.txt'
    assert.equal(guard.writeFile({ root: 'work', relativePath: draft, content: 'draft' }).ok, true)
    for (const relativePath of [path, target]) {
      assert.equal(guard.writeFile({ root: 'work', relativePath, content: 'changed' }).ok, false)
    }
    assert.equal(guard.rename('work', draft, target).ok, false)
    assert.equal(guard.rename('work', path, 'notes/moved.txt').ok, false)
    assert.equal(guard.rename('work', folder, 'moved').ok, false)
    assert.equal(guard.remove('work', path).ok, false)
    assert.equal(guard.remove('work', folder).ok, false)
    assert.equal(readFileSync(join(workDir, path), 'utf8'), original)
    assert.equal(existsSync(join(workDir, target)), false)
    assert.equal(guard.rename('work', draft, 'notes/edited.txt').ok, true)
    assert.equal(guard.remove('work', 'notes/edited.txt').ok, true)
  })
}
