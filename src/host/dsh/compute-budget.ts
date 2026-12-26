import { availableParallelism, cpus, freemem, totalmem } from 'node:os'
import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import type { ComputeBudget } from '../../contracts/compute.ts'
import { probeLocalGpu, sumCpuTimes, type GpuStatus } from './resource-monitor.ts'

const MiB = 1024 ** 2
const HOST_MS = 1_000
const GPU_MS = 15_000
const GPU_TIMEOUT_MS = 2_500

// All host measurements are local counters. No device names, paths, process
// identifiers, or probe errors enter the public budget.
export type ComputeHostSample = {
  cpuCores: number
  totalBytes: number
  freeBytes: number
  constrainedBytes?: number
  availableBytes?: number
  cpuTimes?: { total: number; idle: number }
  processMicros?: number
}

type Options = {
  now?: () => number
  sample?: () => ComputeHostSample
  probeGpu?: (signal: AbortSignal) => Promise<GpuStatus>
  readCgroup?: (file: string, signal: AbortSignal) => Promise<string>
}

// An affinity mask can expose more cores than the CPU time quota permits.
// Use only fixed paths under the container's cgroup mount. A missing controller
// leaves Node's availableParallelism estimate in effect.
async function cpuQuota(read: NonNullable<Options['readCgroup']>, signal: AbortSignal) {
  const get = async (name: string) => {
    if (signal.aborted) return ''
    try { return (await read('/sys/fs/cgroup/' + name, signal)).trim() } catch { return '' }
  }
  const ratio = (quota = '', interval = '') => {
    if (quota === 'max' || quota === '-1') return Infinity
    if (!/^\d+$/u.test(quota) || !/^\d+$/u.test(interval)) return
    const q = Number(quota), p = Number(interval)
    if (Number.isSafeInteger(q) && Number.isSafeInteger(p) && q > 0 && p > 0) return q / p
    return
  }
  const unified = await get('cpu.max')
  if (unified) {
    const [quota, period] = unified.split(/\s+/u)
    return ratio(quota, period)
  }
  for (const controller of ['cpu', 'cpu,cpuacct', 'cpuacct,cpu']) {
    const quota = await get(controller + '/cpu.cfs_quota_us')
    if (quota) return ratio(quota, await get(controller + '/cpu.cfs_period_us'))
  }
  return
}

