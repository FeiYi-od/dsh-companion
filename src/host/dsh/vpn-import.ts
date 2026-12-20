import dns from 'node:dns/promises'
import type { ClientRequest, IncomingMessage } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import { Composer, Lexer, Parser, isAlias, isMap, isNode, isScalar, isSeq, visit } from 'yaml'
import { hostname, publicAddress, targetUrl } from './public-web.ts'

const maxBytes = 1024 * 1024
const maxNodes = 500
const invalid = Symbol()
type Fields = Record<string, unknown>
type Rule = (value: unknown) => unknown
type Schema = Record<string, Rule>

// Bound the parser before composition. JSON uses the same flow-map syntax and limits.
function* tokens(text: string) {
  const parser = new Parser()
  let count = 0
  for (const part of new Lexer().lex(text)) {
    if (++count > 150_000) throw invalid
    yield* parser.next(part)
    if (parser.stack.length > 16) throw invalid
  }
  yield* parser.end()
}

function proxyList(text: string): unknown[] {
  // yaml's optional debug tracing prints raw input independently of logLevel.
  if (process.env.LOG_TOKENS || process.env.LOG_STREAM) throw invalid
  const composer = new Composer({
    schema: 'core', stringKeys: true, resolveKnownTags: false, merge: false,
    prettyErrors: false, logLevel: 'error', uniqueKeys: false,
  })
  const documents = composer.compose(tokens(text))
  const doc = documents.next().value
  if (!doc || !documents.next().done || doc.errors.length || doc.warnings.length || !isMap(doc.contents)) throw invalid
  const list = doc.get('proxies', true)
  if (!isSeq(list) || list.items.length > maxNodes) throw invalid
  visit(doc, (_, node) => {
    if (isAlias(node) || (isNode(node) && node.tag)) throw invalid
    if (isMap(node)) {
      // Check duplicates in linear time, including on large, unrelated rule maps.
      const keys = new Set<string>()
      for (const { key } of node.items) {
        if (!isScalar(key) || typeof key.value !== 'string' || keys.has(key.value) || key.value === '<<') throw invalid
        keys.add(key.value)
      }
    }
    // Preserve leading zeroes and long decimal passwords / short IDs.
    if (isScalar(node) && typeof node.value === 'number') node.value = node.source
  })
  return list.toJS(doc, { maxAliasCount: 0 })
}

function record(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid
  return value as Fields
}

// Only the schema supplies output keys, including in nested transport options.
function pick(value: unknown, schema: Schema): Fields {
  const source = record(value)
  const result: Fields = {}
  for (const [key, rule] of Object.entries(schema)) {
    if (!Object.hasOwn(source, key) || source[key] == null) continue
    // Some exporters emit empty placeholders for every optional transport.
    if (source[key] === '' && rule !== credential && key !== 'short-id') continue
    result[key] = rule(source[key])
  }
  return result
}

const options = (schema: Schema): Rule => value => pick(value, schema)
const string = (max: number, pattern?: RegExp) => (value: unknown): string => {
  if (typeof value !== 'string' || value.length > max || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value) ||
    (pattern && !pattern.test(value))) throw invalid
  return value
}
const integer = (min: number, max: number) => (value: unknown): number => {
  if (typeof value !== 'string' || !/^\d{1,10}$/u.test(value)) throw invalid
  const n = Number(value)
  if (n < min || n > max) throw invalid
  return n
}
const flag: Rule = value => {
  if (value === true || value === 'true' || value === '1') return true
  if (value === false || value === 'false' || value === '0') return false
  throw invalid
}
const oneOf = (...choices: string[]): Rule => value => {
  if (typeof value !== 'string' || !choices.includes(value)) throw invalid
  return value
}
const arrayOf = (rule: Rule): Rule => value => {
  const items = Array.isArray(value) ? value : [value]
  if (items.length > 16) throw invalid
  return items.map(rule)
}

