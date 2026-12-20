// 独立 Windows 电脑端。授权和每条消息的确认由调用方在调用 open / send 前完成。
import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const apps = {
  doubao: { name: '豆包', aliases: ['Doubao'] },
  qwen: { name: '千问', aliases: ['Qianwen', 'Qwen', '通义千问', 'Tongyi'] },
  gemini: { name: 'Gemini', aliases: ['Google Gemini'] },
  antigravity: { name: 'Antigravity', aliases: ['Google Antigravity', 'Antigravity IDE', '反重力'], alternative: 'gemini' },
  codex: { name: 'Codex', aliases: ['OpenAI Codex', 'OpenAI.Codex'], alternative: 'gpt' },
  gpt: { name: 'ChatGPT', aliases: ['OpenAI ChatGPT', 'OpenAI.ChatGPT'] },
  claude: { name: 'Claude', aliases: ['Claude Desktop', 'Anthropic.Claude'] },
  grok: { name: 'Grok', aliases: ['xAI Grok'] },
}

// 手动登录允许的顶层跳转。自动化只在 home 所在的官网执行。
const google = ['accounts.google.com', 'accounts.youtube.com']
const apple = ['appleid.apple.com', 'account.apple.com']

// 一律从固定的普通聊天入口开始。thread 仅允许提交后在同一文档中出现。
const sites = {
  doubao: {
    home: 'https://www.doubao.com/chat/', thread: '/chat/',
    login: ['passport.doubao.com'],
    profile: '[data-testid="user_avatar"], [data-testid="user_profile"], [data-testid="sidebar_user_info"], [class*="user-avatar-"]',
    editor: 'textarea[data-testid="chat_input_input"], textarea.semi-input-textarea, [data-testid="chat_input_input"][contenteditable]',
    send: '[data-testid="chat_input_send_button"], #flow-end-msg-send',
    user: '[data-testid="send_message"], [class*="bg-g-send-msg-bubble"]',
    answer: '[data-testid="receive_message"], [class*="bg-g-receive-msg-bubble"]',
    body: '[data-testid="message_text_content"], [class*="flow-markdown-body"]',
  },
  qwen: {
    home: 'https://www.qianwen.com/', thread: '/chat/',
    login: ['login.taobao.com'],
    profile: '[data-testid="user-avatar"], [class*="userAvatar-"], [class*="userInfo-"] [class*="avatar"]',
    editor: 'div[role="textbox"][contenteditable="true"], .qwen-chat-input textarea',
    send: 'button.send-button, [data-testid="send-button"], [class*="sendBtn-"]',
    user: '[class*="questionItem-"], [data-testid="user-message"]',
    answer: '[class*="answerItem-"], [data-testid="assistant-message"]',
    body: '.tongyi-markdown, [class*="bubble-"]',
  },
  gemini: {
    home: 'https://gemini.google.com/app', thread: '/app/',
    login: google,
    profile: ':is(a, button, [role="button"]):is(' + ['Google Account', 'Google 账号', 'Google 帐号', 'Google 账户', 'Google 帳戶']
      .map(label => `[aria-label^="${label}:" i], [aria-label^="${label}：" i]`).join(',') + ')',
    editor: 'rich-textarea [contenteditable="true"], :is(input-area-v2, input-area) .ql-editor[role="textbox"]',
    send: 'button.send-button, button[data-test-id="send-button"]',
    user: 'user-query, .user-query-container', question: '.query-text',
    answer: 'model-response, [data-test-id="model-response"]', body: 'message-content, .markdown',
  },
  gpt: {
    home: 'https://chatgpt.com/', thread: '/c/',
    login: [...google, ...apple, 'auth.openai.com', 'auth0.openai.com', 'auth.chatgpt.com', 'login.live.com', 'login.microsoftonline.com'],
    profile: '[data-testid="accounts-profile-button"], [data-testid="profile-button"], [data-testid="profile-menu-button"], ' +
      'button[aria-label="Open profile menu" i], button[aria-label="打开个人资料菜单"], button[aria-label="打开个人档案菜单"]',
    editor: '#prompt-textarea, textarea[data-testid="prompt-textarea"]',
    send: 'button[data-testid="send-button"]',
    user: '[data-message-author-role="user"]', question: '.whitespace-pre-wrap',
    answer: '[data-message-author-role="assistant"]', body: '.markdown',
  },
  claude: {
    home: 'https://claude.ai/new', thread: '/chat/',
    login: google,
    profile: '[data-testid="user-menu-button"], [data-testid="user-menu-trigger"], [data-testid="account-menu-button"], ' +
      'button[aria-label="Open user menu" i], button[aria-label="打开用户菜单"]',
    editor: '[data-testid="chat-input"][contenteditable], .ProseMirror[contenteditable="true"]',
    send: 'button[data-testid="send-button"], button[aria-label="Send Message" i]',
    user: '[data-testid="user-message"]',
    answer: '[data-testid="assistant-message"], .font-claude-response, .font-claude-message', body: '.standard-markdown',
  },
  grok: {
    home: 'https://grok.com/', thread: '/c/',
    login: [...google, ...apple, 'accounts.x.ai', 'auth.x.ai', 'x.com'],
    profile: '[data-testid="account-menu"], [data-testid="user-menu-button"], button[aria-label="Account menu" i], ' +
      'button[aria-label="账户菜单"], button[aria-label="账号菜单"], button[aria-label="User menu" i]',
    editor: '[data-testid="chat-input"][contenteditable], div.ProseMirror[role="textbox"], textarea[aria-label="Ask Grok anything" i]',
    send: 'button[data-testid="send-button"], button[aria-label="Submit" i], button[aria-label="提交"]',
    user: '[data-testid="user-message"], .items-end .message-bubble',
    answer: '[data-testid="assistant-message"]', body: '.response-content-markdown, .message-bubble',
  },
}

