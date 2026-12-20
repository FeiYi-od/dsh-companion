import { createHash } from 'node:crypto'
import type { ConversationId } from '../../contracts/common.ts'
import { downloadMedia } from '../../core/media/media-fetch.ts'
import type { InboundMedia } from './inbound.ts'
import { readOneBotAttachment } from './inbound-attachment.ts'
import { conversationToAction, type OneBotTransport } from './onebot-transport.ts'
import { asRecord } from './raw-types.ts'
import type { EndpointActionOutcome } from './transport/transport.ts'

type Actions = Pick<OneBotTransport, 'callAction'>
type Sender = Pick<OneBotTransport, 'send'> | Actions
const limit = 8 * 1024 * 1024
const action = 'send_private_msg'

function privateId(conversation: string) {
  if (!/^[^:\s/\\]+:private:[1-9]\d{3,19}$/u.test(conversation)) return
  const target = conversationToAction(conversation)
  return target?.action === action ? target.id : undefined
}

// 只向协议端传不含目录、协议或转义符的媒体标识。绝不把端点返回的路径交给文件系统。
function identifier(value: string | undefined): value is string {
  return !!value && /^[A-Za-z0-9_+={}-][A-Za-z0-9_.+={}-]{0,399}$/u.test(value) &&
    !value.includes('..') && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(value)
}

// 保留 QQ 容器原样交给 prepareVoiceInput。普通语音与 AI 语音的 SILK 前缀分别为 02 和 03。
function nativeRecord(bytes: Buffer) {
  const offset = bytes[0] === 2 || bytes[0] === 3 ? 1 : 0
  return (bytes.length > offset + 9 && bytes.toString('latin1', offset, offset + 9) === '#!SILK_V3') ||
    (bytes.length > 6 && bytes.toString('latin1', 0, 6) === '#!AMR\n') ||
    (bytes.length > 9 && bytes.toString('latin1', 0, 9) === '#!AMR-WB\n')
}

function supported(bytes: Buffer, inbound: boolean) {
  if (bytes.length < 4 || bytes.length > limit) return false
  const head = bytes.toString('latin1', 0, 4)
  const flag = bytes[1]!
  if (head === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE') return true
  if (head.startsWith('ID3') || (bytes[0] === 0xff && (flag & 0xe6) === 0xe2 && (flag & 0x18) !== 8)) return true
  return inbound && (nativeRecord(bytes) || head === 'OggS' || bytes.readUInt32BE(0) === 0x1a45dfa3 ||
    bytes.toString('latin1', 4, 8) === 'ftyp')
}

function decode(value: unknown, bare = false) {
  if (typeof value !== 'string') return
  const encoded = value.replace(/^(?:base64:\/\/|data:audio\/[\w.+-]+;base64,)/iu, '')
  if ((!bare && encoded === value) || encoded.length > Math.ceil(limit / 3) * 4 ||
    encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) ||
    Buffer.byteLength(encoded, 'base64') > limit) return
  const bytes = Buffer.from(encoded, 'base64')
  return supported(bytes, true) ? bytes : undefined
}

// OneBot 的 callAction/send 不接收 AbortSignal。取消后不再等待或发起后续动作，
// 仍接住迟到的拒绝，已交给端点的发送按未决处理。
async function interruptible<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return work
  let abort!: () => void
  const cancelled = new Promise<undefined>(resolve => { abort = () => resolve(undefined) })
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try { return await Promise.race([work, cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

// 通用附件允许 32 MiB。语音在读取响应流时就限制为 8 MiB，不能等下载完成再截断。
function voiceFetch(signal?: AbortSignal): typeof fetch {
  return async (url, init) => {
    const combined = signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal
    const response = await fetch(url, { ...init, signal: combined })
    if (!response.ok || !response.body) return response
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body.cancel()
      throw new Error('语音超过 8 MiB')
    }
    let size = 0
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength
        if (size > limit) throw new Error('语音超过 8 MiB')
        controller.enqueue(chunk)
      },
    }))
    return new Response(stream, { headers: response.headers, status: response.status })
  }
}

