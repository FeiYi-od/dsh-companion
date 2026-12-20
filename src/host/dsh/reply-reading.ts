import type { PlatformInbound } from './deferred-delivery.ts'

/** A draft is replaceable up to (but never during) its first typing delay. */
export interface ReplyDraft {
  readonly voice?:import('./chat-voice.ts').VoicePacket['plan']
  beginTyping(): Promise<boolean>
  beginFallback(): boolean
  finish(): void
  readonly continuation: boolean
  readonly unanswered?: readonly PlatformInbound[]
  trace?: string | undefined
  readonly carry?: Map<string,string>
  readonly replaced?: boolean
  quotes?: Map<string,string>
}
export interface ReadBatch {
  scope: string
  message: PlatformInbound
  sources: readonly PlatformInbound[]
  signal: AbortSignal
  draft: ReplyDraft
}
interface Part {
  message: PlatformInbound
  signal: AbortSignal
  done: (accepted: boolean) => void
}
interface Window {
  key: string
  scope: string
  speaker: string
  parts: Part[]
  context?: Part[]
  carry: Map<string,string>
  count: number
  chars: number
  timer?: ReturnType<typeof setTimeout>
  stage: 'reading' | 'thinking' | 'typing' | 'done'
  prior?: Window
  next?: Window
  admitted: Promise<boolean>
  resolve: (ok: boolean) => void
  started: number
  readUntil: number
}

