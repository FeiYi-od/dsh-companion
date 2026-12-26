import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createComputeBudget, type ComputeHostSample } from '../../src/host/dsh/compute-budget.ts'
import { createSharedGpuProbe, type GpuStatus } from '../../src/host/dsh/resource-monitor.ts'

const MiB = 1024 ** 2
const large: ComputeHostSample = { cpuCores: 12, totalBytes: 32768 * MiB, freeBytes: 24576 * MiB }
const none: GpuStatus = { available: false, reason: 'synthetic-error-detail' }
const device = (total: number, used: number, busy = 10) => ({
  name: 'synthetic-device-name', memoryTotalBytes: total * MiB,
  memoryUsedBytes: used * MiB, utilizationPercent: busy,
})
const gpu: GpuStatus = { available: true, devices: [device(16384, 1024)] }
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture(t: TestContext, overrides: Partial<ComputeHostSample> = {}) {
  const state = { at: 0, sample: { ...large, ...overrides }, status: none as GpuStatus, reads: 0, probes: 0, fail: false }
  const budget = createComputeBudget({
    now: () => state.at,
    sample: () => {
      state.reads++
      if (state.fail) throw Error('synthetic-host-error')
      return state.sample
    },
    probeGpu: async () => {
      state.probes++
      if (state.fail) throw Error('synthetic-gpu-error')
      return state.status
    },
  })
  t.after(budget.dispose)
  const advance = (ms = 1000) => {
    state.at += ms
    return budget.read()
  }
  const settled = async (ms = 0) => {
    advance(ms)
    await flush()
    return budget.read()
  }
  return { ...budget, state, advance, settled }
}

test('纯合成宿主样本按需缓存，Windows 无显存信息时保留 CPU 并发和单卡串行', async t => {
  const f = fixture(t)
  assert.equal(f.state.reads + f.state.probes, 0)
  const first = f.read()
  assert.deepEqual(first, {
    tier: 'performance', pressure: false, cpuCores: 12, cpuPercent: null,
    totalMiB: 32768, availableMiB: 24576, parallel: 4,
    gpuTotalMiB: null, gpuFreeMiB: null, gpuSlots: 1, cacheMiB: 12,
  })
  first.parallel = 999
  for (let i = 0; i < 500; i++) assert.equal(f.read().parallel, 4)
  await f.settled(999)
  assert.equal(f.state.reads, 1)
  assert.equal(f.state.probes, 1)
  f.advance(1)
  assert.equal(f.state.reads, 2)
  await f.settled(14_000)
  assert.equal(f.state.probes, 2)
  assert.doesNotMatch(JSON.stringify(f.read()), /synthetic/u)
})

test('Linux cgroup 上限与全组剩余内存共同约束预算，缺失、无限和零剩余分别处理', t => {
  const f = fixture(t, { constrainedBytes: 3072 * MiB, availableBytes: 1792 * MiB })
  const small = f.read()
  assert.equal(small.totalMiB, 3072)
  assert.equal(small.availableMiB, 1792)
  assert.equal(small.tier, 'compact')
  assert.equal(small.parallel, 1)
  assert.ok(small.cacheMiB <= 8)
  f.state.sample.availableBytes = 0
  const low = f.advance()
  assert.equal(low.pressure, true)
  assert.equal(low.cacheMiB, 0.5)
  assert.equal(low.availableMiB, 0)
  delete f.state.sample.availableBytes
  assert.equal(f.advance().pressure, true)
  for (const constrainedBytes of [0, Number.MAX_SAFE_INTEGER, Infinity]) {
    const full = fixture(t, { constrainedBytes, availableBytes: 50000 * MiB }).read()
    assert.equal(full.totalMiB, 32768)
    assert.equal(full.availableMiB, 24576)
  }
})

test('压力样本立刻释放缓存并收缩两种并发，反弹或重复读取不提前回升', async t => {
  const f = fixture(t)
  f.state.status = gpu
  assert.equal((await f.settled()).gpuSlots, 2)
  f.state.sample.freeBytes = 1000 * MiB
  const limited = f.advance()
  assert.equal(limited.pressure, true)
  assert.deepEqual([limited.cacheMiB, limited.parallel, limited.gpuSlots], [0.5, 1, 1])
  f.state.sample.freeBytes = large.freeBytes
  f.advance()
  f.advance()
  for (let i = 0; i < 30; i++) assert.equal(f.read().pressure, true)
  f.state.sample.freeBytes = 256 * MiB
  f.advance()
  f.state.sample.freeBytes = large.freeBytes
  f.advance()
  assert.equal(f.advance().pressure, true)
  const restored = f.advance()
  assert.equal(restored.pressure, false)
  assert.equal(restored.tier, 'performance')
  assert.equal(restored.gpuSlots, 2)
})

