/** Login and message delivery are independent. A new login never opts into replies. */
export interface DouyinInbound {
  readonly platform: 'douyin'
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

export function douyinConnection() {
  const token = process.env['DSH_DOUYIN_TOKEN']?.trim()
  const headers: Record<string, string> = token ? { 'x-douyin-token': token } : {}
  return { base: 'http://127.0.0.1:6732', headers }
}

interface Entry {
  id: string
  conversation: string
  senderId: string
  senderName: string
  text: string
  atMe: boolean
  at: string
}

interface Status { loggedIn: boolean; uid?: string; relay?: boolean; port?: number }

export function createDouyinClient(input: {
  onMessage: (message: DouyinInbound) => Promise<void>
  fetch?: typeof fetch
}) {
  const { base, headers } = douyinConnection()
  let state: Status = { loggedIn: false }
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  async function request<T>(path: string, signal: AbortSignal, timeout: number, data?: object): Promise<T> {
    const response = await (input.fetch ?? fetch)(base + path, {
      method: data ? 'POST' : 'GET', redirect: 'error',
      headers: { ...headers, 'content-type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      ...(data ? { body: JSON.stringify(data) } : {}),
    })
    const result = await response.json() as { ok?: boolean; data: T }
    if (!response.ok || !result.ok) throw Error('抖音通道未确认请求')
    return result.data
  }

  async function poll(signal: AbortSignal) {
    let delay = 5000
    try {
      const account = await request<Status>('/state', signal, 3500)
      if (signal.aborted) return
      const uid = account.uid
      if (!account.loggedIn || !account.relay || !uid || !/^\d{1,24}$/u.test(uid) || account.port !== 6732) {
        state = { loggedIn: false }
        return
      }
      state = { loggedIn: true, uid }
      // This plugin consumes its queue on read. Never advance a second cursor.
      const batch = await request<{ messages: Entry[] }>('/messages?since=0&waitMs=20000&uid=' + uid, signal, 26_000)
      for (const row of batch.messages) {
        if (signal.aborted) return
        const match = /^douyin:(dm|group):([a-zA-Z0-9_-]{1,100})$/u.exec(row.conversation)
        if (!match || !row.text || !row.id || !/^\d{1,24}$/u.test(row.senderId) ||
            row.senderId === uid || !row.atMe) continue
        // pickFriend needs the sender's UID, never an IM thread ID.
        const target = match[1] === 'dm' ? row.senderId : match[2]
        await input.onMessage({
          platform: 'douyin', eventId: row.id, endpointId: 'douyin-' + uid, botUin: uid,
          senderId: row.senderId, senderName: row.senderName,
          conversation: 'douyin:' + match[1] + ':' + uid + ':' + target,
          atMe: row.atMe, text: row.text, receivedAt: row.at, raw: row,
        })
      }
      delay = 400
    } catch {
      if (!signal.aborted) state = { loggedIn: false }
      delay = 12_000
    } finally {
      if (!signal.aborted) {
        timer = setTimeout(() => { void poll(signal) }, delay)
        timer.unref()
      }
    }
  }

  return {
    status: () => state,
    start() {
      if (controller) return
      controller = new AbortController()
      void poll(controller.signal)
    },
    stop() {
      controller?.abort()
      controller = undefined
      clearTimeout(timer)
      state = { loggedIn: false }
    },
    async send({ conversation, text }: { conversation: string; text: string }) {
      const match = /^douyin:(dm|group):(\d{1,24}):([a-zA-Z0-9_-]{1,100})$/u.exec(conversation)
      if (!controller || !state.loggedIn || !match || !state.uid || match[2] !== state.uid) {
        return { ok: false as const, status: 'failed' as const, reason: '抖音账号不匹配或未开启回复' }
      }
      try {
        const result = await request<{ chunks: number }>('/send', controller.signal, 35_000, {
          uid: state.uid, conversation: 'douyin:' + match[1] + ':' + match[3], text,
        })
        return { ok: true as const, status: 'acked' as const, chunks: result.chunks }
      } catch {
        return { ok: false as const, status: 'uncertain' as const, reason: '请检查抖音发送记录，避免重复发送' }
      }
    },
  }
}
