import { redactText } from '../../security/audit/redact.ts'

export type NativeRunReference =
  | { readonly kind: 'schedule'; readonly messageId: string }
  | { readonly kind: 'work'; readonly requestId: string }

export interface NativeRun {
  readonly state: 'not-observed' | 'running' | 'completed' | 'stopped'
  readonly turn?: number
  readonly startSeq?: number
  readonly endSeq?: number
  readonly reason?: string
  readonly report?: string
}

const field = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

const endReasons = new Set(['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked'])

export function redactNativeText(value: string, max: number): string {
  const redacted = redactText(value, { maxExcerptChars: value.length })
    .replace(/([?&](?:token|secret|api[_-]?key|password)=)[^\s&#"'<>]+/giu, '$1<secret>')
    .replace(/(\bauthorization\s*[:=]\s*)(?:bearer|basic)\s+[^\s"',;<>]+/giu, '$1<secret>')
    .replace(/((?:\b(?:password|passwd|api[_ -]?key|client[_ -]?secret|access[_ -]?token)\b|密码|访问令牌)\s*[：:=]\s*)["']?[^\s"'，。;,<>]+["']?/giu, '$1<secret>')
  return redacted.length <= max ? redacted : redacted.slice(0, max - 1).trimEnd() + '…'
}

/** Follow the persisted message identity inside an actual DSH turn. Keep only its final assistant report. */
export function findNativeRun(events: readonly unknown[], reference: NativeRunReference): NativeRun {
  let open: { turn: number; startSeq: number; matched: boolean; report?: string } | undefined
  for (const event of events) {
    const { type, seq, data } = field(event)
    const payload = field(data)
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) continue
    if (type === 'turn/start') {
      open = typeof payload.turn === 'number' && Number.isSafeInteger(payload.turn)
        ? { turn: payload.turn, startSeq: seq, matched: false }
        : undefined
      continue
    }
    if (open === undefined) continue
    if (type === 'user/message') {
      const source = field(payload.source)
      const match = reference.kind === 'schedule'
        ? source.kind === 'schedule' && payload.id === reference.messageId
        : (source.kind === 'user' || source.kind === 'user-rpc') && source.rpcId === reference.requestId
      if (match) open.matched = true
      continue
    }
    if (payload.turn !== open.turn) continue
    if (type === 'turn/end') {
      if (open.matched) {
        const kind = field(payload.reason).kind
        const reason = typeof kind === 'string' && endReasons.has(kind) ? kind : 'unknown'
        return {
          state: reason === 'completed' ? 'completed' : 'stopped',
          turn: open.turn, startSeq: open.startSeq, endSeq: seq, reason,
          ...(open.report === undefined ? {} : { report: open.report }),
        }
      }
      open = undefined
      continue
    }
    if (open.matched && type === 'assistant/message') {
      const content = field(payload.message).content
      if (!Array.isArray(content)) continue
      const blocks = content.map(field)
      if (blocks.some(({ type }) => type === 'tool-call')) continue
      const text = blocks.flatMap((block) => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n').trim()
      if (text !== '') open.report = redactNativeText(text, 2400)
    }
  }
  return open?.matched
    ? { state: 'running', turn: open.turn, startSeq: open.startSeq, ...(open.report === undefined ? {} : { report: open.report }) }
    : { state: 'not-observed' }
}

