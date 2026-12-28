/**
 * 微信真实个人号通道消费者客户端（对接 `dsh-channel-wechat`，默认 127.0.0.1:6722）。
 *
 * 职责：长轮询 `/messages` 投递给 `dsh-companion` 入站流水线（含忙碌期间延后收件与撤回取消）、
 * 维护通道连接与登录状态、将出站文本/图片转发至 `/send`。
 */

import { createHash } from 'node:crypto'
import type { InboundMedia } from '../onebot11/inbound.ts'

const MAX_VOICE_BYTES = 8 * 1024 * 1024
const VOICE_UNCERTAIN = '微信语音回执不确定，请勿重发或补发文本'
const VOICE_UNAVAILABLE = '当前微信通道不支持原生语音或账号不可用'
const MAX_PHOTO_BYTES = 10 * 1024 * 1024
const PHOTO_UNAVAILABLE = '当前微信通道不支持单图发送或账号不可用'
const PHOTO_UNCERTAIN = '微信图片回执不确定，请勿重发'
export const WECHAT_RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 180_000] as const
export const WECHAT_POLL_WAIT_MS = 25_000
const DEFAULT_PORT = 6722

export interface RemoteWechatMessage {
  readonly selfWxid?: string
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
  readonly media?: readonly unknown[] | Readonly<Record<string, unknown>>
  readonly raw?: unknown
}

export interface WechatInbound {
  readonly replyToMsgId?: string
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
  readonly media?: readonly InboundMedia[]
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

export type WechatReceipt =
  | { readonly ok: true; readonly status: 'acked'; readonly chunks: number }
  | { readonly ok: false; readonly status: 'uncertain' | 'failed'; readonly reason: string }

interface MediaScope {
  readonly conversation: string
  readonly accountId: string
  readonly signal?: AbortSignal
}

export interface WechatChannelClient {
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
  }): Promise<WechatReceipt>
  readVoice(input: MediaScope & { messageId: string }): Promise<Buffer | undefined>
  sendVoice(input: MediaScope & { audio: Buffer; mime: string; requestId: string }): Promise<WechatReceipt>
  sendPhoto?(input: MediaScope & { image: Buffer; mime: string; requestId: string }): Promise<WechatReceipt>
}

function matchesPhoto(image: Buffer, mime: string): boolean {
  if (!Buffer.isBuffer(image) || image.length < 12 || image.length > MAX_PHOTO_BYTES) return false
  switch (mime.toLowerCase()) {
    case 'image/jpeg': return image.readUIntBE(0, 3) === 0xffd8ff && image.readUInt16BE(image.length - 2) === 0xffd9
    case 'image/png': return image.toString('hex', 0, 8) === '89504e470d0a1a0a'
    case 'image/webp': return image.toString('latin1', 0, 4) === 'RIFF' && image.toString('latin1', 8, 12) === 'WEBP'
    default: return false
  }
}

function privatePeer(conversation: string): string | undefined {
  return /^wechat:dm:([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127})$/u.exec(conversation)?.[1]
}

function validVoiceId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 512 && id !== '.' && id !== '..' &&
    !/[\s/\\\u0000-\u001f\u007f]/u.test(id)
}

async function readWave(response: Response): Promise<Buffer | undefined> {
  if (!response.body || response.status !== 200 || Number(response.headers.get('content-length')) > MAX_VOICE_BYTES ||
    !/^audio\/(?:x-)?wav(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > MAX_VOICE_BYTES) {
        await reader.cancel()
        return
      }
      chunks.push(value)
    }
    const audio = Buffer.concat(chunks, length)
    if (audio.toString('latin1', 0, 4) === 'RIFF' && audio.toString('latin1', 8, 12) === 'WAVE') return audio
  } finally {
    reader.releaseLock()
  }
}

