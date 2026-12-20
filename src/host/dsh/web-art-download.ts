import type { Readable } from 'node:stream'
import { crc32, createInflate } from 'node:zlib'
import type { BrowserContext, Download } from 'playwright'
import { bytes as decodeBase64 } from './media-bytes.ts'

type Provider = 'chatgpt' | 'gemini'
type Mime = 'image/png' | 'image/jpeg' | 'image/webp'
type Raster = { mime: Mime; width: number; height: number }

const limit = 6 * 1024 ** 2
const maxSide = 4096 // 与 video-understanding 的栅格图片上限一致
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('invalid image download')
}

// blob 只剥一层，核对创建它的 HTTPS 源。图床不能作为发起下载的页面。
function source(raw: string, provider: Provider, image: boolean) {
  const blob = image && raw.startsWith('blob:')
  const value = blob ? raw.slice(5) : raw
  check(/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/iu.test(value) && !/[\\\s\u0000-\u001f\u007f]/u.test(value))
  const url = new URL(value)
  check(url.protocol === 'https:' && !url.username && !url.password && !url.port)
  if (blob) check(/^\/[\w-]+$/u.test(url.pathname) && !url.search)
  const host = url.hostname
  if (provider === 'chatgpt') {
    check(host === 'chatgpt.com' || image && (host === 'cdn.oaistatic.com' ||
      host === 'oaiusercontent.com' || host.endsWith('.oaiusercontent.com')))
  } else {
    check(provider === 'gemini' && (host === 'gemini.google.com' || image && /^lh\d+\.googleusercontent\.com$/u.test(host)))
  }
  return url.origin
}

async function readImage(stream: Readable) {
  // 只读 Playwright 的流，不信任文件名，也不通过路径重新打开文件。
  const bytes = Buffer.allocUnsafe(limit)
  let size = 0
  for await (const part of stream) {
    check(part instanceof Uint8Array && size + part.byteLength <= limit)
    bytes.set(part, size)
    size += part.byteLength
  }
  check(size > 0 && stream.readableEnded)
  return bytes.subarray(0, size)
}

function raster(mime: Mime, width: number, height: number): Raster {
  check(width > 0 && height > 0 && width <= maxSide && height <= maxSide)
  return { mime, width, height }
}

// 每个非空扫描行有一个滤波字节。Adam7 的七遍扫描分别按各自的步长和行宽取整。
function pngLength(header: Buffer, { width, height }: Raster) {
  const depth = header[24]!, color = header[25]!
  const channels = [1, 0, 3, 1, 2, 0, 4][color]
  check(channels && [1, 2, 4, 8, 16].includes(depth) && (depth >= 8 || channels === 1) && !(color === 3 && depth === 16))
  check(header[26] === 0 && header[27] === 0 && (header[28] === 0 || header[28] === 1))
  const pass = (x: number, y: number, dx: number, dy: number) => {
    if (width <= x || height <= y) return 0
    const columns = Math.ceil((width - x) / dx)
    return Math.ceil((height - y) / dy) * (1 + Math.ceil(columns * channels * depth / 8))
  }
  if (!header[28]) return pass(0, 0, 1, 1)
  return pass(0, 0, 8, 8) + pass(4, 0, 8, 8) + pass(0, 4, 4, 8) + pass(2, 0, 4, 4) +
    pass(0, 2, 2, 4) + pass(1, 0, 2, 2) + pass(0, 1, 1, 2)
}

