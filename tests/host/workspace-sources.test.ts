import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createIsolatedWorkspace, iterateSandboxSources } from '../../src/host/dsh/workspace/isolated.ts'
import { createStubWorkspacePort } from '../../src/host/dsh/workspace/stub.ts'
import type { SandboxSaved } from '../../src/host/dsh/workspace/source.ts'

const alice = JSON.stringify({ personaId: 'a', worldId: 'one' })
const other = JSON.stringify({ personaId: 'a', worldId: 'two' })
const file = { projectSlug: 'demo', path: 'src/main.cjs' }
const relativePath = 'demo/src/main.cjs'
const run = { projectSlug: file.projectSlug, command: 'node', args: [file.path] }
const failed = { exitCode: 1, stderr: 'TypeError: console.lgo is not a function', stdout: '', durationMs: 1, truncated: false }
const passed = { exitCode: 0, stderr: '', stdout: 'runtime output', durationMs: 1, truncated: false }

function memoryDb(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  return db
}

for (const kind of ['stub', 'isolated'] as const) {
  function setup(t: TestContext, onSaved: SandboxSaved) {
    let identity = alice
    const options = { scope: () => identity, onSaved }
    const port = kind === 'stub' ? createStubWorkspacePort(options)
      : createIsolatedWorkspace(memoryDb(t), { ...options, request: async () => passed })
    return { port, change: (next: string) => { identity = next } }
  }

  test(kind + ' 首次写和重写各通知一次，读取和普通运行不重复归档', async t => {
    const events: Parameters<SandboxSaved>[] = []
    const { port } = setup(t, (...args) => events.push(args))
    for (const content of ['初稿', '新版\n']) {
      const saved = await port.writeFile({ ...file, content })
      assert.ok(saved.ok && !saved.value.executable)
      assert.deepEqual(await port.readFile(file), { ok: true, value: content })
    }
    assert.ok((await port.runCode(run)).ok)
    assert.deepEqual(events, [[alice, relativePath, '初稿'], [alice, relativePath, '新版\n']])
    assert.deepEqual([...port.archiveSources!()], [{ identity: alice, relativePath, content: '新版\n' }])
  })

  test(kind + ' 不同世界的同名文件隔离，切换后未开始及未读完的迭代器均失效', async t => {
    const events: Parameters<SandboxSaved>[] = []
    const { port, change } = setup(t, (...args) => events.push(args))
    await port.writeFile({ ...file, content: 'a' })
    await port.writeFile({ ...file, projectSlug: 'second', content: 'b' })
    const before = port.archiveSources!()
    const partial = port.archiveSources!()[Symbol.iterator]()
    assert.equal(partial.next().value.identity, alice)
    change(other)
    assert.equal((await port.readFile(file)).ok, false)
    assert.deepEqual(await port.listArtifacts(file), { ok: true, value: [] })
    await port.writeFile({ ...file, content: 'c' })
    assert.deepEqual([...before], [])
    assert.ok(partial.next().done)
    assert.deepEqual([...port.archiveSources!()], [{ identity: other, relativePath, content: 'c' }])
    assert.deepEqual(events.at(-1), [other, relativePath, 'c'])
    change(alice)
    assert.deepEqual(await port.readFile(file), { ok: true, value: 'a' })
  })

  test(kind + ' 未绑定身份、越界路径和超额写入均不通知', async t => {
    let calls = 0
    const { port, change } = setup(t, () => { calls++ })
    for (const override of [{ projectSlug: '../bad' }, { path: '../bad' }, { path: 'a//b' },
      { path: 'C:/bad' }, { path: 'a\\b' }, { content: '字'.repeat(22000) }]) {
      assert.equal((await port.writeFile({ ...file, content: 'x', ...override })).ok, false)
    }
    change('')
    assert.equal((await port.writeFile({ ...file, content: 'x' })).ok, false)
    assert.equal(calls, 0)
    change(alice)
    assert.deepEqual([...port.archiveSources!()], [])
  })

  test(kind + ' 归档回调抛错或异步拒绝不影响源码和工具结果', async t => {
    const { port } = setup(t, (_id, _path, content) => {
      if (content === 'sync') throw Error('host unavailable')
      return Promise.reject(Error('host unavailable'))
    })
    for (const content of ['sync', 'async']) {
      assert.ok((await port.writeFile({ ...file, content })).ok)
      assert.deepEqual(await port.readFile(file), { ok: true, value: content })
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual([...port.archiveSources!()], [{ identity: alice, relativePath, content: 'async' }])
  })
}

test('复验成功并替换后才通知修复版，回调可读到已保存的版本', async t => {
  const db = memoryDb(t)
  const events: Parameters<SandboxSaved>[] = []
  const snapshots: string[] = []
  const port = createIsolatedWorkspace(db, {
    scope: () => alice,
    onSaved: (...args) => {
      events.push(args)
      snapshots.push([...iterateSandboxSources(db, alice)][0]!.content)
    },
    request: async input => {
      assert.ok('files' in input)
      assert.equal(events.length, 1)
      return input.files[0]?.text === 'console.log(1)' ? passed : failed
    },
  })
  await port.writeFile({ ...file, content: 'console.lgo(1)' })
  const result = await port.runCode(run)
  assert.ok(result.ok && result.value.repaired)
  assert.deepEqual(events, [[alice, relativePath, 'console.lgo(1)'], [alice, relativePath, 'console.log(1)']])
  assert.deepEqual(snapshots, ['console.lgo(1)', 'console.log(1)'])
  assert.deepEqual([...iterateSandboxSources(db, alice)], [{ identity: alice, relativePath, content: 'console.log(1)' }])
})

test('复验失败、截断、换身份或并发改稿时不归档修复副本', async t => {
  for (const mode of ['failure', 'truncated', 'switch', 'rewrite']) {
    let calls = 0
    let identity = alice
    const events: string[] = []
    const port = createIsolatedWorkspace(memoryDb(t), {
      scope: () => identity,
      onSaved: (_id, _path, content) => events.push(content),
      request: async () => {
        if (++calls === 1) return failed
        if (mode === 'switch') identity = other
        if (mode === 'rewrite') await port.writeFile({ ...file, content: 'newer' })
        return mode === 'failure' ? failed : { ...passed, truncated: mode === 'truncated' }
      },
    })
    await port.writeFile({ ...file, content: 'console.lgo(1)' })
    const result = await port.runCode(run)
    assert.ok(result.ok && !result.value.repaired)
    assert.equal(calls, 2)
    assert.deepEqual(events, mode === 'rewrite' ? ['console.lgo(1)', 'newer'] : ['console.lgo(1)'])
  }
})

test('启动补档无需先初始化沙箱，按身份仅返回合法项目的当前源码', async t => {
  const db = memoryDb(t)
  assert.deepEqual([...iterateSandboxSources(db, alice)], [])
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='companion_sandbox_files'").get(), undefined)
  const port = createIsolatedWorkspace(db, { scope: () => alice })
  await port.writeFile({ ...file, content: 'old' })
  await port.writeFile({ ...file, content: 'new' })
  await port.writeFile({ ...file, projectSlug: 'second', content: '' })
  const insert = db.prepare('INSERT INTO companion_sandbox_files(scope,project,path,content,version,created) VALUES(?,?,?,?,?,?)')
  for (const [project, path] of [['..', 'bad'], ['demo', '/bad'], ['demo', 'a/../bad']] as const) {
    insert.run(alice, project, path, 'bad', 'v', 'time')
  }
  assert.deepEqual([...iterateSandboxSources(db, other)], [])
  assert.deepEqual([...iterateSandboxSources(db, alice)], [
    { identity: alice, relativePath, content: 'new' },
    { identity: alice, relativePath: 'second/src/main.cjs', content: '' },
  ])
})
