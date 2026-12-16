import type { LogLevel } from '../../infrastructure/log-file.ts'
import type { RuntimeCheck, RuntimeCheckStatus } from '../../contracts/providers/panel-capabilities.ts'
import { RUNTIME_LOG_LEVELS, type RuntimeLogStore } from './runtime-logs.ts'
import type { createSelfMaintenance } from './self-maintenance.ts'

type Target = 'snapshot' | 'clock'

/** Structural view of the self-maintenance service so diagnostics stay decoupled and testable. */
export type MaintenanceSource = Pick<ReturnType<typeof createSelfMaintenance>, 'listIncidents'>

/** Maintenance verdict. Kept outside the RuntimeCheck union so the shared contract stays untouched. */
export interface MaintenanceCheck {
  readonly target: 'maintenance'
  readonly status: RuntimeCheckStatus
  readonly hint: string
}

/** Summarize self-maintenance incidents into a single check row. */
export function maintenanceRuntimeCheck(maintenance: MaintenanceSource): MaintenanceCheck {
  let highRisk = 0
  try {
    for (const incident of maintenance.listIncidents({ limit: 500 })) {
      if (incident.status === 'resolved' || incident.status === 'ignored') continue
      if (incident.severity === 'high') highRisk++
    }
  } catch {
    return { target: 'maintenance', status: 'unavailable', hint: '自维护台账不可读' }
  }
  if (highRisk > 0) return { target: 'maintenance', status: 'blocked', hint: `存在 ${highRisk} 条未处理高危异常` }
  return { target: 'maintenance', status: 'healthy', hint: '自维护检查正常' }
}

export interface RuntimeDoctorRequest {
  readonly action: 'logs' | 'check' | 'repair'
  readonly target?: Target
  readonly level?: LogLevel
  readonly q?: string
  readonly limit?: number
}

interface RuntimeDoctorOptions {
  readonly logs: RuntimeLogStore
  readonly now?: () => number
  readonly clock?: { readonly readMs: () => number | undefined; readonly align: (iso: string) => boolean }
  readonly checks?: () => readonly RuntimeCheck[]
  readonly maintenance?: MaintenanceSource
}

const INVALID = { ok: false, code: 'INVALID_ARGUMENT' } as const
const UNAVAILABLE = { ok: false, code: 'UNAVAILABLE' } as const
const MAX_LOG_ITEMS = 40
const CLOCK_TOLERANCE_MS = 120_000

/** Diagnostics read template events and apply only the two known, locally verifiable repairs. */
export function createRuntimeDoctor({ logs, now = Date.now, clock, checks, maintenance }: RuntimeDoctorOptions) {
  const inspect = (target: Target, wallMs: number): RuntimeCheckStatus => {
    if (target === 'snapshot') return logs.snapshotStatus()
    const worldMs = clock?.readMs()
    if (worldMs === undefined || !Number.isFinite(worldMs) || !Number.isFinite(wallMs)) return 'unavailable'
    return worldMs - wallMs > CLOCK_TOLERANCE_MS ? 'blocked' : 'healthy'
  }

  const process = (target: Target, action: 'check' | 'repair'): RuntimeCheck => {
    const wallMs = now()
    const status = inspect(target, wallMs)
    if (action === 'check' || status !== 'blocked') return { target, status }
    let repaired = false
    try {
      if (target === 'snapshot') {
        logs.flush()
        repaired = inspect(target, wallMs) === 'healthy'
      } else if (clock?.align(new Date(wallMs).toISOString())) {
        const after = clock.readMs()
        repaired = after !== undefined && Math.abs(after - wallMs) <= 1000
      }
    } catch { /* Record a fixed failure without carrying exception details. */ }
    const outcome = repaired ? 'repaired' : 'blocked'
    logs.record(repaired ? 'info' : 'warn', `[companion] repair ${target}: ${outcome}`)
    return { target, status: outcome }
  }

  return (args: RuntimeDoctorRequest) => {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return INVALID
    const { action, target, level, q, limit } = args
    if (action === 'logs') {
      if (Object.keys(args).some((key) => key !== 'action' && key !== 'level' && key !== 'q' && key !== 'limit')
        || level !== undefined && !RUNTIME_LOG_LEVELS.includes(level)
        || q !== undefined && (typeof q !== 'string' || q.length > 120)
        || limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) return INVALID
      try {
        const { items, retained, persistent } = logs.recent({
          ...(level === undefined ? {} : { level }),
          ...(q === undefined ? {} : { q }),
          limit: Math.min(limit ?? MAX_LOG_ITEMS, MAX_LOG_ITEMS),
        })
        return { ok: true as const, data: { action, items, retained, persistent } }
      } catch {
        return UNAVAILABLE
      }
    }
    if ((action !== 'check' && action !== 'repair')
      || Object.keys(args).some((key) => key !== 'action' && key !== 'target')
      || target !== undefined && target !== 'snapshot' && target !== 'clock') return INVALID
    const targets: readonly Target[] = target === undefined ? ['snapshot', 'clock'] : [target]
    const results: RuntimeCheck[] = targets.map((item) => {
      try { return process(item, action) } catch { return { target: item, status: 'unavailable' as const } }
    })
    if (action === 'check' && target === undefined && checks !== undefined) results.push(...checks())
    // 自维护检查只在显式注入 maintenance 时附加，无参默认输出保持 100% 兼容。
    if (action === 'check' && target === undefined && maintenance !== undefined) {
      results.push(maintenanceRuntimeCheck(maintenance) as unknown as RuntimeCheck)
    }
    return { ok: true as const, data: { action, results } }
  }
}
