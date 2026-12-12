/**
 * 媒体下载（2026-11-10）。
 *
 * ## 为什么单独一层
 *
 * 入站消息里只有引用（`url` / `file` / `file_id`），要拿到字节必须再请求一次。
 * 这件事有三个坑，都在这里处理：
 *
 * ```text
 * 1. 三种引用形式的优先级   url > file_id > file（file 常常是本地路径，跨进程读不到）
 * 2. 大小上限              先看 Content-Length，超了立刻断，不先下完再检查
 * 3. 超时与失败           下载失败不该让整条消息处理失败 —— 返回 undefined，上层如实说"图没拿到"
 * ```
 *
 * ## 安全边界
 *
 * - 只允许 `http` / `https`（`file://` 一律拒绝，防止读本机文件）；
 * - 单次下载有硬上限（默认 20 MB），**边下边计数**，超了立刻 abort；
 * - 不跟随超过 3 次重定向（防止重定向环）。
 */


/** 下载结果。 */
export interface DownloadedMedia {
  readonly bytes: Uint8Array
  /** 从文件头猜出的 MIME（猜不出时用响应头，再猜不出返回 `undefined`）。 */
  readonly mimeType?: string
}

/** 下载选项。 */
export interface DownloadOptions {
  readonly maxBytes?: number
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
  readonly allowUrl?: (url: URL) => boolean
}

/** 默认上限 20 MB。 */
export const DEFAULT_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024

/** 默认超时 20 秒。 */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 20_000

/**
 * 按文件头猜 MIME（2026-11-10）。
 *
 * 为什么不信任响应头 / 扩展名：
 * 协议端给的 `Content-Type` 常常是 `application/octet-stream`，
 * 而扩展名来自对方 —— 两者都可能错。文件头是字节里的事实。
 *
 * 猜不出返回 `undefined`（不编默认值）。
 */
export function mimeFromMagic(bytes: Uint8Array): string | undefined {
  const b = bytes
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif'
  if (b.length >= 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf'
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'application/zip'
  /* WebM / Matroska：1A 45 DF A3 */
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm'
  /* MP4：ftyp 在 offset 4 */
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'video/mp4'
  return undefined
}

/**
 * 下载一个媒体引用。
 *
 * 失败语义：**不抛**。任何失败（URL 非法、超时、超限、网络错）都返回 `undefined`。
 * 理由：一条消息里图片下不下来，不该让整条消息处理失败 ——
 * 上层拿到 `undefined` 会如实说「图没拿到」，比抛错让整轮崩掉更有用。
 */
export async function downloadMedia(
  source: { readonly url?: string; readonly fileId?: string; readonly file?: string },
  options: DownloadOptions = {},
): Promise<DownloadedMedia | undefined> {
  const result = await downloadMediaDetailed(source, options)
  return result.status === 'ok' ? result.media : undefined
}

type MediaDownloadResult =
  | { readonly status: 'ok'; readonly media: DownloadedMedia }
  | { readonly status: 'too-large' | 'unavailable' }

export async function downloadMediaDetailed(
  source: { readonly url?: string; readonly fileId?: string; readonly file?: string },
  options: DownloadOptions = {},
): Promise<MediaDownloadResult> {
  const unavailable = { status: 'unavailable' } as const
  const tooLarge = { status: 'too-large' } as const
  const maxBytes = options.maxBytes ?? DEFAULT_DOWNLOAD_MAX_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? fetch

  /*
   * 引用优先级：url > fileId > file。
   *
   * 为什么 file 排最后：NapCat/SnowLuma 的 `file` 字段常常是**协议端本地路径**，
   * 我们在另一个进程/容器里，按自己的视角解析必然失败。
   * 只有前面两个都没有时才试它（有些端点会把 `file` 填成可访问的 URL）。
   */
  const candidate = source.url ?? source.fileId ?? source.file
  if (candidate === undefined || candidate === '') return unavailable

  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return unavailable
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return unavailable

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    let response: Response
    let redirects = 0
    for (;;) {
      if (url.username || url.password || !['http:', 'https:'].includes(url.protocol) ||
        (options.allowUrl !== undefined && !options.allowUrl(url))) return unavailable
      response = await fetchImpl(url, {
        signal: controller.signal,
        redirect: options.allowUrl === undefined ? 'follow' : 'manual',
        headers: { accept: '*/*' },
      })
      if (![301, 302, 303, 307, 308].includes(response.status) || options.allowUrl === undefined) break
      const target = response.headers.get('location')
      await response.body?.cancel()
      if (target === null || redirects++ >= 3) return unavailable
      url = new URL(target, url)
    }
    if (!response.ok) return unavailable

    /* 先看 Content-Length：超了立刻断，不先下完再检查 */
    const declared = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller.abort()
      return tooLarge
    }

    const reader = response.body?.getReader()
    if (reader === undefined) {
      /* 没有流式 body（某些 fetch 实现）：退回一次性读，读之前先判长度 */
      const buffer = new Uint8Array(await response.arrayBuffer())
      if (buffer.length > maxBytes) return tooLarge
      if (buffer.length === 0) return unavailable
      return { status: 'ok', media: { bytes: buffer, ...mimeOf(buffer, response.headers.get('content-type')) } }
    }

    /* 边下边计数：超了立刻 cancel，不把整个文件读进内存 */
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.length
      if (total > maxBytes) {
        controller.abort()
        void reader.cancel().catch(() => {})
        return tooLarge
      }
      chunks.push(value)
    }
    if (total === 0) return unavailable

    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return { status: 'ok', media: { bytes, ...mimeOf(bytes, response.headers.get('content-type')) } }
  } catch {
    return unavailable
  } finally {
    clearTimeout(timer)
  }
}

/** MIME 判定：文件头优先，响应头兜底。 */
function mimeOf(bytes: Uint8Array, contentType: string | null): { readonly mimeType?: string } {
  const fromMagic = mimeFromMagic(bytes)
  if (fromMagic !== undefined) return { mimeType: fromMagic }
  if (contentType === null) return {}
  /* `image/jpeg; charset=utf-8` → `image/jpeg` */
  const bare = contentType.split(';')[0]?.trim().toLowerCase()
  return bare === undefined || bare === '' ? {} : { mimeType: bare }
}
