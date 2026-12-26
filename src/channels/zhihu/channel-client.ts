/**
 * 知乎通道的消费者客户端（2026-11-11）。
 *
 * ## 它是干什么的
 *
 * 轮询 `dsh-channel-zhihu` 的 `/messages`，把消息交给 `dsh-companion`
 * 的入站处理；同时负责把回复发回去。
 *
 * ## 和 B 站那份的区别
 *
 * 骨架一样（长轮询 + 退避 + 交付），但**状态判断是两套**：
 *
 * ```
 * B 站   loggedIn: boolean   一个字段就够（一条通道）
 * 知乎   accessScopes.web / .official   两条通道各管一摊
 * ```
 *
 * - `web`      私信 / 通知 / 评论回复 —— **读写**，这才决定"能不能聊天"
 * - `official` 搜索 / 热榜 / 创作评论 —— **只读**，挂了不影响聊天
 *
 * 所以这里的 `loggedIn` 只看 `web`。如果把 `official` 也算进去，
 * 会出现「官方通道配好了、面板说她在线上、但私信一条都发不出去」——
 * 这个 bug 在 B 站那边以另一种形式出现过（见 `channelOnline` 的注释）。
 *
 * ## 为什么不抽成通用客户端
 *
 * 两份文件的差异不止端口：状态字段、会话键前缀、可回复性判断全都不同。
 * 硬抽出来的"通用客户端"会长满 `if (platform === ...)`，
 * 那比两份 300 行的直白文件难维护得多。
 */

/** 重试退避阶梯（毫秒）。和 B 站保持一致 —— 网络抖动的恢复节奏应该一样。 */
export const RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 180_000] as const

/** 长轮询最长挂起时间。 */
export const POLL_WAIT_MS = 25_000

/** 默认端口（与通道插件一致）。 */
const DEFAULT_PORT = 6731

/** 通道侧的原始消息形状。 */
export interface RemoteMessage {
  readonly id: string
  readonly conversation: string
  readonly kind: string
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly at: string
  readonly atMe: boolean
  /** 图片等媒体（2026-11-11）。 */
  readonly media?: readonly unknown[]
  readonly raw?: unknown
}

/** 转成 `dsh-companion` 自己的 InboundMessage 形状。 */
export interface ZhihuInbound {
  readonly eventId: string
  readonly platform: 'zhihu'
  readonly endpointId: string
  readonly botUin: string
  readonly conversation: string
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly atMe: boolean
  readonly receivedAt: string
  readonly media?: readonly never[]
  readonly raw: unknown
}

/** 两条通道各自的状态。 */
export interface ZhihuScopeState {
  readonly kind: 'ok' | 'paused' | 'missing'
  readonly reason?: string
}

export interface ChannelClientDeps {
  readonly onMessage: (message: ZhihuInbound) => void | Promise<void>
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
    readonly uid?: string
    readonly uname?: string
    /** 通道进程本身在线（不管登没登录）。 */
    readonly channelOnline: boolean
    /** 网页通道可用（能收发）。 */
    readonly loggedIn: boolean
    /** 两条通道的原始状态 —— 面板要分开显示。 */
    readonly web: ZhihuScopeState
    readonly official: ZhihuScopeState
    readonly polling?: boolean
  }
  /** 直接发一条（工具/面板用）。 */
  send(input: {
    readonly conversation: string
    readonly text: string
  }): Promise<
    { readonly ok: true; readonly chunks: number } | { readonly ok: false; readonly reason: string }
  >
}

export function toInbound(message: RemoteMessage, selfUid: string): ZhihuInbound {
  return {
    eventId: message.id,
    platform: 'zhihu',
    endpointId: `zhihu-${selfUid === '' ? 'anon' : selfUid}`,
    botUin: selfUid,
    conversation: message.conversation,
    senderId: message.senderId,
    senderName: message.senderName,
    text: message.text,
    atMe: message.atMe,
    receivedAt: message.at,
    /* 媒体透传走 unknown 中转，理由同 B 站那份 */
    ...(Array.isArray(message.media) ? { media: message.media as never[] } : {}),
    raw: message.raw ?? message,
  }
}