class VisitError extends Error {}

function website(id) {
  if (typeof id !== 'string' || !Object.hasOwn(apps, id)) throw new VisitError('不支持的拜访对象。')
  const { name, alternative } = apps[id]
  if (alternative) {
    const hint = `${name} 暂无可靠的原生聊天接口，不会启动代理。请另选 ${apps[alternative].name} 网页并重新确认。`
    // 桥接层对外统一隐藏异常，静态提示只显示在本机交互终端。
    if (process.stdout.isTTY) process.stdout.write(hint + '\n')
    throw new VisitError(hint)
  }
  return sites[id]
}

// 只查名称，不读窗口标题、命令行、浏览器历史或应用数据。PowerShell 只输出命中的固定标识。
function inventoryScript() {
  const names = Object.entries(apps).map(([id, app]) =>
    `${id} = @('${[app.name, ...app.aliases].join("','")}')`).join('\n')
  return `
    $ProgressPreference = 'SilentlyContinue'
    $targets = @{
      ${names}
    }
    $running = @(Get-Process -Name ($targets.Values | ForEach-Object { $_ }) -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty ProcessName)
    $paths = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
      'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
      'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')
    $installed = @(Get-ItemProperty -Path $paths -Name DisplayName -ErrorAction SilentlyContinue |
      ForEach-Object { $_.DisplayName -replace '\\s+v?\\d+(\\.\\d+)+.*$', '' })
    $installed += @(Get-StartApps -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
    $found = @{}
    foreach ($id in $targets.Keys) {
      $found[$id] = @{
        running = [bool]($targets[$id] | Where-Object { $running -contains $_ })
        installed = [bool]($targets[$id] | Where-Object { $installed -contains $_ })
      }
    }
    ConvertTo-Json -InputObject $found -Compress
  `
}

async function windowsInventory(script) {
  if (process.platform !== 'win32') return
  const exe = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const { stdout } = await promisify(execFile)(exe, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], { windowsHide: true, timeout: 8000, maxBuffer: 32 * 1024 })
  return JSON.parse(stdout)
}

