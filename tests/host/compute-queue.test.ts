import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import test, { type TestContext } from 'node:test'
import type { ComputeBudget, ComputeTask } from '../../src/contracts/compute.ts'
import { createComputeQueue } from '../../src/host/dsh/compute-queue.ts'

function fixture(t: TestContext, parallel = 1, gpuSlots = 1) {
  const budget: ComputeBudget = {
    tier: 'balanced', pressure: false, cpuCores: 8, cpuPercent: 20, totalMiB: 8192,
    availableMiB: 4096, gpuTotalMiB: null, gpuFreeMiB: null, parallel, gpuSlots, cacheMiB: 64,
  }
  const queue = createComputeQueue(() => budget)
  t.after(() => queue.dispose())
  const row = (task: ComputeTask) => queue.snapshot().rows.find(r => r.task === task)
  return { ...queue, budget, row }
}
function gate() {
  let open!: () => void
  const ready = new Promise<void>(resolve => { open = resolve })
  return { ready, open }
}
const aborted = { name: 'AbortError' }

test('CPU 与 GPU 同时限流，队首 GPU 忙时仍允许 CPU 任务，缩水不抢占存量', async t => {
  const q = fixture(t, 2)
  const a = gate(), b = gate(), c = gate()
  const start: string[] = []
  const gpu = q.run('video', async () => { start.push('video'); await a.ready }, { gpu: true })
  const waiting = q.run('image', async () => { start.push('image'); await b.ready }, { gpu: true })
  const cpu = q.run('writing', async () => { start.push('writing'); await c.ready })
  assert.deepEqual(start, ['video', 'writing'])
  assert.equal(q.snapshot().gpuRunning, 1)
  assert.equal(q.snapshot().running, 2)
  assert.equal(q.snapshot().waiting, 1)
  q.budget.parallel = 1
  a.open()
  await gpu
  assert.equal(q.row('image')?.waiting, 1)
  c.open()
  await cpu
  assert.deepEqual(start, ['video', 'writing', 'image'])
  b.open()
  await waiting
  assert.equal(q.snapshot().running, 0)
  assert.equal(q.snapshot().gpuRunning, 0)
})

test('并发预算上调后无需新来信即可唤醒待执行任务', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const q = fixture(t)
  const a = gate()
  const first = q.run('video', () => a.ready, { gpu: true })
  const second = q.run('vision', async () => 2, { gpu: true })
  assert.equal(q.snapshot().waiting, 1)
  q.budget.parallel = 2
  q.budget.gpuSlots = 2
  t.mock.timers.tick(500)
  assert.equal(q.snapshot().gpuRunning, 2)
  assert.equal(await second, 2)
  a.open()
  await first
})

test('聊天、语音与显式交互同级先进先出，连续插队有上限，后台不会饿死', async t => {
  const q = fixture(t)
  const block = gate()
  const busy = q.run('schedule', () => block.ready)
  const order: string[] = []
  const job = (task: ComputeTask, interactive?: boolean) =>
    q.run(task, async () => { order.push(task) }, { interactive, signal: undefined })
  const jobs = [job('review'), job('memory'), job('chat'), job('asr'), job('tts'),
    job('vision', true), job('chat'), job('tts'), job('chat', false)]
  block.open()
  await Promise.all([busy, ...jobs])
  assert.deepEqual(order, ['chat', 'asr', 'tts', 'vision', 'review', 'chat', 'tts', 'memory', 'chat'])
})

test('后台 GPU 等待期间穿插普通 CPU 工作不会重置其被插队次数', async t => {
  const q = fixture(t, 2)
  const block = gate()
  const first = q.run('vision', () => block.ready, { gpu: true })
  const order: number[] = []
  const background = q.run('video', async () => { order.push(0) }, { gpu: true })
  const priority = Array.from({ length: 6 }, (_, i) => q.run('asr', async () => {
    order.push(i + 1)
    await q.run('review', async () => {})
  }, { gpu: true }))
  block.open()
  await Promise.all([first, background, ...priority])
  assert.deepEqual(order, [1, 2, 3, 4, 0, 5, 6])
})

test('多次宿主聊天只预留一个并发位，允许语音，释放幂等且不占用 GPU', async t => {
  const q = fixture(t, 2)
  const one = q.interactive(), two = q.interactive()
  const block = gate()
  const gpu = q.run('image', () => block.ready, { gpu: true })
  const next = q.run('review', async () => '后台')
  assert.equal(q.snapshot().running, 3)
  assert.equal(q.row('chat')?.running, 2)
  assert.equal(q.snapshot().gpuRunning, 1)
  assert.equal(q.row('review')?.waiting, 1)
  assert.equal(await q.run('tts', async () => '语音'), '语音')
  one()
  one()
  assert.equal(q.row('chat')?.running, 1)
  assert.equal(q.row('review')?.waiting, 1)
  two()
  assert.equal(q.row('review')?.running, 1)
  assert.equal(await next, '后台')
  assert.equal(q.snapshot().gpuRunning, 1)
  block.open()
  await gpu
  assert.equal(q.snapshot().running, 0)
})

