import { setTimeout as delay } from 'node:timers/promises'
import type { Page } from 'playwright'
import { webSites, type WebSite as Provider } from '../../contracts/web-art.ts'

type State = 'login' | 'ready' | 'verify' | 'unknown'
type Site = { provider: Provider; origin: string; roots: string[] }

const errors = {
  site: '请打开对应官网的新对话页面。',
  login: '请在官网手动登录后再试。',
  verify: '请在官网手动完成验证后再试。',
  unknown: '无法确认登录状态或唯一可用的官方输入框。',
  draft: '输入框已有草稿，请手动打开空白新对话。',
  attachments: '页面已有附件，请手动打开空白新对话。',
  prompt: '请提供有效的提示词。',
  refs: '参考图仅支持最多三张有效的 JPEG 图片。',
  changed: '页面或草稿已变化，已停止填入，请手动检查。',
  upload: '无法确认参考图已全部填入，请手动检查附件，避免重复上传。',
  cancelled: '已取消填入，请检查官网草稿。',
  busy: '此页面正在填入，请勿重复操作。',
  failed: '无法安全填入，请检查官网页面和草稿。',
}
type Issue = keyof typeof errors

function target(page: Page, provider: Provider, newChat = false): Site | undefined {
  if (provider !== 'chatgpt' && provider !== 'gemini') return
  const home = webSites[provider]
  const origin = new URL(home).origin
  const url = new URL(page.url())
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) return
  const roots = provider === 'gemini' ? [home, home + '/'] : [home]
  if (newChat && !roots.includes(url.href)) return
  return { provider, origin, roots }
}

// 验证框可能放在封闭的 Shadow DOM 中。只看帧地址和宿主元素是否可见，不进入验证页。
async function visibleChallenge(page: Page) {
  for (const frame of page.frames()) {
    const url = URL.parse(frame.url())
    if (url?.protocol !== 'https:' || url.origin !== 'https://challenges.cloudflare.com' ||
        url.username || url.password || frame.isDetached()) continue
    let child = frame
    let parent = child.parentFrame()
    while (parent) {
      const owner = await child.frameElement()
      try {
        if (!await owner.isVisible() || !await owner.evaluate(el => {
          if (!(el instanceof Element)) return false
          const rect = el.getBoundingClientRect()
          return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
            rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight
        })) break
      } finally { await owner.dispose() }
      child = parent
      parent = child.parentFrame()
      if (!parent && !frame.isDetached()) return true
    }
  }
  return false
}