function systemBrowser() {
  if (process.platform !== 'win32') return
  const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
  for (const exe of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
    for (const base of bases) {
      if (!base || !isAbsolute(base)) continue
      const path = join(base, exe)
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path
    }
  }
}

async function launchBrowser(id, signal) {
  const executablePath = systemBrowser()
  if (!executablePath) throw new VisitError('请在 Windows 电脑上安装 Edge 或 Chrome。')
  // 兼容网页生图电脑端的同目录 node_modules 及开发目录的 pnpm 布局。
  const require = createRequire(import.meta.url)
  let chromium
  try {
    const pkg = 'playwright-core/package.json'
    let path
    try { path = require.resolve(pkg) }
    catch { path = createRequire(require.resolve('playwright/package.json')).resolve(pkg) }
    const driver = await import(pathToFileURL(join(dirname(path), 'index.mjs')).href)
    chromium = driver.chromium ?? driver.default?.chromium
  } catch { /* 不返回本机路径 */ }
  signal.throwIfAborted()
  if (!chromium) throw new VisitError('请检查电脑端随包的 node_modules/playwright-core。')
  const root = join(homedir(), '.dsh-visit-desktop')
  const profile = join(root, id)
  for (const path of [root, profile]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new VisitError('请检查专用浏览器资料目录。')
  }
  return chromium.launchPersistentContext(profile, {
    executablePath, headless: false, viewport: null, chromiumSandbox: true, timeout: 15_000,
    acceptDownloads: false, serviceWorkers: 'block', locale: 'zh-CN',
    args: ['--disable-extensions', '--disable-background-networking', '--disable-sync', '--disable-notifications'],
  })
}

