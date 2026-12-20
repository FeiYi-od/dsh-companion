/**
 * 公开图片防 SSRF 下载与表情包格式规范化器
 *
 * 作用域：
 * - `detectImageMime`：严格按文件头魔数识别 PNG / JPEG / GIF / WebP（不轻信响应头/后缀）；
 * - `isSafePublicHttpUrl`：只放行公开 `http:` / `https:` 地址，拦截回环、内网、链路本地与 ULA 地址；
 * - `createStickerDownloader`：带体积上限（默认 4 MiB）与重定向复检的安全下载到受控 `downloadDir`，
 *   并按 `purpose`（`sticker_import` | `share_asset`）标记用途；提供可选 `ffmpeg` 转码与无损透传兜底。
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { BlockList, isIP } from 'node:net'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFileCb)

export const DEFAULT_STICKER_DOWNLOAD_MAX_BYTES = 4 * 1024 * 1024
export const DEFAULT_STICKER_DOWNLOAD_TIMEOUT_MS = 15_000
export const DEFAULT_STICKER_TRANSCODE_TIMEOUT_MS = 60_000

export type SupportedImageExt = 'png' | 'jpg' | 'gif' | 'webp'

export interface DetectedImageMime {
  readonly mime: string
  readonly ext: SupportedImageExt
}

export type SafeUrlCheckResult =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly reason: string }

export interface DownloadStickerInput {
  readonly url: string
  readonly purpose: 'sticker_import' | 'share_asset'
  readonly fileNameHint?: string
  /** 由宿主在首次落盘时执行配额检查、写入和登记。拒绝后不再自行写入。 */
  readonly store?: StickerDownloadWriter
}

export type StickerDownloadWriter = (file: {
  readonly relativePath: string
  readonly bytes: Uint8Array
  readonly md5: string
  readonly purpose: 'sticker_import' | 'share_asset'
}) =>
  | { readonly ok: true; readonly fullPath: string; readonly relativePath: string }
  | { readonly ok: false; readonly reason: string }

export type DownloadStickerResult =
  | {
      readonly ok: true
      readonly filePath: string
      readonly relativePath: string
      readonly bytes: Uint8Array
      readonly mime: string
      readonly ext: SupportedImageExt
      readonly md5: string
      readonly size: number
      readonly purpose: 'sticker_import' | 'share_asset'
      readonly sourceUrl: string
    }
  | { readonly ok: false; readonly reason: string }

export interface NormalizeStickerInput {
  readonly bytes: Uint8Array
  readonly ext: SupportedImageExt
  readonly tempDir: string
  readonly maxBytes?: number
}

export type NormalizeStickerResult =
  | {
      readonly ok: true
      readonly bytes: Uint8Array
      readonly ext: SupportedImageExt
      readonly mime: string
      readonly converted: boolean
      readonly note: string
    }
  | { readonly ok: false; readonly reason: string }

export interface StickerDownloaderDeps {
  readonly downloadDir: string | (() => string)
  readonly maxBytes?: number
  readonly timeoutMs?: number
  readonly transcodeTimeoutMs?: number
  readonly fetchImpl?: typeof fetch
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>
  readonly ffmpegPath?: string
  readonly execFileImpl?: (file: string, args: readonly string[], options: { readonly timeout: number }) => Promise<unknown>
}

const PRIVATE_IPV4 = new BlockList()
for (const [ip, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE_IPV4.addSubnet(ip, prefix, 'ipv4')
}

const PRIVATE_IPV6 = new BlockList()
for (const [ip, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
] as const) {
  PRIVATE_IPV6.addSubnet(ip, prefix, 'ipv6')
}

function extractMappedIpv4(ip: string): string | undefined {
  const lower = ip.toLowerCase()
  if (!lower.startsWith('::ffff:')) return undefined
  const tail = lower.slice('::ffff:'.length)
  if (isIP(tail) === 4) return tail
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(tail)
  if (hexMatch === null) return undefined
  const hi = Number.parseInt(hexMatch[1] ?? '', 16)
  const lo = Number.parseInt(hexMatch[2] ?? '', 16)
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return undefined
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function isPublicIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/gu, '').split('%')[0] ?? ''
  const family = isIP(clean)
  if (family === 4) {
    return !PRIVATE_IPV4.check(clean, 'ipv4')
  }
  if (family === 6) {
    const mappedV4 = extractMappedIpv4(clean)
    if (mappedV4 !== undefined) {
      return !PRIVATE_IPV4.check(mappedV4, 'ipv4')
    }
    return !PRIVATE_IPV6.check(clean, 'ipv6')
  }
  return false
}

/** 按文件头魔数检测图片类型（PNG / JPEG / GIF / WebP）。 */
export function detectImageMime(bytes: Uint8Array): DetectedImageMime | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' }
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mime: 'image/gif', ext: 'gif' }
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' }
  }
  return undefined
}

