import { execFile } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

interface GpuDevice {
  readonly name: string
  readonly vendor?: string
  readonly utilizationPercent?: number | undefined
  readonly memoryUsedBytes?: number | undefined
  readonly memoryTotalBytes?: number | undefined
  readonly temperatureC?: number | undefined
  readonly currentFrequencyMhz?: number | undefined
  readonly maxFrequencyMhz?: number | undefined
}

export type GpuStatus =
  | { readonly available: true; readonly devices: readonly GpuDevice[] }
  | { readonly available: false; readonly reason: string }

function metric(input: string | undefined, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (input === undefined || !/^\d+(?:\.\d+)?$/u.test(input.trim())) return undefined
  const value = Number(input)
  return value <= max ? value : undefined
}

function bytes(mib: number | undefined): number | undefined {
  return mib === undefined ? undefined : mib * 1024 ** 2
}

const hasGpuMetric = (device: GpuDevice): boolean =>
  Object.entries(device).some(([key, value]) => key !== 'name' && typeof value === 'number')

async function probeGpu(signal: AbortSignal): Promise<GpuStatus> {
  const nvidia = await new Promise<string>((resolve) => {
    execFile('nvidia-smi', [
      '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
      '--format=csv,noheader,nounits',
    ], { signal, timeout: 1_500, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 64 * 1024 },
    (error, stdout) => resolve(error ? '' : stdout))
  }).catch(() => '')
  const devices = nvidia.split(/\r?\n/u).flatMap((line): GpuDevice[] => {
    const columns = line.split(',').map((part) => part.trim())
    if (columns.length !== 5 || !columns[0]) return []
    return [{
      name: columns[0], vendor: 'NVIDIA', utilizationPercent: metric(columns[1], 100),
      memoryUsedBytes: bytes(metric(columns[2])), memoryTotalBytes: bytes(metric(columns[3])),
      temperatureC: metric(columns[4]),
    }]
  }).filter(hasGpuMetric)
  if (devices.length > 0) return { available: true, devices }

  if (process.platform === 'linux' && !signal.aborted) {
    const drm = '/sys/class/drm'
    const cards = (await readdir(drm).catch(() => [])).filter((name) => /^card\d+$/u.test(name))
    const detected = await Promise.all(cards.map(async (card): Promise<GpuDevice | undefined> => {
      const read = (file: string) => readFile(join(drm, card, file), { encoding: 'utf8', signal })
        .then((value) => value.trim(), () => undefined)
      const [vendor, busy, current, max, used, total] = await Promise.all([
        read('device/vendor'), read('device/gpu_busy_percent'),
        read('device/gt_cur_freq_mhz').then((value) => value ?? read('gt_cur_freq_mhz')),
        read('device/gt_max_freq_mhz').then((value) => value ?? read('gt_max_freq_mhz')),
        read('device/mem_info_vram_used'), read('device/mem_info_vram_total'),
      ])
      if (!vendor) return undefined
      const vendorName = vendor === '0x8086' ? 'Intel' : vendor === '0x1002' ? 'AMD'
        : vendor === '0x10de' ? 'NVIDIA' : vendor
      return {
        name: `${vendorName} ${card}`, vendor: vendorName,
        utilizationPercent: metric(busy, 100), currentFrequencyMhz: metric(current),
        maxFrequencyMhz: metric(max), memoryUsedBytes: metric(used), memoryTotalBytes: metric(total),
      }
    }))
    const available = detected.filter((device): device is GpuDevice => device !== undefined && hasGpuMetric(device))
    if (available.length > 0) return { available: true, devices: available }
  }
  return {
    available: false,
    reason: process.platform === 'linux' ? 'No usable metrics from nvidia-smi or Linux DRM' : 'nvidia-smi reported no usable GPU metrics',
  }
}

// The panel and scheduler observe the same local devices. Keep a single short
// snapshot and cancel an in-flight OS probe only when the last reader leaves.
type LocalProbe = { controller: AbortController; readers: number; result: Promise<GpuStatus> }
export function createSharedGpuProbe(
  detect: (signal: AbortSignal) => Promise<GpuStatus>, now: () => number = () => performance.now(),
) {
  let active: LocalProbe | undefined
  let cache: { until: number; status: GpuStatus } | undefined
  const cancelled: GpuStatus = { available: false, reason: 'GPU probe cancelled' }
  return function read(signal: AbortSignal): Promise<GpuStatus> {
    if (signal.aborted) return Promise.resolve(cancelled)
    if (cache && now() < cache.until) return Promise.resolve(cache.status)
    if (!active) {
      const controller = new AbortController()
      // Keep process creation off the synchronous budget read path.
      const result = Promise.resolve().then(() => controller.signal.aborted ? cancelled : detect(controller.signal))
        .then(status => {
          if (!controller.signal.aborted) cache = { until: now() + 12_000, status }
          return status
        }).finally(() => {
          if (active?.controller === controller) active = undefined
        })
      active = { controller, result, readers: 0 }
    }
    const probe = active
    probe.readers++
    return new Promise<GpuStatus>(resolve => {
      const cancel = () => {
        if (--probe.readers === 0 && active === probe) {
          active = undefined
          probe.controller.abort()
        }
        resolve(cancelled)
      }
      signal.addEventListener('abort', cancel, { once: true })
      void probe.result.then(resolve, () => resolve({ available: false, reason: 'GPU probe failed' }))
        .finally(() => signal.removeEventListener('abort', cancel))
    })
  }
}