// 在新标签的主文档中执行一次。JSHandle 固定文档及编辑器，重载后不会重新定位或补发。
function bindChat({ site, roots, deadline }) {
  const thread = [site.user, site.answer, '[data-message-author-role]', '[data-testid^="conversation-turn-"]',
    'article[data-turn]', '[data-message-id]', '[data-testid="user-message"]', '[data-testid="assistant-message"]',
    '[data-message-role]', '[data-testid="message-block"]', '.user-message', '.assistant-message',
    'user-query', 'model-response', 'message-content', '.message-bubble', '.tongyi-markdown'].join(',')
  const blocked = '[inert], [hidden], [aria-hidden="true"]'
  const disabled = ':disabled, [readonly], [disabled], [aria-disabled="true"], [aria-readonly="true"]'
  const outside = 'aside, nav, header, dialog, [role="dialog"], article, [role="navigation"]'
  const all = selector => Array.from(document.querySelectorAll(selector))
  const visible = el => !el.closest(blocked) && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    el.getClientRects().length && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
  const shown = selector => all(selector).filter(visible)
  const reachable = el => {
    const box = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  }
  const busy = () => shown('[data-testid="stop-button"], [data-testid="stop-response"], [data-test-id="stop-button"], ' +
    '[data-testid="chat_input_stop_button"], [data-is-streaming="true"], .result-streaming, .streaming, ' +
    'button[aria-label^="Stop" i], button[aria-label^="停止"], button[title^="停止"]').length > 0
  function obstacle() {
    if (shown('#challenge-form, #challenge-running, .cf-turnstile, .g-recaptcha, .h-captcha, ' +
      'iframe[src*="challenges.cloudflare.com"], iframe[src*="captcha" i], iframe[title*="captcha" i], ' +
      '[data-testid*="captcha" i], input[autocomplete="one-time-code"]').length ||
      shown('h1,h2,[role="alert"]').some(el => !el.closest(thread) &&
        /verify (?:you|that)|security check|checking your browser|人机验证|安全验证|身份验证|滑动验证|不是机器人/iu.test(el.innerText))) return 'verify'
    if (shown('input[type="password"], [data-testid="to_login_button"], [data-testid="login-button"], ' +
      '[data-testid="signup-button"], a[href^="/auth/login"], a[href="/login"], a[href*="accounts.google.com/ServiceLogin"]').length ||
      shown('button, [role="button"], a[href*="login" i], a[href*="signin" i]').some(el =>
        !el.closest(thread + ', ' + site.profile + ', nav a[href], aside a[href]') &&
          /^(?:log\s*in|sign\s*(?:in|up)|登\s*[录入錄](?:或注册|以继续)?|注册)$/iu
          .test((el.getAttribute('aria-label') || el.innerText).trim()))) return 'login'
    if (shown('dialog[open], [aria-modal="true"], [role="dialog"]').length) return 'changed'
  }
  function attachments() {
    return all('input[type="file"]').some(el => el.files?.length) ||
      document.querySelector('[data-file-id], [data-testid="attachment"], [data-testid="composer-attachment"], ' +
        '[data-testid*="attachment-preview"], [data-testid*="remove-attachment"], [data-testid*="file-preview"], ' +
        '[data-testid*="image-preview"], .attachment-chip, .file-chip, file-preview, image-preview, file-attachment, ' +
        '.file-preview, .attachment-preview, .image-preview, [aria-label^="Remove file" i], [aria-label^="Remove attachment" i], ' +
        '[aria-label^="移除附件"], [aria-label^="删除附件"], [aria-label^="移除文件"], [aria-label^="删除图片"], ' +
        'form img[src^="blob:"], [contenteditable] img, [contenteditable] [contenteditable="false"]')
  }
  const plain = text => text.replace(/\u00a0/gu, ' ').replace(/\r\n?/gu, '\n')
  function matches(el, text) {
    if (el instanceof HTMLTextAreaElement) return el.value === text
    if (!el.isContentEditable || el.querySelector('img,video,audio,[contenteditable="false"]')) return false
    if (!text) {
      const line = el.firstElementChild
      return !el.textContent && (!line || (el.childElementCount === 1 && (line.matches('br') ||
        (line.matches('div,p') && (!line.childElementCount ||
          (line.childElementCount === 1 && line.firstElementChild.matches('br')))))))
    }
    const value = Array.from(el.childNodes, (node, i) =>
      (i && node instanceof Element && node.matches('p,div') ? '\n' : '') + node.textContent).join('')
    return plain(value) === plain(text) || plain(el.innerText) === plain(text)
  }

  let editor, sent = false, prompt = '', interrupted = false
  // 收发页和手动登录页分离，用户介入收发页后不再继续自动操作。
  for (const type of ['pointerdown', 'keydown']) {
    document.addEventListener(type, event => { if (event.isTrusted) interrupted = true }, true)
  }
  function check() {
    if (interrupted || sent || !roots.includes(location.href) || Date.now() >= deadline) return 'changed'
    if (document.querySelector(thread) || busy() || attachments()) return 'occupied'
    const issue = obstacle()
    if (issue) return issue
    const signedIn = shown(site.profile).some(el => !el.closest(disabled + ', article, [contenteditable]'))
    if (!signedIn) return editor ? 'changed' : 'signedOut'
    const candidates = shown('textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]')
    if (!candidates.length && !editor) return 'wait'
    const el = candidates[0]
    if (candidates.length !== 1 || !el.matches(site.editor) || el.closest(outside + ', ' + disabled) ||
        !reachable(el) || (editor && el !== editor)) return 'changed'
    const form = el.form ?? el.closest('form')
    if (form && (!form.contains(el) || !roots.includes(form.action) ||
        (form.target && form.target !== '_self'))) return 'changed'
    if (!matches(el, prompt)) return prompt ? 'changed' : 'occupied'
    editor = el
    return 'ready'
  }
  function write(text) {
    if (!editor || prompt || check() !== 'ready') return 'changed'
    editor.focus({ preventScroll: true })
    if (document.activeElement !== editor || check() !== 'ready') return 'changed'
    if (editor instanceof HTMLTextAreaElement) {
      if (editor.maxLength >= 0 && text.length > editor.maxLength) return 'changed'
      editor.setRangeText(text, 0, 0, 'end')
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    } else {
      const selection = getSelection()
      if (!selection?.isCollapsed || !editor.contains(selection.anchorNode) ||
          !document.execCommand('insertText', false, text)) return 'changed'
    }
    prompt = text
    return check()
  }
  // 只点击明确的发送控件。检查和点击之间没有 await，也没有键盘或表单回退。
  function submit() {
    const status = check()
    if (status !== 'ready' || !prompt) return status
    const buttons = shown(site.send + ', button[aria-label="Send" i], button[aria-label="Send message" i], ' +
      'button[aria-label="发送"], button[aria-label="发送消息"], button[aria-label="发送讯息"]')
      .filter(el => !el.closest(outside + ', a, [contenteditable]'))
      .filter(el => !el.parentElement.closest(site.send))
    if (!buttons.length) return 'wait'
    const button = buttons[0]
    // 通用“发送”文字只能用于同一编辑区。没有明确容器时要求站点特有标记。
    const scope = editor.closest('form, input-area-v2, input-area') ??
      editor.closest('[data-testid="composer"], #composer-background, .input-area, .chat-input, .qwen-chat-input')
    if (buttons.length !== 1 || button.matches('[formaction], [formtarget]') ||
        (button.form && !button.form.contains(editor)) ||
        (scope ? !scope.contains(button) : !button.matches(site.send))) return 'changed'
    if (button.closest(disabled) || !reachable(button)) return 'wait'
    sent = true
    button.click()
    return 'sent'
  }

  // 新对话初始没有消息。只在唯一一条用户回显匹配后，取它之后同一轮的回答。
  const turns = selector => all(selector).filter(el => !el.parentElement.closest(selector) &&
    !el.closest('aside, nav, header, [role="navigation"], [contenteditable]'))
  function read(el, selector) {
    if (!visible(el)) return ''
    const parts = selector ? Array.from(el.querySelectorAll(selector)).filter(node => visible(node) &&
      !node.parentElement.closest(selector)) : []
    return (parts.length ? parts : [el]).map(node => node.innerText).join('\n').trim()
  }
  const base = new URL(site.home)
  let conversation, streaming = false
  function reply() {
    const url = new URL(location.href)
    if (interrupted || !sent || url.protocol !== 'https:' || url.origin !== base.origin || url.username || url.password ||
        url.search || url.hash || (conversation && conversation !== url.href)) return { issue: 'changed' }
    if (!roots.includes(url.href)) {
      if (!url.pathname.startsWith(site.thread) || !/^[a-z0-9_-]+\/?$/iu.test(url.pathname.slice(site.thread.length))) {
        return { issue: 'changed' }
      }
      conversation = url.href
    }
    const issue = obstacle()
    if (issue) return { issue }
    const users = turns(site.user), answers = turns(site.answer)
    if (users.length > 1 || answers.length > 1 || (answers.length && !users.length)) return { issue: 'changed' }
    const generating = busy()
    if (generating) streaming = true
    const user = users[0], answer = answers[0]
    if (!user) return {}
    const echo = read(user, site.question)
    if (echo && plain(echo) !== plain(prompt).trim()) return { issue: 'changed' }
    if (!answer || !echo || generating) return {}
    if (!(user.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING) || user.contains(answer)) return { issue: 'changed' }
    const complete = streaming || answer.closest('[data-is-streaming="false"], [data-status="complete"]') ||
      all('[data-testid="copy-turn-action-button"], [data-test-id="copy-button"], [data-testid="message_action_copy"], ' +
        'button[aria-label="Copy" i], button[aria-label="Copy response" i], button[aria-label="复制"], button[aria-label="复制回答"]')
        .some(el => !el.closest('pre,code,nav,aside') && (answer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))
    return complete ? { text: read(answer, site.body) } : {}
  }
  return { check, write, submit, reply }
}

