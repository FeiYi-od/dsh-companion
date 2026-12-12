/**
 * 总览页取数（§10.2）
 *
 * 定稿 API 直接返回数据、失败抛 `PanelApiError`；这里把"每块独立降级"编码成四态，
 * 任何一块取不到只影响那一块（面板宁可少一块，也不许空白）。
 */

import type { MemoryApi } from './memory.ts'
import { PanelApiError } from './transport.ts'

export type TileState<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly value: T }
  | { readonly kind: 'empty'; readonly reason: string }
  | { readonly kind: 'error'; readonly code: string; readonly message: string }

export interface OverviewModel {
  readonly memoryStats: TileState<{ byStatus: Record<string, number>; byScope: Record<string, number> }>
  readonly providers: TileState<{ healthy: number; degraded: number }>
  readonly conflicts: TileState<number>
  readonly anomalyTotal: TileState<number>
}

const asError = (error: unknown): { code: string; message: string } =>
  error instanceof PanelApiError
    ? { code: error.code, message: error.message }
    : { code: 'UNAVAILABLE', message: String(error).slice(0, 120) }

export async function loadOverview(api: MemoryApi): Promise<OverviewModel> {
  const [stats, health, conflicts] = await Promise.allSettled([api.stats(), api.providersHealth(), api.providersConflicts()])

  const memoryStats: TileState<{ byStatus: Record<string, number>; byScope: Record<string, number> }> =
    stats.status === 'fulfilled'
      ? { kind: 'ready', value: stats.value as { byStatus: Record<string, number>; byScope: Record<string, number> } }
      : { kind: 'error', ...asError(stats.reason) }

  let providers: TileState<{ healthy: number; degraded: number }>
  if (health.status !== 'fulfilled') {
    providers = { kind: 'error', ...asError(health.reason) }
  } else {
    const list = (health.value as { providerId: string; state: string }[]) ?? []
    if (list.length === 0) {
      providers = { kind: 'empty', reason: '尚未注册任何记忆 Provider' }
    } else {
      const healthy = list.filter((item) => item.state === 'healthy').length
      providers = { kind: 'ready', value: { healthy, degraded: list.length - healthy } }
    }
  }

  const conflictList = conflicts.status === 'fulfilled' ? ((conflicts.value as unknown[]) ?? []) : undefined
  const conflictsTile: TileState<number> =
    conflictList !== undefined ? { kind: 'ready', value: conflictList.length } : { kind: 'error', ...asError((conflicts as PromiseRejectedResult).reason) }

  let anomalyTotal: TileState<number>
  if (memoryStats.kind === 'ready') {
    const nonActive = Object.entries(memoryStats.value.byStatus)
      .filter(([status]) => status !== 'active')
      .reduce((sum, [, count]) => sum + count, 0)
    anomalyTotal = { kind: 'ready', value: nonActive }
  } else if (memoryStats.kind === 'error') {
    anomalyTotal = { kind: 'error', code: memoryStats.code, message: memoryStats.message }
  } else {
    anomalyTotal = { kind: 'empty', reason: '统计不可用，异常数无法汇总' }
  }

  return { memoryStats, providers, conflicts: conflictsTile, anomalyTotal }
}
