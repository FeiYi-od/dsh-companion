import { redactNativeText, type NativeRun, type NativeRunReference } from './native-task-runs.ts'

export interface NativeTaskRequest {
  readonly action: 'list' | 'latest' | 'work_result'
  readonly query?: string
  readonly taskId?: string
  readonly sessionId?: string
  readonly requestId?: string
  readonly limit?: number
}

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/u.test(value)
const time = (value: unknown): string | undefined =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined
const fail = (code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'UNAVAILABLE') => ({ ok: false as const, code })

/** Owner-scoped callers query the original DSH schedule service; no scheduling or execution is done here. */
export function createNativeTaskAccess(options: {
  readonly service: () => unknown
  readonly isExcluded: (sessionId: string) => boolean
  readonly readRun: (sessionId: string, reference: NativeRunReference, signal?: AbortSignal) => Promise<
    | { readonly ok: true; readonly run: NativeRun }
    | { readonly ok: false; readonly code: 'FORBIDDEN' | 'UNAVAILABLE' }
  >
}) {
  return async (request: NativeTaskRequest, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (request.action === 'work_result') {
      if (!validId(request.sessionId) || typeof request.requestId !== 'string' ||
        !/^dshc-owner-qq-[a-f0-9]{32}$/u.test(request.requestId)) return fail('INVALID_ARGUMENT')
      return options.readRun(request.sessionId, { kind: 'work', requestId: request.requestId }, signal)
    }
    if (request.action !== 'list' && request.action !== 'latest') return fail('INVALID_ARGUMENT')
    if (request.action === 'latest' && !validId(request.taskId)) return fail('INVALID_ARGUMENT')
    if (request.query !== undefined && (typeof request.query !== 'string' || request.query.length > 160)) return fail('INVALID_ARGUMENT')
    const limit = request.limit ?? 12
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30) return fail('INVALID_ARGUMENT')

    const service = options.service() as { catalog?: () => Promise<unknown> } | undefined
    if (typeof service?.catalog !== 'function') return fail('UNAVAILABLE')
    const catalog = await service.catalog()
    signal?.throwIfAborted()
    if (!Array.isArray(catalog)) return fail('UNAVAILABLE')
    const query = request.query?.normalize('NFKC').trim().toLowerCase()
    const tasks = catalog.flatMap((item) => {
      if (item === null || typeof item !== 'object') return []
      const { id, sessionId, title, kind, status, scheduledAt, lastDelivery } = item as Record<string, unknown>
      if (!validId(id) || !validId(sessionId) || options.isExcluded(sessionId) || typeof title !== 'string' ||
        typeof kind !== 'string' || (status !== 'active' && status !== 'inactive')) return []
      const receipt = lastDelivery as { deliveredAt?: unknown; messageId?: unknown } | undefined
      const name = redactNativeText(title.replace(/\s+/gu, ' '), 120)
      if (request.action === 'list' && query && !name.normalize('NFKC').toLowerCase().includes(query)) return []
      const deliveredAt = time(receipt?.deliveredAt)
      const next = status === 'active' ? time(scheduledAt) : undefined
      return [{
        task: {
          taskId: id, sessionId, title: name, kind, status,
          ...(next === undefined ? {} : { nextScheduledAt: next }),
          ...(deliveredAt === undefined ? {} : { lastDeliveredAt: deliveredAt }),
        },
        messageId: validId(receipt?.messageId) ? receipt.messageId : undefined,
      }]
    })
    if (request.action === 'list') {
      const ordered = tasks.sort((a, b) => Number(b.task.status === 'active') - Number(a.task.status === 'active'))
      return { ok: true as const, tasks: ordered.slice(0, limit).map(({ task }) => task), total: ordered.length }
    }
    const target = tasks.find(({ task }) => task.taskId === request.taskId)
    if (target === undefined) return fail('NOT_FOUND')
    if (target.task.lastDeliveredAt === undefined) return { ok: true as const, task: target.task, run: { state: 'no-delivery' } }
    if (target.messageId === undefined) return { ok: true as const, task: target.task, run: { state: 'not-observed' } }
    const evidence = await options.readRun(target.task.sessionId, { kind: 'schedule', messageId: target.messageId }, signal)
    signal?.throwIfAborted()
    return evidence.ok ? { ...evidence, task: target.task } : evidence
  }
}