// 整个函数在主文档中执行。返回的句柄固定文档和编辑框，导航后不能转到新页面继续填入。
function bindComposer({ provider, origin, roots }: Site) {
  const gpt = provider === 'chatgpt'
  function official() {
    const url = new URL(location.href)
    return url.protocol === 'https:' && url.origin === origin && !url.username && !url.password
  }
  const thread = '[data-message-author-role], [data-testid^="conversation-turn-"], article[data-turn], ' +
    'user-query, model-response, message-content, .user-query-container, [data-test-id="model-response"]'
  const outside = thread + ', article, [contenteditable="true"], textarea, pre, code'
  const visible = (el: HTMLElement) => {
    if (el.closest('[hidden], [inert], [aria-hidden="true"]') ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < innerWidth && rect.top < innerHeight
  }
  const shown = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector))
    .filter(el => !el.closest(outside) && visible(el))
  const profile = gpt
    ? '[data-testid="accounts-profile-button"], [data-testid="profile-button"], [data-testid="profile-menu-button"], ' +
      ':is(button, [role="button"]):is([aria-label="Open profile menu" i], [aria-label="打开个人资料菜单"], [aria-label="打开个人档案菜单"])'
    : ':is(a, button, [role="button"]):is(' +
      ['Google Account', 'Google 账号', 'Google 帐号', 'Google 账户', 'Google 帳戶']
        .map(label => `[aria-label^="${label}:" i], [aria-label^="${label}：" i]`).join(', ') + ')'
  const editorSelector = gpt
    ? 'textarea#prompt-textarea, #prompt-textarea[contenteditable="true"], textarea[data-testid="prompt-textarea"]'
    : 'rich-textarea [contenteditable="true"], :is(input-area-v2, input-area) .ql-editor[role="textbox"][contenteditable="true"]'
  function findEditor() {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(
      'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
    )).filter(visible)
    const el = candidates[0]
    if (candidates.length !== 1 || !el?.matches(editorSelector) || el.closest(thread) ||
        el.closest('article, aside, nav, [role="dialog"], dialog, [aria-disabled="true"], [aria-readonly="true"]') ||
        el.matches(':disabled, [disabled], [readonly]') || (!(el instanceof HTMLTextAreaElement) && !el.isContentEditable)) return
    return el
  }
  const editor = official() ? findEditor() : undefined

  function state(): State {
    if (!official()) return 'unknown'
    // 只匹配界面控件和验证提示，不读取正文、头像标签的值或任何登录存储。
    if (shown('#challenge-form, #challenge-running, .cf-turnstile, .g-recaptcha, .h-captcha, input[autocomplete="one-time-code"], ' +
      'iframe[src*="/recaptcha/"], iframe[src^="https://hcaptcha.com/"], iframe[title*="captcha" i], ' +
      '[data-testid*="captcha" i]').length ||
      shown('h1, h2, h3, [role="heading"], [role="alert"], .challenge-error-text').some(el =>
        /verify (?:that )?you(?: are|’re|'re) (?:a )?human|verify (?:your identity|it['’]s you)|security check|checking your browser|人机验证|安全验证|身份验证|验证[您你]的身份|验证[您你]是(?:人类|真人)|确认[您你]不是机器人/iu.test(el.innerText))) return 'verify'
    if (shown('[data-testid="login-button"], [data-testid="signup-button"], a[href^="/auth/login"], a[href="/login"], ' +
      'a[href^="https://accounts.google.com/ServiceLogin"], a[href^="https://accounts.google.com/signin"], ' +
      '[aria-label="Log in" i], [aria-label="Sign in" i], [aria-label="登录"]').length ||
      shown('button, [role="button"], a:not([href]), a[href="#"], a[href*="signin" i], a[href*="login" i]')
        .some(el => el instanceof HTMLElement &&
          !el.closest(profile + ', a[href^="/c/"], a[href^="/app/"], [data-testid^="history-item"]') &&
          /^(?:(?:log\s*in|sign\s*(?:in|up))(?:\s+(?:to|with|for|or)\b.*)?|登\s*[录入錄](?:或注册|以继续)?|注册|註冊)$/iu.test(el.innerText.trim()))) return 'login'
    if (shown('dialog[open], [aria-modal="true"], [role="dialog"]').length) return 'unknown'
    const signedIn = shown(profile).some(el => !el.matches(':disabled, [aria-disabled="true"]'))
    return signedIn && editor && findEditor() === editor ? 'ready' : 'unknown'
  }

  // 无明确编辑区容器时只能向编辑器粘贴，不能把整页的任意文件框当作上传入口。
  const scope = editor?.closest('form, input-area-v2, input-area') ??
    editor?.closest('[data-testid="composer"], #composer-background, .input-area')
  const previews = [
    '[data-testid*="remove-file"], [data-testid*="remove-attachment"], [data-testid*="remove-image"], ' +
      '[aria-label^="Remove file" i], [aria-label^="Remove image" i], [aria-label^="Remove attachment" i], ' +
      '[aria-label^="删除文件"], [aria-label^="移除文件"], [aria-label^="删除图片"], [aria-label^="移除图片"], ' +
      '[aria-label^="移除附件"], [aria-label^="删除附件"]',
    '[data-testid="attachment"], [data-testid="composer-attachment"], [data-testid*="attachment-preview"], ' +
      '[data-testid="attachment-item"], [data-testid="file-attachment"], .attachment-chip, .file-chip, ' +
      '[data-testid*="file-preview"], [data-testid*="file-thumbnail"], [data-testid*="file-pill"], ' +
      '[data-testid*="image-preview"], file-preview, image-preview, uploader-file-preview, file-attachment, ' +
      '.attachment, .file-preview, .image-preview, .attachment-preview, [data-file-id]',
    'img[src^="blob:"], img[src^="data:image/jpeg"], img[alt="Uploaded image" i], img[alt="已上传的图片"]',
  ]
  const fileInputs = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))
  function previewCount() {
    const counts = previews.map(selector => Array.from(document.querySelectorAll(selector))
      .filter(el => !el.closest(profile + ', nav, aside, ' + outside) && !el.parentElement?.closest(selector)).length)
    return Math.max(...counts, scope?.querySelectorAll('img').length ?? 0,
      scope?.querySelectorAll('[aria-label="Remove" i], [aria-label="移除"], [aria-label="删除"]').length ?? 0)
  }
  function empty(el: HTMLElement) {
    if (el instanceof HTMLTextAreaElement) return el.value === ''
    // Quill 和 ProseMirror 空行通常是 <p><br></p>。空格、多行、嵌入对象也算草稿。
    if (el.textContent !== '' || el.querySelector('[contenteditable="false"]')) return false
    const line = el.firstElementChild
    if (!line) return true
    return el.childElementCount === 1 && (line.matches('br') ||
      (line.matches('p, div') && (!line.childElementCount ||
        (line.childElementCount === 1 && line.firstElementChild?.matches('br')))))
  }
  function matchesText(el: HTMLElement, text: string) {
    if (el instanceof HTMLTextAreaElement) return el.value === text
    if (el.querySelector('img, video, audio, [contenteditable="false"]')) return false
    // Chromium 可把连续空格编码成不换行空格，并把换行拆成段落或首行文本加多个 div。
    const plain = (value: string) => value.replace(/\u00a0/gu, ' ')
    const value = Array.from(el.childNodes, (node, i) =>
      (i && node instanceof Element && node.matches('p, div') ? '\n' : '') + node.textContent).join('')
    return plain(value) === plain(text) || plain(el.innerText) === plain(text)
  }

  let text = ''
  function check(afterUpload = false): Issue | undefined {
    if (!roots.includes(location.href) || document.querySelector(thread)) return 'site'
    const status = state()
    if (status !== 'ready') return status
    if (!editor || (scope && !scope.contains(editor))) return 'changed'
    if (text ? !matchesText(editor, text) : !empty(editor)) return text ? 'changed' : 'draft'
    if (!afterUpload && (fileInputs().some(input => input.files?.length) || previewCount())) return 'attachments'
  }

  const files: File[] = []
  async function stage(images: string[]): Promise<Issue | undefined> {
    const issue = check()
    if (issue) return issue
    try {
      for (const data of images) {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
        const file = new File([bytes], `reference-${files.length + 1}.jpg`, { type: 'image/jpeg' })
        const bitmap = await createImageBitmap(file)
        bitmap.close()
        files.push(file)
      }
    } catch { return 'refs' }
  }

  function write(prompt: string): Issue | undefined {
    const issue = check()
    if (issue || !editor) return issue ?? 'changed'
    editor.focus({ preventScroll: true })
    if (check() || document.activeElement !== editor) return 'changed'
    if (editor instanceof HTMLTextAreaElement) {
      if (editor.maxLength >= 0 && prompt.length > editor.maxLength) return 'prompt'
      editor.setRangeText(prompt, 0, 0, 'end')
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }))
    } else {
      const selection = getSelection()
      if (!selection?.isCollapsed || !editor.contains(selection.anchorNode) ||
          !document.execCommand('insertText', false, prompt)) return 'changed'
    }
    text = prompt
    return check()
  }

  let input: HTMLInputElement | undefined
  function attach(): Issue | undefined {
    const issue = check()
    if (issue || !editor || !text) return issue ?? 'changed'
    const targets = fileInputs().filter(el => (scope?.contains(el) || (gpt && el.id === 'upload-files')) &&
      (!el.form || el.form.contains(editor)) && !el.closest('dialog, [role="dialog"], nav, aside, header') &&
      !el.matches(':disabled, [webkitdirectory], [capture]') && (el.multiple || files.length === 1) &&
      (!el.accept || el.accept.split(',').some(type => /^(?:image\/(?:\*|jpeg)|\.jpe?g|\*\/\*)$/iu.test(type.trim()))))
    const transfer = new DataTransfer()
    for (const file of files) transfer.items.add(file)
    // 只投递一次整批文件。事件可能已触发异步上传，即使未收到回执也不能补发。
    if (targets.length === 1 && targets[0]) {
      input = targets[0]
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }))
    }
  }
  function confirm(): Issue | 'pending' | undefined {
    const issue = check(true)
    if (issue) return issue
    const count = previewCount()
    if (count > files.length) return 'upload'
    if (count === files.length || (input?.isConnected && input.files?.length === files.length &&
        files.every((file, i) => input?.files?.[i] === file))) return
    return 'pending'
  }
  return { state, check, stage, write, attach, confirm }
}

