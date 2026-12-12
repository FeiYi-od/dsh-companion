import { SessionId } from '@deepseek-ai/dsh-session'
import { redactText } from '../../security/audit/redact.ts'
import { findNativeRun, type NativeRunReference } from './native-task-runs.ts'

export interface LocalHistoryRequest {
  readonly action: 'search' | 'list' | 'read'
  readonly query?: string
  readonly cursor?: string
  readonly sessionId?: string
  readonly beforeSeq?: number
  readonly messageSeq?: number
  readonly textOffset?: number
  readonly limit?: number
  /** `all` is the read-only full-host view; it requires the host-supplied access proof. */
  readonly scope?: 'ordinary' | 'all'
}

/** Host-authenticated proof passed by the caller, never derived from model arguments. */
export interface LocalHistoryAccess {
  readonly fullHost?: boolean
}

interface LocalSession {
  readonly id: string
  readonly createdAt: number
  readonly parent?: string
  readonly origin?: string
  readonly delegated: boolean
}

interface ListedSession {
  readonly sessionId: string
  readonly createdAt: number
  readonly origin?: string
  readonly parentSessionId?: string
  readonly title?: string
  readonly archived?: boolean
}

interface HistoryText {
  readonly sessionId: string
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly nextTextOffset?: number
}

interface PlatformMemory {
  readonly memoryId: string
  readonly scope: string
  readonly content: string
}

export type LocalHistoryResult =
  | { readonly ok: false; readonly code: 'UNAVAILABLE' | 'FORBIDDEN' | 'INVALID_ARGUMENT' }
  | {
      readonly ok: true
      readonly sessions?: readonly ListedSession[]
      readonly messages?: readonly HistoryText[]
      readonly platformMemories?: readonly PlatformMemory[]
      readonly nextCursor?: string
      readonly nextBeforeSeq?: number
      readonly unreadableSessions?: number
    }

interface SessionQuery {
  listSessions(signal?: AbortSignal): Promise<unknown>
  readSession(id: SessionId): Promise<unknown>
  readTitleSnapshots?(ids: readonly SessionId[], signal?: AbortSignal): Promise<unknown>
}

const SEARCH_PAGE_SIZE = 12
const blockText = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

function readService(value: unknown): SessionQuery | undefined {
  const service = blockText(value)
  return typeof service.listSessions === 'function' && typeof service.readSession === 'function'
    ? value as SessionQuery
    : undefined
}

function listedSession(value: unknown): LocalSession | undefined {
  const header = blockText(blockText(value).header)
  if (typeof header.id !== 'string' || typeof header.createdAt !== 'number' || !Number.isFinite(header.createdAt)) return undefined
  // Any recorded origin (subagent, platform, plugin, …) is not a native owner chat.
  const delegated = header.origin !== undefined || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)
  return {
    id: header.id,
    createdAt: header.createdAt,
    delegated,
    ...(typeof header.origin === 'string' ? { origin: header.origin } : {}),
    ...(typeof header.parentSession === 'string' ? { parent: header.parentSession } : {}),
  }
}

function listedSessionView(session: LocalSession, full: boolean): ListedSession {
  return {
    sessionId: session.id,
    createdAt: session.createdAt,
    ...(full && session.origin !== undefined ? { origin: session.origin } : {}),
    ...(full && session.parent !== undefined ? { parentSessionId: session.parent } : {}),
  }
}

function allowedSession(id: string, headers: ReadonlyMap<string, LocalSession>, excluded: (id: string) => boolean): boolean {
  const lineage = new Set<string>()
  let current: string | undefined = id
  while (current !== undefined) {
    const header = headers.get(current)
    if (current.startsWith('companion-') || excluded(current) || header === undefined || header.delegated || lineage.has(current)) return false
    lineage.add(current)
    current = header.parent
  }
  return true
}