test('单并发下宿主聊天先让交互任务通过，后台到期或释放即运行', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2000 })
  const q = fixture(t)
  const leave = q.interactive()
  const old = q.run('review', async () => '旧任务')
  assert.equal(await q.run('asr', async () => '转写'), '转写')
  assert.equal(q.row('review')?.waiting, 1)
  t.mock.timers.tick(4999)
  assert.equal(q.row('review')?.waiting, 1)
  t.mock.timers.tick(1)
  assert.equal(await old, '旧任务')
  assert.equal(q.row('review')?.avgWaitMs, 5000)
  const recent = q.run('memory', async () => 1)
  assert.equal(q.snapshot().waiting, 1)
  leave()
  assert.equal(await recent, 1)
  assert.equal(q.snapshot().running, 0)
})

test('嵌套 GPU 借用单一槽位，并发子任务串行执行，异常后可继续进入', async t => {
  const q = fixture(t)
  const block = gate(), entered = gate()
  const start: number[] = []
  const result = q.run('chat', async () => q.run('vision', async () => {
    const p = q.run('image', async () => {
      start.push(1)
      entered.open()
      await block.ready
      throw new Error('synthetic')
    }, { gpu: true })
    const r = q.run('video', async () => { start.push(2); return 'ok' }, { gpu: true })
    await assert.rejects(p, /synthetic/u)
    return r
  }, { gpu: true }))
  await entered.ready
  assert.deepEqual(start, [1])
  assert.equal(q.snapshot().gpuRunning, 1)
  assert.equal(q.snapshot().running, 1)
  assert.equal(q.row('video')?.waiting, 1)
  block.open()
  assert.equal(await result, 'ok')
  assert.deepEqual(start, [1, 2])
  assert.equal(q.row('chat')?.completed, 1)
  assert.equal(q.row('image')?.failed, 1)
  assert.equal(q.snapshot().gpuRunning, 0)
})

test('CPU 嵌套 GPU 等待真实槽位，归还后外层仍能继续使用 CPU', async t => {
  const q = fixture(t, 2)
  const a = gate(), b = gate(), inside = gate()
  const first = q.run('image', () => a.ready, { gpu: true })
  const parent = q.run('chat', async () => {
    await q.run('vision', async () => '合成识图', { gpu: true })
    inside.open()
    await b.ready
  })
  assert.equal(q.row('vision')?.waiting, 1)
  assert.equal(q.snapshot().running, 2)
  a.open()
  await first
  await inside.ready
  assert.equal(q.snapshot().gpuRunning, 0)
  assert.equal(q.row('chat')?.running, 1)
  b.open()
  await parent
})

test('父任务提前返回不提前释放子任务资源，过期异步上下文不可绕过排队', async t => {
  const q = fixture(t)
  const a = gate(), b = gate(), later = gate(), sent = gate()
  let child!: Promise<void>, detached!: Promise<void>
  await q.run('chat', async () => {
    child = q.run('image', () => a.ready, { gpu: true })
    detached = later.ready.then(() => {
      const result = q.run('asr', async () => {})
      sent.open()
      return result
    })
  })
  assert.equal(q.snapshot().running, 1)
  assert.equal(q.snapshot().gpuRunning, 1)
  const next = q.run('writing', () => b.ready)
  assert.equal(q.row('writing')?.waiting, 1)
  a.open()
  await child
  assert.equal(q.row('writing')?.running, 1)
  later.open()
  await sent.ready
  assert.equal(q.row('asr')?.waiting, 1)
  b.open()
  await Promise.all([next, detached])
  assert.equal(q.snapshot().running, 0)
})

test('延迟调度保留提交者的异步上下文，不继承上一个释放槽位的会话', async t => {
  const session = new AsyncLocalStorage<string>()
  t.after(() => session.disable())
  const q = fixture(t)
  const block = gate()
  const first = session.run('甲', () => q.run('chat', () => block.ready))
  const second = session.run('乙', () => q.run('memory', async () => {
    const own = session.getStore()
    const nested = await q.run('vision', async () => session.getStore(), { gpu: true })
    return [own, nested, session.getStore()]
  }))
  const third = q.run('other', async () => session.getStore())
  block.open()
  await first
  assert.deepEqual(await second, ['乙', '乙', '乙'])
  assert.equal(await third, undefined)
  assert.doesNotMatch(JSON.stringify(q.snapshot()), /甲|乙/u)
})

