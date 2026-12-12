import { createHash } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { redactText } from '../../security/audit/redact.ts'

export type OwnerWorkResult =
  | { readonly ok: true; readonly sessionId: string; readonly requestId: string }
  | { readonly ok: false; readonly code: 'NOT_CONFIGURED' | 'INVALID_ARGUMENT' | 'UNAUTHORIZED' | 'UNAVAILABLE' }

/** Optional targeting for a previously approved, already existing native DSH session. */
export interface OwnerWorkTarget {
  readonly sessionId?: string
  readonly workspaceId?: string
  readonly authorized?: () => boolean
}

interface WorkController {
  readonly create: (options: { readonly workspaceId: string; readonly sessionId: SessionId }) => Promise<{ readonly sessionId: SessionId }>
  readonly resolveAgent: (id: SessionId) => Promise<{
    readonly agent?: {
      readonly session: {
        readonly id: SessionId
        readonly header?: {
          readonly cwd?: string
          readonly origin?: string
          readonly parentSession?: string
          readonly delegationDepth?: number
        }
      }
    }
  }>
  readonly prompt: (request: {
    readonly requestId: string
    readonly sessionId: SessionId
    readonly mode: 'queue'
    readonly content: readonly [{ readonly type: 'text'; readonly text: string }]
  }, signal: AbortSignal) => Promise<{ readonly accepted: boolean }>
}

interface Workspace {
  readonly id: string
  readonly path: string
  readonly title?: string
  readonly attachSession: (id: SessionId) => Promise<unknown> | unknown
}

interface Workspaces {
  readonly create: (path: string, title: string) => Promise<Workspace>
  readonly get: (id: string) => Workspace | undefined
  readonly list: () => readonly Workspace[]
}

export function listOwnerWorkspaces(raw: unknown, request: { readonly cursor?: string; readonly limit?: number }) {
  const registry = raw as Partial<Workspaces> | undefined
  if (typeof registry?.list !== 'function') return { ok: false as const, code: 'UNAVAILABLE' }
  const limit = request.limit ?? 12
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30) return { ok: false as const, code: 'INVALID_ARGUMENT' }
  const sorted = registry.list().filter(({ id, path }) => typeof id === 'string' && typeof path === 'string')
    .slice().sort((a, b) => a.id.localeCompare(b.id))
  const previous = request.cursor === undefined ? -1 : sorted.findIndex(({ id }) => id === request.cursor)
  if (request.cursor !== undefined && previous === -1) return { ok: false as const, code: 'INVALID_ARGUMENT' }
  const after = sorted.slice(previous + 1)
  const batch = after.slice(0, limit)
  return { ok: true as const, workspaces: batch.map(({ id, title, path }) => ({
    workspaceId: id, title: redactText(title || basename(path), { maxExcerptChars: 100 }),
    directoryName: redactText(basename(path), { maxExcerptChars: 100 }),
  })), ...(after.length > batch.length ? { nextCursor: batch.at(-1)?.id } : {}) }
}

const MAX_SESSION_ID = 256

/** One namespace for in-flight work and receipts, scoped by the verified destination. */
function compositeKey(target: string, requestKey: string): string {
  return `${target.length}:${target}\u0000${requestKey}`
}

function isAuthorized(authorized: () => boolean): boolean {
  try {
    return authorized() === true
  } catch {
    return false
  }
}

function controllerOf(raw: unknown): WorkController | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const value = raw as Partial<WorkController>
  return typeof value.create === 'function' && typeof value.resolveAgent === 'function' && typeof value.prompt === 'function'
    ? value as WorkController
    : undefined
}

function targetOf(raw: unknown): OwnerWorkTarget | undefined {
  // Legacy callers omit the fourth argument; that is the dedicated-session path,
  // not a malformed target.
  if (raw === undefined) return {}
  if (raw === null || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  const sessionId = value.sessionId
  const workspaceId = value.workspaceId
  const authorized = value.authorized
  if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > MAX_SESSION_ID)) {
    return undefined
  }
  if (workspaceId !== undefined && (sessionId !== undefined || typeof workspaceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/u.test(workspaceId))) return undefined
  if (authorized !== undefined && typeof authorized !== 'function') return undefined
  return {
    ...(sessionId === undefined ? {} : { sessionId: sessionId as string }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(authorized === undefined ? {} : { authorized: authorized as () => boolean }),
  }
}

/** Native top-level conversation that is not a companion, subagent, delegation or fork child. */
function continuable(target: { readonly id: SessionId; readonly header?: {
  readonly origin?: string
  readonly parentSession?: string
  readonly delegationDepth?: number
  readonly [key: string]: unknown
 } } | undefined, sessionId: SessionId): boolean {
  if (target?.id !== sessionId) return false
  const header = target.header
  if (header === undefined) return false
  if (header.origin !== undefined) return false
  if (header.parentSession !== undefined && header.parentSession !== null) return false
  if (header.delegationDepth !== undefined && header.delegationDepth !== 0) return false
  // Companion-owned sessions are never continued here.
  if (String(sessionId).startsWith('companion-')) return false
  return true
}

