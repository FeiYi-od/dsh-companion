import { access } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { browserTarget, createBrowserNetwork } from './browser-network.ts'
import { randomUUID } from 'node:crypto'
import { douyinVideoTarget, samplePublicPlayer, validateSamples, type DouyinRead } from './douyin-video.ts'
import { publicVideoLinks, directoryOf, type Directory } from './douyin-series.ts'
import { recordPlayerClip, readTimeline, type ClipReader, type ReadTimelineOptions } from './continuous-video.ts'
import { bindPlayerLogin } from '../../channels/bilibili/player-login.ts'

const MAX_SESSIONS = 4
const SESSION_IDLE_MS = 5 * 60_000
const ACTION_BUDGET_MS = 25_000
const MAX_LINKS = 36
const MAX_TEXT = 10_000

interface Options {
  readonly bilibiliPlayer?:Parameters<typeof bindPlayerLogin>[1]
  readonly modulePath?: string
  readonly executablePath?: string
  readonly proxy?: () => string | Promise<string>
}

interface Response {
  status(): number
}

interface Frame {}

interface Page {
  title(): Promise<string>
  url(): string
  isClosed(): boolean
  close(): Promise<void>
  evaluate<T, A>(action: (parameters: A) => T, parameters: A): Promise<T>
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<Response | null>
  goBack(options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<Response | null>
  mainFrame(): Frame
  on(event: 'framenavigated', listener: (frame: Frame) => void): void
}

interface BrowserRoute {
  request(): { method(): string; url(): string }
  continue(): Promise<void>
  abort(reason: string): Promise<void>
}

interface BrowserContext {
  addCookies:Parameters<typeof bindPlayerLogin>[0]['addCookies']
  route(pattern: string, listener: (route: BrowserRoute) => Promise<void>): Promise<void>
  routeWebSocket(pattern: string, listener: (socket: { close(): Promise<void> }) => Promise<void>): Promise<void>
  newPage(): Promise<Page>
  on(event: 'page', listener: (page: Page) => void): void
  close(): Promise<void>
}

interface Browser {
  isConnected(): boolean
  newContext(options: { acceptDownloads: boolean; serviceWorkers: 'block' }): Promise<BrowserContext>
  once(event: 'disconnected', listener: () => void): void
  close(): Promise<void>
}

interface BrowserType {
  executablePath(): string
  launch(options: {
    executablePath: string
    headless: boolean
    chromiumSandbox: boolean
    proxy: Awaited<ReturnType<typeof createBrowserNetwork>>['options']
    timeout: number
    args: string[]
  }): Promise<Browser>
}

type Action =
  | { action: 'status' | 'snapshot' | 'back' | 'close' }
  | { action: 'open'; url: string }
  | { action: 'follow'; ref: string }

interface BrowserState {
  readonly context: BrowserContext
  readonly page: Page
  readonly links: Map<string, string>
  activeAt: number
}

interface RunningBrowser {
  readonly browser: Browser
  readonly network: Awaited<ReturnType<typeof createBrowserNetwork>>
}

interface BrowserLink {
  readonly ref: string
  readonly text: string
  readonly url: string
}

interface BrowserSnapshot {
  readonly url: string
  readonly title: string
  readonly text: string
  readonly links: readonly BrowserLink[]
  readonly trust: 'untrusted-web-content'
}

const failure = (code: string, message: string) => ({ ok: false as const, code, message })

function readAction(input: unknown): Action | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const fields = Object.keys(input)
  if (!fields.includes('action')) return undefined
  const { action, url, ref } = input as Record<string, unknown>
  if (action === 'open' && fields.length === 2 && fields.includes('url') && typeof url === 'string') return { action, url }
  if (action === 'follow' && fields.length === 2 && fields.includes('ref') &&
      typeof ref === 'string' && /^link-[1-9]\d{0,12}$/u.test(ref)) return { action, ref }
  if ((action === 'status' || action === 'snapshot' || action === 'back' || action === 'close') && fields.length === 1) return { action }
  return undefined
}