/** Split by transport, receiving account, character and conversation. No global debounce. */
export function createReplyReading(options: {
  deliver: (batch: ReadBatch) => Promise<boolean>
  error: () => void
  now?: () => number
}) {
  const now = options.now ?? Date.now
  const current = new Map<string, Window>()
  const queue = new Map<string, Promise<void>>()
  let closed = false
  const keyOf = (m: PlatformInbound, scope: string) =>
    JSON.stringify([scope, m.platform, m.endpointId, m.botUin, m.conversation])
  function finish(w: Window) {
    if (current.get(w.key) === w) current.delete(w.key)
    w.stage = 'done'
    clearTimeout(w.timer)
  }
  function draftOf(w: Window): ReplyDraft {
    return {
      continuation: !!w.prior,
      carry:w.carry,
      get replaced(){return !!w.next},
      get unanswered() { return (w.context ?? []).filter(p => !p.signal.aborted).map(p => p.message) },
      // Synchronous fallback runs inside the admission queue. Waiting for a
      // successor here would deadlock that same queue.
      beginFallback() {
        if (closed || w.next) return false
        w.stage = 'typing'
        if (current.get(w.key) === w) current.delete(w.key)
        return true
      },
      async beginTyping() {
        if (w.stage === 'typing') return !closed
        // An incoming line may still be revoked or fail admission. In that case
        // the original answer remains eligible instead of disappearing.
        while (w.next) {
          const next = w.next
          if (await next.admitted) return false
          if (w.next === next) delete w.next
        }
        if (closed || w.stage === 'done') return false
        w.stage = 'typing'
        if (current.get(w.key) === w) current.delete(w.key)
        return true
      },
      finish: () => finish(w),
    }
  }
  function complete(w: Window, ok: boolean) {
    if (w.prior) {
      if (!ok && w.prior.next === w) {
        delete w.prior.next
        if (current.get(w.key) === w && w.prior.stage === 'thinking') current.set(w.key, w.prior)
      }
      delete w.prior
    }
    w.resolve(ok)
    for (const part of w.parts) part.done(ok || part.signal.aborted)
    w.parts = []
    if (!ok) finish(w)
    else if (w.stage === 'thinking') {
      // Bound idle entries for a host which never claims or finishes an inbox item.
      w.timer = setTimeout(() => { if (current.get(w.key) === w) current.delete(w.key) }, 10 * 60_000)
      w.timer.unref?.()
    }
  }
  function flush(w: Window) {
    if (w.stage !== 'reading') return
    clearTimeout(w.timer)
    w.stage = 'thinking'
    const pending = (queue.get(w.key) ?? Promise.resolve()).then(async () => {
      const live = w.parts.filter(part => !part.signal.aborted)
      const sources = live.map(part => part.message)
      const first = sources[0]
      if (!first || closed) return false
      // Carry only the dialogue into the replacement draft. The original
      // messages must not run actions, media imports or language learning twice.
      w.context = [...(w.prior?.context ?? []), ...live].filter(p => !p.signal.aborted)
      const combined = { text: sources.map(m => m.text).join('\n'), atMe: sources.some(m => m.atMe) }
      const message: PlatformInbound = sources.length === 1 ? first
        : first.platform === 'qq-napcat' || first.platform === 'qq-snowluma'
          ? { ...first, ...combined, ownerActionText: '', media: sources.flatMap(m =>
              m.platform === 'qq-napcat' || m.platform === 'qq-snowluma' ? m.media : []) }
          : { ...first, ...combined }
      return options.deliver({ scope: w.scope, message, sources, signal: AbortSignal.any(live.map(part => part.signal)), draft: draftOf(w) })
    }).catch(() => { options.error(); return false }).then(ok => complete(w, ok))
      .finally(() => { if (queue.get(w.key) === pending) queue.delete(w.key) })
    queue.set(w.key, pending)
  }
  function boundary(m: PlatformInbound, scope: string) {
    const key = keyOf(m, scope)
    const w = current.get(key)
    if (w) { current.delete(key); flush(w) }
  }
  return {
    boundary,
    receive(part: Part, scope: string, readMs: number, thinkMs: number) {
      if (closed) { part.done(false); return }
      const m = part.message
      const key = keyOf(m, scope)
      const speaker = JSON.stringify([m.senderId, 'senderAlias' in m ? m.senderAlias : undefined])
      let w = current.get(key)
      const at = now()
      if (w && (w.speaker !== speaker || w.count >= 24 || w.chars + m.text.length > 24000)) {
        boundary(m, scope)
        w = undefined
      }
      if (!w || w.stage !== 'reading') {
        if (current.size >= 500) {
          const oldest = current.values().next().value
          if (oldest) { current.delete(oldest.key); flush(oldest) }
        }
        const prior = w?.stage === 'thinking' ? w : undefined
        let resolve!: (ok: boolean) => void
        const admitted = new Promise<boolean>(yes => { resolve = yes })
        w = { key, scope, speaker, parts: [], carry:prior?.carry??new Map(), count: prior?.count ?? 0, chars: prior?.chars ?? 0,
          stage: 'reading', admitted, resolve, started: at, readUntil: at }
        if (prior) { prior.next = w; w.prior = prior }
        current.set(key, w)
      }
      w.parts.push(part)
      w.count++
      w.chars += m.text.length
      clearTimeout(w.timer)
      w.readUntil = Math.max(at, w.readUntil) + readMs
      const window = w
      w.timer = setTimeout(() => flush(window), Math.max(0, Math.min(w.started + 90_000, w.readUntil + thinkMs) - at))
    },
    dispose() {
      closed = true
      for (const w of current.values()) {
        if (w.stage === 'reading') complete(w, false)
        finish(w)
      }
      current.clear()
    },
  }
}

/** Carry draft identity across native inbox claiming without changing user text or IDs. */
export function createDraftTracker() {
  const pending = new Map<string, ReplyDraft>()
  const active = new Map<string, ReplyDraft>()
  const key = (sid: string, id: string | number) => JSON.stringify([sid, id])
  return {
    track(sid: string, id: string, draft: ReplyDraft) {
      if (pending.size >= 5000) pending.delete(pending.keys().next().value!)
      pending.set(key(sid, id), draft)
    },
    discard(sid: string, id: string) {
      pending.get(key(sid, id))?.finish()
      pending.delete(key(sid, id))
    },
    claim(sid: string, id: string, turn: number) {
      const draft = pending.get(key(sid, id))
      pending.delete(key(sid, id))
      if (draft) active.set(key(sid, turn), draft)
    },
    lookup: (sid: string, turn: number) => active.get(key(sid, turn)),
    end(sid: string, turn: number, hasReply: boolean) {
      if (!hasReply) active.get(key(sid, turn))?.finish()
      active.delete(key(sid, turn))
    },
  }
}