function sampleHost(): ComputeHostSample {
  const sample: ComputeHostSample = {
    cpuCores: availableParallelism(), totalBytes: totalmem(), freeBytes: freemem(),
  }
  // Node 24 delegates v1/v2 and nested cgroup discovery to libuv. In
  // particular, availableMemory accounts for usage by *other* group members.
  if (process.platform === 'linux') {
    try {
      sample.constrainedBytes = process.constrainedMemory()
      sample.availableBytes = process.availableMemory()
    } catch { /* An unavailable cgroup controller must not prevent scheduling. */ }
  }
  try { sample.cpuTimes = sumCpuTimes(cpus()) } catch { /* No machine counters. */ }
  try {
    const usage = process.cpuUsage()
    sample.processMicros = usage.user + usage.system
  } catch { /* No process counters. */ }
  return sample
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0
const size = (x: unknown) => finite(x) && x <= Number.MAX_SAFE_INTEGER ? Math.floor(x / MiB) : 0
const unknown: ComputeHostSample = { cpuCores: 1, totalBytes: 0, freeBytes: 0 }

function memory(s: ComputeHostSample) {
  const physical = size(s.totalBytes)
  // Zero and very large sentinel limits mean unrestricted, not zero RAM.
  const limited = finite(s.constrainedBytes) && s.constrainedBytes > 0 && s.constrainedBytes < s.totalBytes
  const totalMiB = limited ? size(s.constrainedBytes) : physical
  const available = finite(s.availableBytes) ? size(s.availableBytes) : limited ? 0 : totalMiB
  return { totalMiB, availableMiB: Math.min(totalMiB, size(s.freeBytes), available) }
}

function utilization(prev: ComputeHostSample | undefined, cur: ComputeHostSample, elapsed: number, cores: number) {
  if (!prev || elapsed <= 0 || elapsed > 10 * HOST_MS) return null
  let percent: number | null = null
  const a = prev.cpuTimes, b = cur.cpuTimes
  if (a && b) {
    const total = b.total - a.total, idle = b.idle - a.idle
    if (finite(total) && total > 0 && finite(idle) && idle <= total) percent = 100 * (total - idle) / total
  }
  // Host load alone hides a saturated process with a small CPU allocation.
  if (finite(cur.processMicros) && finite(prev.processMicros) && cur.processMicros >= prev.processMicros) {
    const used = (cur.processMicros - prev.processMicros) / (elapsed * 1000 * cores)
    percent = Math.max(percent ?? 0, 100 * used)
  }
  return percent === null ? null : Math.min(100, Math.round(percent * 10) / 10)
}

const levels = [
  { tier: 'compact', pressure: true, parallel: 1, cacheMiB: 0.5 },
  { tier: 'compact', pressure: false, parallel: 1, cacheMiB: 1 },
  { tier: 'balanced', pressure: false, parallel: 2, cacheMiB: 4 },
  { tier: 'performance', pressure: false, parallel: 4, cacheMiB: 12 },
] as const

function capacity(cores: number, load: number | null, total: number, free: number) {
  if (free < Math.min(2048, Math.max(768, total * 0.12)) || (load ?? 0) >= 95) return 0
  if (cores <= 2 || total < 4096 || free < 2048 || (load ?? 0) >= 85) return 1
  if (cores < 8 || total < 14 * 1024 || free < 6144 || (load ?? 0) >= 75) return 2
  return 3
}

// Restrict immediately. Promote only to a level supported throughout the
// recovery window. Re-reading the same cached sample never advances it.
function stabilizer(samples: number) {
  let current: number | undefined, minimum = Infinity, streak = 0
  return (value: number) => {
    if (current === undefined || value <= current) {
      current = value
      minimum = Infinity
      streak = 0
    } else {
      minimum = Math.min(minimum, value)
      if (++streak >= samples) {
        current = minimum
        minimum = Infinity
        streak = 0
      }
    }
    return current
  }
}

type GpuBudget = Pick<ComputeBudget, 'gpuTotalMiB' | 'gpuFreeMiB' | 'gpuSlots'>
const serial: GpuBudget = { gpuTotalMiB: null, gpuFreeMiB: null, gpuSlots: 1 }

function graphics(status: GpuStatus): GpuBudget {
  if (!status.available) return serial
  let best = serial
  for (const device of status.devices) {
    const { memoryTotalBytes: total, memoryUsedBytes: used, utilizationPercent: busy } = device
    if (!finite(total) || !size(total)) continue
    const free = finite(used) && used <= total ? size(total - used) : null
    // A model must fit on one device. Never combine memory from different cards.
    if (best.gpuTotalMiB !== null && (free ?? -1) <= (best.gpuFreeMiB ?? -1)) continue
    const idleEnough = busy === undefined || (finite(busy) && busy < 85)
    best = { gpuTotalMiB: size(total), gpuFreeMiB: free, gpuSlots: idleEnough && (free ?? 0) >= 8192 ? 2 : 1 }
  }
  return best
}

export function createComputeBudget(options: Options = {}): { read: () => ComputeBudget; dispose: () => void } {
  const now = options.now ?? (() => performance.now())
  const sample = options.sample ?? sampleHost
  const probe = options.probeGpu ?? probeLocalGpu
  const readCgroup: Options['readCgroup'] = options.readCgroup ?? (!options.sample && process.platform === 'linux'
    ? (file, signal) => readFile(file, { encoding: 'utf8', signal }) : undefined)
  const hostLevel = stabilizer(3)
  const gpuLevel = stabilizer(2)
  let lastHost = -Infinity, lastGpu = -Infinity
  let lastQuota = -Infinity, quota = Infinity
  let initialQuotaPending = !!readCgroup
  let quotaProbe: AbortController | undefined
  let previous: ComputeHostSample | undefined
  let gpu = serial
  let host: Omit<ComputeBudget, keyof GpuBudget> = {
    ...levels[0], cpuCores: 1, cpuPercent: null, totalMiB: 0, availableMiB: 0,
  }
  let active: AbortController | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  function refreshQuota(at: number) {
    if (!readCgroup || quotaProbe || (at >= lastQuota && at - lastQuota < 60_000)) return
    const controller = new AbortController()
    quotaProbe = controller
    lastQuota = at
    void cpuQuota(readCgroup, controller.signal).then(value => {
      if (disposed) return
      initialQuotaPending = false
      // A failed refresh is not evidence that a previous limit was lifted.
      if (value === undefined || value === quota) return
      quota = value
      lastHost = -Infinity
    }).finally(() => { quotaProbe = undefined })
  }

  function refreshHost(at: number) {
    let data: ComputeHostSample
    try { data = sample() ?? unknown } catch { data = unknown }
    const capacityCores = finite(data.cpuCores) ? Math.min(4096, Math.max(1, data.cpuCores), quota) : 1
    const cpuCores = Math.max(1, Math.floor(capacityCores))
    const cpuPercent = utilization(previous, data, at - lastHost, capacityCores)
    const { totalMiB, availableMiB } = memory(data)
    const level = hostLevel(capacity(cpuCores, cpuPercent, totalMiB, availableMiB))
    host = { ...levels[level]!, cpuCores, cpuPercent, totalMiB, availableMiB }
    previous = data === unknown ? undefined : { ...data, ...(data.cpuTimes ? { cpuTimes: { ...data.cpuTimes } } : {}) }
    lastHost = at
  }

  function refreshGpu(at: number) {
    if (active) return
    if (at < lastGpu || at - lastGpu > 2 * GPU_MS) gpu = serial
    lastGpu = at
    const controller = new AbortController()
    active = controller
    const finish = (next: GpuBudget) => {
      if (disposed || active !== controller) return
      clearTimeout(timeout)
      timeout = undefined
      active = undefined
      gpu = { ...next, gpuSlots: gpuLevel(next.gpuSlots) }
    }
    timeout = setTimeout(() => {
      finish(serial)
      controller.abort()
    }, GPU_TIMEOUT_MS)
    timeout.unref?.()
    try {
      void probe(controller.signal).then(graphics).then(finish, () => finish(serial))
    } catch { finish(serial) }
  }

  function read(): ComputeBudget {
    if (!disposed) {
      const at = now()
      refreshQuota(at)
      if (at < lastHost || at - lastHost >= HOST_MS) refreshHost(at)
      if (at < lastGpu || at - lastGpu >= GPU_MS) refreshGpu(at)
    }
    // Don't admit a burst on the first queue drain while checking a possible
    // fractional container quota. Even a stalled controller leaves one slot.
    if (initialQuotaPending) {
      return { ...host, ...gpu, ...levels[host.pressure ? 0 : 1], cpuCores: 1, gpuSlots: 1 }
    }
    return { ...host, ...gpu, gpuSlots: Math.min(host.parallel, gpu.gpuSlots) }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    clearTimeout(timeout)
    quotaProbe?.abort()
    active?.abort()
    active = undefined
  }

  return { read, dispose }
}