// 在解码器分配像素内存之前校验尺寸和容器边界。浏览器可能容忍截断或尾随内容。
async function png(bytes: Buffer) {
  const info = raster('image/png', bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  const expected = pngLength(bytes, info)
  const compressed = Buffer.allocUnsafe(bytes.length)
  let data = 0
  let previous = ''
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(pos)
    const end = pos + 8 + size
    check(end + 4 <= bytes.length && crc32(bytes.subarray(pos + 4, end)) === bytes.readUInt32BE(end))
    const type = bytes.toString('latin1', pos + 4, pos + 8)
    if (pos === 8) check(type === 'IHDR' && size === 13)
    else if (type === 'IDAT') {
      check(!data || previous === 'IDAT')
      data += bytes.copy(compressed, data, pos + 8, end)
    } else if (type === 'IEND') {
      check(data && size === 0 && end + 4 === bytes.length)
      // Chromium 能显示缺少 Adler-32 的 PNG。流式核对完整的 zlib 数据和扫描行总长。
      const inflater = createInflate({ chunkSize: 65536 })
      inflater.end(compressed.subarray(0, data))
      let decoded = 0
      for await (const part of inflater) {
        decoded += part.length
        check(decoded <= expected)
      }
      check(decoded === expected && inflater.bytesWritten === data)
      return info
    } else {
      check(type === 'PLTE' || (/^[a-z][a-zA-Z]{3}$/u.test(type) && !['acTL', 'fcTL', 'fdAT'].includes(type)))
    }
    previous = type
    pos = end + 4
  }
  throw new Error('incomplete PNG')
}

type Huffman = Map<number, number>
type Component = { horizontal: number; vertical: number; scanned: boolean }

function jpegTables(bytes: Buffer, pos: number, end: number, tables: Map<number, Huffman>) {
  while (pos < end) {
    const id = bytes[pos++]!
    check(!(id & ~0x13) && pos + 16 <= end)
    const counts = bytes.subarray(pos, pos + 16)
    pos += 16
    const table: Huffman = new Map()
    // 前置一位 1，区分长度不同、带前导零的 Huffman 码。
    let code = 1
    for (const [index, count] of counts.entries()) {
      code *= 2
      check(pos + count <= end && table.size + count <= 256 && code + count < 2 ** (index + 2))
      for (let i = 0; i < count; i++) table.set(code++, bytes[pos++]!)
    }
    tables.set(id, table)
  }
}

// Chromium 会为丢失的顺序 JPEG 块补灰。只数熵编码中的块和系数，不分配像素或执行 IDCT。
function sequentialScan(bytes: Buffer, pos: number, info: Raster, components: Map<number, Component>,
  tables: Map<number, Huffman>, restart: number) {
  const count = bytes[pos + 2]!
  const maxH = Math.max(...Array.from(components.values(), c => c.horizontal))
  const maxV = Math.max(...Array.from(components.values(), c => c.vertical))
  let width = info.width, height = info.height
  const blocks: { dc: Huffman; ac: Huffman }[] = []
  for (let i = 0; i < count; i++) {
    const c = components.get(bytes[pos + 3 + i * 2]!)
    const selector = bytes[pos + 4 + i * 2]!
    const dc = tables.get(selector >> 4), ac = tables.get(16 + (selector & 15))
    check(c && !c.scanned && dc && ac)
    c.scanned = true
    if (count === 1) {
      width *= c.horizontal
      height *= c.vertical
    }
    const n = count === 1 ? 1 : c.horizontal * c.vertical
    for (let j = 0; j < n; j++) blocks.push({ dc, ac })
  }
  const units = Math.ceil(width / (8 * maxH)) * Math.ceil(height / (8 * maxV))
  pos += bytes.readUInt16BE(pos)
  let bits = 0, left = 0
  function take(n: number) {
    while (left < n) {
      const byte = bytes[pos++]
      check(byte !== undefined && (byte !== 0xff || bytes[pos++] === 0))
      bits = (bits << 8) | byte
      left += 8
    }
    left -= n
    return (bits >>> left) & ((1 << n) - 1)
  }
  function symbol(table: Huffman) {
    let code = 1
    for (let i = 0; i < 16; i++) {
      code = code * 2 + take(1)
      const value = table.get(code)
      if (value !== undefined) return value
    }
    throw new Error('invalid JPEG code')
  }
  for (let unit = 0; unit < units; unit++) {
    if (restart && unit && unit % restart === 0) {
      left = 0
      check(bytes[pos++] === 0xff && bytes[pos++] === 0xd0 + ((unit / restart - 1) & 7))
    }
    for (const { dc, ac } of blocks) {
      const length = symbol(dc)
      check(length <= 11)
      take(length)
      for (let k = 1; k < 64; k++) {
        const value = symbol(ac)
        if (!value) break
        k += value >> 4
        check(k < 64 && (value === 0xf0 || (value & 15) > 0 && (value & 15) <= 10))
        take(value & 15)
      }
    }
  }
  return pos
}

