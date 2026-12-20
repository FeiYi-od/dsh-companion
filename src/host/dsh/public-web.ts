import { lookup } from 'node:dns/promises'
import { Agent, request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, connect, isIP, type Socket } from 'node:net'
import { connect as tlsConnect, checkServerIdentity as checkIdentity } from 'node:tls'

export interface Address { address: string; family: number }
interface WebResponse { status: number; type: string; text: string; location?: string }
export interface PublicPage { readonly title: string; readonly url: string; readonly text: string }
export class PublicWebError extends Error {}
const budget = 15_000
const maxBytes = 768 * 1024
const maxChars = 10_000
const xmlTypes = ['application/rss+xml', 'application/xml', 'text/xml']

const ipv4 = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) ipv4.addSubnet(ip, bits)
const globalIpv6 = new BlockList()
globalIpv6.addSubnet('2000::', 3, 'ipv6')
const specialIpv6 = new BlockList()
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  specialIpv6.addSubnet(ip, bits, 'ipv6')
}
const virtualDns = new BlockList()
virtualDns.addSubnet('198.18.0.0', 15)

export function publicAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return !ipv4.check(ip)
  return family === 6 && globalIpv6.check(ip, 'ipv6') && !specialIpv6.check(ip, 'ipv6')
}

export function parsePublicProxy(value: string): URL | undefined {
  if (!value.trim()) return undefined
  try {
    const url = new URL(value.trim())
    if (['http:', 'https:'].includes(url.protocol) && url.hostname && url.pathname === '/' && !url.search && !url.hash) {
      // Fail early on incorrectly encoded userinfo.
      decodeURIComponent(url.username)
      decodeURIComponent(url.password)
      return url
    }
  } catch { /* Rephrase setup errors without echoing a credential. */ }
  throw new PublicWebError('代理需填写 HTTP 或 HTTPS CONNECT 地址')
}

export function targetUrl(value: string): URL {
  try {
    if (value.length > 2_048) throw new Error()
    const url = new URL(value)
    const domain = hostname(url)
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !(domain.includes('.') || isIP(domain) !== 0) ||
      /\.(localhost|local|lan|home|internal|test|invalid|onion)$/iu.test(domain)) throw new Error()
    url.hash = ''
    return url
  } catch {
    throw new PublicWebError('只支持公开 HTTP 或 HTTPS 网页与标准端口')
  }
}

export const hostname = (url: URL): string => url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '')

export async function proxySocket(proxy: URL, address: Address | {domain:string}, port: number, signal: AbortSignal): Promise<Socket> {
  if('domain' in address&&(!/^[a-z0-9.-]+$/iu.test(address.domain)||port!==443))throw new PublicWebError('无效的代理目标')
  const authority = ('domain' in address ? address.domain : address.family === 6 ? '[' + address.address + ']' : address.address) + ':' + port
  const authorization = proxy.username || proxy.password
    ? 'Basic ' + Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64')
    : undefined
  return new Promise((resolve, reject) => {
    const start = proxy.protocol === 'https:' ? httpsRequest : httpRequest
    const tunnel = start({
      hostname: hostname(proxy), port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT', path: authority, agent: false, signal,
      headers: { Host: authority, ...(authorization ? { 'Proxy-Authorization': authorization } : {}) },
    })
    tunnel.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length !== 0 || signal.aborted) {
        socket.destroy()
        reject(new PublicWebError('代理未建立连接，请检查代理地址、权限及网络'))
        return
      }
      resolve(socket)
    })
    tunnel.once('error', reject)
    tunnel.end()
  })
}

