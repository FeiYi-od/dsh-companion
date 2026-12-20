import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { connect, isIP, type Socket } from 'node:net'
import { hostname, parsePublicProxy, proxySocket, publicAddress, targetUrl, type Address } from './public-web.ts'

const MAX_CONNECTIONS = 80
const CONNECTION_IDLE_MS = 25_000
const CONNECT_BUDGET_MS = 10_000
const TUNNEL_RESPONSE = 'HTTP/1.1 200 Connection Established\r\n\r\n'
const PROXY_AUTH_RESPONSE = 'HTTP/1.1 407 Proxy Authentication Required\r\n' +
  'Proxy-Authenticate: Basic realm="companion-browser"\r\nConnection: close\r\n\r\n'
const DENIAL_RESPONSE = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'
const HOP_HEADERS = [
  'connection', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'upgrade',
  'keep-alive', 'transfer-encoding', 'te', 'trailer', 'expect', 'content-length',
] as const

export function browserTarget(value: string): URL {
  const result = targetUrl(value)
  const host = hostname(result)
  if (isIP(host) !== 0 && !publicAddress(host)) throw new Error('不支持该地址')
  result.hash = new URL(value).hash
  return result
}

export async function browserAddress(target: URL): Promise<Address> {
  const domain = hostname(target)
  const literal = isIP(domain)
  const addresses: readonly Address[] = literal === 0 ? await lookup(domain, { all: true }) : [{ address: domain, family: literal }]
  // Treat a mixed public/private answer as a denial, even when a public answer appears first.
  if (addresses.length === 0 || addresses.some(({ address }) => !publicAddress(address))) throw new Error('不支持该地址')
  return addresses.find(({ family }) => family === 4) ?? addresses[0]!
}

function forwardHeaders(input: IncomingHttpHeaders): IncomingHttpHeaders {
  const headers = { ...input }
  for (const header of HOP_HEADERS) delete headers[header]
  for (const header of (input.connection ?? '').split(',')) delete headers[header.trim().toLowerCase()]
  return headers
}

/** Authenticated loopback-only proxy. Chromium never resolves or connects to a page origin directly. */
export async function createBrowserNetwork(upstream: () => string | Promise<string>, official?: (url:URL)=>boolean) {
  const username = 'companion'
  const password = randomBytes(32).toString('hex')
  const expectedAuth = Buffer.from('Basic ' + Buffer.from(username + ':' + password).toString('base64'))
  const sockets = new Set<Socket>()
  const stop = new AbortController()

  function authorized(req: IncomingMessage): boolean {
    const auth = Buffer.from(req.headers['proxy-authorization'] ?? '')
    return auth.length === expectedAuth.length && timingSafeEqual(auth, expectedAuth)
  }

  function track(socket: Socket): void {
    sockets.add(socket)
    socket.setTimeout(CONNECTION_IDLE_MS)
    socket.once('timeout', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    if (stop.signal.aborted) socket.destroy()
  }

  async function dial(target: URL, port: number, signal: AbortSignal): Promise<Socket> {
    signal.throwIfAborted()
    const proxy = parsePublicProxy(await upstream())
    signal.throwIfAborted()
    if(official){
      if(port!==443||!official(target))throw Error('不属于本站')
      // 仅固定官网浏览器允许代理解析站点域名。普通网页工具继续校验并固定公网 IP。
      if(proxy){
        const peer=await proxySocket(proxy,{domain:hostname(target)},port,signal)
        track(peer)
        return peer
      }
    }
    const address = await browserAddress(target)
    signal.throwIfAborted()
    // Use the checked address for both direct and upstream CONNECT paths.
    const socket = proxy ? await proxySocket(proxy, address, port, signal)
      : connect({ host: address.address, family: address.family, port })
    track(socket)
    if (!proxy) {
      const abort = () => socket.destroy()
      signal.addEventListener('abort', abort, { once: true })
      try {
        signal.throwIfAborted()
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', resolve)
          socket.once('error', reject)
          socket.once('close', () => reject(new Error('连接已关闭')))
        })
      } catch (error) {
        socket.destroy()
        throw error
      } finally {
        signal.removeEventListener('abort', abort)
      }
    }
    return socket
  }

  function deadline(): AbortSignal {
    return AbortSignal.any([stop.signal, AbortSignal.timeout(CONNECT_BUDGET_MS)])
  }

  const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: CONNECTION_IDLE_MS }, (req, response) => {
    if (!authorized(req)) {
      response.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="companion-browser"', Connection: 'close' }).end()
      return
    }
    void (async () => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') ||
        req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0) throw new Error()
      const target = browserTarget(req.url ?? '')
      if (target.protocol !== 'http:') throw new Error()
      const socket = await dial(target, 80, deadline())
      if (response.destroyed) {
        socket.destroy()
        return
      }
      const agent = new Agent()
      agent.createConnection = () => socket
      const headers = forwardHeaders(req.headers)
      delete headers.authorization
      headers.host = target.host
      const outgoing = request({
        host: hostname(target), port: 80, method: req.method, path: target.pathname + target.search,
        agent, headers,
      }, (received) => {
        if (response.destroyed) {
          received.destroy()
          return
        }
        response.writeHead(received.statusCode ?? 502, forwardHeaders(received.headers))
        received.once('error', () => response.destroy())
        received.pipe(response)
      })
      outgoing.once('error', () => {
        if (response.headersSent) response.destroy()
        else response.writeHead(502, { Connection: 'close' }).end()
      })
      response.once('close', () => { outgoing.destroy(); agent.destroy() })
      outgoing.end()
    })().catch(() => {
      if (response.headersSent) response.destroy()
      else response.writeHead(403, { Connection: 'close' }).end()
    })
  })
  server.maxConnections = MAX_CONNECTIONS
  server.on('connection', track)
  server.on('upgrade', (_request, socket) => socket.destroy())
  server.on('connect', (req, client, head) => {
    if (!authorized(req)) {
      client.end(PROXY_AUTH_RESPONSE)
      return
    }
    void (async () => {
      // CONNECT carries only a plain host and the public HTTPS port.
      if (head.length !== 0 || !/^(?:\[[A-F0-9:]+\]|[a-z0-9.-]+):443$/iu.test(req.url ?? '')) throw new Error()
      const target = browserTarget('https://' + req.url)
      const peer = await dial(target, 443, deadline())
      if (client.destroyed) {
        peer.destroy()
        return
      }
      client.once('close', () => peer.destroy())
      peer.once('close', () => client.destroy())
      client.write(TUNNEL_RESPONSE)
      client.pipe(peer)
      peer.pipe(client)
    })().catch(() => client.end(DENIAL_RESPONSE))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('浏览器代理无法启动')

  return {
    options: { server: 'http://127.0.0.1:' + address.port, username, password, bypass: '<-loopback>' },
    close(): Promise<void> {
      stop.abort()
      for (const socket of sockets) socket.destroy()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