const issues = {
  login: '请先打开专用官网窗口，手动登录后重新确认。',
  verify: '需要在官网手动完成验证，请完成后重新确认。',
  signedOut: '未确认已登录，请在专用官网窗口手动登录。',
  occupied: '检测到会话、草稿或附件，已停止。请使用空白新对话。',
  changed: '官网页面或对话发生变化，无法确认本次新对话，已停止。',
  wait: '无法确认官网新对话的输入框或发送按钮，已停止。',
}

function requireState(state, expected) {
  if (state !== expected) throw new VisitError(issues[state] ?? issues.changed)
}

// 验证页可能在封闭的 Shadow DOM 内。只检查宿主是否显示，不进入验证帧。
async function checkChallenge(page) {
  for (const frame of page.frames()) {
    if (frame.isDetached() || !frame.parentFrame() ||
        !/^https:\/\/(?:challenges\.cloudflare\.com\/|[^/]*captcha\.com\/|[^/]+\/recaptcha\/)/iu.test(frame.url())) continue
    const owner = await frame.frameElement()
    try {
      if (await owner.isVisible() && await owner.evaluate(el => {
        const r = el.getBoundingClientRect()
        return el.checkVisibility({ checkOpacity: true }) && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight
      })) throw new VisitError(issues.verify)
    } finally { await owner.dispose() }
  }
}