test('取消待执行或运行中任务，丢弃迟到结果，工作真正结束后归还并发位', async t => {
  const q = fixture(t)
  const block = gate(), started = gate()
  const current = new AbortController(), waiting = new AbortController()
  let count = 0
  const running = q.run('image', () => block.ready, { gpu: true, signal: current.signal })
  const second = q.run('chat', async () => { count++ }, { signal: waiting.signal })
  waiting.abort('private-example')
  await assert.rejects(second, aborted)
  assert.equal(q.snapshot().waiting, 0)
  await assert.rejects(q.run('asr', async () => { count++ }, { signal: waiting.signal }), aborted)
  current.abort()
  await assert.rejects(running, aborted)
  assert.equal(q.snapshot().gpuRunning, 1)
  const third = q.run('video', async () => { started.open() }, { gpu: true })
  assert.equal(q.row('video')?.waiting, 1)
  block.open()
  await started.ready
  await third
  assert.equal(count, 0)
  assert.equal(getEventListeners(current.signal, 'abort').length, 0)
  assert.equal(getEventListeners(waiting.signal, 'abort').length, 0)
  assert.equal(q.snapshot().gpuRunning, 0)
  assert.doesNotMatch(JSON.stringify(q.snapshot()), /private-example/u)
})

test('父级撤销会取消排队中的嵌套调用，即使子任务同时传入独立信号', async t => {
  const q = fixture(t, 2)
  const block = gate()
  const outer = new AbortController(), inner = new AbortController()
  const owner = q.run('image', () => block.ready, { gpu: true })
  let started = false
  const chain = q.run('chat', async () => {
    await q.run('vision', async () => { started = true }, { gpu: true, signal: inner.signal })
  }, { signal: outer.signal })
  assert.equal(q.snapshot().waiting, 1)
  outer.abort()
  await assert.rejects(chain, aborted)
  assert.equal(q.snapshot().waiting, 0)
  assert.equal(inner.signal.aborted, false)
  block.open()
  await owner
  assert.equal(started, false)
})

test('关闭取消所有调用方，停止接受新任务，宿主句柄可迟到释放', async t => {
  const q = fixture(t)
  const a = gate()
  const leave = q.interactive()
  const active = q.run('chat', () => a.ready)
  const waiting = q.run('memory', async () => assert.fail())
  q.dispose()
  q.dispose()
  leave()
  q.interactive()()
  await assert.rejects(active, aborted)
  await assert.rejects(waiting, aborted)
  await assert.rejects(q.run('chat', async () => assert.fail()), aborted)
  assert.equal(q.snapshot().waiting, 0)
  a.open()
  await a.ready
  assert.equal(q.snapshot().running, 0)
})

test('成功、显式失败、抛错与耗时分开统计，只暴露固定任务名和聚合数字', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const q = fixture(t)
  const a = gate(), b = gate()
  const value = { ok: false, error: 'synthetic-private' }
  const first = q.run('other', async () => { await a.ready; return value })
  const second = q.run('other', async () => { await b.ready; return { ok: 0 } })
  t.mock.timers.tick(30)
  a.open()
  assert.equal(await first, value)
  t.mock.timers.tick(60)
  b.open()
  assert.deepEqual(await second, { ok: 0 })
  const failure = new Error('synthetic-error')
  await assert.rejects(q.run('other', () => { throw failure }), e => e === failure)
  assert.deepEqual(q.row('other'), {
    task: 'other', running: 0, waiting: 0, completed: 1, failed: 2, avgMs: 30, avgWaitMs: 10,
  })
  const snapshot = q.snapshot()
  snapshot.rows[0]!.completed = 999
  assert.equal(q.row('other')?.completed, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /synthetic/u)
})

test('等待上限为交互请求保留空间，过载快速拒绝，预算异常保守串行', async t => {
  const q = createComputeQueue(() => { throw new Error('synthetic-private') })
  t.after(() => q.dispose())
  const a = gate()
  const busy = q.run('video', () => a.ready, { gpu: true })
  const tasks = Array.from({ length: 120 }, () => q.run('memory', async () => {}))
  await assert.rejects(q.run('memory', async () => assert.fail()), { name: 'QueueFullError' })
  for (let n = 0; n < 8; n++) tasks.push(q.run('tts', async () => {}))
  await assert.rejects(q.run('chat', async () => assert.fail()), { name: 'QueueFullError' })
  assert.equal(q.snapshot().waiting, 128)
  assert.equal(q.snapshot().running, 1)
  a.open()
  await Promise.all([busy, ...tasks])
  assert.equal(q.snapshot().waiting, 0)
  assert.equal(q.snapshot().rows.find(r => r.task === 'memory')?.completed, 120)
})