export async function inspectSite(page: Page, provider: Provider): Promise<State> {
  try {
    const site = target(page, provider)
    if (!site) return 'unknown'
    if (await visibleChallenge(page)) return 'verify'
    const handle = await page.evaluateHandle(bindComposer, site)
    try { return await handle.evaluate(dom => dom.state()) }
    finally { await handle.dispose() }
  } catch { return 'unknown' }
}

const busy = new WeakSet<Page>()
class PreparationError extends Error {}

/** 调用方须已取得本次填入（含向官网上传参考图）的明确授权。发送和下载由用户操作。 */
export async function prepareSite(
  page: Page, provider: Provider, prompt: string, refs: Buffer[], signal: AbortSignal,
): Promise<void> {
  if (busy.has(page)) throw new Error(errors.busy)
  busy.add(page)
  function guard(reason?: Issue) {
    if (signal.aborted) throw new PreparationError(errors.cancelled)
    if (reason) throw new PreparationError(errors[reason])
  }
  try {
    guard()
    const site = target(page, provider, true)
    if (!site) return guard('site')
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) return guard('prompt')
    if (!Array.isArray(refs) || refs.length > 3 || refs.some(b => !Buffer.isBuffer(b) || b.length < 5 ||
      b.readUIntBE(0, 3) !== 0xffd8ff || b.readUInt16BE(b.length - 2) !== 0xffd9)) return guard('refs')
    const images = refs.map(b => b.toString('base64'))
    const handle = await page.evaluateHandle(bindComposer, site)
    try {
      guard(await visibleChallenge(page) ? 'verify' : undefined)
      guard(await handle.evaluate(dom => dom.check()))
      if (images.length) {
        guard(await handle.evaluate((dom, data) => dom.stage(data), images))
        guard(await visibleChallenge(page) ? 'verify' : undefined)
      }
      guard(await handle.evaluate((dom, value) => dom.write(value), prompt.replace(/\r\n?/gu, '\n')))
      if (!images.length) return guard(await handle.evaluate(dom => dom.check()))
      guard(await visibleChallenge(page) ? 'verify' : undefined)
      guard(await handle.evaluate(dom => dom.attach()))
      for (let i = 0; i < 30; i++) {
        const result = await handle.evaluate(dom => dom.confirm())
        if (result !== 'pending') return guard(result)
        await delay(100, undefined, { signal })
      }
      guard('upload')
    } finally { await handle.dispose() }
  } catch (error) {
    if (error instanceof PreparationError) throw error
    throw new Error(signal.aborted ? errors.cancelled : errors.failed)
  } finally { busy.delete(page) }
}