function jpeg(bytes: Buffer) {
  let info: Raster | undefined
  let progressive = false
  let restart = 0
  const components = new Map<number, Component>()
  const tables = new Map<number, Huffman>()
  let pos = 2
  while (pos < bytes.length) {
    check(bytes[pos++] === 0xff)
    while (bytes[pos] === 0xff) pos++
    const marker = bytes[pos++]!
    if (marker === 0xd9) {
      check(info && pos === bytes.length && [...components.values()].every(c => c.scanned))
      return info
    }
    const size = bytes.readUInt16BE(pos)
    check(size >= 2 && pos + size <= bytes.length)
    if (marker >= 0xc0 && marker <= 0xc2) {
      check(!info && size >= 11 && size <= 20 && size === 8 + 3 * bytes[pos + 7]! && bytes[pos + 2] === 8)
      info = raster('image/jpeg', bytes.readUInt16BE(pos + 5), bytes.readUInt16BE(pos + 3))
      progressive = marker === 0xc2
      for (let i = pos + 8; i < pos + size; i += 3) {
        const id = bytes[i]!, horizontal = bytes[i + 1]! >> 4, vertical = bytes[i + 1]! & 15
        check(!components.has(id) && horizontal >= 1 && horizontal <= 4 && vertical >= 1 && vertical <= 4)
        components.set(id, { horizontal, vertical, scanned: false })
      }
    } else if (marker === 0xc4) {
      jpegTables(bytes, pos + 2, pos + size, tables)
    } else if (marker === 0xdd) {
      check(size === 4)
      restart = bytes.readUInt16BE(pos + 2)
    } else if (marker === 0xda) {
      check(info && size >= 8 && size === 6 + 2 * bytes[pos + 2]! && tables.size)
      if (!progressive) {
        pos = sequentialScan(bytes, pos, info, components, tables, restart)
        continue
      }
      // 渐进式 JPEG 允许多次扫描。跳过转义的 FF 和重启标记，定位真正的下一段。
      const start = pos + size
      for (let i = pos + 3; i < start - 3; i += 2) {
        const c = components.get(bytes[i]!)
        check(c)
        if (bytes[start - 3] === 0) c.scanned = true
      }
      pos = start
      for (;;) {
        pos = bytes.indexOf(0xff, pos)
        check(pos >= 0 && pos + 1 < bytes.length)
        const next = bytes[pos + 1]!
        if (next !== 0 && (next < 0xd0 || next > 0xd7)) break
        pos += 2
      }
      check(pos > start)
      continue
    } else {
      check(marker === 0xdb || marker === 0xfe || marker >= 0xe0 && marker <= 0xef)
    }
    pos += size
  }
  throw new Error('incomplete JPEG')
}

function webp(bytes: Buffer) {
  check(bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' &&
    bytes.readUInt32LE(4) + 8 === bytes.length)
  let canvas: Raster | undefined
  let frame: Raster | undefined
  for (let pos = 12; pos < bytes.length;) {
    const type = bytes.toString('latin1', pos, pos + 4)
    const size = bytes.readUInt32LE(pos + 4)
    const start = pos + 8
    const end = start + size + (size & 1)
    check(end <= bytes.length && (!(size & 1) || bytes[end - 1] === 0))
    if (type === 'VP8X') {
      check(pos === 12 && size === 10 && !(bytes[start]! & 2))
      canvas = raster('image/webp', 1 + bytes.readUIntLE(start + 4, 3), 1 + bytes.readUIntLE(start + 7, 3))
    } else if (type === 'VP8 ') {
      check(!frame && size > 10 && !(bytes[start]! & 1) && bytes.readUIntBE(start + 3, 3) === 0x9d012a)
      frame = raster('image/webp', bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff)
    } else if (type === 'VP8L') {
      check(!frame && size > 5 && bytes[start] === 0x2f)
      const bits = bytes.readUInt32LE(start + 1)
      frame = raster('image/webp', 1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff))
    } else {
      check(canvas && ['ALPH', 'ICCP', 'EXIF', 'XMP '].includes(type))
    }
    pos = end
  }
  check(frame && (!canvas || canvas.width === frame.width && canvas.height === frame.height))
  return frame
}