export function toWechatInbound(message: RemoteWechatMessage, selfWxid: string): WechatInbound {
  const conversation = String(message.conversationId ?? message.conversation ?? '')
  const senderId = String(message.senderWxid ?? message.senderId ?? '')
  const senderName = String(message.senderNickname ?? message.senderName ?? senderId)
  const senderAlias = typeof message.senderAlias === 'string' && message.senderAlias.trim() !== '' ? message.senderAlias.trim() : undefined
  const eventId = String(message.msgId ?? message.id ?? `wx-${String(message.seq ?? Date.now())}`)
  const sourceId = message.msgId ?? message.id
  const raw = message.raw as { type?: unknown; msgType?: unknown; MsgType?: unknown; direction?: unknown } | undefined
  const parts: readonly unknown[] = Array.isArray(message.media) ? message.media : [message.media]
  const voice = (raw?.type ?? raw?.msgType ?? raw?.MsgType) === 34 ||
    parts.some(part => {
      const kind = (part as { kind?: unknown } | undefined)?.kind
      return kind === 'voice' || kind === 'audio'
    })
  // 旧通道可能只有 raw.type，新通道只传引用。绝不采用附件 URL、内联字节或合成事件号。
  const peer = privatePeer(conversation)
  const voiceRef = voice && validVoiceId(sourceId) && peer && !message.isGroup && !message.roomId &&
    senderId === peer && senderId !== selfWxid && !!selfWxid && raw?.direction !== 'outgoing' &&
    (!message.selfWxid || message.selfWxid === selfWxid) && !message.recalledMsgId
  const media: readonly InboundMedia[] | undefined = voice
    ? voiceRef ? [{ kind: 'audio', fileId: sourceId }] : undefined
    : Array.isArray(message.media) ? message.media as InboundMedia[] : undefined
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
    text: voice ? '[语音]' : String(message.text ?? ''),
    ...(message.replyToMsgId?{replyToMsgId:String(message.replyToMsgId)}:{}),
    atMe: message.atMe === true,
    receivedAt,
    ...(media ? { media } : {}),
    raw: voice ? { msgType: 34 } : message.raw ?? message,
  }
}

