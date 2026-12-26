import { requestComfy } from './comfy-local.ts'
import { cleanPng } from './png-privacy.ts'
import {parseCustomUsage} from './model-custom.ts'

export type MediaJob =
  | { kind: 'image'; prompt: string; size: string; refs: Buffer[] }
  | { kind: 'speak'; text: string; reference?:{audio:string;transcript:string} }
  | { kind: 'transcribe'; audio: Buffer; mime: string }

type Target = { baseUrl: string; key?: string; model: string; asr: string; voice: string; speed?: number; comfy?: boolean }
type Result = { ok: true; value: string } | { ok: false; reason: string; fallback: boolean }

const IMAGE_BYTES = 10 * 1024 ** 2
const IMAGE_BASE64 = 4 * Math.ceil(IMAGE_BYTES / 3)
const AUDIO_BYTES = 8 * 1024 ** 2
const TEXT_BYTES = 16 * 1024
const REJECTED = new Set([404, 405, 429, 501, 503])
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'])
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const AUDIO_EXT = new Map([
  ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'], ['audio/mp4', 'm4a'], ['audio/x-m4a', 'm4a'],
  ['audio/m4a', 'm4a'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/webm', 'webm'],
  ['audio/ogg', 'ogg'], ['audio/opus', 'opus'], ['audio/flac', 'flac'], ['audio/aac', 'aac'],
])
class TooLarge extends Error {}

function failure(reason: string, fallback = false): Result {
  return { ok: false, reason, fallback }
}

// 只在 fetch 尚未返回响应时检查系统错误码。断流、超时和普通 TypeError 都不能证明请求没有送达。
function notConnected(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 3) return false
  const e = error as { name?: string; code?: string; cause?: unknown }
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return false
  if (e.code !== undefined && !NOT_CONNECTED.has(e.code)) return false
  // 多地址连接可能同时包含拒绝与超时，不能仅凭首个错误决定是否重发。
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(cause => notConnected(cause, depth + 1))
  }
  return e.cause !== undefined ? notConnected(e.cause, depth + 1) : e.code !== undefined
}

function payload(target: Target, job: MediaJob): { path: string; body: string | FormData } {
  const { model, voice, asr } = target
  if (job.kind === 'speak') {
    const speed = target.speed && target.speed !== 1 ? { speed: target.speed } : {}
    const reference=job.reference?{reference_audio:'data:audio/wav;base64,'+job.reference.audio,reference_text:job.reference.transcript}:{}
    return { path: '/audio/speech', body: JSON.stringify({ model, voice, input: job.text, response_format: 'mp3', ...speed, ...reference }) }
  }
  if (job.kind === 'transcribe') {
    const body = new FormData()
    const mime = job.mime.split(';', 1)[0]!.trim().toLowerCase()
    body.set('model', asr)
    body.set('file', new Blob([new Uint8Array(job.audio)], { type: mime }), 'audio.' + (AUDIO_EXT.get(mime) ?? 'bin'))
    return { path: '/audio/transcriptions', body }
  }
  const fields: Record<string, string> = { model, prompt: job.prompt, size: job.size }
  // GPT Image 默认返回 Base64。只判断模型名末段，保留路由前缀原样发送。
  const modelName = model.slice(model.lastIndexOf('/') + 1)
  if (!/^gpt-image(?:-|$)/iu.test(modelName)) fields.response_format = 'b64_json'
  if (!job.refs.length) return { path: '/images/generations', body: JSON.stringify(fields) }
  const body = new FormData()
  for (const [key, value] of Object.entries(fields)) body.set(key, value)
  job.refs.forEach((ref, i) => {
    body.append('image[]', new Blob([new Uint8Array(ref)], { type: 'image/jpeg' }), `image-${i + 1}.jpg`)
  })
  return { path: '/images/edits', body }
}

