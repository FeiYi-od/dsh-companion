/**
 * B 站通道客户端（2026-11-10）。
 *
 * ## 这个文件在 `dsh-companion` 里的位置
 *
 * ```
 * dsh-channel-bilibili（独立插件）          ← 这一层管协议、登录、轮询
 *         ↑ HTTP 127.0.0.1:6721
 * dsh-companion/src/channels/bilibili/     ← 这个文件，只做"取消息 / 发消息"
 *         ↓
 * onMessage → 回闸 → enterTurn → 人设与记忆 → sendOutbound
 * ```
 *
 * **它不知道 B 站怎么登录**，也不需要知道 —— 那是独立插件的事。
 *
 * ## 长轮询
 *
 * 用 `GET /messages?since=<seq>&wait=25000` 挂着等，有新消息立刻返回。
 * 这比定时轮询省 CPU，也比 WebSocket 简单（而且不需要额外依赖）。
 *
 * ## 断线不影响她
 *
 * 通道没起来（插件没装 / 没登录 / 端口占用）时，`start()` 只记一条日志
 * 然后按退避重试。**绝不抛** —— B 站挂了不该让 QQ 也停。
 */

import { DEFAULT_BILIBILI_PORT } from './endpoint.ts'
import { createBilibiliHttpProfileSource } from './profile-source.ts'
import { ownBilibiliProfile, type OnlineBilibiliProfile } from './self-profile.ts'

/** 拉不到时的重试退避（毫秒）。 */
export const RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 180_000] as const

/** 长轮询等多久（毫秒）。 */
export const POLL_WAIT_MS = 25_000

/** 通道那边的一条消息（与插件 protocol.ts 的 ChannelMessage 一致）。 */
export interface RemoteMessage {
  readonly id: string
  readonly conversation: string
  readonly kind: 'dm' | 'danmaku'
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly at: string
  readonly atMe: boolean
  readonly raw?: unknown
}

/** 转成 `dsh-companion` 自己的 InboundMessage 形状。 */
export interface BilibiliInbound {
  readonly eventId: string
  readonly platform: 'bilibili'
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

export interface ChannelClientDeps {
  readonly onMessage: (message: BilibiliInbound) => void | Promise<void>
  readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly port?: number
  readonly token?: string
  readonly fetch?: typeof fetch
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface ChannelClient {
  start(): void
  resumePolling?(): boolean
  stop(): void
  /** 本端视角的健康状况（面板用）。 */
  status(): {
    readonly running: boolean
    readonly reachable: boolean
    readonly delivered: number
    readonly lastPollAt?: string
    readonly lastError?: string
    readonly port: number
    /** 通道报告的自己是谁（未登录时为空）。 */
    readonly uid?: string
    readonly uname?: string
    readonly avatarUrl?: string
    /** 通道进程本身在线（不管登没登录）。 */
    readonly channelOnline: boolean
    /** B 站账号已登录。 */
    readonly loggedIn: boolean
  }
  /** Read the connected account's public profile. No credentials enter the returned object. */
  fetchSelfProfile(): Promise<OnlineBilibiliProfile | undefined>
  /** 直接发一条（工具/面板用）。 */
  send(input: {
    readonly conversation: string
    readonly text: string
  }): Promise<{ readonly ok: true; readonly chunks: number } | { readonly ok: false; readonly reason: string }>
}

export function toInbound(message: RemoteMessage, selfUid: string): BilibiliInbound {
  return {
    eventId: message.id,
    platform: 'bilibili',
    endpointId: `bilibili-${selfUid}`,
    botUin: selfUid,
    conversation: message.conversation,
    senderId: message.senderId,
    senderName: message.senderName,
    text: message.text,
    atMe: message.atMe,
    receivedAt: message.at,
    /*
     * 图片等媒体透传给 companion —— 它会下载落盘，模型可通过 companion_media 读。
     *
     * 类型上走 `unknown` 中转：`RemoteMessage` 的形状由通道插件定义，
     * companion 这边不重复声明一遍（两处声明会漂移）。
     */
    ...((): { media?: never[] } | Record<string, never> => {
      const raw = message as unknown as { media?: unknown }
      return Array.isArray(raw.media) ? { media: raw.media as never[] } : {}
    })(),
    raw: message.raw ?? message,
  }
}

export function createChannelClient(deps: ChannelClientDeps): ChannelClient {
  const port = deps.port ?? DEFAULT_BILIBILI_PORT
  const doFetch = deps.fetch ?? fetch
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>))