async function roundTrip(context, site, text, signal, deadline, readyMs) {
  // 不在登录标签或恢复出来的页面上检查、填写、读取消息。
  const page = await context.newPage()
  const roots = [site.home, site.home.endsWith('/') ? site.home.slice(0, -1) : site.home + '/']
  const origin = new URL(site.home).origin
  let submitting = false, changed = false, threadUrl
  function valid(href) {
    if (roots.includes(href)) return !threadUrl
    if (!submitting || !href.startsWith(origin + site.thread) ||
        !/^[a-z0-9_-]+\/?$/iu.test(href.slice((origin + site.thread).length))) return false
    threadUrl ??= href
    return threadUrl === href
  }
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame() && !valid(frame.url())) changed = true
  })
  function guard() {
    signal.throwIfAborted()
    if (changed || !valid(page.url())) throw new VisitError(issues.changed)
  }
  signal.throwIfAborted()
  const response = await page.goto(site.home, { waitUntil: 'domcontentloaded', timeout: 20_000 })
  guard()
  if (!response?.ok()) throw new VisitError('官网未就绪，请先打开专用窗口并手动完成登录或验证。')
  const chat = await page.evaluateHandle(bindChat, { site, roots, deadline })
  const readyBy = Date.now() + readyMs
  for (;;) {
    guard()
    const state = await chat.evaluate(dom => dom.check())
    if (state === 'ready') break
    if (!['wait', 'signedOut'].includes(state) || Date.now() >= readyBy) requireState(state, 'ready')
    await delay(250, undefined, { signal })
  }
  // 给官网恢复会话、草稿和附件留出时间。写入和点击时还会在同一个文档内重检。
  await delay(500, undefined, { signal })
  await checkChallenge(page)
  guard()
  requireState(await chat.evaluate((dom, value) => dom.write(value), text), 'ready')
  const buttonBy = Date.now() + Math.min(readyMs, 5000)
  for (;;) {
    await delay(200, undefined, { signal })
    await checkChallenge(page)
    guard()
    submitting = true
    const state = await chat.evaluate(dom => dom.submit())
    if (state === 'sent') break
    submitting = false
    if (state !== 'wait' || Date.now() >= buttonBy) requireState(state, 'sent')
  }
  let previous, since
  for (;;) {
    await delay(400, undefined, { signal })
    guard()
    const result = await chat.evaluate(dom => dom.reply())
    guard()
    if (result.issue) requireState(result.issue, 'reply')
    if (!result.text || result.text !== previous) {
      previous = result.text
      since = Date.now()
    } else if (Date.now() - since >= 1600) {
      await checkChallenge(page)
      guard()
      return result.text
    }
  }
}

function allowedNavigation(site, raw) {
  const url = URL.parse(raw)
  return url?.protocol === 'https:' && !url.username && !url.password && !url.port &&
    (url.origin === new URL(site.home).origin || site.login.includes(url.hostname))
}