async function inspect(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(pngSignature)) return png(bytes)
  if (bytes.readUInt16BE(0) === 0xffd8) return jpeg(bytes)
  return webp(bytes)
}

// 整个函数在独立、离线的空白页中运行。只交给解码器内存中的 Blob，不创建 URL 或插入 DOM。
async function redraw(input: Raster & { base64: string; limit: number }) {
  if (location.href !== 'about:blank' || window.opener) throw new Error()
  const binary = atob(input.base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  const bitmap = await createImageBitmap(new Blob([bytes], { type: input.mime }))
  const canvas = document.createElement('canvas')
  try {
    const { width, height } = bitmap
    // EXIF 方向可能使解码后的宽高互换。
    if (!(width === input.width && height === input.height || width === input.height && height === input.width)) {
      throw new Error()
    }
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error()
    ctx.drawImage(bitmap, 0, 0)
  } finally {
    bitmap.close()
  }
  const encode = (mime: string, quality: number) => new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error()), mime, quality))
  let image = await encode(input.mime, 0.96)
  if (image.size > input.limit) image = await encode('image/webp', 0.9)
  if (!image.size || image.size > input.limit) throw new Error()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error())
    reader.readAsDataURL(image)
  })
}

/** 只接收本次官网页面的 Playwright 下载事件。永不把下载地址、页面内容或驱动异常传给调用方。 */
export async function receiveArt(download: Download, provider: Provider, signal: AbortSignal): Promise<string> {
  let stop!: () => void
  const interrupted = new Promise<never>((_, reject) => { stop = () => reject(new Error()) })
  const timer = setTimeout(stop, 30_000)
  signal.addEventListener('abort', stop, { once: true })
  const wait = <T>(work: Promise<T>) => Promise.race([work, interrupted])
  let read: Promise<Readable> | undefined
  let isolated: Promise<BrowserContext> | undefined
  let result: string | undefined
  try {
    check(!signal.aborted)
    const page = download.page()
    check(!page.isClosed())
    const origin = source(page.url(), provider, false)
    source(download.url(), provider, true)
    check(await wait(download.failure()) === null)
    read = download.createReadStream()
    const bytes = await wait(readImage(await wait(read)))
    const info = await wait(inspect(bytes))
    check(!page.isClosed() && source(page.url(), provider, false) === origin)
    const browser = page.context().browser()
    check(browser)
    isolated = browser.newContext({ offline: true, acceptDownloads: false, serviceWorkers: 'block' })
    const context = await wait(isolated)
    const blank = await wait(context.newPage())
    check(blank.url() === 'about:blank')
    const value = await wait(blank.evaluate(redraw, { ...info, base64: bytes.toString('base64'), limit }))
    check(!page.isClosed() && source(page.url(), provider, false) === origin)
    const prefix = /^data:image\/(?:png|jpeg|webp);base64,/u.exec(value)?.[0]
    check(prefix)
    const clean = decodeBase64(value.slice(prefix.length), limit)
    const output = await wait(inspect(clean))
    check(prefix === 'data:' + output.mime + ';base64,' && output.width * output.height === info.width * info.height)
    result = value
  } catch {
    // 不透传 Playwright 的错误、签名地址或 signal.reason。
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    // 保留创建操作的 Promise，取消后才到达的流或上下文也必须释放。清理不能被卡死的驱动无限拖住。
    const cleanup = Promise.allSettled([
      read?.then(stream => stream.destroy()),
      isolated?.then(context => context.close()),
      result === undefined ? Promise.resolve().then(() => download.cancel()) : undefined,
      Promise.resolve().then(() => download.delete()),
    ])
    let timeout: NodeJS.Timeout | undefined
    const status = await Promise.race([cleanup, new Promise<undefined>(resolve => {
      timeout = setTimeout(() => resolve(undefined), 1000)
    })])
    clearTimeout(timeout)
    if (!status || status.some(task => task.status === 'rejected')) result = undefined
  }
  if (signal.aborted) throw new Error('图片下载已取消。')
  if (!result) throw new Error('无法安全接收下载的图片。')
  return result
}
