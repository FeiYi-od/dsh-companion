import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createCommitmentStore } from '../../src/host/dsh/commitment-store.ts'
import type { Plan, Task } from '../../src/host/dsh/commitment-types.ts'

const a = '角色甲/世界一'
const b = '角色甲/世界二'
const source = 'synthetic-event'
const route = 'synthetic-route'
const plan: Plan = {
  kind: 'video', title: '看 合成短片', target: 'clip-A', episode: 2, prerequisite: '有权限',
  dueAt: 100, reportAt: 200,
}

test('同来源永久幂等，活跃计划跨端去重，排期、目标、集数和身份分隔', () => {
  using db = new DatabaseSync(':memory:')
  const store = createCommitmentStore(db)
  let task = store.add(a, source, route, plan, 1)!
  assert.deepEqual(task, {
    ...plan, id: task.id, persona: a, source, route, deliveryKey: task.deliveryKey,
    revision: 1, status: 'pending', createdAt: 1, updatedAt: 1,
    attempts: 0, result: '', evidence: '', reason: '',
  })
  assert.match(task.deliveryKey, /^commitment:[0-9a-f-]{36}$/)
  assert.ok(!task.deliveryKey.includes(task.id))
  assert.equal(store.add(a, source, route, { ...plan, dueAt: 101 }, 2), undefined)
  for (const status of ['pending', 'running', 'waiting', 'deferred'] as const) {
    task = store.update(task, { status }, 3)!
    assert.equal(store.add(a, status, 'second-route', { ...plan, title: ' 看　 合成短片 ' }, 4), undefined)
  }
  assert.equal(store.list(a).length, 1)
  const other = store.add(b, source, route, plan, 5)!
  assert.notEqual(other.deliveryKey, task.deliveryKey)
  assert.equal(store.get(b, task.id), undefined)
  assert.equal(store.update({ ...task, persona: b }, { status: 'cancelled' }, 6), undefined)
  for (const change of [{ reportAt: 201 }, { dueAt: 101 }, { target: 'clip-B' }, { episode: 3 }]) {
    assert.ok(store.add(a, JSON.stringify(change), route, { ...plan, ...change }, 6))
  }
  assert.ok(store.update(task, { status: 'completed', sentAt: 201 }, 201))
  assert.equal(store.add(a, source, route, plan, 202), undefined)
  assert.equal(store.add(a, 'waiting', route, plan, 202), undefined)
  assert.ok(store.add(a, 'fresh', route, plan, 202))
  assert.deepEqual(store.list(b), [other])
})

test('两个连接竞争同一版本只成功一次，保护来源、投递标识与终态', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'commitment-cas-'))
  const file = join(dir.path, 'store.sqlite')
  using first = new DatabaseSync(file)
  using second = new DatabaseSync(file)
  const store = createCommitmentStore(first)
  const peer = createCommitmentStore(second)
  const task = store.add(a, source, route, plan, 1)!
  const stale = peer.get(a, task.id)!
  const updated = store.update(task, {
    persona: b, id: 'other', route: 'other', source: 'other', revision: 999, createdAt: 111, updatedAt: 222,
    status: 'running', attempts: 1, target: 'clip-B', dueAt: 300, reportAt: 400,
  }, 2)!
  assert.deepEqual(updated, {
    ...task, status: 'running', attempts: 1, revision: task.revision + 1, updatedAt: 2,
    target: 'clip-B', dueAt: 300, reportAt: 400,
  })
  assert.equal(peer.update(stale, { status: 'cancelled' }, 3), undefined)
  assert.deepEqual(peer.get(a, task.id), updated)
  assert.ok(peer.add(a, 'new', route, plan, 3))
  assert.equal(store.update(updated, plan, 4), undefined)
  assert.deepEqual(peer.get(a, task.id), updated)
  const completed = peer.update(updated, { status: 'completed', sentAt: 401 }, 401)!
  assert.equal(completed.sentAt, 401)
  assert.equal(store.update(completed, { reason: 'late' }, 402), undefined)
  assert.equal(store.update(completed, { status: 'pending' }, 402), undefined)
  const cancelled = store.update(store.due(a, 500)[0]!, { status: 'cancelled' }, 500)!
  assert.equal(peer.update(cancelled, { status: 'completed' }, 501), undefined)
  assert.deepEqual(store.get(a, cancelled.id), cancelled)
})

test('执行、待反馈分别按 dueAt 和 reportAt 调度，失败只显式重试，允许清空文本', () => {
  using db = new DatabaseSync(':memory:')
  const store = createCommitmentStore(db)
  const task = store.add(a, source, route, plan, 1)!
  assert.deepEqual(store.due(a, 99), [])
  assert.deepEqual(store.due(a, 100), [task])
  const reporting = store.update(task, { status: 'deferred', result: '已看完', evidence: '模拟记录' }, 100)!
  assert.deepEqual(store.due(a, 199), [])
  assert.deepEqual(store.due(a, 200), [reporting])
  const running = store.update(reporting, { status: 'running' }, 200)!
  assert.deepEqual(store.running(a), [running])
  assert.deepEqual(store.running(b), [])
  assert.deepEqual(store.due(a, 999), [])
  const failed = store.update(running, { status: 'failed', reason: '模拟失败' }, 201)!
  assert.deepEqual(store.due(a, 999), [])
  assert.equal(store.update(failed, { status: 'completed' }, 202), undefined)
  const retry = store.update(failed, {
    status: 'pending', result: '', evidence: '', reason: '', target: '', dueAt: 300, reportAt: 500,
  }, 202)!
  assert.equal(retry.deliveryKey, task.deliveryKey)
  assert.ok(!('target' in retry))
  assert.equal(retry.result + retry.evidence + retry.reason, '')
  assert.deepEqual(store.due(a, 299), [])
  assert.deepEqual(store.due(a, 300), [retry])
  assert.ok(store.update(retry, { status: 'waiting' }, 300))
  assert.deepEqual(store.due(a, 999), [])
  assert.deepEqual(store.running(a), [])
})