async function limitNavigation(context, site) {
  await context.route('**/*', async route => {
    try {
      const request = route.request()
      if (request.isNavigationRequest() && !request.frame().parentFrame() && !allowedNavigation(site, request.url())) {
        return await route.abort('blockedbyclient')
      }
      await route.fallback()
    } catch { await route.abort().catch(() => {}) }
  })
}

async function closeContext(context) {
  let timer
  try {
    await Promise.race([context.close(), new Promise(resolve => { timer = setTimeout(resolve, 3000) })])
  } catch { /* 用户可能已经关闭专用窗口 */ }
  finally { clearTimeout(timer) }
}

// launch / inventory 为离线测试的依赖注入点。创建实例和 detect 均不会启动浏览器。
export function createVisitApps({
  inventory = windowsInventory, launch = launchBrowser,
  timeoutMs = 110_000, readyMs = 15_000, idleMs = 15 * 60_000,
} = {}) {
  const sessions = new Map()
  let disposed = false, active

  async function detect() {
    let found
    try { found = await inventory(inventoryScript()) } catch { /* 探测失败不推断已安装 */ }
    return Object.entries(apps).map(([id, { name, alternative }]) => {
      const running = found?.[id]?.running === true
      return {
        id, name, installed: running || found?.[id]?.installed === true, running,
        web: !alternative, ...(alternative && { alternative }), ...(!found && { detectionFailed: true }),
      }
    })
  }

  async function release(id) {
    const session = sessions.get(id)
    if (!session) return
    sessions.delete(id)
    clearTimeout(session.timer)
    await closeContext(session.context)
  }
  async function run(id, site, text, signal, deadline) {
    let session = sessions.get(id)
    if (!session) {
      const context = await launch(id, signal)
      if (signal.aborted) return closeContext(context)
      session = { context }
      sessions.set(id, session)
      context.once('close', () => {
        clearTimeout(session.timer)
        if (sessions.get(id) === session) sessions.delete(id)
      })
      await limitNavigation(context, site)
    }
    clearTimeout(session.timer)
    signal.throwIfAborted()
    const { context } = session
    if (text !== undefined) return roundTrip(context, site, text, signal, deadline, readyMs)
    const page = context.pages().find(p => p.url() === 'about:blank') ?? await context.newPage()
    signal.throwIfAborted()
    await page.goto(site.home, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    signal.throwIfAborted()
    if (!allowedNavigation(site, page.url())) throw new VisitError('无法确认官网登录页面，已关闭。')
    session.timer = setTimeout(() => { void release(id) }, idleMs)
    session.timer.unref()
  }

  async function perform(id, site, text) {
    if (disposed) throw new VisitError('电脑端拜访已关闭。')
    if (active) throw new VisitError('正在拜访，请勿重复操作。')
    const controller = new AbortController()
    const { signal } = controller
    const deadline = Date.now() + timeoutMs
    const timer = setTimeout(() => controller.abort(new VisitError('拜访超时，已停止。请先核对官网，避免重复发送。')), timeoutMs)
    const stopped = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    active = controller
    let keep = false
    try {
      const result = await Promise.race([run(id, site, text, signal, deadline), stopped])
      keep = text === undefined
      return result
    } catch (err) {
      if (signal.aborted) throw signal.reason
      if (err instanceof VisitError) throw err
      // Playwright 异常可能含网址、正文或本机路径，不能交给调用方或写入日志。
      throw new VisitError('无法完成官网拜访，请检查专用窗口和登录状态，核对后再试。')
    } finally {
      clearTimeout(timer)
      if (!keep) await release(id)
      active = undefined
    }
  }

  return {
    detect,
    async open(id) { await perform(id, website(id)) },
    async send(id, text) {
      const site = website(id)
      if (typeof text !== 'string' || !text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u.test(text)) {
        throw new VisitError('请提供有效的纯文本消息。')
      }
      return perform(id, site, text.replace(/\r\n?/gu, '\n'))
    },
    async dispose() {
      disposed = true
      active?.abort(new VisitError('拜访已取消。'))
      await Promise.all([...sessions.keys()].map(release))
    },
  }
}