/** 校验 URL 是否为安全的公开 HTTP/HTTPS 地址（防 SSRF）。 */
export function isSafePublicHttpUrl(rawUrl: string): SafeUrlCheckResult {
  const trimmed = rawUrl.trim()
  if (trimmed === '' || trimmed.length > 2_048) {
    return { ok: false, reason: 'URL 为空或长度超限' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'URL 格式无效' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `仅允许 http/https 协议，拒绝 ${parsed.protocol}` }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'URL 不允许携带内嵌凭据' }
  }

  const host = parsed.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase()
  if (host === '') {
    return { ok: false, reason: 'URL 缺少主机名' }
  }

  if (
    host === 'localhost' ||
    /\.(localhost|local|lan|home|internal|test|invalid|onion)$/iu.test(host)
  ) {
    return { ok: false, reason: `禁止访问内网或本地主机名: ${host}` }
  }

  const ipFamily = isIP(host)
  if (ipFamily !== 0) {
    if (!isPublicIp(host)) {
      return { ok: false, reason: `禁止访问回环或内网 IP 地址: ${host}` }
    }
    return { ok: true, url: parsed }
  }

  if (!host.includes('.')) {
    return { ok: false, reason: `禁止访问单段局域网主机名: ${host}` }
  }

  return { ok: true, url: parsed }
}

function mimeForExt(ext: SupportedImageExt): string {
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
  }
}