async function loadChromium(options: Options): Promise<{ chromium: BrowserType; executablePath: string } | undefined> {
  try {
    if (options.modulePath && !isAbsolute(options.modulePath)) return undefined
    if (options.executablePath && !isAbsolute(options.executablePath)) return undefined
    const moduleSpecifier = options.modulePath ? pathToFileURL(options.modulePath).href : 'playwright'
    const loaded = await import(moduleSpecifier) as { chromium?: BrowserType; default?: { chromium?: BrowserType } }
    const chromium = loaded.chromium ?? loaded.default?.chromium
    if (chromium === undefined || typeof chromium.launch !== 'function') return undefined
    const executablePath = options.executablePath || chromium.executablePath()
    await access(executablePath)
    return { chromium, executablePath }
  } catch {
    return undefined
  }
}

async function pageContent(page: Page) {
  const title = await page.title()
  const { text, anchors } = await page.evaluate(({ limit, linkLimit }) => {
    const main = document.querySelector('main, article') ?? document.body
    const text = main instanceof HTMLElement ? main.innerText.slice(0, limit) : ''
    const anchors: Array<{ text: string; url: string }> = []
    for (const entry of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      if (entry.getClientRects().length === 0 || entry.hasAttribute('download')) continue
      const label = (entry.innerText || entry.getAttribute('aria-label') || '').trim()
      if (!label) continue
      anchors.push({ text: label.slice(0, 160), url: entry.href })
      if (anchors.length >= linkLimit) break
    }
    return { text, anchors }
  }, { limit: MAX_TEXT, linkLimit: MAX_LINKS * 2 })
  return { title, text, anchors }
}

async function bounded<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let rejectOnAbort: (() => void) | undefined
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => reject(signal.reason)
    signal.addEventListener('abort', rejectOnAbort, { once: true })
  })
  try {
    return await Promise.race([operation(), cancelled])
  } finally {
    if (rejectOnAbort !== undefined) signal.removeEventListener('abort', rejectOnAbort)
  }
}