export function createWechatChannelClient(deps: WechatChannelClientDeps): WechatChannelClient & Required<Pick<WechatChannelClient, 'sendPhoto'>> {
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
  let cursorOwner = ''
  const accountHeaders = () => selfWxid
    ? { ...headers, 'x-wechat-account': createHash('sha256').update(selfWxid).digest('hex') }
    : headers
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
  let mediaSession = new AbortController()
  const suspendAccount = (): void => {
    if (selfWxid) {
      mediaSession.abort()
      mediaSession = new AbortController()
    }
    loggedIn = false
    selfWxid = ''
    selfNickname = ''
    selfAlias = ''
  }
  const canUseMedia = (input: MediaScope) => {
    const target = privatePeer(input.conversation)
    return !stopped && !input.signal?.aborted && !!target && target !== input.accountId &&
      /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/u.test(input.accountId) &&
      (!running || (loggedIn && channelOnline && selfWxid === input.accountId))
  }
  const mediaRequest = (path: 'voice/send' | 'voice/read' | 'photo/send', input: MediaScope, fields: Record<string, string>, signal: AbortSignal) =>
    doFetch(base + '/' + path, {
      method: 'POST', redirect: 'error', signal,
      headers: { ...headers, accept: path === 'voice/read' ? 'audio/wav' : 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: input.conversation, accountId: input.accountId, ...fields }),
    })
  const mediaSignal = (input: MediaScope, ms: number) => AbortSignal.any([
    mediaSession.signal, AbortSignal.timeout(ms), ...(input.signal ? [input.signal] : []),
  ])
  const failed = (reason: string): WechatReceipt => ({ ok: false, status: 'failed', reason })
  const photos = new Map<string, { digest: string; result: Promise<WechatReceipt> }>()
  const submitMedia = async (path: 'voice/send' | 'photo/send', input: MediaScope,
    fields: Record<string, string>): Promise<WechatReceipt> => {
    const photo = path === 'photo/send'
    const unavailable = photo ? PHOTO_UNAVAILABLE : VOICE_UNAVAILABLE
    const uncertain: WechatReceipt = { ok: false, status: 'uncertain', reason: photo ? PHOTO_UNCERTAIN : VOICE_UNCERTAIN }
    const signal = mediaSignal(input, 33_000)
    try {
      const res = await mediaRequest(path, input, fields, signal)
      if (signal.aborted) return uncertain
      if ([404, 405, 501].includes(res.status)) return failed(unavailable)
      if (res.status >= 400 && res.status < 500 && ![408,409].includes(res.status)) {
        return failed('微信通道拒绝了媒体请求（HTTP ' + res.status + '）')
      }
      if (!res.ok) return uncertain
      const reply = await res.json() as { ok?: boolean; data?: { status?: string; reason?: string } }
      if (signal.aborted) return uncertain
      if (reply.ok === true && reply.data?.status === 'acked') return { ok: true, status: 'acked', chunks: 1 }
      if (reply.ok === false && reply.data?.status === 'failed') {
        return failed(photo ? '微信图片发送失败' : reply.data.reason || '微信语音发送失败')
      }
      return uncertain
    } catch (error) {
      if ((error as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED') return failed(unavailable)
      return uncertain
    }
  }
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
          lastError?: unknown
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
      const nextWxid =
        typeof d?.selfWxid === 'string'
          ? d.selfWxid
          : typeof d?.profile?.wxid === 'string'
            ? d.profile.wxid
            : ''
      // A reachable loopback server may have a stopped backend or a signed-out account.
      // Do not drain (and implicitly acknowledge) its inbox until the owner is known.
      if (d?.connected === false || d?.loggedIn !== true || !nextWxid.trim()) {
        suspendAccount()
        lastError = typeof d?.lastError === 'string' && /安全限制|安全提醒/u.test(d.lastError)
          ? '微信出现安全提醒，已暂停收发'
          : d?.connected === false ? '微信个人号后端未连接' : '微信个人号未登录或身份尚未确认'
        retryIndex = 0
        scheduleNext(gen, 30_000)
        return
      }
      if (selfWxid && nextWxid !== selfWxid) suspendAccount()
      if (cursorOwner !== nextWxid) {
        resetCursor()
        cursorOwner = nextWxid
      }
      loggedIn = true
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
        { ...fetchOptions(WECHAT_POLL_WAIT_MS + 10_000), headers: accountHeaders() },
      )
      if (pollRes.status === 409 && isCurrent(gen)) {
        suspendAccount()
        lastError = '微信账号已变化，正在重新核对'
        scheduleNext(gen, 1000)
        return
      }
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
        if (rawMsg.selfWxid && rawMsg.selfWxid !== selfWxid) continue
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
      lastError = undefined
      retryIndex = 0
      scheduleNext(gen, 200)
    } catch (error: unknown) {
      if (!isCurrent(gen)) return
      if (!readState) {
        channelOnline = false
        suspendAccount()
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
      if (mediaSession.signal.aborted) mediaSession = new AbortController()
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
      suspendAccount()
      channelOnline = false
      mediaSession.abort()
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

    async readVoice(input) {
      if (!canUseMedia(input) || !validVoiceId(input.messageId)) return
      const signal = mediaSignal(input, 20_000)
      try {
        const response = await mediaRequest('voice/read', input, { messageId: input.messageId }, signal)
        const audio = await readWave(response)
        if (!signal.aborted && canUseMedia(input)) return audio
      } catch {
        return undefined
      }
    },

    async sendVoice(input) {
      if (!canUseMedia(input)) return failed(VOICE_UNAVAILABLE)
      if (!input.requestId.trim() || input.requestId.length > 512 || !Buffer.isBuffer(input.audio) ||
        input.audio.length < 12 || input.audio.length > MAX_VOICE_BYTES || input.mime.length > 128 ||
        !/^audio\/(?:mpeg|mp3|wav|wave|x-wav)(?:;|$)/iu.test(input.mime)) return failed('微信语音需要限额内的 MP3 或 WAV 和请求 ID')
      return submitMedia('voice/send', input, {
        requestId: input.requestId, audioBase64: input.audio.toString('base64'), mime: input.mime,
      })
    },

    async sendPhoto(input) {
      if (!canUseMedia(input)) return failed(PHOTO_UNAVAILABLE)
      if (!input.requestId.trim() || input.requestId.length > 512 || !matchesPhoto(input.image, input.mime)) {
        return failed('微信图片需要请求 ID 和不超过 10 MiB 的单张 JPEG、PNG 或 WebP')
      }
      // 主插件选择已绑定的主人。只向该私聊投递，通道断开后也不重发同一请求。
      const key = JSON.stringify([input.accountId, input.conversation, input.requestId])
      const digest = createHash('sha256').update(input.image).digest('hex')
      const prior = photos.get(key)
      if (prior) return prior.digest === digest ? prior.result : { ok: false, status: 'uncertain', reason: PHOTO_UNCERTAIN }
      const result = submitMedia('photo/send', input, {
        requestId: input.requestId, imageBase64: input.image.toString('base64'), mime: input.mime,
      })
      photos.set(key, { digest, result })
      if (photos.size > 256) photos.delete(photos.keys().next().value!)
      return result
    },

    async send(input) {
      if (stopped || (running && (!loggedIn || !selfWxid || !channelOnline))) {
        return { ok: false, status: 'failed', reason: '微信个人号未就绪，未提交消息' }
      }
      try {
        const res = await doFetch(`${base}/send`, {
          method: 'POST',
          headers: { ...accountHeaders(), 'content-type': 'application/json' },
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