// Content-Length 仅用于提前拒绝，实际限额按读取的字节计算，包括解压后的数据。
export async function readBody(response: Response, limit: number, signal: AbortSignal): Promise<Buffer> {
  const reader = response.body!.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new TooLarge()
    let bytes = Buffer.alloc(0)
    let length = 0
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return bytes.subarray(0, length)
      const end = length + value.byteLength
      if (end > limit) throw new TooLarge()
      // 小分片不逐个保存在数组中，避免分片数量放大内存消耗。
      if (end > bytes.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(end, bytes.length * 2, 16384)))
        bytes.copy(next, 0, 0, length)
        bytes = next
      }
      bytes.set(value, length)
      length = end
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function imageURL(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length % 4) return
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  if (value.length / 4 * 3 - padding > IMAGE_BYTES) throw new TooLarge()
  const bytes = Buffer.from(value, 'base64')
  // Node 的解码器容忍额外字符，回编码后必须与原串完全相同。
  if (bytes.length > IMAGE_BYTES || bytes.toString('base64') !== value) return
  if (bytes.subarray(0, 8).equals(PNG)) return 'data:image/png;base64,' + cleanPng(bytes).toString('base64')
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'data:image/jpeg;base64,' + value
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return 'data:image/webp;base64,' + value
  }
}

function audioURL(bytes: Buffer): string | undefined {
  const header = bytes.toString('latin1', 0, 4)
  if (header === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE') {
    return 'data:audio/wav;base64,' + bytes.toString('base64')
  }
  // ID3 或 MPEG-1/2/2.5 Layer III 帧头，排除保留版本及 AAC 帧。
  const flag = bytes[1] ?? 0
  if (header.startsWith('ID3') || (bytes.length >= 4 && bytes[0] === 0xff &&
      (flag & 0xe6) === 0xe2 && (flag & 0x18) !== 0x08)) {
    return 'data:audio/mpeg;base64,' + bytes.toString('base64')
  }
}

export async function requestMedia(target: Target, job: MediaJob, signal: AbortSignal,
  measured?: (usage:ReturnType<typeof parseCustomUsage>)=>void): Promise<Result> {
  const cancelled = () => failure('多媒体请求已取消或超时。')
  if (signal.aborted) return cancelled()
  if (job.kind === 'image' && target.comfy) return requestComfy(target, job, signal)
  try {
    const { path, body } = payload(target, job)
    const headers = new Headers()
    if (target.key) headers.set('Authorization', 'Bearer ' + target.key)
    if (typeof body === 'string') headers.set('Content-Type', 'application/json')
    let response: Response
    try {
      response = await fetch(target.baseUrl + path, {
        method: 'POST', body, headers, signal, redirect: 'error', credentials: 'omit',
      })
    } catch (error) {
      if (signal.aborted) return cancelled()
      return notConnected(error) ? failure('无法连接多媒体服务。', true) : failure('无法确认多媒体请求是否已送达。')
    }
    if (signal.aborted || response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => {})
      if (signal.aborted) return cancelled()
      return failure(`多媒体服务返回 HTTP ${response.status}。`, !response.redirected && REJECTED.has(response.status))
    }
    if (!response.body) return failure('多媒体服务未返回内容。')
    // Base64 外层只为 JSON 元数据预留 64 KiB，解码后另行核对图片上限。
    const limit = job.kind === 'image' ? IMAGE_BASE64 + 65536 : job.kind === 'speak' ? AUDIO_BYTES : TEXT_BYTES
    const bytes = await readBody(response, limit, signal)
    if (signal.aborted) return cancelled()
    let value: string | undefined
    if (job.kind === 'speak') {
      value = audioURL(bytes)
    } else {
      const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (json && !json.error) {
        const u=json.usage
        if(measured && u && typeof u==='object'){
          const usage=parseCustomUsage({usage:{
            prompt_tokens:u.prompt_tokens??u.input_tokens,
            completion_tokens:u.completion_tokens??u.output_tokens,
            total_tokens:u.total_tokens,
            prompt_tokens_details:u.prompt_tokens_details??u.input_tokens_details,
            prompt_cache_hit_tokens:u.prompt_cache_hit_tokens,
          }})
          try{measured(usage)}catch{/* Reporting cannot affect the media response. */}
        }
        if (job.kind === 'image' && Array.isArray(json.data)) value = imageURL(json.data[0]?.b64_json)
        if (job.kind === 'transcribe' && typeof json.text === 'string') value = json.text.trim()
      }
    }
    if (!value || (job.kind === 'transcribe' && target.key && value.includes(target.key))) {
      return failure('多媒体服务返回的内容格式无效。')
    }
    return { ok: true, value }
  } catch (error) {
    if (signal.aborted) return cancelled()
    return failure(error instanceof TooLarge ? '多媒体服务返回的内容超过大小限制。' : '无法读取多媒体服务响应。')
  }
}