export const probeLocalGpu = createSharedGpuProbe(probeGpu)

export const sumCpuTimes = (cpus: readonly os.CpuInfo[]) => cpus.reduce((sum, { times }) => ({
  total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
  idle: sum.idle + times.idle,
}), { total: 0, idle: 0 })

export function createResourceMonitor(options: {
  readonly dbPath: string
  readonly intervalMs?: number
  readonly probeGpu?: (signal: AbortSignal) => Promise<GpuStatus>
}) {
  const unavailable = (reason: string): GpuStatus => ({ available: false, reason })
  let gpu = unavailable('GPU probe pending')
  let gpuExpires = 0
  let gpuProbe: Promise<void> | undefined
  let gpuController: AbortController | undefined
  let gpuTimer: NodeJS.Timeout | undefined
  let lagTimer: NodeJS.Timeout | undefined
  let finishLag: (() => void) | undefined
  let disposed = false
  let previousAt = performance.now()
  let previousCpu = process.cpuUsage()
  let previousSystem = sumCpuTimes(os.cpus())

  function refreshGpu(): Promise<void> {
    if (disposed || performance.now() < gpuExpires) return Promise.resolve()
    if (gpuProbe !== undefined) return gpuProbe
    const controller = new AbortController()
    gpuController = controller
    const timeout = new Promise<GpuStatus>((resolve) => {
      const finish = () => resolve(unavailable(disposed ? 'Resource monitor disposed' : 'GPU probe timed out'))
      controller.signal.addEventListener('abort', finish, { once: true })
      gpuTimer = setTimeout(() => controller.abort(), 2_000)
      gpuTimer.unref()
    })
    gpuProbe = Promise.race([timeout, Promise.resolve().then(() => (options.probeGpu ?? probeLocalGpu)(controller.signal))])
      .then((result) => { if (!disposed) gpu = result }, () => { if (!disposed) gpu = unavailable('GPU probe failed') })
      .finally(() => {
        clearTimeout(gpuTimer)
        gpuTimer = undefined
        gpuController = undefined
        gpuExpires = performance.now() + 15_000
        gpuProbe = undefined
      })
    return gpuProbe
  }

  function measureLag(): Promise<number> {
    const started = performance.now()
    return new Promise((resolve) => {
      finishLag = () => {
        clearTimeout(lagTimer)
        lagTimer = undefined
        finishLag = undefined
        resolve(Math.max(0, performance.now() - started - 1))
      }
      lagTimer = setTimeout(finishLag, 1)
    })
  }

  async function collect() {
    const at = performance.now()
    const cpu = process.cpuUsage()
    const elapsedUs = (at - previousAt) * 1_000
    const delta = cpu.user - previousCpu.user + cpu.system - previousCpu.system
    const cpuPercent = elapsedUs > 0 ? 100 * delta / elapsedUs : 0
    previousCpu = cpu
    previousAt = at
    const cpus = os.cpus()
    const cpuCores = cpus.length || os.availableParallelism()
    const systemCpu = sumCpuTimes(cpus)
    const totalDelta = systemCpu.total - previousSystem.total
    const idleDelta = systemCpu.idle - previousSystem.idle
    const systemCpuPercent = totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta
      ? 100 * (totalDelta - idleDelta) / totalDelta : null
    previousSystem = systemCpu
    const memory = process.memoryUsage()
    const memTotalBytes = os.totalmem()
    const memFreeBytes = os.freemem()
    const memUsedBytes = memTotalBytes - memFreeBytes
    const [loadAvg1m, loadAvg5m, loadAvg15m] = os.loadavg()
    const [eventLoopLagMs, dbBytes] = await Promise.all([
      measureLag(), stat(options.dbPath).then((file) => file.size, () => null), refreshGpu(),
    ])
    return {
      collectedAt: new Date().toISOString(),
      process: {
        pid: process.pid, uptimeSec: process.uptime(), cpuPercent,
        cpuNormalizedPercent: cpuPercent / cpuCores,
        rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external, eventLoopLagMs, dbBytes,
      },
      system: {
        platform: os.platform(), arch: os.arch(), cpuCores, cpuModel: cpus[0]?.model ?? null,
        loadAvg1m, loadAvg5m, loadAvg15m, systemCpuPercent,
        memTotalBytes, memUsedBytes, memFreeBytes, memUsedPercent: memTotalBytes > 0 ? 100 * memUsedBytes / memTotalBytes : null,
      },
      gpu,
    }
  }

  type Sample = Awaited<ReturnType<typeof collect>>
  const history: Sample[] = []
  let inFlight: Promise<void> | undefined
  function sample(): Promise<void> {
    if (disposed) return Promise.resolve()
    inFlight ??= collect().then((value) => {
      if (disposed) return
      history.push(value)
      if (history.length > 60) history.shift()
    }).finally(() => { inFlight = undefined })
    return inFlight
  }

  const interval = setInterval(() => { void sample().catch(() => {}) }, options.intervalMs ?? 5_000)
  interval.unref()
  return {
    async snapshot() {
      if (history.length === 0) await sample()
      const current = history.at(-1) ?? null
      return { current, history: [...history], collectedAt: current?.collectedAt ?? null }
    },
    dispose() {
      if (disposed) return
      disposed = true
      clearInterval(interval)
      gpuController?.abort()
      clearTimeout(gpuTimer)
      finishLag?.()
    },
  }
}