  const base = `http://127.0.0.1:${String(port)}`
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(deps.token === undefined ? {} : { 'x-bilibili-token': deps.token }),
  }

  let running = false
  let stopped = false
  let since = 0
  let observedUid: string | undefined
  let observedSequence = 0
  // /messages retains the whole page until the next request acknowledges it.
  const handled = new Set<string>()
  let delivered = 0
  let selfUid = ''
  let selfProfile: OnlineBilibiliProfile | undefined
  let lastPollAt = 0
  let lastError: string | undefined
  /*
   * `channelOnline` 和 `loggedIn` 必须分开（2026-11-10）。
   *
   * 混成一个"不可达"会让面板说"通道不可达"—— 而实际上通道好好地在
   * 监听着，只是没登录 B 站账号。两者的下一步动作完全不同：
   * 前者去装/启动插件，后者去登录。
   */
  let channelOnline = false
  let loggedIn = false
  let retryIndex = 0
  let timer: unknown
  /** 防止 `stop()` 之后还在途的 fetch 把循环又续上。 */
  let generation = 0
  let inFlight: AbortController | undefined
  const isCurrent = (gen: number): boolean => !stopped && gen === generation
  const publicProfiles = createBilibiliHttpProfileSource({ fetchImpl: doFetch, timeoutMs: 3_000, requireCardUid: true })
  let legacyProfile: { readonly uid: string; readonly value: OnlineBilibiliProfile; readonly expiresAt: number } | undefined
  let profileRequest: Promise<OnlineBilibiliProfile | undefined> | undefined
  const readLegacyAccount = async (gen: number): Promise<OnlineBilibiliProfile | undefined> => {
    const response = await doFetch(`${base}/state`, { headers, redirect: 'error', signal: AbortSignal.timeout(3_000) })
    if (!response.ok) return undefined
    const payload = await response.json() as { readonly ok?: boolean; readonly data?: { readonly loggedIn?: boolean } }
    return payload.ok === true && payload.data?.loggedIn === true && isCurrent(gen)
      ? ownBilibiliProfile(payload.data) : undefined
  }

  const readSelfProfile = async (gen: number): Promise<OnlineBilibiliProfile | undefined> => {
    if (!isCurrent(gen)) return undefined
    try {
      const profile = await doFetch(`${base}/profile`, { headers, redirect: 'error', signal: AbortSignal.timeout(6_000) })
      if (!isCurrent(gen)) return undefined
      if (profile.status !== 404) {
        if (!profile.ok) return undefined
        const payload = await profile.json() as { readonly ok?: boolean; readonly data?: unknown }
        return payload.ok === true && isCurrent(gen) ? ownBilibiliProfile(payload.data) : undefined
      }
      void profile.body?.cancel().catch(() => {})

      // Older channel releases expose the authenticated account ID only through /state.
      const account = await readLegacyAccount(gen)
      if (account === undefined || account.avatarUrl !== undefined) return account
      if (legacyProfile?.uid === account.accountId && legacyProfile.expiresAt > Date.now()) return legacyProfile.value
      const publicCard = await publicProfiles.profileByMid(account.accountId)
      if (!isCurrent(gen)) return undefined
      const confirmed = await readLegacyAccount(gen)
      if (confirmed?.accountId !== account.accountId) return confirmed
      const value = publicCard?.mid === account.accountId
        ? ownBilibiliProfile({ accountId: account.accountId, nickname: publicCard.nickname, face: publicCard.face }) ?? account
        : confirmed
      legacyProfile = { uid: account.accountId, value, expiresAt: Date.now() + 60_000 }
      return value
    } catch {
      return undefined
    }
  }

  const scheduleNext = (gen: number, delayMs: number): void => {
    if (stopped || gen !== generation) return
    timer = setTimer(() => {
      timer = undefined
      void loop(gen)
    }, delayMs)
  }

  const loop = async (gen: number): Promise<void> => {
    if (!isCurrent(gen)) return
    const request = new AbortController()
    inFlight = request
    let readState = false
    const withTimeout = (ms: number): RequestInit => ({
      headers,
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(ms)]),
    })

    try {
      /* 先读一次状态 —— 顺便拿到 selfUid，也确认通道活着 */
      const stateResponse = await doFetch(`${base}/state`, withTimeout(5_000))
      if (!stateResponse.ok) throw new Error(`/state HTTP ${String(stateResponse.status)}`)
      const stateBody = (await stateResponse.json()) as {
        ok?: boolean
        data?: { uid?: string; uname?: string; avatarUrl?: string; face?: string; loggedIn?: boolean; delivered?: number }
      }
      if (!isCurrent(gen)) return
      if (stateBody.ok !== true) throw new Error('通道返回 ok=false')
      readState = true
      channelOnline = true
      loggedIn = stateBody.data?.loggedIn === true

      /*
       * **未登录也要继续取消息**（2026-11-10 修）。
       *
       * 之前这里在 `loggedIn !== true` 时直接退避 180 秒 —— 但那是错的：
       * **直播弹幕不需要登录**，观众未登录也能收弹幕。
       *
       * 表现：通道那边 `received: 4 / pending: 4`，而消费者一条都拿不到，
       * 因为它在"未登录"上睡大觉。这种"两边都正常但中间断了"最难查。
       *
       * 未登录只影响**能不能发**，不影响**能不能收**。
       */
      selfProfile = loggedIn ? ownBilibiliProfile(stateBody.data) : undefined
      selfUid = selfProfile?.accountId ?? ''
      // 当前通道用内存计数。通道重启后已交付总数会回退，旧游标不能继续使用。
      const channelDelivered = stateBody.data?.delivered
      if ((observedUid !== undefined && observedUid !== selfUid) ||
        (typeof channelDelivered === 'number' && channelDelivered < observedSequence)) {
        since = 0
        handled.clear()
        observedSequence = 0
      }
      observedUid = selfUid

      const poll = await doFetch(`${base}/messages?since=${String(since)}&wait=${String(POLL_WAIT_MS)}`, withTimeout(POLL_WAIT_MS + 10_000))
      if (!poll.ok) throw new Error(`/messages HTTP ${String(poll.status)}`)
      const pollBody = (await poll.json()) as {
        ok?: boolean
        data?: { seq?: number; messages?: readonly RemoteMessage[] }
      }
      if (!isCurrent(gen)) return
      if (pollBody.ok !== true) throw new Error('通道返回 ok=false')
      const { seq, messages } = pollBody.data ?? {}
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || !Array.isArray(messages)) {
        throw new Error('B 站通道返回无效的消息页')
      }
      if (seq < observedSequence) {
        since = 0
        handled.clear()
      }
      observedSequence = seq
      if (messages.length > 0 && seq <= since) throw new Error('B 站消息页未提供新游标')
      for (const message of messages) {
        if (!isCurrent(gen)) return
        if (typeof message?.id !== 'string' || !message.id) throw new Error('B 站消息缺少标识')
        if (handled.has(message.id)) continue
        try {
          await deps.onMessage(toInbound(message, selfUid))
        } catch (error: unknown) {
          throw new Error(`交付失败 ${message.id}：${error instanceof Error ? error.message : 'unknown'}`)
        }
        if (!isCurrent(gen)) return
        handled.add(message.id)
        delivered += 1
      }
      if (!isCurrent(gen)) return
      since = seq
      handled.clear()
      lastPollAt = Date.now()
      lastError = undefined
      retryIndex = 0

      scheduleNext(gen, 0)
    } catch (error: unknown) {
      if (!isCurrent(gen)) return
      lastError = error instanceof Error ? error.message : 'unknown'
      if (!readState) {
        channelOnline = false
        loggedIn = false
        selfUid = ''
        selfProfile = undefined
        legacyProfile = undefined
      }
      const delay = RETRY_BACKOFF_MS[Math.min(retryIndex, RETRY_BACKOFF_MS.length - 1)] ?? 180_000
      retryIndex += 1
      /*
       * 第一次失败才记 warn，后面升级成更长的退避时再记一次 ——
       * 不然每 5 秒一条日志会把真正的错误淹掉。
       */
      if (retryIndex === 1 || retryIndex === 3) {
        deps.log(
          'warn',
          `[companion:bilibili] 通道不可用（${lastError}），${String(Math.round(delay / 1000))} 秒后重试`,
        )
      }
      scheduleNext(gen, delay)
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
      retryIndex = 0
      void loop(generation)
      deps.log('info', `[companion:bilibili] 客户端已启动（目标 ${base}）`)
    },

    stop() {
      running = false
      stopped = true
      generation += 1
      inFlight?.abort()
      inFlight = undefined
      channelOnline = false
      loggedIn = false
      selfUid = ''
      selfProfile = undefined
      legacyProfile = undefined
      profileRequest = undefined
      if (timer !== undefined) {
        clearTimer(timer)
        timer = undefined
      }
    },

    status() {
      return {
        running,
        reachable: running && channelOnline && lastError === undefined && lastPollAt > 0,
        delivered,
        ...(lastPollAt === 0 ? {} : { lastPollAt: new Date(lastPollAt).toISOString() }),
        ...(lastError === undefined ? {} : { lastError }),
        port,
        ...(selfUid === '' ? {} : { uid: selfUid }),
        ...(selfProfile?.nickname === undefined ? {} : { uname: selfProfile.nickname }),
        ...(selfProfile?.avatarUrl === undefined ? {} : { avatarUrl: selfProfile.avatarUrl }),
        channelOnline,
        loggedIn,
      }
    },

    fetchSelfProfile() {
      if (profileRequest !== undefined) return profileRequest
      const current = readSelfProfile(generation)
      profileRequest = current
      void current.finally(() => {
        if (profileRequest === current) profileRequest = undefined
      })
      return current
    },

    async send(input) {
      try {
        const response = await doFetch(`${base}/send`, {
          method: 'POST',
          redirect: 'error',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ conversation: input.conversation, text: input.text }),
          signal: AbortSignal.timeout(30_000),
        })
        const body = (await response.json()) as {
          ok?: boolean
          reason?: string
          data?: { chunks?: number }
        }
        if (response.ok && body.ok === true) return { ok: true, chunks: body.data?.chunks ?? 1 }
        return { ok: false, reason: body.reason ?? '通道返回失败' }
      } catch (error: unknown) {
        return { ok: false, reason: error instanceof Error ? error.message : '发送失败' }
      }
    },
  }
}