function conversationText(event: unknown, sessionId: string): HistoryText | undefined {
  const { type, seq, data } = blockText(event)
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || (type !== 'user/message' && type !== 'assistant/message')) return undefined
  const role = type === 'user/message' ? 'user' : 'assistant'
  const body = blockText(data)
  const message = role === 'user' ? body : blockText(body.message)
  const source = blockText(message.source)
  if (role === 'user' && source.kind !== 'user' && source.kind !== 'user-rpc') return undefined
  if (!Array.isArray(message.content)) return undefined
  const text = message.content.map(blockText)
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => String(block.text)).join('\n').trim()
  return text === '' ? undefined : { sessionId, seq, role, text }
}

// Redact before cutting so a credential cannot straddle a page boundary.
const cleanHistoryText = (text: string): string => redactText(text, { maxExcerptChars: text.length })
    .replace(/([?&](?:token|secret|api[_-]?key|password)=)[^\s&#"'<>]+/giu, '$1<secret>')
    .replace(/(\bauthorization\s*[:=]\s*)(?:bearer|basic)\s+[^\s"',;<>]+/giu, '$1<secret>')
    .replace(/((?:\b(?:password|passwd|api[_ -]?key|client[_ -]?secret)\b|密码|访问令牌)\s*[：:=]\s*)["']?[^\s"'，。;,<>]+["']?/giu, '$1<secret>')
const excerpt = (text: string, max: number, match = 0): string => {
  const clean = cleanHistoryText(text)
  const start = Math.max(0, Math.min(match - 80, clean.length - max))
  return `${start > 0 ? '…' : ''}${clean.slice(start, start + max)}${start + max < clean.length ? '…' : ''}`
}

function historyTextPage(entry: HistoryText, offset: number, size: number): HistoryText {
  const clean = cleanHistoryText(entry.text)
  const end = offset + size
  return { ...entry, text: clean.slice(offset, end), ...(end < clean.length ? { nextTextOffset: end } : {}) }
}

async function readPageTitles(service: SessionQuery, page: readonly LocalSession[], signal?: AbortSignal) {
  const titles = new Map<string, string>()
  if (!page.length || typeof service.readTitleSnapshots !== 'function') return titles
  try {
    const rows = await service.readTitleSnapshots(page.map(({ id }) => SessionId(id)), signal)
    signal?.throwIfAborted()
    if (Array.isArray(rows)) for (const value of rows) {
      const result = blockText(value)
      if (result.status !== 'fulfilled') continue
      const { session, title } = blockText(result.value)
      const id = blockText(session).id
      const name = blockText(title).title
      if (typeof id === 'string' && typeof name === 'string' && name.trim()) titles.set(id, excerpt(name, 120))
    }
  } catch (error) { if (signal?.aborted) throw error }
  return titles
}

/** True when any user message was recorded with a principal other than the owner. */
function hasRemoteParticipant(events: readonly unknown[]): boolean {
  return events.some((event) => {
    const { type, data } = blockText(event)
    if (type !== 'user/message') return false
    const { principal } = blockText(blockText(data).source)
    return principal !== undefined && blockText(principal).kind !== 'owner'
  })
}

async function readHistory(
  service: SessionQuery, id: string, options: { readonly fullHost: boolean }, signal?: AbortSignal,
): Promise<readonly HistoryText[]> {
  signal?.throwIfAborted()
  const raw = blockText(await service.readSession(SessionId(id)))
  signal?.throwIfAborted()
  if (blockText(raw.session).id !== id || !Array.isArray(raw.events)) throw new Error('Session history unavailable')
  // The ordinary view only serves owner-only native chats; the full-host view
  // takes every stored session as-is, with the same dialogue-text extraction.
  if (!options.fullHost && hasRemoteParticipant(raw.events)) return []
  return raw.events.map((event) => conversationText(event, id)).filter((entry): entry is HistoryText => entry !== undefined)
}

/** Query DSH's live/persisted session store in place. The caller must first verify a native owner turn. */
export function createLocalHistory(options: {
  readonly service: () => unknown
  readonly isExcluded: (id: string) => boolean
  readonly isTrustedOwner?: (id: string) => boolean
  readonly searchPlatformMemory?: (query: string) => readonly PlatformMemory[]
  readonly archivedSessionIds?: () => readonly string[] | undefined
}) {
  const readNativeRoot = async (id: string, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    const denied = () => id.length === 0 || id.length > 256 || id.startsWith('companion-') || options.isExcluded(id)
    if (denied()) return { ok: false as const, code: 'FORBIDDEN' as const }
    const service = readService(options.service())
    if (!service) return { ok: false as const, code: 'UNAVAILABLE' as const }
    try {
      const raw = await service.listSessions(signal)
      signal?.throwIfAborted()
      if (!Array.isArray(raw)) return { ok: false as const, code: 'UNAVAILABLE' as const }
      const header = raw.map(listedSession).find((session) => session?.id === id)
      if (header === undefined || header.delegated || header.parent !== undefined) {
        return { ok: false as const, code: 'FORBIDDEN' as const }
      }
      const { session, events } = blockText(await service.readSession(SessionId(id)))
      signal?.throwIfAborted()
      if (blockText(session).id !== id || !Array.isArray(events)) return { ok: false as const, code: 'UNAVAILABLE' as const }
      if (denied() || hasRemoteParticipant(events)) return { ok: false as const, code: 'FORBIDDEN' as const }
      return { ok: true as const, events: events as readonly unknown[] }
    } catch (error) {
      if (signal?.aborted) throw error
      return { ok: false as const, code: 'UNAVAILABLE' as const }
    }
  }
  return {
    async lookup(
      callerSessionId: string, request: LocalHistoryRequest, signal?: AbortSignal, access?: LocalHistoryAccess,
    ): Promise<LocalHistoryResult> {
      const scope = request.scope ?? 'ordinary'
      if (scope !== 'ordinary' && scope !== 'all') return { ok: false, code: 'INVALID_ARGUMENT' }
      const fullHost = scope === 'all'
      if (fullHost && access?.fullHost !== true) return { ok: false, code: 'FORBIDDEN' }
      const service = readService(options.service())
      if (!service) return { ok: false, code: 'UNAVAILABLE' }
      try {
        signal?.throwIfAborted()
        const raw = await service.listSessions(signal)
        if (!Array.isArray(raw)) return { ok: false, code: 'UNAVAILABLE' }
        const headers = new Map<string, LocalSession>()
        for (const item of raw) {
          const session = listedSession(item)
          if (session !== undefined) headers.set(session.id, session)
        }
        const isAllowed = (id: string) => allowedSession(id, headers, options.isExcluded)
        // The full-host view covers every native SessionQuery session: platform,
        // branch, subagent, mixed-principal, and excluded ones included.
        const isVisible = (id: string) => fullHost && headers.has(id) ? id.length > 0 && id.length <= 256 : isAllowed(id)
        const callerAllowed = () => isVisible(callerSessionId) || options.isTrustedOwner?.(callerSessionId) === true
        if (!callerAllowed()) return { ok: false, code: 'FORBIDDEN' }
        const limit = Math.max(1, Math.min(12, Math.floor(request.limit ?? 6)))
        if (!Number.isFinite(limit)) return { ok: false, code: 'INVALID_ARGUMENT' }

        if (request.action === 'read') {
          if (!request.sessionId || !isVisible(request.sessionId)) return { ok: false, code: 'FORBIDDEN' }
          const before = request.beforeSeq ?? Number.MAX_SAFE_INTEGER
          if (!Number.isSafeInteger(before) || before < 0) return { ok: false, code: 'INVALID_ARGUMENT' }
          const offset = request.textOffset ?? 0
          if (request.messageSeq === undefined ? request.textOffset !== undefined :
            !fullHost || !Number.isSafeInteger(request.messageSeq) || request.messageSeq < 0 ||
            !Number.isSafeInteger(offset) || offset < 0) return { ok: false, code: 'INVALID_ARGUMENT' }
          const history = (await readHistory(service, request.sessionId, { fullHost }, signal)).filter((entry) => entry.seq < before)
          if (!callerAllowed() || !isVisible(request.sessionId)) return { ok: false, code: 'FORBIDDEN' }
          if (request.messageSeq !== undefined) {
            const match = history.find(({ seq }) => seq === request.messageSeq)
            return { ok: true, messages: match === undefined ? [] : [historyTextPage(match, offset, 2_000)] }
          }
          const page = history.slice(-limit)
          return {
            ok: true,
            messages: page.map((entry) => fullHost ? historyTextPage(entry, 0, 800) : { ...entry, text: excerpt(entry.text, 500) }),
            ...(history.length > page.length ? { nextBeforeSeq: page[0]?.seq } : {}),
          }
        }

        const sessions = [...headers.values()].filter((session) => isVisible(session.id))
          .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        const previous = request.cursor === undefined ? -1 : sessions.findIndex(({ id }) => id === request.cursor)
        if (request.cursor !== undefined && previous < 0) return { ok: false, code: 'INVALID_ARGUMENT' }
        const remaining = sessions.slice(previous + 1)

        if (request.action === 'list') {
          const page = remaining.slice(0, limit)
          const titles = fullHost ? await readPageTitles(service, page, signal) : undefined
          const archived = fullHost ? new Set(options.archivedSessionIds?.()) : undefined
          return {
            ok: true,
            sessions: page.map((session) => {
              const title = titles?.get(session.id)
              return {
                ...listedSessionView(session, fullHost), ...(title === undefined ? {} : { title }),
                ...(archived?.has(session.id) ? { archived: true } : {}),
              }
            }),
            ...(remaining.length > page.length ? { nextCursor: page.at(-1)?.id } : {}),
          }
        }

        const phrase = request.query?.normalize('NFKC').trim().toLowerCase()
        if (request.action !== 'search' || phrase === undefined || phrase.length < 2 || phrase.length > 160) {
          return { ok: false, code: 'INVALID_ARGUMENT' }
        }
        // NAS disables the native full-text index. Paginate exact reads so Chinese
        // substrings work and each call has a bounded number of cold log loads.
        const page = remaining.slice(0, SEARCH_PAGE_SIZE)
        const messages: HistoryText[] = []
        let unreadableSessions = 0
        let scanned = 0
        for (const { id } of page) {
          scanned += 1
          if ((!fullHost && id === callerSessionId) || !isVisible(id)) continue
          try {
            const history = await readHistory(service, id, { fullHost }, signal)
            for (const entry of history.toReversed()) {
              const match = entry.text.normalize('NFKC').toLowerCase().indexOf(phrase)
              if (match >= 0) messages.push({ ...entry, text: excerpt(entry.text, 360, match) })
              if (messages.length >= limit) break
            }
          } catch (error) {
            if (signal?.aborted) throw error
            unreadableSessions += 1
          }
          if (messages.length >= limit) break
        }
        if (!callerAllowed()) return { ok: false, code: 'FORBIDDEN' }
        const platformMemories = request.cursor === undefined ? options.searchPlatformMemory?.(phrase) : undefined
        return {
          ok: true,
          messages: messages.filter(({ sessionId }) => isVisible(sessionId)),
          ...(platformMemories === undefined ? {} : {
            platformMemories: platformMemories.slice(0, limit).map(({ memoryId, scope, content }) => ({
              memoryId, scope, content: excerpt(content, 300),
            })),
          }),
          ...(remaining.length > scanned ? { nextCursor: page[scanned - 1]?.id } : {}),
          ...(unreadableSessions > 0 ? { unreadableSessions } : {}),
        }
      } catch (error) {
        if (signal?.aborted) throw error
        return { ok: false, code: 'UNAVAILABLE' }
      }
    },

    async readRun(id: string, reference: NativeRunReference, signal?: AbortSignal) {
      const result = await readNativeRoot(id, signal)
      return result.ok ? { ok: true as const, run: findNativeRun(result.events, reference) } : result
    },

    async canContinueSession(id: string, signal?: AbortSignal): Promise<boolean> {
      return (await readNativeRoot(id, signal)).ok
    },
  }
}
