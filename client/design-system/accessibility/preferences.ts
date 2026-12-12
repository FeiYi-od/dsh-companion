/**
 * 无障碍模式解析与性能降级决策（§4.5 / §8.5—§8.8 / §9）
 *
 * 职责：把"系统偏好 + 用户手动选择 + 设备能力 + 运行时帧率"合成一组模式属性，
 * 挂到 `.dshc-root` 上；组件只读属性、不做分支判断。
 *
 * 硬约束：
 * - 手动选择永远优先于系统偏好（这也是 tokens.css 里属性块排在媒体查询之后的原因）；
 * - 降级只改属性，不改 DOM 与交互（§11.11）；
 * - 系统偏好读不到时保留手动开关（§8.8）——所有 matchMedia 都做存在性判断。
 */

export type ThemeMode = 'light' | 'dark'
export type GlassTier = 'full' | 'reduced' | 'solid'
export type ContrastMode = 'normal' | 'high'
export type MotionMode = 'full' | 'reduced'
export type DensityMode = 'comfortable' | 'compact'

export interface ModeState {
  readonly theme: ThemeMode
  readonly glass: GlassTier
  readonly contrast: ContrastMode
  readonly motion: MotionMode
  readonly density: DensityMode
}

/** 用户手动选择（未设置即跟随系统/设备）。 */
export type ManualModeState = Partial<ModeState>

export interface SystemPreferences {
  readonly prefersDark: boolean
  readonly prefersContrastMore: boolean
  readonly prefersReducedTransparency: boolean
  readonly prefersReducedMotion: boolean
}

export interface DeviceCapability {
  /** `backdrop-filter` 是否可用（CSS.supports 探测结果）。 */
  readonly supportsBackdropFilter: boolean
  /** `navigator.deviceMemory`（GB），不可用为 undefined。 */
  readonly deviceMemory?: number
  /** `navigator.hardwareConcurrency`，不可用为 undefined。 */
  readonly hardwareConcurrency?: number
}

const GLASS_ORDER: readonly GlassTier[] = ['full', 'reduced', 'solid']


/**
 * 资源计数探针（验收组 1「无残留定时器/注册」的证据来源）。
 * 只写内存里的全局对象，不落盘、不影响逻辑；对象不存在时什么都不做。
 */
interface TraceCounters {
  listeners?: number
  rafs?: number
  observers?: number
}

const traceCounters = (): TraceCounters | undefined => (globalThis as { __dshcTrace?: TraceCounters }).__dshcTrace

function bumpCounter(key: keyof TraceCounters, delta: number): void {
  const counters = traceCounters()
  if (!counters) return
  counters[key] = Math.max(0, (counters[key] ?? 0) + delta)
}

const media = (query: string): MediaQueryList | undefined => {
  if (typeof globalThis.matchMedia !== 'function') return undefined
  try {
    return globalThis.matchMedia(query)
  } catch {
    return undefined
  }
}

/** 读系统偏好；任一查询不可用就按"不启用该偏好"处理，绝不抛错。 */
export function readSystemPreferences(): SystemPreferences {
  return {
    prefersDark: media('(prefers-color-scheme: dark)')?.matches === true,
    prefersContrastMore: media('(prefers-contrast: more)')?.matches === true,
    prefersReducedTransparency: media('(prefers-reduced-transparency: reduce)')?.matches === true,
    prefersReducedMotion: media('(prefers-reduced-motion: reduce)')?.matches === true,
  }
}

/** 探测设备能力。 */
export function readDeviceCapability(): DeviceCapability {
  const supports =
    typeof globalThis.CSS?.supports === 'function' && globalThis.CSS.supports('backdrop-filter', 'blur(2px)')
  const nav = globalThis.navigator as (Navigator & { deviceMemory?: number }) | undefined
  return {
    supportsBackdropFilter: supports,
    deviceMemory: nav?.deviceMemory,
    hardwareConcurrency: nav?.hardwareConcurrency,
  }
}

/**
 * §4.5 决策树的第 1—3 步：偏好与能力。
 * 运行期帧率（第 4 步）由 `createPerfGuard` 负责，因为它需要采样。
 */
export function resolveInitialMode(manual: ManualModeState, system: SystemPreferences, device: DeviceCapability): ModeState {
  let glass: GlassTier = manual.glass ?? 'full'
  let contrast: ContrastMode = manual.contrast ?? (system.prefersContrastMore ? 'high' : 'normal')

  // 1) 系统偏好：减少透明 → 至少 reduced；高对比 → contrast=high 且玻璃不得高于 reduced
  if (manual.glass === undefined && system.prefersReducedTransparency) glass = 'reduced'
  if (contrast === 'high' && glass === 'full') glass = 'reduced'

  // 2) 能力探测：不支持 backdrop-filter → 直接实色
  if (!device.supportsBackdropFilter) glass = 'solid'

  // 3) 设备预判：低配默认 reduced（用户手动调回 full 时尊重手动选择）
  const lowEnd =
    (device.deviceMemory !== undefined && device.deviceMemory <= 4) ||
    (device.hardwareConcurrency !== undefined && device.hardwareConcurrency <= 4)
  if (lowEnd && manual.glass === undefined) glass = lowerTier(glass)

  return {
    theme: manual.theme ?? (system.prefersDark ? 'dark' : 'light'),
    glass,
    contrast,
    motion: manual.motion ?? (system.prefersReducedMotion ? 'reduced' : 'full'),
    density: manual.density ?? 'comfortable',
  }
}

