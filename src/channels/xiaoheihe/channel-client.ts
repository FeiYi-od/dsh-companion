/**
 * 小黑盒真实个人号通道消费者客户端（对接 `dsh-channel-xiaoheihe`，默认 127.0.0.1:6741）。
 *
 * 职责：长轮询 `/messages` 投递给 `dsh-companion` 入站流水线（含忙碌延后收件），
 * 提供 `/send` 发信与 `/feed` / `/post` / `/profile` 只读原子读取。
 */

export const XIAOHEIHE_RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 180_000] as const
export const XIAOHEIHE_POLL_WAIT_MS = 25_000
const DEFAULT_PORT = 6741

export interface RemoteXiaoheiheMessage {
  readonly seq?: number
  readonly id?: string
  readonly conversation?: string
  readonly conversationId?: string
  readonly senderId?: string
  readonly senderName?: string
  readonly text?: string
  readonly atMe?: boolean
  readonly at?: string
  readonly timestamp?: number
  readonly raw?: unknown
}

export interface XiaoheiheInbound {
  readonly eventId: string
  readonly platform: 'xiaoheihe'
  readonly endpointId: string
  readonly botUin: string
  readonly conversation: string
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly atMe: boolean
  readonly receivedAt: string
  readonly raw: unknown
}