export function createChannelClient(deps: ChannelClientDeps): ChannelClient {
  const port = deps.port ?? DEFAULT_PORT
  const doFetch = deps.fetch ?? fetch
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ??
    ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>))

  const base = `http://127.0.0.1:${String(port)}`
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(deps.token === undefined ? {} : { 'x-zhihu-token': deps.token }),
  }

  let running = false
  let stopped = false
  let since = 0
  let observedUid: string | undefined
  let observedSequence: number | undefined
  // 暂存当前页已交付的消息，失败后重读整页时只重试未完成的条目。
  const handled = new Set<string>()
  let pendingPage = false
  let delivered = 0
  let selfUid = ''
  let selfUname = ''
  let lastPollAt = 0
  let lastError: string | undefined
  /*
   * `channelOnline` 和 `loggedIn` 分开的理由同 B 站：
   * 「插件事没起」和「没登录」的下一步动作完全不同。
   */
  let channelOnline = false
  let loggedIn = false
  let polling = false
  let web: ZhihuScopeState = { kind: 'missing', reason: '还没探测' }
  let official: ZhihuScopeState = { kind: 'missing', reason: '还没探测' }
  let retryIndex = 0
  let timer: unknown
  /** 防止 `stop()` 之后还在途的 fetch 把循环又续上。 */
  let generation = 0
  let inFlight: AbortController | undefined
  const isCurrent = (gen: number): boolean => !stopped && gen === generation
  const resetCursor = (): void => {
    since = 0
    handled.clear()
    pendingPage = false
  }

  const scheduleNext = (gen: number, delayMs: number): void => {
    if (!isCurrent(gen)) return
    timer = setTimer(() => {
      if (!isCurrent(gen)) return
      timer = undefined
      void loop(gen)
    }, delayMs)
  }

  const readScope = (raw: unknown, fallback: string): ZhihuScopeState => {
    if (raw === null || typeof raw !== 'object') return { kind: 'missing', reason: fallback }
    const record = raw as { kind?: unknown; reason?: unknown }
    const kind = record.kind
    if (kind !== 'ok' && kind !== 'paused' && kind !== 'missing') {
      return { kind: 'missing', reason: fallback }
    }
    return {
      kind,
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    }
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
      /* 先读一次状态 —— 顺便确认通道活着，并拿到两条通道各自的状态 */
      const stateResponse = await doFetch(`${base}/state`, fetchOptions(5_000))
      if (!stateResponse.ok) throw new Error(`/state HTTP ${String(stateResponse.status)}`)
      const stateBody = (await stateResponse.json()) as {
        ok?: boolean
        data?: {
          uid?: unknown
          uname?: unknown
          loggedIn?: unknown
          polling?: unknown
          delivered?: unknown
          accessScopes?: { web?: unknown; official?: unknown }
        }
      }
      if (!isCurrent(gen)) return
      if (stateBody.ok !== true) throw new Error('通道返回 ok=false')

      readState = true
      channelOnline = true
      web = readScope(stateBody.data?.accessScopes?.web, '网页通道状态未知')
      official = readScope(stateBody.data?.accessScopes?.official, '官方通道状态未知')
      /*
       * **只看 web 决定 loggedIn**。
       *
       * web 管私信/通知/评论回复（读写），official 只管搜索/热榜（只读）。
       * 把 official 也算进来会出现「面板说在线、私信发不出去」。
       */
      loggedIn = stateBody.data?.loggedIn === true && web.kind === 'ok'
      polling = stateBody.data?.polling === true
      selfUid = typeof stateBody.data?.uid === 'string' ? stateBody.data.uid : ''
      selfUname = typeof stateBody.data?.uname === 'string' ? stateBody.data.uname : ''
      if (observedUid !== undefined && observedUid !== selfUid) {
        resetCursor()
        observedSequence = undefined
      }
      observedUid = selfUid
      const sequence = stateBody.data?.delivered
      if (typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0) {
        if (sequence < since || (observedSequence !== undefined && sequence < observedSequence)) resetCursor()
        observedSequence = sequence
      }

      /*
       * 未登录**不阻断**取消息。
       *
       * 理由同 B 站那条注释：通知和评论在只读状态下也能收，
       * 未登录只影响**能不能发**。在这里睡大觉会让"两边都正常但中间断了"。
       */
      const authError =
        web.kind === 'ok'
          ? undefined
          : web.kind === 'paused'
            ? `知乎网页通道暂停：${web.reason ?? '等一段时间再试，不要重启服务'}`
            : `知乎通道未登录：${web.reason ?? '去面板扫码或贴 Cookie'}`

      const poll = await doFetch(
        `${base}/messages?since=${String(since)}&wait=${String(POLL_WAIT_MS)}`,
        { ...fetchOptions(POLL_WAIT_MS + 10_000), headers: { ...headers, 'x-zhihu-consumer': 'companion-v1' } },
      )
      if (!poll.ok) throw new Error(`/messages HTTP ${String(poll.status)}`)
      const pollBody = (await poll.json()) as {
        ok?: boolean
        data?: { seq?: number; messages?: readonly RemoteMessage[]; reset?: boolean }
      }
      if (!isCurrent(gen)) return
      if (pollBody.ok !== true) throw new Error('通道返回 ok=false')
      const { seq, messages, reset } = pollBody.data ?? {}
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || !Array.isArray(messages)) {
        throw new Error('通道返回无效的消息页')
      }
      const cursorRewound = seq < since
      if (cursorRewound || (reset === true && since !== 0)) {
        resetCursor()
        observedSequence = seq
      } else {
        observedSequence = Math.max(seq, observedSequence ?? 0)
      }
      if (messages.length > 0 && seq <= since) throw new Error('通道消息页未提供新游标')
      if (messages.length === 0 && pendingPage) throw new Error('待重试的知乎消息暂未返回')
      pendingPage = messages.length > 0
      for (const message of messages) {
        if (!isCurrent(gen)) return
        if (typeof message?.id !== 'string' || message.id.length === 0) throw new Error('通道消息缺少标识')
        if (handled.has(message.id)) continue
        try {
          await deps.onMessage(toInbound(message, selfUid))
        } catch (error: unknown) {
          throw new Error(
            `交付失败 ${message.id}：${error instanceof Error ? error.message : 'unknown'}`,
          )
        }
        if (!isCurrent(gen)) return
        delivered += 1
        handled.add(message.id)
      }
      // 回退后的空页需从零重读，只有已成功交付的整页才能提交其新游标。
      if (!cursorRewound || messages.length > 0) since = seq
      handled.clear()
      pendingPage = false
      lastPollAt = Date.now()
      lastError = authError
      retryIndex = 0

      scheduleNext(gen, messages.length === 0 && !polling ? RETRY_BACKOFF_MS[0] : 0)
    } catch (error: unknown) {
      if (!isCurrent(gen)) return
      lastError = error instanceof Error ? error.message : 'unknown'
      if (!readState) {
        channelOnline = false
        loggedIn = false
        polling = false
        selfUid = ''
        selfUname = ''
      }
      const delay = RETRY_BACKOFF_MS[Math.min(retryIndex, RETRY_BACKOFF_MS.length - 1)] ?? 180_000
      retryIndex += 1
      if (retryIndex === 1 || retryIndex === 3) {
        deps.log(
          'warn',
          `[companion:zhihu] 通道不可用（${lastError}），${String(Math.round(delay / 1000))} 秒后重试`,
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
      deps.log('info', `[companion:zhihu] 客户端已启动（目标 ${base}）`)
    },

    stop() {
      running = false
      stopped = true
      generation += 1
      inFlight?.abort()
      inFlight = undefined
      channelOnline = false
      loggedIn = false
      polling = false
      selfUid = ''
      selfUname = ''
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
        ...(selfUname === '' ? {} : { uname: selfUname }),
        channelOnline,
        loggedIn,
        web,
        official,
        polling,
      }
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