export function lowerTier(tier: GlassTier): GlassTier {
  const index = GLASS_ORDER.indexOf(tier)
  const next = GLASS_ORDER[Math.min(index + 1, GLASS_ORDER.length - 1)]
  return next ?? 'solid'
}

export function raiseTier(tier: GlassTier): GlassTier {
  const index = GLASS_ORDER.indexOf(tier)
  const prev = GLASS_ORDER[Math.max(index - 1, 0)]
  return prev ?? 'full'
}

/** 把模式写成 data 属性（唯一允许的全局写入面就是我们自己的根元素）。 */
export function applyModeAttributes(root: HTMLElement, state: ModeState): void {
  root.dataset.dshcTheme = state.theme
  root.dataset.dshcGlass = state.glass
  root.dataset.dshcContrast = state.contrast
  root.dataset.dshcMotion = state.motion
  root.dataset.dshcDensity = state.density
}

/** 订阅系统偏好变化；返回取消函数。用于"跟随系统"时的实时切换。 */
export function watchSystemPreferences(listener: (prefs: SystemPreferences) => void): () => void {
  const queries = [
    '(prefers-color-scheme: dark)',
    '(prefers-contrast: more)',
    '(prefers-reduced-transparency: reduce)',
    '(prefers-reduced-motion: reduce)',
  ]
    .map((query) => media(query))
    .filter((list): list is MediaQueryList => list !== undefined)

  if (queries.length === 0) return () => {}

  const onChange = () => listener(readSystemPreferences())
  for (const query of queries) query.addEventListener('change', onChange)
  bumpCounter('listeners', queries.length)
  return () => {
    for (const query of queries) query.removeEventListener('change', onChange)
    bumpCounter('listeners', -queries.length)
  }
}

export interface PerfGuardOptions {
  /** 交互期间 p95 帧时间超过该值（毫秒）即认为吃力（§3.11 / §9.1）。 */
  readonly p95FrameMs?: number
  /** 单次长任务阈值（毫秒）。 */
  readonly longTaskMs?: number
  /** 判定所需的持续时长（毫秒）。 */
  readonly holdMs?: number
  /** 触发降级回调（只应改 glass 属性）。 */
  readonly onDegrade: (reason: 'frame-time' | 'long-task') => void
}

export interface PerfGuard {
  /** 开始采样（拖拽/缩放/动画期间调用）。 */
  start(): void
  /** 结束采样并评估。 */
  stop(): void
  dispose(): void
}

/**
 * 交互期间的轻量性能看门狗。
 * 只在显式 start/stop 之间采样，稳态不采样（避免自己成为开销）。
 */
export function createPerfGuard(options: PerfGuardOptions): PerfGuard {
  const p95FrameMs = options.p95FrameMs ?? 28
  const longTaskMs = options.longTaskMs ?? 200
  const holdMs = options.holdMs ?? 1500

  let frames: number[] = []
  let startedAt = 0
  let rafId: number | undefined
  let lastFrame = 0
  let longTasks = 0
  let observer: PerformanceObserver | undefined
  let disposed = false

  const tick = (now: number): void => {
    if (disposed) return
    if (lastFrame > 0) frames.push(now - lastFrame)
    lastFrame = now
    rafId = globalThis.requestAnimationFrame(tick)
  }

  const start = (): void => {
    if (disposed || rafId !== undefined) return
    frames = []
    longTasks = 0
    startedAt = globalThis.performance?.now() ?? Date.now()
    lastFrame = 0
    rafId = globalThis.requestAnimationFrame(tick)

    const ObserverCtor = (globalThis as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver
    if (ObserverCtor) {
      try {
        observer = new ObserverCtor((list) => {
          for (const entry of list.getEntries()) if (entry.duration > longTaskMs) longTasks += 1
        })
        observer.observe({ entryTypes: ['longtask'] })
        bumpCounter('observers', 1)
      } catch {
        observer = undefined
      }
    }
  }

  const stop = (): void => {
    if (rafId !== undefined) {
      globalThis.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (observer !== undefined) bumpCounter('observers', -1)
    observer?.disconnect()
    observer = undefined

    const elapsed = (globalThis.performance?.now() ?? Date.now()) - startedAt
    if (elapsed < holdMs || frames.length === 0) {
      frames = []
      return
    }
    const sorted = [...frames].sort((a, b) => a - b)
    const index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
    const p95 = sorted[index] ?? 0
    frames = []

    if (p95 > p95FrameMs) options.onDegrade('frame-time')
    else if (longTasks >= 2) options.onDegrade('long-task')
  }

  return {
    start,
    stop,
    dispose() {
      disposed = true
      stop()
    },
  }
}
