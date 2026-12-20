// 独立的本机授权桥。只有交互式入口加载真实应用，测试注入模拟实现。
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'

const loopback = '127.0.0.1'
const names = {
  doubao: '豆包', qwen: '千问', gemini: 'Gemini', antigravity: 'Antigravity',
  codex: 'Codex', gpt: 'ChatGPT', claude: 'Claude', grok: 'Grok',
}
const known = id => typeof id === 'string' && Object.hasOwn(names, id)
const one = values => values?.length === 1 ? values[0] : undefined
const bodyLimit = 8192
const timedOut = Symbol('timeout')

async function within(ms, run, signal) {
  const limit = Promise.withResolvers()
  const timer = setTimeout(limit.reject, ms, timedOut)
  const cancel = () => limit.reject(signal.reason)
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([limit.promise, run()])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

function validOrigin(origin) {
  if (!/^https?:\/\/[a-z0-9.:[\]_-]+$/.test(origin)) return false
  try { return new URL(origin).origin === origin }
  catch { return false }
}

function authorized(value, bearer) {
  if (!value || value.length !== bearer.length) return false
  return timingSafeEqual(Buffer.from(value, 'latin1'), bearer)
}

function respond(res, status, data) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Vary': 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network',
    'Connection': 'close',
  })
  res.end(data && JSON.stringify(data))
}

function fail(res, status, error) {
  respond(res, status, { ok: false, error })
}

function preflight(h, res) {
  const headers = one(h['access-control-request-headers'])
  const pna = h['access-control-request-private-network']
  if (one(h['access-control-request-method']) !== 'POST' ||
      (h['access-control-request-headers'] && !headers?.split(',').every(
        key => ['authorization', 'content-type'].includes(key.trim().toLowerCase()))) ||
      (pna && one(pna) !== 'true')) {
    return fail(res, 403, '不支持的预检。')
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  if (pna) res.setHeader('Access-Control-Allow-Private-Network', 'true')
  respond(res, 204)
}

// 严格限定每个动作的字段，不转交任意工具、网址、命令或选项。
function validAction(q) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return false
  const size = Object.keys(q).length
  if (q.action === 'detect') return size === 1
  if (q.action === 'revoke' && size === 1) return true
  if (!known(q.id)) return false
  if (q.action === 'open' || q.action === 'revoke') return size === 2
  return q.action === 'send' && size === 3 && typeof q.text === 'string' &&
    q.text.trim().length > 0 && q.text.isWellFormed() && [...q.text].length <= 400 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}]/u.test(q.text)
}

async function readAction(req, res) {
  const h = req.headersDistinct
  if (h['content-encoding'] ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(one(h['content-type']))) {
    return fail(res, 415, '仅支持 UTF-8 JSON。')
  }
  if (Number(one(h['content-length'])) > bodyLimit) return fail(res, 413, '请求过大。')
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > bodyLimit) return fail(res, 413, '请求过大。')
    chunks.push(chunk)
  }
  try {
    const q = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (validAction(q)) return q
  } catch { /* 不回显原始 JSON 或解析错误 */ }
  fail(res, 400, '请求无效，消息需为 1 至 400 字的普通文本。')
}

function publicApps(items) {
  return items.filter(item => known(item?.id)).map(item => {
    const { id, installed, alternative } = item
    const info = { id, name: names[id], installed: installed === true }
    for (const key of ['running', 'web', 'detectionFailed']) {
      if (typeof item[key] === 'boolean') info[key] = item[key]
    }
    if (known(alternative)) info.alternative = alternative
    return info
  })
}

