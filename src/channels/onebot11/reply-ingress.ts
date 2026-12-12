import { setTimeout as sleep } from 'node:timers/promises'
import type { InboundMessage, InboundRecall } from './inbound.ts'

const QUIET_MS = 900
const MAX_WINDOW_MS = 2500
const MAX_BATCH = 8
const MAX_CONVERSATIONS = 100
const RECENT_LIMIT = 5000
const RECALL_TTL_MS = 30 * 60_000

interface Draft {
  readonly senderId: string
  readonly firstAt: number
  readonly messages: InboundMessage[]
  timer?: ReturnType<typeof setTimeout>
}

/** Link a platform message to the specific native turn that claims it. */
export function createOneBotTurnGuards() {
  const pending = new Map<string, { signal: AbortSignal; detach: () => void }>()
  const active = new Map<string, { turn: number; signals: Set<AbortSignal> }>()
  const keyOf = (sessionId: string, messageId: string) => JSON.stringify([sessionId, messageId])

  function discard(sessionId: string, messageId: string) {
    const key = keyOf(sessionId, messageId)
    const entry = pending.get(key)
    pending.delete(key)
    entry?.detach()
    return entry?.signal
  }

  return {
    track(sessionId: string, messageId: string, signal: AbortSignal, removeFromInbox: () => void): void {
      discard(sessionId, messageId)
      if (pending.size >= RECENT_LIMIT) {
        const oldest = pending.keys().next().value
        if (oldest !== undefined) {
          pending.get(oldest)?.detach()
          pending.delete(oldest)
        }
      }
      const onAbort = () => removeFromInbox()
      signal.addEventListener('abort', onAbort, { once: true })
      pending.set(keyOf(sessionId, messageId), { signal, detach: () => signal.removeEventListener('abort', onAbort) })
    },
    discard,
    claim(sessionId: string, messageId: string, turn: number): void {
      const signal = discard(sessionId, messageId)
      if (signal === undefined) return
      let entry = active.get(sessionId)
      if (entry?.turn !== turn) {
        entry = { turn, signals: new Set() }
        active.set(sessionId, entry)
      }
      entry.signals.add(signal)
    },
    signal(sessionId: string, turn: number): AbortSignal | undefined {
      const entry = active.get(sessionId)
      if (entry?.turn !== turn) return undefined
      return AbortSignal.any([...entry.signals])
    },
    isRecalled(sessionId: string): boolean {
      for (const signal of active.get(sessionId)?.signals ?? []) {
        if (signal.aborted) return true
      }
      return false
    },
    finish(sessionId: string, turn: number): void {
      if (active.get(sessionId)?.turn === turn) active.delete(sessionId)
    },
    dispose(): void {
      for (const entry of pending.values()) entry.detach()
      pending.clear()
      active.clear()
    },
  }
}

/** Let a recall end the waiting window immediately. */
export async function waitForOneBotReply(ms: number, signal?: AbortSignal, sleeper?: (ms: number) => Promise<void>): Promise<void> {
  if (signal?.aborted) return
  if (sleeper === undefined) {
    try {
      await sleep(ms, undefined, { signal })
    } catch (error) {
      if (!signal?.aborted) throw error
    }
    return
  }
  if (signal === undefined) {
    await sleeper(ms)
    return
  }
  let wake: () => void = () => {}
  const recalled = new Promise<void>((resolve) => { wake = resolve })
  signal.addEventListener('abort', wake, { once: true })
  try {
    await Promise.race([recalled, sleeper(ms)])
  } finally {
    signal.removeEventListener('abort', wake)
  }
}

export interface OneBotReplyBatch {
  readonly message: InboundMessage
  readonly sources: readonly InboundMessage[]
  readonly signal: AbortSignal
}

const keyOf = (reference: InboundRecall): string =>
  JSON.stringify([reference.conversation, reference.senderId, reference.messageId])

function messageKey(message: InboundMessage): string | undefined {
  return message.messageId === undefined ? undefined :
    keyOf({ conversation: message.conversation, senderId: message.senderId, messageId: message.messageId })
}

function plainMessage(message: InboundMessage): boolean {
  if (message.messageId === undefined || message.media.length > 0 || !message.text.trim()) return false
  const raw = message.raw as { message?: unknown; raw_message?: unknown } | null
  if (Array.isArray(raw?.message)) {
    return raw.message.every((segment: unknown) => typeof segment === 'object' && segment !== null &&
      ['text', 'at'].includes(String((segment as { type?: unknown }).type ?? '')))
  }
  const cq = typeof raw?.raw_message === 'string' ? raw.raw_message : raw?.message
  return typeof cq === 'string' && !/\[CQ:(?!at(?:,|\]))/u.test(cq)
}