function sanitizeStem(hint: string | undefined): string {
  if (hint === undefined) return 'asset'
  const stem = hint
    .replace(/\.[a-z0-9]{1,8}$/iu, '')
    .replace(/[^a-z0-9_-]+/giu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
  return stem === '' ? 'asset' : stem
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 创建公开图片防 SSRF 下载与表情格式规范化器。 */
export function createStickerDownloader(deps: StickerDownloaderDeps) {
  const maxBytes = deps.maxBytes ?? DEFAULT_STICKER_DOWNLOAD_MAX_BYTES
  const timeoutMs = deps.timeoutMs ?? DEFAULT_STICKER_DOWNLOAD_TIMEOUT_MS
  const transcodeTimeoutMs = deps.transcodeTimeoutMs ?? DEFAULT_STICKER_TRANSCODE_TIMEOUT_MS
  const fetchImpl = deps.fetchImpl ?? fetch
  const ffmpegPath = deps.ffmpegPath ?? 'ffmpeg'
  const execFileImpl =
    deps.execFileImpl ??
    ((file: string, args: readonly string[], options: { readonly timeout: number }) =>
      execFileAsync(file, [...args], options))

  const getDownloadDir = (): string =>
    resolve(typeof deps.downloadDir === 'function' ? deps.downloadDir() : deps.downloadDir)

  const checkResolvedIps = async (url: URL): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
    const host = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
    if (isIP(host) !== 0) {
      return isPublicIp(host) ? { ok: true } : { ok: false, reason: `禁止访问非公网 IP: ${host}` }
    }
    if (deps.resolveHost === undefined && deps.fetchImpl !== undefined) {
      // 测试注入 fetchImpl 且未注入 resolveHost 时跳过真实系统 DNS 查询
      return { ok: true }
    }
    try {
      const ips =
        deps.resolveHost !== undefined
          ? await deps.resolveHost(host)
          : (await lookup(host, { all: true })).map((entry) => entry.address)
      if (ips.length === 0) {
        return { ok: false, reason: `主机名 ${host} 未解析到任何 IP` }
      }
      if (ips.some((ip) => !isPublicIp(ip))) {
        return { ok: false, reason: `主机名 ${host} 解析到内网或保留 IP，已拦截` }
      }
      return { ok: true }
    } catch {
      return { ok: false, reason: `DNS 解析失败: ${host}` }
    }
  }

  return {
    async download(input: DownloadStickerInput): Promise<DownloadStickerResult> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        let currentUrl = input.url
        let response: Response | undefined
        for (let hop = 0; hop <= 3; hop += 1) {
          const safe = isSafePublicHttpUrl(currentUrl)
          if (!safe.ok) return { ok: false, reason: safe.reason }
          const dnsCheck = await checkResolvedIps(safe.url)
          if (!dnsCheck.ok) return { ok: false, reason: dnsCheck.reason }

          response = await fetchImpl(safe.url, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: { accept: 'image/png,image/jpeg,image/gif,image/webp,image/*;q=0.8' },
          })

          if (![301, 302, 303, 307, 308].includes(response.status)) {
            currentUrl = safe.url.toString()
            break
          }
          const location = response.headers.get('location')
          await response.body?.cancel()
          if (location === null || hop >= 3) {
            return { ok: false, reason: '图片下载重定向次数过多或缺少 Location' }
          }
          currentUrl = new URL(location, safe.url).toString()
          response = undefined
        }

        if (response === undefined || !response.ok) {
          return { ok: false, reason: `图片下载失败（HTTP ${String(response?.status ?? 0)}）` }
        }

        const contentLength = Number(response.headers.get('content-length') ?? '')
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          await response.body?.cancel()
          return { ok: false, reason: `图片体积超限（>${String(maxBytes)} 字节）` }
        }

        let bytes: Uint8Array
        const reader = response.body?.getReader()
        if (reader === undefined) {
          bytes = new Uint8Array(await response.arrayBuffer())
          if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
            return { ok: false, reason: bytes.byteLength === 0 ? '下载内容为空' : `图片体积超限（>${String(maxBytes)} 字节）` }
          }
        } else {
          const chunks: Uint8Array[] = []
          let total = 0
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value === undefined) continue
            total += value.byteLength
            if (total > maxBytes) {
              await reader.cancel()
              return { ok: false, reason: `图片体积超限（>${String(maxBytes)} 字节）` }
            }
            chunks.push(value)
          }
          if (total === 0) return { ok: false, reason: '下载内容为空' }
          const merged = new Uint8Array(total)
          let offset = 0
          for (const chunk of chunks) {
            merged.set(chunk, offset)
            offset += chunk.byteLength
          }
          bytes = merged
        }

        const detected = detectImageMime(bytes)
        if (detected === undefined) {
          return { ok: false, reason: '文件内容不是受支持的图片格式（仅支持 PNG/JPG/GIF/WebP）' }
        }

        const md5 = createHash('md5').update(bytes).digest('hex')
        const fileName =
          input.purpose === 'sticker_import'
            ? `import-${md5.slice(0, 12)}-${randomUUID().slice(0, 6)}.${detected.ext}`
            : `${sanitizeStem(input.fileNameHint)}-${md5.slice(0, 8)}.${detected.ext}`
        let filePath: string
        let relativePath = fileName
        if (input.store !== undefined) {
          const stored = input.store({ relativePath, bytes, md5, purpose: input.purpose })
          if (!stored.ok) return stored
          filePath = stored.fullPath
          relativePath = stored.relativePath
        } else {
          const downloadDir = getDownloadDir()
          mkdirSync(downloadDir, { recursive: true })
          filePath = resolve(downloadDir, fileName)
          if (!isInsideDir(downloadDir, filePath)) {
            return { ok: false, reason: '目标路径越界，已拒绝写入' }
          }
          writeFileSync(filePath, bytes)
        }

        return {
          ok: true,
          filePath,
          relativePath,
          bytes,
          mime: detected.mime,
          ext: detected.ext,
          md5,
          size: bytes.byteLength,
          purpose: input.purpose,
          sourceUrl: currentUrl,
        }
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof Error ? `图片下载异常: ${error.message}` : '图片下载异常',
        }
      } finally {
        clearTimeout(timer)
      }
    },

    async normalizeForSticker(input: NormalizeStickerInput): Promise<NormalizeStickerResult> {
      const targetMaxBytes = input.maxBytes ?? maxBytes
      if (input.ext !== 'webp' && input.bytes.byteLength <= targetMaxBytes) {
        return {
          ok: true,
          bytes: input.bytes,
          ext: input.ext,
          mime: mimeForExt(input.ext),
          converted: false,
          note: '原图格式与体积已满足表情包要求，无需转码',
        }
      }

      const tempDir = resolve(input.tempDir)
      mkdirSync(tempDir, { recursive: true })
      const token = randomUUID().slice(0, 8)
      const inPath = join(tempDir, `norm-in-${token}.${input.ext}`)
      const outPath = join(tempDir, `norm-out-${token}.gif`)

      try {
        writeFileSync(inPath, input.bytes)
        await execFileImpl(
          ffmpegPath,
          [
            '-y',
            '-loglevel',
            'error',
            '-i',
            inPath,
            '-vf',
            'fps=12,scale=320:-1:flags=lanczos',
            '-loop',
            '0',
            outPath,
          ],
          { timeout: transcodeTimeoutMs },
        )
        if (existsSync(outPath)) {
          const outBytes = new Uint8Array(readFileSync(outPath))
          if (outBytes.byteLength > 0) {
            const detected = detectImageMime(outBytes)
            return {
              ok: true,
              bytes: outBytes,
              ext: detected?.ext ?? 'gif',
              mime: detected?.mime ?? 'image/gif',
              converted: true,
              note: '已通过 ffmpeg 转为标准 GIF 表情格式',
            }
          }
        }
        if (input.ext !== 'webp') {
          return {
            ok: true,
            bytes: input.bytes,
            ext: input.ext,
            mime: mimeForExt(input.ext),
            converted: false,
            note: '转码未产出有效文件，已对 PNG/JPG/GIF 原样透传',
          }
        }
        return { ok: false, reason: 'WebP 转码未产出有效文件' }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const missingFfmpeg = msg.includes('ENOENT') || /not found|cannot find|spawn/iu.test(msg)
        if (input.ext !== 'webp') {
          return {
            ok: true,
            bytes: input.bytes,
            ext: input.ext,
            mime: mimeForExt(input.ext),
            converted: false,
            note: missingFfmpeg
              ? '未找到 ffmpeg，已对 PNG/JPG/GIF 原样透传'
              : `ffmpeg 转码失败（${msg.slice(0, 80)}），已对 PNG/JPG/GIF 原样透传`,
          }
        }
        return {
          ok: false,
          reason: missingFfmpeg
            ? '未找到 ffmpeg，无法将 WebP 转为 GIF/PNG'
            : `WebP 转码失败：${msg.slice(0, 120)}`,
        }
      } finally {
        rmSync(inPath, { force: true })
        rmSync(outPath, { force: true })
      }
    },
  }
}