async function requestPage(url: URL, address: Address, proxy: URL | undefined, signal: AbortSignal): Promise<WebResponse> {
  const port = url.protocol === 'https:' ? 443 : 80
  const raw = proxy ? await proxySocket(proxy, address, port, signal) : connect({ host: address.address, port, family: address.family })
  const domain = hostname(url)
  let socket = raw
  // Preserve the public hostname for TLS SNI and certificate validation while dialing the checked IP.
  if (url.protocol === 'https:') {
    socket = tlsConnect({
      socket: raw,
      ...(isIP(domain) === 0 ? { servername: domain } : {}),
      rejectUnauthorized: true,
      checkServerIdentity: (_host, certificate) => checkIdentity(domain, certificate),
    })
  }
  const agent = new Agent()
  agent.createConnection = () => socket
  try {
    signal.throwIfAborted()
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest({
        hostname: domain, port, method: 'GET', path: url.pathname + url.search, signal, agent,
        headers: {
          Host: url.host, 'User-Agent': 'DSH-Companion/0.1 (read-only web reader)',
          Accept: 'text/html, application/xhtml+xml, text/plain, application/rss+xml, application/xml, application/dns-json, application/json;q=0.5',
          'Accept-Encoding': 'identity',
        },
      }, resolve)
      request.once('error', reject)
      request.end()
    })
    const status = response.statusCode ?? 0
    const location = response.headers.location
    const type = (response.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    if (status < 200 || status >= 300) return { status, type, text: '', ...(location === undefined ? {} : { location }) }
    if (!(response.headers['content-encoding'] === undefined || response.headers['content-encoding'] === 'identity') ||
      !['text/html', 'application/xhtml+xml', 'text/plain', 'application/json', 'application/dns-json', ...xmlTypes].includes(type)) {
      throw new PublicWebError('目标站点未提供可读取的文本页面')
    }
    if (Number(response.headers['content-length']) > maxBytes) throw new PublicWebError('网页内容过大')
    const parts: Buffer[] = []
    let size = 0
    for await (const part of response) {
      const chunk = Buffer.from(part as Buffer)
      size += chunk.length
      if (size > maxBytes) throw new PublicWebError('网页内容过大')
      parts.push(chunk)
    }
    const encoded = Buffer.concat(parts, size)
    const xmlEncoding = encoded.subarray(0, 200).toString('ascii').match(/<\?xml[^?]+encoding\s*=\s*["']([A-Za-z0-9_-]+)/iu)?.[1]
    const charset = /charset\s*=\s*["']?([A-Za-z0-9_-]+)/iu.exec(response.headers['content-type'] ?? '')?.[1] ?? xmlEncoding ?? 'utf-8'
    let decoded: string
    try { decoded = new TextDecoder(charset).decode(encoded) }
    catch { decoded = encoded.toString('utf8') }
    return { status, type, text: decoded }
  } finally {
    agent.destroy()
    socket.destroy()
    if (raw !== socket) raw.destroy()
  }
}

function plain(input: string): string {
  return input.replace(/<[^>]*>/gu, '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (original, entity: string) => {
    const symbols: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
    if (!entity.startsWith('#')) return symbols[entity.toLowerCase()] ?? original
    const value = entity[1]?.toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1))
    return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ''
  }).replace(/\p{C}+/gu, ' ').replace(/[^\S\n]+/gu, ' ').trim()
}

function visibleText(source: string): string {
  const body = /<article\b[^>]*>([\s\S]*?)<\/article>/iu.exec(source)?.[1] ??
    /<main\b[^>]*>([\s\S]*?)<\/main>/iu.exec(source)?.[1] ?? source
  const sanitized = body.replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<(head|script|style|noscript|template|footer|nav|header|aside|svg|form)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ' ')
  return plain(sanitized.replace(/<\/(?:p|div|li|h[1-6]|tr)>|<br\s*\/?>/giu, ' '))
}