/** Queue one verified owner message in its own native session with the host's normal approval policy. */
export function createOwnerWorkQueue(options: {
  readonly service: () => unknown
  readonly workspaceRegistry: () => unknown
  readonly workspace: () => string | undefined
  readonly defaultWorkspace?: string
  /** Approves explicit continuation of an already existing native root session. */
  readonly canContinueSession?: (id: string, signal: AbortSignal) => Promise<boolean>
}) {
  const pending = new Map<string, Promise<OwnerWorkResult>>()
  const receipts = new Map<string, {
    readonly result: Extract<OwnerWorkResult, { ok: true }>
    readonly expiresAt: number
  }>()

  function remember(key: string, result: Extract<OwnerWorkResult, { ok: true }>) {
    if (receipts.size >= 512) {
      const oldest = receipts.keys().next().value
      if (oldest !== undefined) receipts.delete(oldest)
    }
    receipts.set(key, { result, expiresAt: Date.now() + 15 * 60_000 })
  }

  // The composite key already carries the destination, so a receipt only
  // answers the same verified request key and target/workspace.
  function receiptFor(key: string): Extract<OwnerWorkResult, { ok: true }> | undefined {
    const receipt = receipts.get(key)
    if (receipt === undefined) return undefined
    if (receipt.expiresAt > Date.now()) return receipt.result
    receipts.delete(key)
    return undefined
  }

  async function continueExisting(
    requestKey: string,
    text: string,
    sessionId: SessionId,
    authorized: () => boolean,
    signal: AbortSignal,
  ): Promise<OwnerWorkResult> {
    signal.throwIfAborted()
    const continuation = options.canContinueSession
    if (continuation === undefined) return { ok: false, code: 'UNAUTHORIZED' }
    if (!authorized()) return { ok: false, code: 'UNAUTHORIZED' }
    const controller = controllerOf(options.service())
    if (!controller) return { ok: false, code: 'UNAVAILABLE' }
    let allowed = false
    try {
      allowed = (await continuation(String(sessionId), signal)) === true
    } catch (error) {
      if (signal.aborted) throw error
      allowed = false
    }
    // Validation is only meaningful while the message is still authorized and
    // not aborted, so re-check both after every await.
    signal.throwIfAborted()
    if (!allowed) return { ok: false, code: 'UNAUTHORIZED' }
    if (!authorized()) return { ok: false, code: 'UNAUTHORIZED' }
    const resolved = await controller.resolveAgent(sessionId)
    signal.throwIfAborted()
    if (!authorized()) return { ok: false, code: 'UNAUTHORIZED' }
    if (!continuable(resolved.agent?.session, sessionId)) return { ok: false, code: 'UNAVAILABLE' }
    const hash = createHash('sha256').update(`${sessionId}\u0000${requestKey}`).digest('hex').slice(0, 32)
    const requestId = `dshc-owner-qq-${hash}`
    signal.throwIfAborted()
    const result = await controller.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
    return result.accepted === true ? { ok: true, sessionId, requestId } : { ok: false, code: 'UNAVAILABLE' }
  }

  async function createDedicated(
    requestKey: string,
    text: string,
    workspace: string,
    createWorkspace: boolean,
    signal: AbortSignal,
    authorized?: () => boolean,
    selected?: Workspace,
  ): Promise<OwnerWorkResult> {
    try {
      signal.throwIfAborted()
      const controller = controllerOf(options.service())
      const registry = options.workspaceRegistry() as Partial<Workspaces> | undefined
      if (!controller || (selected === undefined && typeof registry?.create !== 'function')) return { ok: false, code: 'UNAVAILABLE' }
      if (authorized !== undefined && !isAuthorized(authorized)) return { ok: false, code: 'UNAUTHORIZED' }
      if (createWorkspace) await mkdir(workspace, { recursive: true, mode: 0o700 })
      const cwd = await realpath(workspace)
      if (createWorkspace && cwd !== join(await realpath(dirname(workspace)), basename(workspace))) {
        return { ok: false, code: 'NOT_CONFIGURED' }
      }
      if (!(await stat(cwd)).isDirectory()) return { ok: false, code: 'NOT_CONFIGURED' }
      const hash = createHash('sha256').update(selected === undefined ? requestKey : compositeKey(selected.id, requestKey)).digest('hex').slice(0, 32)
      const sessionId = SessionId(`dshc-owner-work-${hash}`)
      const requestId = `dshc-owner-qq-${hash}`
      signal.throwIfAborted()
      const nativeWorkspace = selected ?? await registry?.create?.(cwd, '陪伴工作')
      if (!nativeWorkspace?.id || nativeWorkspace.path !== cwd || typeof nativeWorkspace.attachSession !== 'function') {
        return { ok: false, code: 'UNAVAILABLE' }
      }

      // Resolve the deterministic target before creating it so a retry keeps
      // both the same native thread and the same Session Controller receipt.
      let resolved = await controller.resolveAgent(sessionId)
      if (resolved.agent === undefined) {
        signal.throwIfAborted()
        if (authorized !== undefined && !isAuthorized(authorized)) return { ok: false, code: 'UNAUTHORIZED' }
        const created = await controller.create({ workspaceId: nativeWorkspace.id, sessionId })
        if (created.sessionId !== sessionId) return { ok: false, code: 'UNAVAILABLE' }
        resolved = await controller.resolveAgent(sessionId)
      }
      const target = resolved.agent?.session
      if (target?.id !== sessionId || target.header?.cwd !== cwd || target.header.origin !== undefined || target.header.parentSession !== undefined) {
        return { ok: false, code: 'UNAVAILABLE' }
      }
      signal.throwIfAborted()
      // Idempotently repair the UI association if a prior attempt created the
      // session but stopped before the WorkspaceRegistry update committed.
      await nativeWorkspace.attachSession(sessionId)
      signal.throwIfAborted()
      if (authorized !== undefined && !isAuthorized(authorized)) return { ok: false, code: 'UNAUTHORIZED' }
      const result = await controller.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
      return result.accepted === true ? { ok: true, sessionId, requestId } : { ok: false, code: 'UNAVAILABLE' }
    } catch (error) {
      if (signal.aborted) throw error
      return { ok: false, code: 'UNAVAILABLE' }
    }
  }

  return async (
    requestKey: string,
    text: string,
    signal = new AbortController().signal,
    target?: OwnerWorkTarget,
  ): Promise<OwnerWorkResult> => {
    if (!requestKey || requestKey.length > 1024 || text.trim().length === 0 || text.length > 4000) {
      return { ok: false, code: 'INVALID_ARGUMENT' }
    }
    const explicit = targetOf(target)
    if (explicit === undefined) return { ok: false, code: 'INVALID_ARGUMENT' }
    signal.throwIfAborted()
    if (explicit.sessionId !== undefined) {
      const sessionId = SessionId(explicit.sessionId)
      const authorized = explicit.authorized ?? (() => false)
      if (!isAuthorized(authorized) || options.canContinueSession === undefined) return { ok: false, code: 'UNAUTHORIZED' }
      const key = compositeKey(`session:${explicit.sessionId}`, requestKey)
      const receipt = receiptFor(key)
      if (receipt !== undefined) return receipt
      const existing = pending.get(key)
      if (existing !== undefined) return existing
      const running = continueExisting(requestKey, text, sessionId, authorized, signal).catch((error: unknown) => {
        if (signal.aborted) throw error
        return { ok: false as const, code: 'UNAVAILABLE' as const }
      })
      pending.set(key, running)
      try {
        const result = await running
        if (result.ok) remember(key, result)
        return result
      } finally {
        pending.delete(key)
      }
    }

    if ((explicit.workspaceId !== undefined && explicit.authorized === undefined) ||
      (explicit.authorized !== undefined && !isAuthorized(explicit.authorized))) return { ok: false, code: 'UNAUTHORIZED' }
    const selected = explicit.workspaceId === undefined
      ? undefined
      : (options.workspaceRegistry() as Partial<Workspaces> | undefined)?.get?.(explicit.workspaceId)
    if (explicit.workspaceId !== undefined && selected?.id !== explicit.workspaceId) return { ok: false, code: 'NOT_CONFIGURED' }
    const configured = selected?.path ?? options.workspace()?.trim()
    const workspace = configured || options.defaultWorkspace
    if (!workspace || !isAbsolute(workspace)) return { ok: false, code: 'NOT_CONFIGURED' }
    const key = compositeKey(selected === undefined ? `dedicated:${workspace}` : `workspace:${selected.id}`, requestKey)
    const receipt = receiptFor(key)
    if (receipt !== undefined) return receipt
    const existing = pending.get(key)
    if (existing !== undefined) return existing
    const running = createDedicated(requestKey, text, workspace, !configured, signal, explicit.authorized, selected)
    pending.set(key, running)
    try {
      const result = await running
      if (result.ok) {
        // The controller may acknowledge a request before the loop persists it.
        // Cover that gap until the host's durable request ID is visible to retries.
        remember(key, result)
      }
      return result
    } finally {
      pending.delete(key)
    }
  }
}
