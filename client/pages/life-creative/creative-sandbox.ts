const OFFLINE = "default-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; script-src-attr 'none'"

// These entry points are serialized from the trusted client bundle. Keep them
// self-contained. Script source only crosses into the Worker as a message.
function runModule() {
  addEventListener('message', async (event: MessageEvent<string>) => {
    const port = event.ports[0]!
    const send = port.postMessage.bind(port)
    // The frame allows blob workers for this bootstrap only. Do not pass on
    // worker creation or the public message channel to the imported module.
    for (const name of ['Worker', 'SharedWorker', 'importScripts', 'postMessage']) {
      Object.defineProperty(globalThis, name, { value: undefined, configurable: false })
    }

    let lines = 0
    let remaining = 16_384
    let clipped = false
    const truncate = (text: string, limit: number) => {
      if (text.length <= limit) return text
      clipped = true
      return text.slice(0, limit - 1) + '…'
    }
    // Bound object traversal before serialization, including circular data.
    function format(value: unknown, depth = 0): string {
      try {
        if (typeof value === 'string') return depth ? JSON.stringify(truncate(value, 256)) : value
        if (value instanceof Error) return String(value)
        if (typeof value === 'function') return '[Function]'
        if (typeof value === 'bigint') return String(value) + 'n'
        if (value === null || typeof value !== 'object') return String(value)
        if (depth >= 3) return '…'
        const array = Array.isArray(value)
        const fields: string[] = []
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue
          if (fields.length === 10) {
            fields.push('…')
            clipped = true
            break
          }
          const prefix = array ? '' : JSON.stringify(truncate(key, 80)) + ': '
          fields.push(prefix + format((value as Record<string, unknown>)[key], depth + 1))
        }
        return (array ? '[' : '{') + fields.join(', ') + (array ? ']' : '}')
      } catch {
        return '[无法显示]'
      }
    }
    const log = (kind: string) => (...args: unknown[]) => {
      if (lines >= 80 || remaining <= 0) {
        clipped = true
        return
      }
      lines++
      const limit = Math.min(2_048, remaining)
      let text = ''
      for (const arg of args) {
        text += (text ? ' ' : '') + format(arg)
        if (text.length > limit) break
      }
      text = truncate(text, limit)
      remaining -= text.length
      send({ kind, text })
    }
    Object.assign(console, {
      log: log('log'), info: log('log'), debug: log('log'), table: log('log'),
      warn: log('warn'), error: log('err'),
    })
    const fail = (reason: unknown) => send({ kind: 'failure', text: truncate(format(reason), 1_024) })
    addEventListener('unhandledrejection', (e) => {
      e.preventDefault()
      fail(e.reason)
    })
    const url = URL.createObjectURL(new Blob([event.data], { type: 'text/javascript' }))
    // Keep a user export named "then" out of the import promise's resolution.
    const entry = URL.createObjectURL(new Blob(['export * as work from ', JSON.stringify(url)], { type: 'text/javascript' }))
    try {
      const { work } = await import(entry)
      const names = truncate(Object.keys(work).join('、'), 1_024)
      // Let the browser report unhandled rejections from module evaluation.
      setTimeout(() => send({ kind: 'done', names, lines, clipped }), 0)
    } catch (error) {
      fail(error)
    } finally {
      URL.revokeObjectURL(entry)
      URL.revokeObjectURL(url)
    }
  }, { once: true })
}