export async function startVisitDesktop({
  apps, confirm, idleMs = 30 * 60_000, confirmMs = 60_000, operationMs = 130_000,
}) {
  const token = randomBytes(32).toString('hex')
  const bearer = Buffer.from('Bearer ' + token)
  const allowed = new Set()
  const shutdown = new AbortController()
  const { promise: closed, resolve: finish } = Promise.withResolvers()
  let host, boundOrigin, active, idleTimer

  function renew() {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(close, idleMs)
  }

  function success(res, origin, data = {}) {
    boundOrigin ??= origin
    respond(res, 200, { ok: true, ...data, allowed: [...allowed] })
  }

  async function operate(q, origin, res) {
    const { action, id, text } = q
    if (action === 'revoke') {
      if (origin !== (boundOrigin ?? active?.origin)) return fail(res, 403, '尚未配对。')
      if (!id) {
        respond(res, 200, { ok: true, allowed: [] })
        return close()
      }
      allowed.delete(id)
      if (active?.id === id) active.controller.abort()
      if (!active) renew()
      return success(res, origin)
    }
    // 不排队等待下一次本机确认，防止过期的请求在用户离开后执行。
    if (active) return fail(res, 409, '正在处理另一项拜访，请稍后再试。')
    if (action === 'send' && !allowed.has(id)) return fail(res, 403, '请先在本机授权打开。')
    if (text?.includes(token)) return fail(res, 400, '消息不能包含配对凭据。')

    clearTimeout(idleTimer)
    const controller = new AbortController()
    const { signal } = controller
    active = { id, origin, controller }
    const cancel = () => controller.abort()
    res.once('close', cancel)
    let executing = false
    try {
      if (action !== 'detect') {
        const yes = await within(confirmMs, () => confirm({ action, id, text, origin }, signal), signal)
        if (yes !== true || signal.aborted) return fail(res, 403, '本机未确认。')
      }
      executing = true
      // 应用调用开始后，即使页面断开也要等它完成才能放行下一项。
      const result = await within(operationMs, () => {
        if (action === 'detect') return apps.detect()
        if (action === 'open') return apps.open(id)
        return apps.send(id, text)
      }, shutdown.signal)
      if (signal.aborted) return fail(res, 403, '授权已撤销。')
      if (action === 'detect') return success(res, origin, { apps: publicApps(result) })
      if (action === 'open') {
        allowed.add(id)
        return success(res, origin)
      }
      if (typeof result !== 'string' || result.includes(token)) throw new Error()
      success(res, origin, { reply: result })
    } catch (error) {
      if (error === timedOut) {
        fail(res, 504, executing ? '应用操作超时，桥接已关闭，请核实结果。' : '本机确认超时。')
        // 应用没有取消接口，不能让下一项与迟到的操作并行。
        if (executing) return close()
      } else if (signal.aborted) {
        fail(res, 403, '操作已取消。')
      } else {
        fail(res, 500, action === 'send' ? '未取得回答，请先在官网核实是否已发送。' : '拜访未完成，请在本机检查应用。')
      }
    } finally {
      res.off('close', cancel)
      controller.abort()
      active = undefined
      if (!shutdown.signal.aborted) renew()
    }
  }

  async function route(req, res) {
    const h = req.headersDistinct
    const origin = one(h.origin)
    if (shutdown.signal.aborted || req.socket.remoteAddress !== loopback || one(h.host) !== host ||
        h.forwarded || h['x-real-ip'] || Object.keys(h).some(key => key.startsWith('x-forwarded-')) ||
        !validOrigin(origin) || (boundOrigin && origin !== boundOrigin)) {
      return fail(res, 403, '来源不允许。')
    }
    if (req.url !== '/visit') return fail(res, 404, '无此接口。')
    res.setHeader('Access-Control-Allow-Origin', origin)
    if (req.method === 'OPTIONS') return preflight(h, res)
    if (req.method !== 'POST') return fail(res, 405, '仅支持 POST。')
    if (!authorized(one(h.authorization), bearer)) return fail(res, 403, '配对凭据无效。')
    const q = await readAction(req, res)
    if (!q || res.destroyed || shutdown.signal.aborted) return
    // 读请求体期间另一个请求可能已经完成配对。
    if (boundOrigin && origin !== boundOrigin) {
      res.removeHeader('Access-Control-Allow-Origin')
      return fail(res, 403, '来源不允许。')
    }
    return operate(q, origin, res)
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, '请求处理失败。')
      else res.destroy()
    })
  })
  server.maxHeadersCount = 0 // 在头部字节上限内保留全部字段以拒绝重复的 Host、Origin、Authorization。
  server.maxConnections = 32

  function close() {
    if (shutdown.signal.aborted) return closed
    shutdown.abort()
    clearTimeout(idleTimer)
    active?.controller.abort()
    allowed.clear()
    server.close()
    server.closeAllConnections()
    within(5000, () => apps.dispose()).then(() => finish(true), () => finish(false))
    return closed
  }

  server.listen(0, loopback)
  try {
    await once(server, 'listening')
  } catch (error) {
    await close()
    throw error
  }
  server.on('error', close)
  const { port } = server.address()
  host = loopback + ':' + port
  renew()
  return { port, pairing: port + '.' + token, close, closed }
}

export async function confirmVisit(rl, { action, id, text, origin }, signal) {
  const code = String(randomInt(1000, 10000))
  const preview = action === 'send'
    ? '发送给 ' + names[id] + '，回答将返回此来源。消息预览（特殊字符已转义）\n' +
      JSON.stringify(text).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, char => '\\u{' + char.codePointAt(0).toString(16) + '}')
    : '授权并打开 ' + names[id] + '，后续每条发送仍需确认。'
  // 在支持备用屏幕的终端只显示本次预览，结束后还原原始屏幕。
  rl.output.write('\x1b[?1049h\x1b[2J\x1b[H请求来源 ' + origin + '\n' + preview + '\n')
  try {
    const answer = await rl.question('60 秒内输入 ' + code + ' 并回车确认，其他输入拒绝。 ', { signal })
    return answer === code
  } finally {
    rl.output.write('\x1b[?1049l')
  }
}

async function main() {
  const { stdin: input, stdout: output } = process
  if (!input.isTTY || !output.isTTY) {
    console.error('AI 拜访需要本机交互终端，请勿使用管道或重定向。')
    return 1
  }
  delete process.env.DEBUG
  delete process.env.PWDEBUG
  const { createVisitApps } = await import('./visit-apps.mjs')
  const rl = createInterface({ input, output, historySize: 0 })
  const bridge = await startVisitDesktop({ apps: createVisitApps(), confirm: (q, signal) => confirmVisit(rl, q, signal) })
  const stop = () => bridge.close()
  let failed = false
  function fatal() {
    failed = true
    stop()
  }
  rl.on('SIGINT', stop)
  rl.on('close', stop)
  for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(event, stop)
  process.on('uncaughtException', fatal)
  process.on('unhandledRejection', fatal)
  output.write('AI 拜访 · 仅粘贴到本机浏览器中可信的拜访页面，请勿分享或截图。\n' +
    bridge.pairing + '\n空闲 30 分钟后退出。按 Ctrl+C 可撤销全部授权并退出。\n')
  const disposed = await bridge.closed
  rl.close()
  if (failed || !disposed) {
    console.error('拜访异常结束，请检查专用浏览器是否已关闭。')
    return 1
  }
  return 0
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(code => process.exit(code), () => {
    console.error('无法启动 AI 拜访，请检查电脑端文件和 Node.js 22+ 环境。')
    process.exit(1)
  })
}
