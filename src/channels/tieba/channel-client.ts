/** Public forum conversations always stay separate from direct messages. */
export interface TiebaInbound {
  readonly platform: 'tieba'
  readonly eventId: string
  readonly endpointId: string
  readonly botUin: string
  readonly senderId: string
  readonly senderName: string
  readonly atMe: boolean
  readonly conversation: string
  readonly text: string
  readonly receivedAt: string
  readonly raw: unknown
}

export function tiebaConnection() {
  const config = Number(process.env['DSH_TIEBA_PORT'])
  const port = Number.isInteger(config) && config > 0 && config < 65536 ? config : 6742
  const token = process.env['DSH_TIEBA_TOKEN']?.trim()
  const headers: Record<string,string> = token ? { 'x-channel-token': token } : {}
  return { base: 'http://127.0.0.1:' + port, headers }
}

interface State {
  loggedIn: boolean; uid?: string; uname?: string; channelOnline: boolean; mode?: string; enabled?: boolean
}
interface Entry {
  seq: number; id: string; conversation: string; senderId: string; senderName: string
  text: string; atMe: boolean; at: string
}

export function createTiebaClient(input: {
  onMessage: (message: TiebaInbound) => Promise<void>
  fetch?: typeof fetch
}) {
  const { base, headers } = tiebaConnection()
  let state: State = { loggedIn: false, channelOnline: false }
  let controller: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined
  let since = 0, retry = 0
  async function request<T>(path: string, signal: AbortSignal, timeout: number, data?: object): Promise<T> {
    const res = await (input.fetch ?? fetch)(base + path, {
      method: data ? 'POST' : 'GET', redirect: 'error', headers: { ...headers, 'content-type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), ...(data ? { body: JSON.stringify(data) } : {}),
    })
    const result = await res.json() as { ok?: boolean; data: T }
    if (!res.ok || !result.ok) throw Error('贴吧通道未确认请求')
    return result.data
  }
  async function poll(signal: AbortSignal) {
    let delay = 10_000
    try {
      const account = await request<State & { channel: string }>('/state', signal, 3500)
      if (signal.aborted || account.channel !== 'tieba') return
      if (state.uid !== account.uid) since = 0
      state = { ...account, channelOnline: true }
      if (!account.loggedIn || !account.uid || !account.enabled || account.mode !== 'mentions') return
      const list = await request<{ seq: number; messages: Entry[]; reset?: boolean; uid?: string }>(
        '/messages?since=' + since + '&waitMs=24000', signal, 29_000)
      if (signal.aborted || list.uid !== account.uid) return
      if (list.reset) since = 0
      for (const row of list.messages) {
        if (signal.aborted) return
        if (row.seq <= since || !row.atMe || row.senderId === account.uid || !row.text ||
          !/^tieba:thread:[1-9]\d{0,18}:[1-9]\d{0,18}$/u.test(row.conversation) || !row.conversation.endsWith(':' + account.uid)) continue
        await input.onMessage({
          platform: 'tieba', eventId: row.id, endpointId: 'tieba-' + account.uid, botUin: account.uid,
          senderId: row.senderId, senderName: row.senderName, conversation: row.conversation,
          atMe: true, text: row.text, receivedAt: row.at, raw: row,
        })
        since = row.seq
      }
      if (list.messages.length && !signal.aborted) {
        await request('/ack', signal, 3500, { uid: account.uid, seq: list.seq })
      }
      since = list.seq
      retry = 0
      delay = 500
    } catch {
      if (!signal.aborted) {
        state = { loggedIn: false, channelOnline: false }
        delay = Math.min(60000, 5000 * 2 ** Math.min(4, retry++))
      }
    } finally {
      if (!signal.aborted) {
        timer = setTimeout(() => { timer = undefined; void poll(signal) }, delay)
        timer.unref()
      }
    }
  }
  return {
    status: () => state,
    // Do not interrupt a draining batch or duplicate a consume-on-read stream.
    resumePolling() {
      if (!controller || timer === undefined) return false
      clearTimeout(timer)
      timer = undefined
      void poll(controller.signal)
      return true
    },
    start() {
      if (controller) return
      controller = new AbortController()
      void poll(controller.signal)
    },
    stop() {
      controller?.abort()
      controller = undefined
      clearTimeout(timer)
      timer = undefined
      state = { loggedIn: false, channelOnline: false }
    },
    async send({ conversation, text }: { conversation: string; text: string }) {
      if (!controller || !state.loggedIn || state.mode !== 'mentions' || !state.uid || !conversation.endsWith(':' + state.uid)) {
        return { ok: false as const, status: 'failed' as const, reason: '贴吧未开启提及回复' }
      }
      try {
        const result = await request<{ status: string }>('/send', controller.signal, 35000, { uid: state.uid, conversation, text })
        if (result.status !== 'acked') throw Error()
        return { ok: true as const, status: 'acked' as const, chunks: 1 }
      } catch {
        return { ok: false as const, status: 'uncertain' as const, reason: '请先检查贴吧原帖，不要自动重发' }
      }
    },
  }
}