test('中配、双核及占用率计量，进程占满分配核数能触发降级；计数倒退和长时间空闲重置基线', t => {
  const f = fixture(t, { cpuCores: 4, cpuTimes: { total: 100, idle: 0 }, processMicros: 0 })
  assert.equal(f.read().tier, 'balanced')
  f.state.sample.cpuTimes = { total: 300, idle: 150 }
  const normal = f.advance()
  assert.equal(normal.cpuPercent, 25)
  assert.equal(normal.parallel, 2)
  f.state.sample.processMicros = 4_000_000
  f.state.sample.cpuTimes = { total: 500, idle: 340 }
  assert.equal(f.advance().cpuPercent, 100)
  assert.equal(f.read().pressure, true)
  f.state.sample.processMicros = 0
  f.state.sample.cpuTimes = { total: 0, idle: 0 }
  assert.equal(f.advance().cpuPercent, null)
  assert.equal(f.advance(60_000).cpuPercent, null)
  assert.equal(fixture(t, { cpuCores: 2 }).read().tier, 'compact')
})

test('按单卡可用显存计量，缺数、满载或无设备不并行，重新扩容需连续两次探针确认', async t => {
  const f = fixture(t)
  f.state.status = { available: true, devices: [device(16384, 12288), device(8192, 2048)] }
  const two = await f.settled()
  assert.equal(two.gpuTotalMiB, 8192)
  assert.equal(two.gpuFreeMiB, 6144)
  assert.equal(two.gpuSlots, 1)
  f.state.status = gpu
  assert.equal((await f.settled(15_000)).gpuSlots, 1)
  assert.equal((await f.settled(15_000)).gpuSlots, 2)
  f.state.status = { available: true, devices: [device(16384, 0, 95)] }
  assert.equal((await f.settled(15_000)).gpuSlots, 1)
  f.state.status = { available: true, devices: [{ name: 'test', memoryTotalBytes: 8192 * MiB }] }
  const partial = await f.settled(15_000)
  assert.equal(partial.gpuFreeMiB, null)
  assert.equal(partial.gpuSlots, 1)
  f.state.status = none
  assert.equal((await f.settled(15_000)).gpuTotalMiB, null)
  assert.doesNotMatch(JSON.stringify(f.read()), /synthetic/u)
})

test('采样报错、异常数字和失败探针都回退至有限串行预算', async t => {
  const f = fixture(t, { cpuCores: NaN, totalBytes: Infinity, freeBytes: -1 })
  f.state.status = { available: true, devices: [device(123, 234), device(NaN, 100)] }
  const invalid = await f.settled()
  assert.equal(invalid.gpuFreeMiB, null)
  assert.equal(invalid.cpuCores, 1)
  assert.equal(invalid.availableMiB, 0)
  f.state.fail = true
  const fallback = await f.settled(15_000)
  assert.equal(fallback.pressure, true)
  assert.equal(fallback.gpuTotalMiB, null)
  assert.equal(fallback.parallel, 1)
  assert.equal(fallback.gpuSlots, 1)
  assert.doesNotMatch(JSON.stringify(fallback), /synthetic/u)
})

test('单飞探测、超时和销毁不等待卡住的设备，迟到结果不覆盖缓存', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let at = 0
  const pending: { signal: AbortSignal; resolve: (s: GpuStatus) => void }[] = []
  const f = createComputeBudget({
    sample: () => large, now: () => at,
    probeGpu: signal => new Promise(resolve => pending.push({ signal, resolve })),
  })
  t.after(f.dispose)
  f.read()
  await flush()
  at = 15_000
  f.read()
  await flush()
  assert.equal(pending.length, 1)
  t.mock.timers.tick(2500)
  assert.ok(pending[0]!.signal.aborted)
  f.read()
  await flush()
  assert.equal(pending.length, 2)
  pending[0]!.resolve(gpu)
  await flush()
  const frozen = f.read()
  assert.equal(frozen.gpuFreeMiB, null)
  f.dispose()
  f.dispose()
  assert.ok(pending[1]!.signal.aborted)
  pending[1]!.resolve(gpu)
  at += 60_000
  await flush()
  assert.deepEqual(f.read(), frozen)
  assert.equal(pending.length, 2)
})