function startPreview(bootstrap: string) {
  const { title, code } = JSON.parse(document.getElementById('artifact')!.textContent!)
  document.getElementById('title')!.textContent = title + ' · 沙箱运行输出'
  const out = document.getElementById('out')!
  const status = document.getElementById('status')!
  status.textContent = '正在试跑…'
  const append = (kind: string, text: string) => {
    const line = document.createElement('div')
    line.className = 'line ' + kind
    line.textContent = text
    out.appendChild(line)
  }
  const { port1, port2 } = new MessageChannel()
  let worker: Worker | undefined
  let url: string | undefined
  let stopped = false
  const finish = (text: string, ok = false) => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    port1.close()
    worker?.terminate()
    if (url) URL.revokeObjectURL(url)
    status.className = ok ? 'ok' : 'err'
    status.textContent = text
  }
  const timer = setTimeout(() => finish('运行超时，已终止小程序（限时 3 秒）。'), 3_000)
  addEventListener('pagehide', () => finish('已停止运行。'), { once: true })
  port1.onmessage = ({ data }) => {
    if (stopped) return
    if (data.kind === 'failure') {
      finish('运行出错：' + data.text)
    } else if (data.kind === 'done') {
      if (data.lines === 0) append('log', '脚本执行完毕（未产生 console 输出）。')
      if (data.names) append('exports', '已导出接口：' + data.names)
      finish('✓ 沙箱试跑成功（共输出 ' + data.lines + ' 条记录）' + (data.clipped ? '，输出已截断。' : ''), true)
    } else {
      append(data.kind, data.text)
    }
  }
  port1.onmessageerror = () => finish('运行出错：无法读取小程序输出。')
  try {
    // A module Worker cannot load its initial blob in an opaque Chromium
    // iframe. A classic Worker can import its own local ES module natively.
    url = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }))
    worker = new Worker(url)
    worker.onerror = (event) => {
      event.preventDefault()
      finish('运行出错：' + (event.message || '浏览器无法启动离线 Worker。').slice(0, 1_024))
    }
    worker.postMessage(code, [port2])
  } catch (error) {
    finish('运行出错：' + String(error).slice(0, 1_024))
  }
}

export function buildScriptRunnerHtml(code: string, title: string): string {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
  const policy = OFFLINE + `; script-src 'nonce-${nonce}' blob:; style-src 'nonce-${nonce}'; worker-src blob:`
  const data = JSON.stringify({ code, title }).replaceAll('<', '\\u003c')
  const bootstrap = '(' + runModule.toString() + ')()'
  return `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 14px 16px; font: 13px/1.65 ui-monospace, Consolas, monospace; background: Canvas; color: CanvasText; overflow-wrap: anywhere; }
  header { display: flex; justify-content: space-between; gap: 8px; padding-bottom: 10px; margin-bottom: 10px; border-bottom: 1px solid ButtonBorder; font-family: system-ui, sans-serif; }
  header span { flex: none; }
  #status { margin-bottom: 8px; }
  .line { padding: 4px 8px; border-radius: 6px; margin-bottom: 4px; white-space: pre-wrap; background: ButtonFace; color: ButtonText; }
  .warn { border-inline-start: 3px solid currentColor; }
  .err { color: MarkText; background: Mark; font-weight: bold; }
  .ok, .exports { font-weight: 600; }
</style></head>
<body><header><strong id="title"></strong><span>离线安全沙箱</span></header>
<div id="status" role="status">未能启动沙箱，请检查浏览器的脚本策略。</div><div id="out"></div>
<script type="application/json" id="artifact">${data}</script>
<script nonce="${nonce}">(${startPreview.toString()})(${JSON.stringify(bootstrap)})</script>
</body></html>`
}

function watchGameErrors() {
  let shown = false
  const report = (reason: unknown) => {
    if (shown) return
    shown = true
    const notice = document.createElement('div')
    notice.setAttribute('role', 'alert')
    notice.style.cssText = 'position:fixed;inset:auto 0 0;z-index:2147483647;padding:10px;color:MarkText;background:Mark;font:14px/1.5 system-ui;overflow-wrap:anywhere'
    notice.textContent = '小游戏运行出错：' + String(reason).slice(0, 512)
    document.documentElement.appendChild(notice)
  }
  addEventListener('error', (e) => report(e.message))
  addEventListener('unhandledrejection', (e) => report(e.reason))
}

export function buildGamePreviewHtml(html: string): string {
  // Enforce the offline policy before any markup, including older saved games
  // without a CSP. Preserve standards mode and the game's stricter policies.
  const policy = OFFLINE + "; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src 'none'"
  return `<!doctype html><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="${policy}">` +
    `<script>(${watchGameErrors.toString()})()</script>` +
    html.replace(/^<!doctype\s+html\s*>/iu, '')
}