export function createPublicWeb(options: {
  readonly resolve?: (domain: string) => Promise<readonly Address[]>
  readonly request?: typeof requestPage
} = {}) {
  const resolve = options.resolve ?? ((domain) => lookup(domain, { all: true }))
  const request = options.request ?? requestPage
  let inFlight = 0

  async function resolveViaHttps(domain: string, proxy: URL | undefined, signal: AbortSignal): Promise<readonly Address[]> {
    const resolver = new URL('https://cloudflare-dns.com/dns-query')
    resolver.search = new URLSearchParams({ name: domain, type: 'A' }).toString()
    try {
      const response = await request(resolver, { address: '1.1.1.1', family: 4 }, proxy,
        AbortSignal.any([signal, AbortSignal.timeout(4_000)])).catch(() => undefined)
      let raw = response?.status === 200 ? response.text : ''
      if (raw === '' && proxy === undefined && options.request === undefined) {
        // A system VPN may route only domains. This fixed resolver is authenticated by TLS.
        const trusted = await fetch(resolver, {
          redirect: 'error', headers: { Accept: 'application/dns-json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
        })
        if (!trusted.ok) return []
        const reader = trusted.body?.getReader()
        if (reader === undefined) return []
        const chunks: Uint8Array[] = []
        let bytes = 0
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          bytes += chunk.value.byteLength
          if (bytes > 65_536) {
            await reader.cancel()
            return []
          }
          chunks.push(chunk.value)
        }
        raw = Buffer.concat(chunks, bytes).toString('utf8')
      }
      if (!raw) return []
      const payload = JSON.parse(raw) as {
        Status?: number; TC?: boolean; Answer?: { type?: number; data?: unknown }[]
      }
      if (payload.Status !== 0 || payload.TC === true || !Array.isArray(payload.Answer)) return []
      return payload.Answer.filter(({ type }) => type === 1)
        .map(({ data }) => ({ address: typeof data === 'string' ? data : '', family: 4 }))
    } catch {
      return []
    }
  }

  async function load(value: string, proxyText: string, callerSignal?: AbortSignal, allowUrl?: (url: URL) => boolean): Promise<{ url: URL; response: WebResponse }> {
    if (inFlight >= 5) throw new PublicWebError('网页读取繁忙，稍后再试')
    const timeout = AbortSignal.timeout(budget)
    const signal = callerSignal === undefined ? timeout : AbortSignal.any([timeout, callerSignal])
    const proxy = parsePublicProxy(proxyText)
    let url = targetUrl(value)
    inFlight++
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new PublicWebError('读取网页超时或已取消'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        signal.throwIfAborted()
        if (allowUrl !== undefined && !allowUrl(url)) throw new PublicWebError('网址不在来源白名单内')
        const domain = hostname(url)
        const literal = isIP(domain)
        let addresses = literal !== 0 ? [{ address: domain, family: literal }] :
          await Promise.race([resolve(domain).catch(() => []), aborted])
        const fakeDns = addresses.length > 0 && addresses.every(({ address }) => isIP(address) === 4 && virtualDns.check(address))
        if (literal === 0 && (fakeDns || (proxy !== undefined && addresses.length === 0))) {
          addresses = await Promise.race([resolveViaHttps(domain, proxy, signal), aborted])
        }
        if (addresses.length === 0 || addresses.some(({ address }) => !publicAddress(address))) {
          throw new PublicWebError('只允许访问公开互联网地址')
        }
        const address = addresses.find(({ family }) => family === 4) ?? addresses[0]!
        const response = await Promise.race([request(url, address, proxy, signal), aborted])
        if ([301, 302, 303, 307, 308].includes(response.status) && response.location !== undefined && redirects < 3) {
          const next = targetUrl(new URL(response.location, url).href)
          if (url.protocol === 'https:' && next.protocol !== 'https:') throw new PublicWebError('拒绝从 HTTPS 降为 HTTP')
          url = next
          continue
        }
        if (response.status < 200 || response.status >= 300) throw new PublicWebError('网页返回 HTTP ' + response.status)
        return { url, response }
      }
      throw new PublicWebError('网页重定向过多')
    } catch (error) {
      if (error instanceof PublicWebError) throw error
      throw new PublicWebError('无法读取公开网页，请检查宿主网络或代理')
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      inFlight--
    }
  }

  return {
    async rssLinks(value: string, proxyText = '', signal?: AbortSignal, allowUrl?: (url: URL) => boolean) {
      const { response } = await load(value, proxyText, signal, allowUrl)
      if (!/<rss[\s>]/iu.test(response.text) || /<!DOCTYPE|<!ENTITY/iu.test(response.text)) {
        throw new PublicWebError('公开来源未返回可读取的 RSS')
      }
      const items: { title: string; url: string; publishedAt: number }[] = []
      for (const [, item] of response.text.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/giu)) {
        if (item === undefined || items.length >= 20) break
        const field = (tag: 'title' | 'link' | 'pubDate') => {
          const text = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '\\s*>', 'iu').exec(item)?.[1] ?? ''
          return plain(text.trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/u, '$1'))
        }
        const url = field('link')
        if (url.length > 0 && url.length <= 2048) items.push({
          url, title: field('title').slice(0, 160), publishedAt: Date.parse(field('pubDate')),
        })
      }
      return items
    },

    async open(value: string, proxyText = '', signal?: AbortSignal, onRead?: (page: PublicPage) => void,
      allowUrl?: (url: URL) => boolean): Promise<PublicPage> {
      const { url, response } = await load(value, proxyText, signal, allowUrl)
      if (response.type.endsWith('json')) throw new PublicWebError('请输入公开网页地址')
      const html = response.type !== 'text/plain'
      const text = html ? visibleText(response.text) : plain(response.text)
      if (text.length < 20) throw new PublicWebError('网页没有足够的可读文字')
      const title = html ? plain(/<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(response.text)?.[1] ?? '') : ''
      const page = { url: url.href, title: (title || url.hostname).slice(0, 180), text }
      onRead?.(html ? page : { ...page, text: response.text })
      return { ...page, text: text.slice(0, maxChars) }
    },

    async encyclopedia(query: string, proxyText = '', signal?: AbortSignal) {
      const language = /\p{Script=Han}/u.test(query) ? 'zh' : 'en'
      const endpoint = new URL('https://' + language + '.wikipedia.org/w/api.php')
      endpoint.search = new URLSearchParams({ action: 'query', list: 'search', srsearch: query.slice(0, 100), srlimit: '3', format: 'json' }).toString()
      const { response } = await load(endpoint.href, proxyText, signal)
      const result = JSON.parse(response.text) as { query?: { search?: { pageid?: number; title?: string }[] } }
      return (result.query?.search ?? []).filter(({ pageid, title }) => Number.isSafeInteger(pageid) && typeof title === 'string')
        .slice(0, 3).map(({ pageid, title }) => ({
          url: 'https://' + language + '.wikipedia.org/wiki/Special:Redirect/page/' + pageid,
          title: title!.slice(0, 180),
          snippet: '',
        }))
    },
  }
}
