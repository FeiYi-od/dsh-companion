// 由 web-art-pack.mjs 将服务和两份静态资源编入同一入口。
import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { statSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { createWebArt } from '../src/host/dsh/web-art.ts'

const loopback = '127.0.0.1'
const bodyLimit = 2 * 1024 * 1024
const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>电脑端网页生图</title>
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/app.css">
</head>
<body class="dshc-root wa-desktop-shell"><div id="root"></div><script type="module" src="/app.js"></script></body>
</html>`

const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
}

function send(res, status, type, text) {
  res.writeHead(status, { ...headers, 'Content-Type': type + '; charset=utf-8' })
  res.end(text)
}

function fail(res, status, reason) {
  // 提前拒绝时可能还有未读的请求体，不能复用该连接。
  res.setHeader('Connection', 'close')
  send(res, status, 'application/json', JSON.stringify({ reason }))
}

function file(path) {
  return isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile()
}

function systemBrowser() {
  if (process.platform === 'win32') {
    const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
    return ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']
      .flatMap(exe => bases.filter(Boolean).map(base => join(base, exe))).find(file)
  }
  if (process.platform === 'darwin') {
    return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(file)
  }
  return ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(file)
}

function openPage(url) {
  const command = process.platform === 'win32'
    ? [join(process.env.SystemRoot, 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler']
    : [process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open']
  const child = spawn(command[0], [...command.slice(1), url], { stdio: 'ignore', windowsHide: true })
  const manual = () => console.error('无法自动打开，请在交互终端中用 --no-open 重启并手动打开链接。')
  child.once('error', manual)
  child.once('exit', code => { if (code) manual() })
  child.unref()
}

// 不使用会折叠或丢弃重复字段的 req.headers。
function single(values, expected) {
  return values?.length === 1 && values[0] === expected
}

function authorized(values, bearer) {
  if (values?.length !== 1) return false
  const actual = Buffer.from(values[0])
  return actual.length === bearer.length && timingSafeEqual(actual, bearer)
}

async function readAction(req, res) {
  const h = req.headersDistinct
  if (h['content-encoding'] || h['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(h['content-type'][0])) {
    return fail(res, 415, '请发送 UTF-8 JSON。')
  }
  if (Number(h['content-length']?.[0]) > bodyLimit) return fail(res, 413, '请求超过 2 MB。')

  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > bodyLimit) return fail(res, 413, '请求超过 2 MB。')
    chunks.push(chunk)
  }
  try {
    const data = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))
    const q = JSON.parse(data)
    if (q && typeof q === 'object' && !Array.isArray(q)) return q
  } catch { /* 不回显解析错误或原文 */ }
  return fail(res, 400, '请求必须是 JSON 对象。')
}

function start({ idleSeconds, noOpen }) {
  // 启动链接是凭据，只允许直接显示在终端，不能进入管道或重定向文件。
  const terminal = [process.stdout, process.stderr].find(stream => stream.isTTY)
  if (noOpen && !terminal) {
    console.error('--no-open 需要交互终端来显示一次性链接，请勿重定向终端输出。')
    process.exitCode = 1
    return
  }
  const modulePath = join(import.meta.dirname, 'node_modules', 'playwright-core', 'index.mjs')
  const executablePath = systemBrowser()
  if (!file(modulePath) || !executablePath) {
    console.error('请检查同目录的 node_modules/playwright-core 和系统安装的 Edge 或 Chrome。')
    process.exitCode = 1
    return
  }
  // 防止 Playwright 继承调试日志选项并输出页面内容。
  delete process.env.DEBUG
  delete process.env.PWDEBUG
  const service = createWebArt({
    modulePath, executablePath, native: true, systemNetwork: true,
    identity: () => 'desktop', root: join(homedir(), '.dsh-art-desktop'),
  })
  const token = randomBytes(32).toString('base64url')
  const bearer = Buffer.from('Bearer ' + token)
  let host, origin, timer
  let claimed = false
  let closing = false
  let active = 0

  function renew() {
    clearTimeout(timer)
    timer = setTimeout(shutdown, idleSeconds * 1000)
  }

  async function route(req, res) {
    const h = req.headersDistinct
    const site = h['sec-fetch-site']
    if (closing || !single(h.host, host) || (h.origin && !single(h.origin, origin)) ||
        (site && !single(site, 'same-origin') && !single(site, 'none'))) {
      return fail(res, 403, '来源不允许。')
    }
    if (req.method === 'GET') {
      // 顶层导航及部分静态资源没有 Origin。页面仅交付一次，凭据只在 URL 片段中。
      if (req.url === '/') {
        if (claimed) return fail(res, 410, '链接已使用，请重新启动电脑端。')
        claimed = true
        return send(res, 200, 'text/html', html)
      }
      if (req.url === '/app.js') return send(res, 200, 'text/javascript', WEB_ART_JS)
      if (req.url === '/app.css') return send(res, 200, 'text/css', WEB_ART_CSS)
      return fail(res, 404, '无此资源。')
    }
    if (req.method !== 'POST' || req.url !== '/action') return fail(res, 405, '不支持的请求。')
    if (!single(h.origin, origin) || (site && !single(site, 'same-origin')) ||
        !authorized(h.authorization, bearer)) {
      return fail(res, 403, '无权访问。')
    }
    const q = await readAction(req, res)
    if (!q || closing) return
    const interactive = q.op !== 'poll'
    if (interactive) {
      active++
      clearTimeout(timer)
    }
    try {
      const result = await service.handle(q)
      send(res, 200, 'application/json', JSON.stringify(result))
    } finally {
      if (interactive && --active === 0 && !closing) renew()
    }
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) fail(res, 500, '网页操作未完成，请重试。')
      else res.destroy()
    })
  })
  server.maxHeadersCount = 0 // 在 Node 的头部字节上限内检查所有重复字段，避免静默截断。

  async function shutdown() {
    if (closing) return
    closing = true
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
    try { await service.dispose() }
    catch {
      process.exitCode = 1
      console.error('清理未完成，请检查专用浏览器是否已关闭。')
    }
  }
  function fatal() {
    process.exitCode = 1
    console.error('电脑端发生错误，正在退出。')
    void shutdown()
  }
  server.on('error', fatal)
  process.on('uncaughtException', fatal)
  process.on('unhandledRejection', fatal)
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  if (process.platform === 'win32') process.on('SIGBREAK', shutdown)
  server.listen(0, loopback, () => {
    host = loopback + ':' + server.address().port
    origin = 'http://' + host
    renew()
    const url = origin + '/#' + token
    terminal?.write('电脑端网页生图 · 链接仅限本机使用一次，请勿分享或记录。\n' + url + '\n')
    console.log(`空闲 ${idleSeconds} 秒后退出，按 Ctrl+C 关闭。`)
    if (!noOpen) openPage(url)
  })
}

try {
  const { values } = parseArgs({ options: {
    'no-open': { type: 'boolean' },
    'idle-seconds': { type: 'string', default: '1800' },
  } })
  const idleSeconds = Number(values['idle-seconds'])
  if (!Number.isInteger(idleSeconds) || idleSeconds < 1 || idleSeconds > 86400) throw new Error()
  start({ noOpen: values['no-open'], idleSeconds })
} catch {
  console.error('启动失败。用法 node web-art-desktop.mjs [--no-open] [--idle-seconds 1..86400]')
  process.exitCode = 1
}