/**
 * Collect consecutive ordinary messages from the same sender and keep an abort
 * handle for their unsent reply. Recall notices bypass the per-chat delivery queue.
 */
export function createOneBotReplyIngress(options: {
  readonly deliver: (batch: OneBotReplyBatch) => void | Promise<void>
  readonly standalone?: (message: InboundMessage) => boolean
  readonly onError?: (error: unknown) => void
  readonly quietMs?: number
  readonly maxWindowMs?: number
  readonly now?: () => number
}) {
  const now = options.now ?? Date.now
  const quietMs = options.quietMs ?? QUIET_MS
  const maxWindowMs = options.maxWindowMs ?? MAX_WINDOW_MS
  const drafts = new Map<string, Draft>()
  const recent = new Map<string, { readonly until: number; readonly controller?: AbortController }>()
  const delivery = new Map<string, Promise<void>>()
  const controllers = new Set<AbortController>()
  let disposed = false

  function remember(key: string, controller?: AbortController): void {
    const time = now()
    recent.delete(key)
    for (const [oldKey, entry] of recent) {
      if (recent.size < RECENT_LIMIT && entry.until > time) break
      recent.delete(oldKey)
    }
    recent.set(key, { until: time + RECALL_TTL_MS, ...(controller === undefined ? {} : { controller }) })
  }

  const seen = (key: string): boolean => {
    const entry = recent.get(key)
    return entry !== undefined && entry.until > now()
  }

  function dispatch(conversation: string, sources: readonly InboundMessage[]): void {
    const [first] = sources
    if (first === undefined) return
    const controller = new AbortController()
    controllers.add(controller)
    for (const source of sources) {
      const key = messageKey(source)
      if (key !== undefined) remember(key, controller)
    }
    const message: InboundMessage = sources.length === 1 ? first : {
      ...first,
      text: sources.map((source) => source.text).join('\n'),
      atMe: sources.some((source) => source.atMe),
      ownerActionText: '',
    }
    const pending = (delivery.get(conversation) ?? Promise.resolve()).then(async () => {
      if (disposed || controller.signal.aborted) return
      await options.deliver({ message, sources, signal: controller.signal })
    }).catch((error: unknown) => options.onError?.(error)).finally(() => {
      controllers.delete(controller)
      if (delivery.get(conversation) === pending) delivery.delete(conversation)
    })
    delivery.set(conversation, pending)
  }

  function flush(conversation: string): void {
    const draft = drafts.get(conversation)
    if (draft === undefined) return
    clearTimeout(draft.timer)
    drafts.delete(conversation)
    const sorted = draft.messages.toSorted((left, right) =>
      (left.sentAt ?? Date.parse(left.receivedAt)) - (right.sentAt ?? Date.parse(right.receivedAt)))
    dispatch(conversation, sorted)
  }

  return {
    receive(message: InboundMessage): void {
      if (disposed) return
      const key = messageKey(message)
      const conversation = message.conversation
      let draft = drafts.get(conversation)
      if (key !== undefined && (seen(key) || draft?.messages.some((source) => messageKey(source) === key))) return
      const batchable = plainMessage(message) && options.standalone?.(message) !== true
      if (!batchable || (draft !== undefined && draft.senderId !== message.senderId)) {
        flush(conversation)
        draft = undefined
      }
      if (!batchable) {
        dispatch(conversation, [message])
        return
      }
      if (draft === undefined) {
        if (drafts.size >= MAX_CONVERSATIONS) {
          const oldest = drafts.keys().next().value
          if (oldest !== undefined) flush(oldest)
        }
        draft = { senderId: message.senderId, firstAt: now(), messages: [] }
        drafts.set(conversation, draft)
      }
      draft.messages.push(message)
      clearTimeout(draft.timer)
      const wait = Math.min(quietMs, maxWindowMs - (now() - draft.firstAt))
      if (wait <= 0 || draft.messages.length >= MAX_BATCH) flush(conversation)
      else draft.timer = setTimeout(() => flush(conversation), wait)
    },
    recall(notice: InboundRecall): void {
      if (disposed) return
      const key = keyOf(notice)
      const previous = recent.get(key)
      if (previous !== undefined && previous.until > now()) previous.controller?.abort()
      remember(key)
      const draft = drafts.get(notice.conversation)
      const index = draft?.messages.findIndex((message) => messageKey(message) === key) ?? -1
      if (draft === undefined || index < 0) return
      draft.messages.splice(index, 1)
      if (draft.messages.length === 0) flush(notice.conversation)
    },
    dispose(): void {
      disposed = true
      for (const draft of drafts.values()) clearTimeout(draft.timer)
      for (const controller of controllers) controller.abort()
      for (const entry of recent.values()) entry.controller?.abort()
      drafts.clear()
      recent.clear()
      delivery.clear()
      controllers.clear()
    },
  }
}
