/**
 * 微信真实个人号通道消费者客户端（对接 `dsh-channel-wechat`，默认 127.0.0.1:6722）。
 *
 * 职责：长轮询 `/messages` 投递给 `dsh-companion` 入站流水线（含忙碌期间延后收件与撤回取消）、
 * 维护通道连接与登录状态、将出站文本/图片转发至 `/send`。
 */

export const WECHAT_RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 180_000] as const
export const WECHAT_POLL_WAIT_MS = 25_000
const DEFAULT_PORT = 6722

export interface RemoteWechatMessage {
  readonly seq?: number
  readonly msgId?: string
  readonly id?: string
  readonly conversationId?: string
  readonly conversation?: string
  readonly senderWxid?: string
  readonly senderId?: string
  readonly senderAlias?: string
  readonly senderNickname?: string
  readonly senderName?: string
  readonly isGroup?: boolean
  readonly roomId?: string
  readonly atMe?: boolean
  readonly replyToMsgId?: string
  readonly recalledMsgId?: string
  readonly text?: string
  readonly timestamp?: number
  readonly at?: string
  readonly media?: readonly unknown[]
  readonly raw?: unknown
}

export interface WechatInbound {
  readonly eventId: string
  readonly platform: 'wechat'
  readonly endpointId: string
  readonly botUin: string
  readonly conversation: string
  readonly senderId: string
  readonly senderAlias?: string
  readonly senderName: string
  readonly text: string
  readonly atMe: boolean
  readonly receivedAt: string
  readonly media?: readonly never[]
  readonly raw: unknown
}

export interface WechatRecallNotice {
  readonly platform: 'wechat'
  readonly botUin: string
  readonly conversation: string
  readonly messageId: string
  readonly senderId: string
}