test('Linux v1/v2 配额收紧 CPU 并发，分数核仍可运行，缺失和无限配额回退主机估计', async t => {
  for (const [files, expected] of [
    [{ 'cpu.max': '50000 100000\n' }, 1],
    [{ 'cpu.max': '350000 100000' }, 3],
    [{ 'cpu.max': 'max 100000' }, 12],
    [{ 'cpu/cpu.cfs_quota_us': '200000', 'cpu/cpu.cfs_period_us': '100000' }, 2],
    [{ 'cpu,cpuacct/cpu.cfs_quota_us': '400000', 'cpu,cpuacct/cpu.cfs_period_us': '100000' }, 4],
    [{ 'cpu/cpu.cfs_quota_us': '-1', 'cpu/cpu.cfs_period_us': '100000' }, 12],
    [{ 'cpu.max': '50000 0' }, 12],
    [{}, 12],
  ] as const) {
    let reads = 0, at = 0
    const f = createComputeBudget({
      sample: () => large, probeGpu: async () => none, now: () => at,
      readCgroup: async path => {
        reads++
        const name = path.slice('/sys/fs/cgroup/'.length)
        const value = (files as Record<string, string>)[name]
        if (value === undefined) throw Error('controller unavailable')
        return value
      },
    })
    t.after(f.dispose)
    f.read()
    await flush()
    const budget = f.read()
    assert.equal(budget.cpuCores, expected)
    assert.ok(budget.parallel <= expected && budget.parallel >= 1)
    const calls = reads
    at = 59_999
    f.read()
    assert.equal(reads, calls)
    at++
    f.read()
    await flush()
    assert.equal(reads, 2 * calls)
  }
})

test('Linux 低于一核的时间额度计入进程负载，销毁中断尚未完成的读取', async () => {
  let at = 0
  let signal: AbortSignal | undefined
  const budget = createComputeBudget({
    now: () => at, sample: () => ({ ...large, processMicros: at * 500 }), probeGpu: async () => none,
    readCgroup: async (_, current) => {
      signal = current
      return at < 60_000 ? '50000 100000' : new Promise(() => {})
    },
  })
  budget.read()
  await flush()
  budget.read()
  at += 1000
  assert.equal(budget.read().cpuPercent, 100)
  at = 60_000
  budget.read()
  budget.dispose()
  assert.equal(signal?.aborted, true)
})

test('共享 GPU 探针合并并发请求与短期缓存，最后一个订阅者离开才中止探测', async () => {
  let at = 0
  const pending: { signal: AbortSignal; resolve: (s: GpuStatus) => void }[] = []
  const probe = createSharedGpuProbe(signal => new Promise(resolve => pending.push({ signal, resolve })), () => at)
  const panel = new AbortController(), scheduler = new AbortController()
  const a = probe(panel.signal), b = probe(scheduler.signal)
  assert.equal(pending.length, 0)
  await flush()
  assert.equal(pending.length, 1)
  panel.abort()
  assert.equal((await a).available, false)
  assert.equal(pending[0]!.signal.aborted, false)
  pending[0]!.resolve(gpu)
  assert.deepEqual(await b, gpu)
  at = 11_999
  assert.deepEqual(await probe(scheduler.signal), gpu)
  assert.equal(pending.length, 1)
  at++
  const late = probe(scheduler.signal)
  await flush()
  scheduler.abort()
  assert.ok(pending[1]!.signal.aborted)
  assert.equal((await late).available, false)
  pending[1]!.resolve(gpu)
  await flush()
  const retry = probe(new AbortController().signal)
  await flush()
  assert.equal(pending.length, 3)
  pending[2]!.resolve(none)
  assert.equal((await retry).available, false)
})

test('初次查询配额期间先串行，短暂读取失败保留已有上限，明确解除后分次回升', async t => {
  let at = 0
  const f = createComputeBudget({
    sample: () => large, now: () => at, probeGpu: async () => gpu,
    readCgroup: async () => {
      if (at === 60_000) throw Error('temporarily unavailable')
      return at ? 'max 100000' : '100000 100000'
    },
  })
  t.after(f.dispose)
  assert.equal(f.read().parallel, 1)
  await flush()
  assert.equal(f.read().cpuCores, 1)
  at = 60_000
  f.read()
  await flush()
  assert.equal(f.read().cpuCores, 1)
  at = 120_000
  f.read()
  await flush()
  assert.equal(f.read().cpuCores, 12)
  assert.equal(f.read().parallel, 1)
  at += 1000
  assert.equal(f.read().parallel, 1)
  at += 1000
  assert.equal(f.read().parallel, 4)
})