// Synchronous imports cannot resolve DNS. Accept canonical public IPs or DNS
// names only, never URL syntax, scoped addresses, short/octal IPv4 or LAN names.
function server(value: unknown): string {
  let host = string(253)(value).toLowerCase()
  if (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6) host = host.slice(1, -1)
  if (host.includes('%')) throw invalid
  if (isIP(host)) {
    if (!publicAddress(host)) throw invalid
  } else if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(host) ||
    /\.(?:localhost|localdomain|local|lan|home|internal|intranet|corp|arpa|test|invalid|onion)$/u.test(host) ||
    /(?:^|\.)(?:localtest\.me|lvh\.me|(?:nip|xip|sslip)\.io)$/u.test(host)) throw invalid
  return host
}

const port = integer(1, 65535)
function authority(value: unknown): string {
  const host = string(260)(value)
  const match = /^(\[[\da-f:]+\]|[^:]+)(?::(\d+))?$/iu.exec(host)
  if (!match) throw invalid
  server(match[1])
  if (match[2]) port(match[2])
  return host
}

function requestPath(value: unknown): string {
  const path = string(2048, /^\/(?!\/)/u)(value)
  const decoded = decodeURIComponent(path.split('?')[0]!)
  if (/[\\#\s]|%(?:[01][\da-f]|7f)/iu.test(path) || /^\/\//u.test(decoded) || /[\\%:\p{Cc}]/u.test(decoded) ||
    /(?:^|\/)\.{1,2}(?:\/|$)/u.test(decoded)) throw invalid
  return path
}

function hoppingPorts(value: unknown): string {
  const ports = string(256)(value)
  for (const part of ports.split(',')) {
    const range = part.split('-')
    if (range.length > 2 || port(range[0]) > port(range[1] ?? range[0])) throw invalid
  }
  return ports
}

const credential = string(2048)
const id = string(128, /^[\w-]+$/u)
const cipher = string(80, /^[\w.+-]+$/u)
const bandwidth = string(32, /^\d{1,8}(?:\.\d{1,3})?(?: ?[kmgt]?bps)?$/iu)
const headers = options({ Host: authority, host: authority, 'User-Agent': string(256) })
const common = {
  server, port, udp: flag, tfo: flag, mptcp: flag,
  'ip-version': oneOf('dual', 'ipv4', 'ipv6', 'ipv4-prefer', 'ipv6-prefer'),
}
const tls = {
  sni: server, servername: server, alpn: arrayOf(string(32, /^[\w./-]+$/u)),
  'client-fingerprint': id, fingerprint: string(128, /^[\da-f:]+$/iu),
  'skip-cert-verify': () => false,
}
const streams = {
  ...tls, network: oneOf('tcp', 'ws', 'http', 'h2', 'grpc', 'httpupgrade'),
  'ws-opts': options({
    path: requestPath, headers, 'max-early-data': integer(0, 65535),
    'early-data-header-name': string(128, /^(?:sec-websocket-protocol|x-[a-z0-9-]+)$/iu),
    'v2ray-http-upgrade': flag, 'v2ray-http-upgrade-fast-open': flag,
  }),
  'grpc-opts': options({ 'grpc-service-name': string(256, /^\/?[\w-]+(?:[./][\w-]+)*$/u) }),
  'h2-opts': options({ host: arrayOf(authority), path: requestPath }),
  'http-opts': options({
    method: oneOf('GET', 'POST', 'PUT', 'HEAD'), path: arrayOf(requestPath),
    headers: options({ Host: arrayOf(authority), 'User-Agent': arrayOf(string(256)) }),
  }),
}
const v2ray = {
  ...streams, uuid: id, tls: flag, 'packet-addr': flag, xudp: flag,
  'packet-encoding': oneOf('packetaddr', 'xudp', 'none'),
}
const basic = { ...tls, username: credential, password: credential, tls: flag }
const protocols: Record<string, Schema> = {
  http: basic, socks5: basic,
  ss: { cipher, password: credential, 'udp-over-tcp': flag, 'udp-over-tcp-version': integer(1, 2) },
  trojan: { ...streams, password: credential },
  vmess: { ...v2ray, cipher, alterId: integer(0, 65535), 'global-padding': flag, 'authenticated-length': flag },
  vless: {
    ...v2ray, flow: oneOf('xtls-rprx-vision', 'xtls-rprx-vision-udp443'),
    'reality-opts': options({ 'public-key': string(128, /^[\w+/=-]+$/u), 'short-id': string(16, /^[\da-f]*$/iu) }),
  },
  hysteria2: {
    ...tls, password: credential, ports: hoppingPorts, 'hop-interval': integer(1, 86400),
    up: bandwidth, down: bandwidth, obfs: oneOf('salamander'), 'obfs-password': credential,
  },
  tuic: {
    ...tls, uuid: id, password: credential, token: credential, ip: server,
    'udp-relay-mode': oneOf('native', 'quic'), 'congestion-controller': oneOf('bbr', 'cubic', 'new_reno'),
    'reduce-rtt': flag, 'disable-sni': flag, 'fast-open': flag, 'heartbeat-interval': integer(1, 3600000),
    'request-timeout': integer(1, 60000), 'max-udp-relay-packet-size': integer(1, 65535),
  },
}

const forbidden = new Set([
  'plugin', 'plugin-opts', 'script', 'dialer-proxy', 'proxy', 'proxy-chain', 'proxies', 'relay',
  'path', 'file', 'key', 'private-key', 'certificate', 'client-key', 'client-certificate', 'ca', 'ca-str',
  'interface-name', 'routing-mark', 'tun', 'dns', 'rules', 'proxy-providers', 'proxy-groups', 'external-controller',
  '__proto__', 'prototype', 'constructor',
])

function parseNode(raw: Fields): Fields & { type: string } {
  const kind = string(24)(raw.type).trim().toLowerCase()
  const type = kind === 'hy2' ? 'hysteria2' : kind
  if (!Object.hasOwn(protocols, type) || Object.keys(raw).some(key => forbidden.has(key.toLowerCase()))) throw invalid
  const fields = pick(raw, { ...common, ...protocols[type] })
  if (!fields.server || !fields.port) throw invalid
  if ((type === 'vmess' || type === 'vless') && !fields.uuid) throw invalid
  if (type === 'ss' && !fields.cipher) throw invalid
  if (['ss', 'trojan', 'hysteria2'].includes(type) && !fields.password) throw invalid
  if (type === 'tuic' && !fields.token && !(fields.uuid && fields.password)) throw invalid
  return { type, ...fields }
}

// A credential may be repeated in another row's display name, even when its
// original node or field is filtered out. Keep this comparison local to import.
function privateValues(proxies: unknown[]): string[] {
  const values = new Set<string>()
  for (const proxy of proxies) {
    if (!proxy || typeof proxy !== 'object' || Array.isArray(proxy)) continue
    for (const key of ['username', 'password', 'uuid', 'token', 'auth', 'secret', 'obfs-password', 'private-key']) {
      const value = (proxy as Fields)[key]
      if (typeof value === 'string' && value.trim() && value.length <= 64) values.add(value.normalize('NFKC').trim().toLowerCase())
    }
  }
  return [...values]
}

function displayName(raw: unknown, secrets: string[], index: number, used: Set<string>): string {
  let base = typeof raw === 'string' && raw.length <= 64 ? raw.normalize('NFKC').trim() : ''
  const lower = base.toLowerCase()
  const unsafe = !base || base.length > 48 || /[^\p{L}\p{M}\p{N}\p{So} ._+()\[\]|·×-]/u.test(base) ||
    /[a-z\d_-]{16}|[a-z\d]\.[a-z]{2}|\d+\.\d+\.\d+\.\d+/iu.test(base) ||
    /token|secret|password|uuid|bearer|api[ _-]?key|(?:^|[^a-z])(?:auth|key|pwd|sk)[ _-]|订阅|密钥|密码/iu.test(base) ||
    /^(?:direct|reject|reject-drop|pass|global|compatible|proxy|__proto__|constructor)$/iu.test(base)
  if (unsafe || secrets.some(secret => lower === secret || (secret.length >= 3 && lower.includes(secret)))) {
    base = '节点 ' + (index + 1)
  }
  let name = base
  for (let i = 2; used.has(name.toLowerCase()); i++) {
    const suffix = ' (' + i + ')'
    name = base.slice(0, 48 - suffix.length).replace(/[\ud800-\udbff]$/u, '') + suffix
  }
  used.add(name.toLowerCase())
  return name
}

export function parseClash(text: string): { nodes: Record<string, unknown>[]; skipped: number } {
  if (typeof text !== 'string' || Buffer.byteLength(text) > maxBytes) throw new Error('Clash 配置不能超过 1 MiB。')
  let proxies: unknown[]
  try {
    proxies = proxyList(text)
  } catch {
    throw new Error('请提供有效的 Clash 配置，节点列表最多 500 项，不能包含别名或过深嵌套。')
  }
  const nodes: Fields[] = []
  const used = new Set<string>()
  const secrets = privateValues(proxies)
  for (const [index, value] of proxies.entries()) {
    try {
      const raw = record(value)
      const node = parseNode(raw)
      nodes.push({ name: displayName(raw.name, secrets, index, used), ...node })
    } catch {
      // Never attach parser errors, names or credentials to a skipped node.
    }
  }
  return { nodes, skipped: proxies.length - nodes.length }
}

const maxRedirects = 3
const accepted = [
  'application/yaml', 'application/x-yaml', 'application/yml', 'application/x-yml',
  'text/yaml', 'text/x-yaml', 'text/yml', 'text/x-yml',
  'application/json', 'text/json', 'text/plain', 'application/octet-stream',
]

async function readBody(response: IncomingMessage): Promise<string> {
  const headers = response.headers
  const mime = headers['content-type']?.split(';')[0]?.trim().toLowerCase()
  const length = headers['content-length'] === undefined ? undefined : Number(headers['content-length'])
  if (response.statusCode !== 200 || (mime && !accepted.includes(mime)) ||
    (headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity' ||
    (length !== undefined && (!Number.isSafeInteger(length) || length < 1 || length > maxBytes))) throw invalid
  const parts: Buffer[] = []
  let size = 0
  for await (const part of response) {
    size += part.length
    if (size > maxBytes) throw invalid
    parts.push(part)
  }
  if (!size || !response.complete || (length !== undefined && size !== length)) throw invalid
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size))
}