/** Browser worker scoped to the authenticated session supplied by its host caller. */
export function createAgentBrowser(options: Options = {}) {
  const sessions = new Map<string, BrowserState>()
  const operations = new Map<string, AbortController>()
  const opening = new Set<string>()
  let starting: Promise<RunningBrowser> | undefined
  let running: RunningBrowser | undefined
  let closing: Promise<void> | undefined
  let disposed = false
  let linkSequence = 0

  async function remove(sessionId: string): Promise<void> {
    const state = sessions.get(sessionId)
    sessions.delete(sessionId)
    if (state !== undefined) await state.context.close().catch(() => undefined)
  }

  async function closeSession(sessionId: string): Promise<void> {
    operations.get(sessionId)?.abort()
    await remove(sessionId)
  }

  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS
    for (const [id, state] of sessions) {
      if (state.activeAt < cutoff && !operations.has(id)) void remove(id)
    }
  }, 30_000)
  sweep.unref()

  async function start(): Promise<RunningBrowser> {
    if (disposed || closing) throw new Error('浏览器运行环境已关闭')
    if (running?.browser.isConnected()) return running
    if (starting !== undefined) return starting
    const initializing = (async () => {
      const driver = await loadChromium(options)
      if (driver === undefined || disposed || closing) throw new Error('浏览器运行环境不可用')
      const network = await createBrowserNetwork(options.proxy ?? (() => ''))
      try {
        const browser = await driver.chromium.launch({
          executablePath: driver.executablePath,
          headless: true,
          chromiumSandbox: true,
          proxy: network.options,
          timeout: 12_000,
          args: [
            '--disable-quic',
            '--disable-background-networking',
            '--disable-extensions',
            '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,MediaRouter,WebTransport',
            '--dns-prefetch-disable',
            '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
            '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
          ],
        })
        if (disposed || closing) {
          await browser.close()
          throw new Error('浏览器运行环境已关闭')
        }
        const instance = { browser, network }
        running = instance
        browser.once('disconnected', () => {
          if (running === instance) {
            running = undefined
            sessions.clear()
          }
          void network.close()
        })
        return instance
      } catch (error) {
        await network.close()
        throw error
      }
    })()
    starting = initializing
    try { return await initializing } finally { if (starting === initializing) starting = undefined }
  }

  async function getPage(sessionId: string, signal: AbortSignal): Promise<BrowserState> {
    const previous = sessions.get(sessionId)
    if (previous && !previous.page.isClosed()) return previous
    if (previous !== undefined) await remove(sessionId)
    if (sessions.size + opening.size >= MAX_SESSIONS) throw new Error('浏览器会话已满')
    opening.add(sessionId)
    try {
      const { browser } = await start()
      signal.throwIfAborted()
      const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' })
      try {
        signal.throwIfAborted()
        await context.route('**/*', async (route) => {
          const request = route.request()
          let allowed = false
          try {
            if (request.method() === 'GET' || request.method() === 'HEAD') {
              browserTarget(request.url())
              allowed = true
            }
          } catch { /* Untrusted navigation or resource is outside the public route. */ }
          try {
            if (allowed) await route.continue()
            else await route.abort('blockedbyclient')
          } catch { /* Session may have been closed while handling the request. */ }
        })
        await context.routeWebSocket('**/*', async (socket) => {
          await socket.close().catch(() => undefined)
        })
        const page = await context.newPage()
        signal.throwIfAborted()
        if (disposed || running?.browser !== browser) throw new Error('浏览器运行环境已关闭')
        const state = { context, page, links: new Map<string, string>(), activeAt: Date.now() }
        context.on('page', (popup) => { void popup.close().catch(() => undefined) })
        page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) state.links.clear() })
        sessions.set(sessionId, state)
        return state
      } catch (error) {
        await context.close().catch(() => undefined)
        throw error
      }
    } finally {
      opening.delete(sessionId)
    }
  }

  async function capture(state: BrowserState): Promise<BrowserSnapshot> {
    state.links.clear()
    const url = browserTarget(state.page.url()).href
    const { title, text, anchors } = await pageContent(state.page)
    if (browserTarget(state.page.url()).href !== url) throw new Error('页面已经跳转')
    const links: BrowserLink[] = []
    const seen = new Set<string>()
    for (const anchor of anchors) {
      let dest: string
      try { dest = browserTarget(anchor.url).href } catch { continue }
      if (seen.has(dest)) continue
      seen.add(dest)
      const ref = 'link-' + ++linkSequence
      state.links.set(ref, dest)
      links.push({ ref, text: anchor.text, url: dest })
      if (links.length >= MAX_LINKS) break
    }
    return { url, title: title.slice(0, 180), text, links, trust: 'untrusted-web-content' }
  }

  async function execute(sessionId: string, input: unknown, caller?: AbortSignal) {
    const args = readAction(input)
    if (!args || sessionId.length === 0 || sessionId.length > 300) return failure('INVALID_BROWSER_ACTION', '浏览器操作参数无效')
    if (disposed || caller?.aborted) return failure('BROWSER_CANCELLED', '浏览器操作已取消')
    if (args.action === 'status') {
      if (!running?.browser.isConnected() && !(await loadChromium(options))) {
        return { ok: true as const, status: 'unavailable' as const, active: false }
      }
      return { ok: true as const, status: 'ready' as const, active: sessions.has(sessionId) }
    }
    if (args.action === 'close') {
      await closeSession(sessionId)
      return { ok: true as const, closed: true }
    }
    if (operations.has(sessionId)) return failure('BROWSER_BUSY', '该会话的浏览器正在处理另一项操作')
    if (args.action !== 'open' && !sessions.has(sessionId)) return failure('BROWSER_NO_PAGE', '请先打开一个公开网页')
    let target: string | undefined
    if (args.action === 'open') {
      try { target = browserTarget(args.url).href }
      catch { return failure('BROWSER_ADDRESS_DENIED', '浏览器只访问公开 HTTP(S) 网页') }
    }
    const control = new AbortController()
    operations.set(sessionId, control)
    const timeout = AbortSignal.timeout(ACTION_BUDGET_MS)
    const signal = AbortSignal.any(caller === undefined ? [control.signal, timeout] : [control.signal, timeout, caller])
    try {
      return await bounded(async () => {
        const state = await getPage(sessionId, signal)
        signal.throwIfAborted()
        state.activeAt = Date.now()
        if (args.action === 'follow') {
          target = state.links.get(args.ref)
          if (target === undefined) return failure('BROWSER_LINK_EXPIRED', '链接编号无效，请先重新读取页面')
        }
        let response: Response | null = null
        if (target !== undefined) response = await state.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 14_000 })
        if (args.action === 'back') response = await state.page.goBack({ waitUntil: 'domcontentloaded', timeout: 14_000 })
        if (response !== null && response.status() >= 400) return failure('BROWSER_HTTP_ERROR', '网页返回 HTTP ' + response.status())
        signal.throwIfAborted()
        const page = await capture(state)
        return { ok: true as const, page }
      }, signal)
    } catch {
      if (signal.aborted) {
        await remove(sessionId)
        return failure('BROWSER_CANCELLED', '浏览器操作已取消或超时')
      }
      return !running?.browser.isConnected()
        ? failure('BROWSER_UNAVAILABLE', 'Chromium 运行环境暂不可用')
        : failure('BROWSER_PAGE_FAILED', '无法打开或读取网页，请检查公开地址与宿主网络')
    } finally {
      if (operations.get(sessionId) === control) operations.delete(sessionId)
    }
  }

  async function douyinDirectory(value:string,caller:AbortSignal):Promise<Directory|undefined>{
    const target=douyinVideoTarget(value)
    if(!target||caller.aborted)return undefined
    const id='douyin-list-'+randomUUID()
    const signal=AbortSignal.any([caller,AbortSignal.timeout(22_000)])
    try{
      return await bounded(async()=>{
        const {page}=await getPage(id,signal)
        const response=await page.goto(target,{waitUntil:'domcontentloaded',timeout:13000})
        if(!response||response.status()>=400)return undefined
        const url=new URL(page.url())
        const canonical=douyinVideoTarget(url.href)
        if(url.origin!=='https://www.douyin.com'||!canonical||!/^\/video\/\d{6,24}\/?$/u.test(url.pathname)||
          (!target.startsWith('https://v.douyin.com/')&&canonical!==target))return undefined
        const data=await page.evaluate(publicVideoLinks,url.pathname)
        if(!data||douyinVideoTarget(page.url())!==canonical||signal.aborted)return undefined
        return directoryOf(canonical,data)
      },signal)
    }catch{return undefined}
    finally{await remove(id)}
  }

  async function playVideo(value:string, describe:ClipReader, caller:AbortSignal, progress:(end:number,total:number)=>void,
    report?:(reason:string)=>void, timeline?:ReadTimelineOptions) {
    const dy=douyinVideoTarget(value)
    if(!dy && !/^https:\/\/www\.bilibili\.com\/video\/BV[1-9A-HJ-NP-Za-km-z]{10}\/(?:\?p=[1-9]\d{0,3})?$/u.test(value))return
    const target=dy??value
    const control=new AbortController()
    const signal=AbortSignal.any([caller,control.signal,AbortSignal.timeout(3*60*60_000)])
    const id='video-public-'+randomUUID()
    operations.set(id,control)
    try{
      return await bounded(async()=>{
        const {page,context}=await getPage(id,signal)
        const signedIn=!dy && options.bilibiliPlayer?await bindPlayerLogin(context,options.bilibiliPlayer):undefined
        if(signedIn && !signedIn())return
        report?.(signedIn?'使用当前 B 站账号只读播放':'使用公开播放器')
        const response=await page.goto(target,{waitUntil:'domcontentloaded',timeout:15000})
        if(!response || response.status()>=400){report?.('播放页不可用');return}
        const here=new URL(page.url())
        const safe=()=>{
          if(signedIn && !signedIn())return false
          const loc=new URL(page.url())
          if(dy)return loc.origin==='https://www.douyin.com' && /^\/video\/\d{6,24}\/?$/u.test(loc.pathname) &&
            loc.pathname===here.pathname && douyinVideoTarget(loc.href)===loc.origin+loc.pathname.replace(/\/$/u,'') &&
            (target.startsWith('https://v.douyin.com/') || douyinVideoTarget(loc.href)===target)
          const expected=new URL(target)
          return loc.origin===expected.origin && loc.pathname===expected.pathname &&
            (loc.searchParams.get('p')||'1')===(expected.searchParams.get('p')||'1')
        }
        if(!safe())return
        return readTimeline({site:dy?'douyin':'bilibili',path:here.pathname,page:Number(here.searchParams.get('p')||1)},
          async request=>{
            if(!safe()){report?.('播放页或登录账号发生变化');return}
            const result=await bounded(()=>page.evaluate(recordPlayerClip,request),AbortSignal.any([signal,AbortSignal.timeout(82000)]))
            if(!result && safe()){
              const reason=await page.evaluate(()=>{
                const visible=[...document.querySelectorAll<HTMLElement>('[role=dialog], [class*=login], [class*=mask], [class*=popup]')]
                  .filter(e=>e.clientHeight>120&&e.clientWidth>180).map(e=>e.innerText).join('')
                return /验证|安全检查/u.test(visible)?'平台要求验证':/登录|扫码/u.test(visible)?'官网要求登录':
                  /购买|付费|会员专享/u.test(visible)?'内容受限':'播放中断或片段不可用'
              },null)
              report?.(reason)
            }
            return safe()?result:undefined
          },async(clip,deadline)=>{
            if(!safe())return
            const note=await describe(clip,deadline)
            if(!note)report?.('视频模型未完成本段分析')
            return safe()?note:undefined
          },signal,progress,timeline)
      },signal)
    }catch{report?.(signal.aborted?'播放取消或超时':'播放器未完成本段读取');return undefined}
    finally{control.abort();operations.delete(id);await remove(id)}
  }

  async function readDouyin(value: string, caller: AbortSignal): Promise<DouyinRead> {
    const target = douyinVideoTarget(value)
    if (!target) return { ok: false, reason: '请提供抖音单条公开视频链接或分享短链' }
    const id = 'douyin-public-' + randomUUID()
    const signal = AbortSignal.any([caller, AbortSignal.timeout(45_000)])
    try {
      return await bounded(async (): Promise<DouyinRead> => {
        const { page } = await getPage(id, signal)
        signal.throwIfAborted()
        const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15_000 })
        if (!response || response.status() >= 400) return { ok: false, reason: '抖音公开页暂时无法访问，未获取视频画面' }
        const url = new URL(page.url())
        const canonical = douyinVideoTarget(url.href)
        if (url.origin !== 'https://www.douyin.com' || !canonical || !/^\/video\/\d{6,24}\/?$/u.test(url.pathname) ||
          (!target.startsWith('https://v.douyin.com/') && canonical !== target)) {
          return { ok: false, reason: '分享未跳转到对应的抖音公开视频，可能需要在官方客户端确认' }
        }
        const samples = await page.evaluate(samplePublicPlayer, url.pathname)
        // The player removes share parameters after hydration. The origin and video must not change.
        const final = new URL(page.url())
        const frames = final.origin === url.origin && final.pathname === url.pathname && douyinVideoTarget(final.href) === canonical
          ? validateSamples(final.href, samples) : undefined
        return frames ? { ok: true, frames } : { ok: false, reason: '公开页没有足够的可读画面，未完成视频分析' }
      }, signal)
    } catch {
      return { ok: false, reason: signal.aborted ? '抖音视频读取超时或已取消' :
        running?.browser.isConnected() ? '未能读取抖音公开播放器的画面' : '浏览器运行环境暂不可用' }
    } finally {
      await remove(id)
    }
  }

  async function closeBrowser(): Promise<void> {
    for (const operation of operations.values()) operation.abort()
    const contexts = [...sessions.keys()].map(remove)
    const instance = running ?? await starting?.catch(() => undefined)
    running = undefined
    await Promise.allSettled([...contexts, instance?.network.close(), instance?.browser.close()])
  }

  // Drop existing tunnels on a route change, but allow the next action to start a fresh browser.
  function reset(): Promise<void> {
    return closing ??= closeBrowser().finally(() => { closing = undefined })
  }

  return {
    execute,
    douyinDirectory,
    playVideo,
    readDouyin,
    closeSession,
    reset,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      clearInterval(sweep)
      await reset()
    },
  }
}