test('反馈失败后，面板可显式换键重试，保留结果与依据', () => {
  using db = new DatabaseSync(':memory:')
  const store = createCommitmentStore(db)
  const task = store.add(a, source, route, plan, 1)!
  const failed = store.update(task, { status: 'failed', result: '模拟结果', evidence: '模拟依据' }, 200)!
  const deliveryKey = `commitment:${failed.id}:${failed.revision}`
  const retry = store.update(failed, { status: 'pending', deliveryKey }, 201)!
  assert.deepEqual(store.due(a, 201), [{ ...failed, status: 'pending', revision: failed.revision + 1,
    deliveryKey, updatedAt: 201 }])
  assert.equal(store.update(retry, { status: 'running' }, 202)?.deliveryKey, deliveryKey)
})

test('面板可取消失败任务，旧回调和再次重试都不能改变取消终态', () => {
  using db = new DatabaseSync(':memory:')
  const store = createCommitmentStore(db)
  const task = store.add(a, source, route, plan, 1)!
  const failed = store.update(task, { status: 'failed', reason: '模拟失败' }, 2)!
  const cancelled = store.update(failed, { status: 'cancelled', reason: '主人已取消' }, 3)!
  assert.deepEqual(cancelled, {
    ...failed, revision: failed.revision + 1, updatedAt: 3, status: 'cancelled', reason: '主人已取消',
  })
  assert.equal(store.update(failed, { status: 'completed', sentAt: 4 }, 4), undefined)
  assert.equal(store.update(cancelled, { status: 'pending' }, 5), undefined)
  assert.deepEqual(store.get(a, task.id), cancelled)
  assert.deepEqual(store.due(a, 1000), [])
})

test('撤回先到、迟到和跨重启均不复活，按身份清理任务与墓碑', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'commitment-restart-'))
  const file = join(dir.path, 'store.sqlite')
  let removed: Task
  let kept: Task
  {
    using db = new DatabaseSync(file)
    const store = createCommitmentStore(db)
    removed = store.add(a, source, route, plan, 1)!
    const task = store.add(b, source, route, plan, 1)!
    kept = store.update(task, { status: 'running', result: '模拟反馈', evidence: '模拟依据' }, 2)!
    store.forget(a, source)
    store.forget(a, source)
    store.forget(a, 'early')
    store.forget(b, 'early')
    assert.equal(store.update(removed, { status: 'running' }, 3), undefined)
  }
  using db = new DatabaseSync(file)
  const store = createCommitmentStore(db)
  assert.deepEqual(store.running(b), [kept])
  assert.equal(store.get(b, kept.id)?.deliveryKey, kept.deliveryKey)
  assert.deepEqual(store.list(a), [])
  assert.equal(store.add(a, source, route, plan, 1e12), undefined)
  assert.equal(store.add(a, 'early', route, plan, 1e12), undefined)
  store.clear(a)
  const fresh = store.add(a, source, route, plan, 4)!
  assert.notEqual(removed.id, fresh.id)
  assert.equal(store.update(removed, { status: 'cancelled' }, 5), undefined)
  assert.deepEqual(store.list(b), [kept])
  assert.equal(store.add(b, 'early', route, { ...plan, title: '另一项' }, 5), undefined)
  store.clear()
  assert.deepEqual(store.list(a), [])
  assert.deepEqual(store.list(b), [])
  assert.ok(store.add(b, 'early', route, plan, 6))
})

test('面板优先活跃并限制 200 条，到期按实际时间取前 10 条，运行中可全部恢复', () => {
  using db = new DatabaseSync(':memory:')
  const store = createCommitmentStore(db)
  const create = (i: number) => store.add(a, String(i), route, {
    kind: 'reminder', title: `提醒 ${i}`, prerequisite: '', dueAt: 100 + i, reportAt: 200 + i,
  }, i)!
  const later = store.update(create(0), { result: '模拟结果', reportAt: 106 }, 0)!
  for (let i = 13; i > 0; i--) create(i)
  for (let i = 14; i <= 25; i++) assert.ok(store.update(create(i), { status: 'running' }, i))
  const waiting = store.update(create(26), { status: 'waiting' }, 26)!
  for (let i = 27; i <= 240; i++) assert.ok(store.update(create(i), { status: 'cancelled' }, i))
  const page = store.list(a)
  assert.equal(page.length, 200)
  assert.deepEqual(page[0], waiting)
  assert.deepEqual(page[26], later)
  assert.equal(page[27]?.status, 'cancelled')
  assert.equal(store.running(a).length, 12)
  assert.deepEqual(store.due(a, 1000).map(t => t.source), ['1', '2', '3', '4', '5', '0', '6', '7', '8', '9'])
})

test('调用方事务可以回滚写入与撤回，失败不遗留已消费来源', () => {
  using db = new DatabaseSync(':memory:')
  const store = createCommitmentStore(db)
  db.exec('BEGIN')
  store.add(a, source, route, plan, 1)
  store.forget(a, 'early')
  db.exec('ROLLBACK')
  assert.deepEqual(store.list(a), [])
  db.exec(`CREATE TEMP TRIGGER abort_insert BEFORE INSERT ON companion_commitment_tasks
    BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`)
  assert.throws(() => store.add(a, source, route, plan, 2), /synthetic failure/)
  db.exec('DROP TRIGGER abort_insert')
  assert.ok(store.add(a, source, route, plan, 3))
  assert.ok(store.add(a, 'early', route, { ...plan, episode: 4 }, 3))
})
