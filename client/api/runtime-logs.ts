import { call, PanelApiError, type AnyTransport } from './transport.ts'

export type LogLevel = 'info' | 'warn' | 'error'
export type LogCategory = 'lifecycle' | 'channels' | 'agent' | 'memory' | 'life' | 'models' | 'panel' | 'other'

export interface RuntimeLog {
  readonly body?: string
  readonly trace?: string
  readonly id: number
  readonly time: string
  readonly level: LogLevel
  readonly category: LogCategory
  readonly message: string
  readonly component?: string
  readonly code?: string
  readonly hint?: string
}

export interface LogSnapshot {
  readonly items: readonly RuntimeLog[]
  readonly nextBefore?: number
  readonly retained: number
  readonly capacity: number
  readonly persistent?: boolean
  readonly byLevel: Readonly<Record<LogLevel, number>>
  readonly byCategory: Readonly<Record<LogCategory, number>>
}

export interface LogQuery {
  readonly flow?: '1'
  readonly details?: '1'
  readonly level?: LogLevel
  readonly category?: LogCategory
  readonly q?: string
  readonly before?: number
}

export async function readRuntimeLogs(transport: AnyTransport, query: LogQuery): Promise<LogSnapshot> {
  const data = await call<LogSnapshot>(transport, 'logsRecent', undefined, { ...query, limit: 80 })
  if (!Array.isArray(data?.items) || typeof data.retained !== 'number' || typeof data.capacity !== 'number' ||
    !data.byLevel || !data.byCategory) {
    throw new PanelApiError('BACKEND_ERROR', '日志接口返回了无法识别的数据。')
  }
  return data
}