async function download(value: string, signal: AbortSignal): Promise<string> {
  if (!/^https:\/\//iu.test(value) || /[\\\s\p{Cc}]/u.test(value)) throw invalid
  let url = targetUrl(value)
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted()
    if (url.protocol !== 'https:') throw invalid
    const domain = server(hostname(url))
    const family = isIP(domain)
    const addresses = family ? [{ address: domain, family }] : await dns.lookup(domain, { all: true })
    signal.throwIfAborted()
    if (!addresses.length || addresses.some(entry => entry.family !== isIP(entry.address) ||
      entry.address.includes('%') || !publicAddress(entry.address))) throw invalid
    const pinned = addresses.find(entry => entry.family === 4) ?? addresses[0]!

    // A fresh direct connection to the numeric address avoids both a second
    // resolver lookup and reuse of a pooled/proxied socket. TLS checks the URL host.
    let request: ClientRequest | undefined
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        request = https.request({
          hostname: pinned.address, family: pinned.family, port: 443, agent: false,
          servername: family ? '' : domain, rejectUnauthorized: true,
          checkServerIdentity: (_, certificate) => checkServerIdentity(domain, certificate),
          method: 'GET', path: url.pathname + url.search, signal, maxHeaderSize: 16 * 1024,
          headers: {
            Host: url.host, 'User-Agent': 'clash.meta/1.19', Accept: accepted.join(', '),
            'Accept-Encoding': 'identity',
          },
        }, resolve)
        request.once('error', reject)
        request.end()
      })
      if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) return await readBody(response)
      const location = response.headers.location
      if (!location || redirects >= maxRedirects || /[\\\p{Cc}]/u.test(location)) throw invalid
      url = targetUrl(new URL(location, url).href)
    } finally {
      request?.destroy()
    }
  }
}

export async function fetchClash(url: string, signal: AbortSignal): Promise<string> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  let cancel: () => void
  // System DNS lookups do not take an AbortSignal. Race the entire operation,
  // and check again after resolution so a late answer cannot initiate a request.
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(invalid)
    deadline.addEventListener('abort', cancel, { once: true })
  })
  try {
    return await Promise.race([download(url, deadline), aborted])
  } catch {
    throw new Error(deadline.aborted ? '订阅读取超时或已取消。' : '无法安全读取 Clash 订阅，请检查公网 HTTPS 地址和订阅内容。')
  } finally {
    deadline.removeEventListener('abort', cancel!)
  }
}