export interface WechatChannelClientDeps {
  readonly onMessage: (message: WechatInbound) => void | Promise<void>
  readonly onRecall?: (notice: WechatRecallNotice) => void
  readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly port?: number
  readonly token?: string
  readonly fetch?: typeof fetch
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface WechatChannelClient {
  start(): void
  stop(): void
  status(): {
    readonly running: boolean
    readonly reachable: boolean
    readonly delivered: number
    readonly lastPollAt?: string
    readonly lastError?: string
    readonly port: number
    readonly backend?: string
    readonly uid?: string
    readonly uname?: string
    readonly alias?: string
    readonly channelOnline: boolean
    readonly loggedIn: boolean
  }
  send(input: {
    readonly conversation: string
    readonly text: string
    readonly replyTo?: string
  }): Promise<
    | { readonly ok: true; readonly status: 'acked'; readonly chunks: number }
    | { readonly ok: false; readonly status: 'uncertain' | 'failed'; readonly reason: string }
  >
}

export function toWechatInbound(message: RemoteWechatMessage, selfWxid: string): WechatInbound {
  const conversation = String(message.conversationId ?? message.conversation ?? '')
  const senderId = String(message.senderWxid ?? message.senderId ?? '')
  const senderName = String(message.senderNickname ?? message.senderName ?? senderId)
  const senderAlias = typeof message.senderAlias === 'string' && message.senderAlias.trim() !== '' ? message.senderAlias.trim() : undefined
  const eventId = String(message.msgId ?? message.id ?? `wx-${String(message.seq ?? Date.now())}`)
  const receivedAt =
    typeof message.at === 'string' && message.at !== ''
      ? message.at
      : typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
        ? new Date(message.timestamp).toISOString()
        : new Date().toISOString()

  return {
    eventId,
    platform: 'wechat',
    endpointId: `wechat-${selfWxid === '' ? 'default' : selfWxid}`,
    botUin: selfWxid,
    conversation,
    senderId,
    ...(senderAlias === undefined ? {} : { senderAlias }),
    senderName,
    text: String(message.text ?? ''),
    atMe: message.atMe === true,
    receivedAt,
    ...(Array.isArray(message.media) ? { media: message.media as never[] } : {}),
    raw: message.raw ?? message,
  }
}

export function createWechatChannelClient(deps: WechatChannelClientDeps): WechatChannelClient {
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
  let selfWxid = ''
  let selfNickname = ''
  let selfAlias = ''
  let backend = ''
  let lastPollAt = 0
  let lastError: string | undefined
  let channelOnline = false
  let loggedIn = false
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
          backend?: unknown
          loggedIn?: unknown
          connected?: unknown
          selfWxid?: unknown
          selfNickname?: unknown
          selfAlias?: unknown
          profile?: { wxid?: unknown; nickname?: unknown; alias?: unknown }
        }
      }
      if (!isCurrent(gen)) return
      if (stateBody.ok !== true) throw new Error('微信通道返回 ok=false')

      readState = true
      channelOnline = true
      const d = stateBody.data
      backend = typeof d?.backend === 'string' ? d.backend : ''
      loggedIn = d?.loggedIn === true
      const nextWxid =
        typeof d?.selfWxid === 'string'
          ? d.selfWxid
          : typeof d?.profile?.wxid === 'string'
            ? d.profile.wxid
            : ''
      if (nextWxid !== selfWxid) {
        resetCursor()
      }
      selfWxid = nextWxid
      selfNickname =
        typeof d?.selfNickname === 'string'
          ? d.selfNickname
          : typeof d?.profile?.nickname === 'string'
            ? d.profile.nickname
            : ''
      selfAlias =
        typeof d?.selfAlias === 'string'
          ? d.selfAlias
          : typeof d?.profile?.alias === 'string'
            ? d.profile.alias
            : ''

      const pollRes = await doFetch(
        `${base}/messages?since=${String(since)}&waitMs=${String(WECHAT_POLL_WAIT_MS)}`,
        fetchOptions(WECHAT_POLL_WAIT_MS + 10_000),
      )
      if (!pollRes.ok) throw new Error(`/messages HTTP ${String(pollRes.status)}`)
      const pollBody = (await pollRes.json()) as {
        ok?: boolean
        data?: {
          nextSince?: number
          seq?: number
          reset?: boolean
          resetDetected?: boolean
          messages?: readonly RemoteWechatMessage[]
          items?: readonly RemoteWechatMessage[]
        }
      }
      if (!isCurrent(gen)) return
      if (pollBody.ok !== true) throw new Error('微信 /messages 返回 ok=false')

      const payload = pollBody.data
      if (payload?.reset === true || payload?.resetDetected === true) {
        resetCursor()
      }
      const list = payload?.messages ?? payload?.items ?? []
      let maxSeq = since
      for (const rawMsg of list) {
        if (!isCurrent(gen)) return
        const seq = typeof rawMsg.seq === 'number' && Number.isSafeInteger(rawMsg.seq) ? rawMsg.seq : undefined
        if (seq !== undefined && seq > maxSeq) maxSeq = seq
        const recalledId = typeof rawMsg.recalledMsgId === 'string' ? rawMsg.recalledMsgId.trim() : ''
        if (recalledId !== '') {
          deps.onRecall?.({
            platform: 'wechat',
            botUin: selfWxid,
            conversation: String(rawMsg.conversationId ?? rawMsg.conversation ?? ''),
            messageId: recalledId,
            senderId: String(rawMsg.senderWxid ?? rawMsg.senderId ?? ''),
          })
          continue
        }
        const inbound = toWechatInbound(rawMsg, selfWxid)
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
      if (!isCurrent(gen)) return
      const advertised = payload?.nextSince ?? payload?.seq
      if (typeof advertised === 'number' && Number.isSafeInteger(advertised) && advertised >= 0) {
        since = advertised
      } else if (maxSeq > since) {
        since = maxSeq
      }

      lastPollAt = Date.now()
      lastError = loggedIn ? undefined : '微信通道在线，但尚未登录真实微信账号'
      retryIndex = 0
      scheduleNext(gen, 200)
    } catch (error: unknown) {
      if (!isCurrent(gen)) return
      if (!readState) {
        channelOnline = false
        loggedIn = false
      }
      lastError = error instanceof Error ? error.message : String(error)
      const waitMs = WECHAT_RETRY_BACKOFF_MS[Math.min(retryIndex, WECHAT_RETRY_BACKOFF_MS.length - 1)] ?? 15_000
      retryIndex += 1
      deps.log('warn', `[companion] 微信通道轮询失败（${String(waitMs)}ms 后重试）：${lastError}`)
      scheduleNext(gen, waitMs)
    } finally {
      if (inFlight === request) inFlight = undefined
    }
  }

  return {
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
        ...(backend === '' ? {} : { backend }),
        ...(selfWxid === '' ? {} : { uid: selfWxid }),
        ...(selfNickname === '' ? {} : { uname: selfNickname }),
        ...(selfAlias === '' ? {} : { alias: selfAlias }),
        channelOnline,
        loggedIn,
      }
    },

    async send(input) {
      try {
        const res = await doFetch(`${base}/send`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            conversationId: input.conversation,
            text: input.text,
            ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
          }),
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
          return { ok: false, status: 'uncertain', reason: body.data?.reason ?? body.reason ?? '微信发送回执不确定，请勿重发' }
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
          reason: isTimeout ? '微信发送超时，回执不确定，请勿重发' : msg,
        }
      }
    },
  }
}
