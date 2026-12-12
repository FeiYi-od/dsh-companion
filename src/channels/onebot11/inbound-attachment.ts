import { isIPv4 } from 'node:net'
import { downloadMediaDetailed, mimeFromMagic, type DownloadedMedia } from '../../core/media/media-fetch.ts'
import { MAX_INPUT_BYTES } from '../../core/format/chat-document.ts'
import type { InboundMedia } from './inbound.ts'
import type { OneBotTransport } from './onebot-transport.ts'

const CDN_SUFFIXES = ['qq.com', 'qq.com.cn', 'qpic.cn', 'gtimg.cn', 'qcloud.com', 'myqcloud.com', 'ftn.qq.com']

function isDownloadPort(url: URL): boolean {
  return url.port === '' || url.port === '80' || url.port === '443'
}

function isQqFtnDownload(url: URL): boolean {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !isDownloadPort(url) || !isIPv4(url.hostname)) return false
  const [a = 0, b = 0, c = 0] = url.hostname.split('.').map(Number)
  if (a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)) return false
  return /^\/(?:asn\.com\/qqdownloadftnv5|ftn_handler\/)/i.test(url.pathname)
}

function isQqDownload(url: URL): boolean {
  return isQqFtnDownload(url) || (isDownloadPort(url) &&
    CDN_SUFFIXES.some((suffix) => url.hostname === suffix || url.hostname.endsWith('.' + suffix)))
}

function identifier(value: string | undefined): string | undefined {
  if (value === undefined || value.includes('..')) return undefined
  return /^(?:[A-Za-z0-9_+={}-][A-Za-z0-9_.+={}-]{2,399}|\/[a-f0-9-]{32,36})$/iu.test(value) ? value : undefined
}

type FileAction = Pick<OneBotTransport, 'callAction'>

export async function readOneBotAttachment(
  item: InboundMedia,
  conversation: string,
  transport: FileAction | undefined,
  apiOrigin?: string,
  fetchImpl?: typeof fetch,
): Promise<DownloadedMedia | undefined> {
  const result = await readOneBotAttachmentDetailed(item, conversation, transport, apiOrigin, fetchImpl)
  return result.ok ? result.media : undefined
}

type OneBotAttachmentResult =
  | { readonly ok: true; readonly media: DownloadedMedia }
  | { readonly ok: false; readonly reason: string }

export async function readOneBotAttachmentDetailed(
  item: InboundMedia,
  conversation: string,
  transport: FileAction | undefined,
  apiOrigin?: string,
  fetchImpl?: typeof fetch,
): Promise<OneBotAttachmentResult> {
  let tooLarge = item.bytes !== undefined && item.bytes > MAX_INPUT_BYTES
  const failure = () => ({
    ok: false as const,
    reason: tooLarge ? '超过 32 MiB 上限' : '平台未提供可读取的下载链接或链接已过期',
  })
  if (tooLarge) return failure()
  const fromUrl = async (url: string | undefined, apiUrl = false) => {
    if (url === undefined) return undefined
    const result = await downloadMediaDetailed({ url }, {
      maxBytes: MAX_INPUT_BYTES,
      timeoutMs: 30_000,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
      allowUrl: (target) => isQqDownload(target) || (apiUrl && target.origin === apiOrigin),
    })
    if (result.status === 'too-large') tooLarge = true
    return result.status === 'ok' ? result.media : undefined
  }
  const direct = await fromUrl(item.url ?? item.file)
  if (direct !== undefined) return { ok: true, media: direct }
  if (transport === undefined) return failure()

  const id = identifier(item.fileId) ?? (item.kind === 'file' ? undefined : identifier(item.file))
  if (id === undefined) return failure()
  const target = /:(private|group):(\d{4,20})$/u.exec(conversation)
  if (target === null) return failure()
  const actions: { name: string; params: Record<string, unknown> }[] = []
  if (item.kind === 'file') {
    actions.push(target[1] === 'group' ? {
      name: 'get_group_file_url',
      params: { group_id: target[2], file_id: id, ...(item.busId === undefined ? {} : { busid: item.busId }) },
    } : { name: 'get_private_file_url', params: { user_id: target[2], file_id: id } })
  }
  actions.push({ name: item.kind === 'image' ? 'get_image' : 'get_file', params: { file: id } })
  for (const { name, params } of actions) {
    const result = await transport.callAction(name, params)
    if (result.kind !== 'ok' || typeof result.data !== 'object' || result.data === null) continue
    const data = result.data as Record<string, unknown>
    const base64 = data['base64']
    if (typeof base64 === 'string' && /^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) {
      if (Buffer.byteLength(base64, 'base64') > MAX_INPUT_BYTES) {
        tooLarge = true
      } else {
        const bytes = Buffer.from(base64, 'base64')
        if (bytes.length > 0) {
          const mimeType = mimeFromMagic(bytes)
          return { ok: true, media: { bytes, ...(mimeType === undefined ? {} : { mimeType }) } }
        }
      }
    }
    const url = typeof data['url'] === 'string' ? data['url'] : typeof data['file'] === 'string' ? data['file'] : undefined
    const downloaded = await fromUrl(url, true)
    if (downloaded !== undefined) return { ok: true, media: downloaded }
  }
  return failure()
}