export interface XiaoheiheChannelClientDeps {
  readonly onMessage: (message: XiaoheiheInbound) => void | Promise<void>
  readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly port?: number
  readonly token?: string
  readonly fetch?: typeof fetch
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface XiaoheiheChannelClient {
  start(): void
  resumePolling?(): boolean
  stop(): void
  status(): {
    readonly running: boolean
    readonly reachable: boolean
    readonly delivered: number
    readonly lastPollAt?: string
    readonly lastError?: string
    readonly port: number
    readonly uid?: string
    readonly uname?: string
    readonly channelOnline: boolean
    readonly loggedIn: boolean
    readonly writeCircuitOpen?: boolean
  }
  send(input: {
    readonly conversation: string
    readonly text: string
  }): Promise<
    | { readonly ok: true; readonly status: 'acked'; readonly chunks: number }
    | { readonly ok: false; readonly status: 'uncertain' | 'failed'; readonly reason: string }
  >
}

export function toXiaoheiheInbound(message: RemoteXiaoheiheMessage, selfId: string): XiaoheiheInbound {
  const conversation = String(message.conversation ?? message.conversationId ?? '')
  const senderId = String(message.senderId ?? '')
  const senderName = String(message.senderName ?? senderId)
  const eventId = String(message.id ?? `xhh-${String(message.seq ?? Date.now())}`)
  const receivedAt =
    typeof message.at === 'string' && message.at !== ''
      ? message.at
      : typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
        ? new Date(message.timestamp).toISOString()
        : new Date().toISOString()

  return {
    eventId,
    platform: 'xiaoheihe',
    endpointId: `xiaoheihe-${selfId === '' ? 'default' : selfId}`,
    botUin: selfId,
    conversation,
    senderId,
    senderName,
    text: String(message.text ?? ''),
    atMe: message.atMe === true,
    receivedAt,
    raw: message.raw ?? message,
  }
}

export function createXiaoheiheChannelClient(deps: XiaoheiheChannelClientDeps): XiaoheiheChannelClient {
  const port = deps.port ?? DEFAULT_PORT
  const doFetch = deps.fetch ?? fetch
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>))

  const base = `http://127.0.0.1:${String(port)}`
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(deps.token === undefined || deps.token === ''
      ? {}
      : { 'x-channel-token': deps.token, authorization: `Bearer ${deps.token}` }),
  }

  let running = false
  let stopped = false
  let since = 0
  let delivered = 0
  let selfUid = ''
  let selfUname = ''
  let lastPollAt = 0
  let lastError: string | undefined
  let channelOnline = false
  let loggedIn = false
  let writeCircuitOpen = false
  let retryIndex = 0
  let timer: unknown
  let generation = 0
  let inFlight: AbortController | undefined
  const handled = new Set<string>()

  const isCurrent = (gen: number): boolean => !stopped && gen === generation
  const resetCursor = (): void => {
    since = 0
    handled.clear()
  }

  const scheduleNext = (gen: number, delayMs: number): void => {
    if (!isCurrent(gen)) return
    timer = setTimer(() => {
      if (!isCurrent(gen)) return
      timer = undefined
      void loop(gen)
    }, delayMs)
  }

  const loop = async (gen: number): Promise<void> => {
    if (!isCurrent(gen)) return
    const request = new AbortController()
    inFlight = request
    const fetchOptions = (timeoutMs: number): RequestInit => ({
      headers,
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]),
    })
    let readState = false
    try {
      const stateRes = await doFetch(`${base}/state`, fetchOptions(5_000))
      if (!stateRes.ok) throw new Error(`/state HTTP ${String(stateRes.status)}`)
      const stateBody = (await stateRes.json()) as {
        ok?: boolean
        data?: {
          loggedIn?: unknown
          heyboxId?: unknown
          uid?: unknown
          nickname?: unknown
          uname?: unknown
          writeCircuitOpen?: unknown
        }
      }
      if (!isCurrent(gen)) return
      if (stateBody.ok !== true) throw new Error('小黑盒通道返回 ok=false')

      readState = true
      channelOnline = true
      const d = stateBody.data
      loggedIn = d?.loggedIn === true
      writeCircuitOpen = d?.writeCircuitOpen === true
      const nextUid =
        typeof d?.heyboxId === 'string' ? d.heyboxId : typeof d?.uid === 'string' ? d.uid : ''
      if (nextUid !== selfUid) resetCursor()
      selfUid = nextUid
      selfUname =
        typeof d?.nickname === 'string' ? d.nickname : typeof d?.uname === 'string' ? d.uname : ''

      const pollRes = await doFetch(
        `${base}/messages?since=${String(since)}&waitMs=${String(XIAOHEIHE_POLL_WAIT_MS)}`,
        fetchOptions(XIAOHEIHE_POLL_WAIT_MS + 10_000),
      )
      if (!pollRes.ok) throw new Error(`/messages HTTP ${String(pollRes.status)}`)
      const pollBody = (await pollRes.json()) as {
        ok?: boolean
        data?: {
          nextSince?: number
          seq?: number
          reset?: boolean
          resetDetected?: boolean
          messages?: readonly RemoteXiaoheiheMessage[]
          items?: readonly RemoteXiaoheiheMessage[]
        }
      }
      if (!isCurrent(gen)) return
      if (pollBody.ok !== true) throw new Error('小黑盒 /messages 返回 ok=false')

      const payload = pollBody.data
      if (payload?.reset === true || payload?.resetDetected === true) resetCursor()
      const list = payload?.messages ?? payload?.items ?? []
      let maxSeq = since
      for (const rawMsg of list) {
        if (!isCurrent(gen)) return
        const seq = typeof rawMsg.seq === 'number' && Number.isSafeInteger(rawMsg.seq) ? rawMsg.seq : undefined
        if (seq !== undefined && seq > maxSeq) maxSeq = seq
        const inbound = toXiaoheiheInbound(rawMsg, selfUid)
        if (handled.has(inbound.eventId)) continue
        await deps.onMessage(inbound)
        if (!isCurrent(gen)) return
        handled.add(inbound.eventId)
        if (handled.size > 500) {
          const oldest = handled.values().next().value
          if (oldest !== undefined) handled.delete(oldest)
        }
        delivered += 1
      }
      const advertised = payload?.nextSince ?? payload?.seq
      if (typeof advertised === 'number' && Number.isSafeInteger(advertised) && advertised >= 0) {
        since = advertised
      } else if (maxSeq > since) {
        since = maxSeq
      }

      lastPollAt = Date.now()
      lastError = loggedIn ? undefined : '小黑盒通道在线，但尚未登录真实账号'
      retryIndex = 0
      scheduleNext(gen, 200)
    } catch (error: unknown) {
      if (!isCurrent(gen)) return
      if (!readState) {
        channelOnline = false
        loggedIn = false
      }
      lastError = error instanceof Error ? error.message : String(error)
      const waitMs = XIAOHEIHE_RETRY_BACKOFF_MS[Math.min(retryIndex, XIAOHEIHE_RETRY_BACKOFF_MS.length - 1)] ?? 15_000
      retryIndex += 1
      deps.log('warn', `[companion] 小黑盒通道轮询失败（${String(waitMs)}ms 后重试）：${lastError}`)
      scheduleNext(gen, waitMs)
    } finally {
      if (inFlight === request) inFlight = undefined
    }
  }

  return {
    // Only replace a pending backoff. Preserve cursor, dedupe set and media session.
    resumePolling() {
      if (!running || stopped || inFlight || timer === undefined) return false
      clearTimer(timer)
      timer = undefined
      void loop(++generation)
      return true
    },
    start() {
      if (running) return
      running = true
      stopped = false
      generation += 1
      void loop(generation)
    },

    stop() {
      stopped = true
      running = false
      generation += 1
      if (timer !== undefined) {
        clearTimer(timer)
        timer = undefined
      }
      inFlight?.abort()
      inFlight = undefined
    },

    status() {
      return {
        running,
        reachable: channelOnline,
        delivered,
        ...(lastPollAt > 0 ? { lastPollAt: new Date(lastPollAt).toISOString() } : {}),
        ...(lastError === undefined ? {} : { lastError }),
        port,
        ...(selfUid === '' ? {} : { uid: selfUid }),
        ...(selfUname === '' ? {} : { uname: selfUname }),
        channelOnline,
        loggedIn,
        writeCircuitOpen,
      }
    },

    async send(input) {
      try {
        const res = await doFetch(`${base}/send`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ conversation: input.conversation, conversationId: input.conversation, text: input.text }),
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          reason?: string
          data?: { status?: string; chunks?: number; reason?: string }
        }
        const receipt = body.data?.status
        if (receipt === 'uncertain') {
          return { ok: false, status: 'uncertain', reason: body.data?.reason ?? body.reason ?? '小黑盒发送回执不确定，请勿重发' }
        }
        if (res.ok && body.ok === true && (receipt === undefined || receipt === 'acked')) {
          return { ok: true, status: 'acked', chunks: typeof body.data?.chunks === 'number' ? body.data.chunks : 1 }
        }
        return { ok: false, status: 'failed', reason: body.data?.reason ?? body.reason ?? `HTTP ${String(res.status)}` }
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        return {
          ok: false,
          status: isTimeout ? 'uncertain' : 'failed',
          reason: isTimeout ? '小黑盒发送超时，回执不确定，请勿重发' : msg,
        }
      }
    },
  }
}