export async function readQQVoice(
  item: InboundMedia, conversation: string, transport: Actions | undefined,
  apiOrigin: string | undefined, signal?: AbortSignal,
): Promise<Buffer | undefined> {
  if (item.kind !== 'audio' || !privateId(conversation) || signal?.aborted || (item.bytes ?? 0) > limit) return
  const ids = [...new Set([item.file, item.fileId].filter(identifier))]
  const fetchImpl = voiceFetch(signal)
  const visited = new Set<string>()
  async function attachment(value: unknown, fromApi: boolean) {
    if (signal?.aborted || typeof value !== 'string') return
    if (!/^https?:\/\//iu.test(value)) return decode(value)
    const url = URL.parse(value)
    if (!url || url.username || url.password || visited.has(url.href)) return
    // 聊天中提供的 URL 只允许原有 QQ 下载白名单。仅端点回执能使用 API 同源链接。
    const local = fromApi && url.origin === apiOrigin
    if (url.origin === apiOrigin && !local) return
    visited.add(url.href)
    const media = local
      ? await downloadMedia({ url: url.href }, { maxBytes: limit, fetchImpl, allowUrl: next => next.origin === apiOrigin })
      : await readOneBotAttachment({ kind: 'audio', url: url.href }, conversation, undefined, undefined, fetchImpl)
    if (!media || signal?.aborted || media.bytes.length > limit) return
    const bytes = Buffer.from(media.bytes.buffer, media.bytes.byteOffset, media.bytes.byteLength)
    return supported(bytes, true) ? bytes : undefined
  }
  async function request(file: string, format?: 'mp3' | 'wav') {
    if (!transport || signal?.aborted) return
    try {
      const reply = await interruptible(format
        ? transport.callAction('get_record', { file, out_format: format })
        : transport.callAction('get_file', { file }), signal)
      if (signal?.aborted || reply?.kind !== 'ok' || reply.retcode !== 0 ||
          (reply.status !== 'ok' && reply.status !== null)) return
      const data = asRecord(reply.data)
      if (!data) return
      // SnowLuma 的 file_size 是原件大小。转码字节在 base64，file 与 url 均指回原件。
      const converted = format && data.out_format === format
      const large = Number(data.file_size) > limit
      if (large && !converted) return
      const bytes = decode(data.base64, true)
      if (bytes || large) return bytes
      return await attachment(data.url, true) ?? await attachment(data.file, true)
    } catch { return undefined }
  }
  let original: Buffer | undefined
  for (const format of ['mp3', 'wav'] as const) {
    for (const id of ids) {
      const bytes = await request(id, format)
      if (signal?.aborted) return
      if (bytes && !nativeRecord(bytes)) return bytes
      original ??= bytes
    }
  }
  if (original) return original
  for (const id of ids) {
    const bytes = await request(id)
    if (signal?.aborted) return
    if (bytes) return bytes
  }
  const direct = await attachment(item.url, false) ?? await attachment(item.file, false)
  return signal?.aborted ? undefined : direct
}

function failure(message: string): EndpointActionOutcome {
  return { action, kind: 'failed', httpStatus: 0, retcode: null, status: null, elapsedMs: 0,
    echo: null, dataPresent: false, failure: { code: 'invalid-action', message } }
}

function uncertain(reason: EndpointActionOutcome['uncertainReason'], elapsedMs: number): EndpointActionOutcome {
  return { action, kind: 'uncertain', httpStatus: 0, retcode: null, status: null, elapsedMs,
    echo: null, dataPresent: false, uncertainReason: reason ?? 'bad-envelope' }
}

function receipt(reply: EndpointActionOutcome): EndpointActionOutcome {
  if (reply.kind === 'uncertain') return reply
  if (reply.status === 'async' || reply.httpStatus >= 500) return uncertain('bad-envelope', reply.elapsedMs)
  if (reply.kind === 'failed') return reply
  // OneBot 的 message_id 可以是负数。占位信封、零和精度已丢失的数字均不能证明送达。
  const id = asRecord(reply.data)?.message_id
  const valid = typeof id === 'number' ? Number.isSafeInteger(id) && id !== 0 :
    typeof id === 'string' && /^-?[1-9]\d{0,23}$/u.test(id)
  if (reply.kind !== 'ok' || !reply.dataPresent || !valid || reply.retcode !== 0 ||
      (reply.status !== 'ok' && reply.status !== null) || reply.httpStatus < 200 || reply.httpStatus >= 300 ||
      reply.action !== action) return uncertain('bad-envelope', reply.elapsedMs)
  return { ...reply, data: { message_id: id } }
}

// 以端点实例、会话和内容合并并发调用。只保留摘要与回执，不缓存录音。
type Delivery = { until: number; result: Promise<EndpointActionOutcome> }
const deliveries = new WeakMap<Sender, Map<string, Delivery>>()

export async function sendQQVoice(
  conversation: string, transport: Sender | undefined, audio: Buffer, signal?: AbortSignal,
): Promise<EndpointActionOutcome> {
  if (!Buffer.isBuffer(audio) || !supported(audio, false)) return failure('仅支持不超过 8 MiB 的 MP3 或 WAV 语音')
  return sendPrivateMedia('record', conversation, transport, audio, signal)
}

export async function sendQQPhoto(
  conversation: string, transport: Sender | undefined, image: Buffer, signal?: AbortSignal,
): Promise<EndpointActionOutcome> {
  if (!Buffer.isBuffer(image) || image.length < 12 || image.length > 10 * 1024 * 1024 ||
    !(image.readUInt16BE(0) === 0xffd8 || image.subarray(0,8).toString('hex') === '89504e470d0a1a0a' ||
      image.toString('latin1',0,4) === 'RIFF' && image.toString('latin1',8,12) === 'WEBP')) return failure('不支持的图片格式')
  return sendPrivateMedia('image', conversation, transport, image, signal)
}

async function sendPrivateMedia(
  type: 'record' | 'image', conversation: string, transport: Sender | undefined, data: Buffer, signal?: AbortSignal,
): Promise<EndpointActionOutcome> {
  const id = privateId(conversation)
  if (!id || !transport) return failure('缺少可用的 QQ 私聊目标或端点')
  if (signal?.aborted) return failure('附件发送已取消，未提交')
  const key = conversation + ':' + type + ':' + createHash('sha256').update(data).digest('hex')
  const cache = deliveries.get(transport) ?? new Map<string, Delivery>()
  deliveries.set(transport, cache)
  const started = Date.now()
  for (const [k, value] of cache) if (value.until <= started) cache.delete(k)
  const existing = cache.get(key)
  if (existing) return existing.result

  const raw = { type, data: { file: 'base64://' + data.toString('base64') } }
  const deliver = async (): Promise<EndpointActionOutcome> => {
    try {
      // 完整传输走 send，保留登录账号不符时的拦截。仅提供 action 的适配器直接发原生段。
      const work = 'send' in transport ? transport.send({
        intentKey: key, conversationId: conversation as ConversationId,
        platform: conversation.startsWith('napcat:') ? 'qq-napcat' : 'qq-snowluma',
        segments: [{ type, raw }], producedBy: 'conversation', createdAt: new Date(started).toISOString(),
      }) : transport.callAction(action, { user_id: id, message: [raw] })
      const reply = await interruptible(work, signal)
      return reply ? receipt(reply) : uncertain('connection-reset', Date.now() - started)
    } catch { return uncertain('connection-reset', Date.now() - started) }
  }
  const entry = { until: Infinity, result: deliver() }
  cache.set(key, entry)
  const result = await entry.result
  if (result.kind === 'failed') cache.delete(key)
  else entry.until = Date.now() + (result.kind === 'uncertain' ? 600_000 : 5_000)
  return result
}
