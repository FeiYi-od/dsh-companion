import { access } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { browserTarget, createBrowserNetwork } from './browser-network.ts'
import { randomUUID } from 'node:crypto'
import { douyinBrowseTarget, douyinVideoTarget, samplePublicPlayer, validateSamples, visibleDouyinCaption, type DouyinRead } from './douyin-video.ts'
import { publicVideoLinks, directoryOf, type Directory } from './douyin-series.ts'
import { inspectPlayer, recordPlayerClip, readTimeline, type ClipReader, type ReadTimelineOptions } from './continuous-video.ts'
import { videoAccessFailure, videoExceptionDenial } from './video-failure.ts'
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
  on(event: 'response', listener: (response: Response & {request():{resourceType():string; url():string}}) => void):void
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

async function pageContent(page: Page, recommendations = false) {
  const title = await page.title()
  const { text, anchors } = await page.evaluate(({ limit, linkLimit, recommendations }) => {
    const main = document.querySelector('main, article') ?? document.body
    const douyin = location.origin === 'https://www.douyin.com'
    const text = (douyin ? document.body?.innerText ?? '' : main instanceof HTMLElement ? main.innerText : '').slice(0, limit)
    const anchors: Array<{ text: string; url: string }> = []
    // The navigation alone can fill the snapshot before the first public video card.
    const links = document.querySelectorAll<HTMLAnchorElement>('a[href]')
    const ordered = douyin ? new Set([
      ...document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="modal_id="]'), ...links,
    ]) : links
    for (const entry of ordered) {
      if (entry.getClientRects().length === 0 || entry.hasAttribute('download')) continue
      if (douyin && (getComputedStyle(entry).visibility !== 'visible' ||
          entry.closest('[role=dialog], [data-e2e*="comment"]') ||
          (recommendations && entry.closest('[data-e2e="aweme-mix"]')))) continue
      const label = entry.innerText?.trim() || entry.getAttribute('aria-label')?.trim() ||
        (douyin ? entry.title?.trim() || entry.querySelector('img')?.alt.trim() : '') || ''
      if (!label && !(douyin && /\/video\/|[?&]modal_id=/u.test(entry.href))) continue
      anchors.push({ text: label.slice(0, 160), url: entry.href })
      if (anchors.length >= linkLimit) break
    }
    return { text, anchors }
  }, { limit: MAX_TEXT, linkLimit: MAX_LINKS * 2, recommendations })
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
        if (response !== null && response.status() >= 400) {
          return {...failure('BROWSER_HTTP_ERROR', '网页返回 HTTP ' + response.status()), httpStatus:response.status()}
        }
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

  async function douyinDirectory(value:string,caller:AbortSignal,onBlocked?:()=>void):Promise<Directory|undefined>{
    const target=douyinVideoTarget(value)
    if(!target||caller.aborted)return undefined
    const id='douyin-list-'+randomUUID()
    const signal=AbortSignal.any([caller,AbortSignal.timeout(22_000)])
    try{
      return await bounded(async()=>{
        const {page}=await getPage(id,signal)
        const response=await page.goto(target,{waitUntil:'domcontentloaded',timeout:13000})
        if(videoAccessFailure(response?.status(),'抖音公开页')){onBlocked?.();return undefined}
        if(!response||response.status()>=400)return undefined
        const url=new URL(page.url())
        if(/login|passport|captcha|verify/iu.test(url.hostname+url.pathname)){onBlocked?.();return undefined}
        const canonical=douyinVideoTarget(url.href)
        if(url.origin!=='https://www.douyin.com'||!canonical||!/^\/video\/\d{6,24}\/?$/u.test(url.pathname)||
          (!target.startsWith('https://v.douyin.com/')&&canonical!==target))return undefined
        const blocked=async()=>(await page.evaluate(inspectPlayer,{site:'douyin'} as const)).blocked
        if(await blocked()){onBlocked?.();return undefined}
        const data=await page.evaluate(publicVideoLinks,url.pathname)
        // Discovery can use other visible video cards, but they must never join episode matching.
        const cards=onBlocked && data ? (await pageContent(page,true)).anchors : []
        if(await blocked()){onBlocked?.();return undefined}
        if(!data||douyinVideoTarget(page.url())!==canonical||signal.aborted)return undefined
        const directory=directoryOf(canonical,data)
        const known=new Set([canonical,...directory.series.map(row=>row.url),...directory.related.map(row=>row.url)])
        for(const card of cards){
          const url=douyinBrowseTarget(card.url)
          if(!url?.startsWith('https://www.douyin.com/video/')||known.has(url))continue
          known.add(url)
          directory.related.push({url,title:card.text})
        }
        return directory
      },signal)
    }catch{return undefined}
    finally{await remove(id)}
  }

  function stopOnMediaDenial(page:Page,stop:(reason:string)=>void){
    page.on('response',response=>{
      const reason=videoAccessFailure(response.status(),'播放资源')
      if(!reason)return
      const request=response.request()
      if(request.resourceType()==='media' || (['fetch','xhr'].includes(request.resourceType()) &&
        /\/playurl(?:\/|$)|\.(?:m4s|mp4|m3u8|ts)$/iu.test(new URL(request.url()).pathname)))stop(reason)
    })
  }

  async function playVideo(value:string, describe:ClipReader, caller:AbortSignal, progress:(end:number,total:number)=>void,
    report?:(reason:string)=>void, timeline?:ReadTimelineOptions) {
    const dy=douyinVideoTarget(value)
    if(!dy && !/^https:\/\/www\.bilibili\.com\/video\/BV[1-9A-HJ-NP-Za-km-z]{10}\/(?:\?p=[1-9]\d{0,3})?$/u.test(value))return
    const target=dy??value
    const control=new AbortController()
    const signal=AbortSignal.any([caller,control.signal,AbortSignal.timeout(3*60*60_000)])
    const id='video-public-'+randomUUID()
    const stop=(message:string):undefined=>{
      if(!signal.aborted)report?.(message)
      control.abort()
    }
    operations.set(id,control)
    try{
      return await bounded(async()=>{
        const {page,context}=await getPage(id,signal)
        const signedIn=!dy && options.bilibiliPlayer?await bindPlayerLogin(context,options.bilibiliPlayer):undefined
        if(signedIn && !signedIn())return stop('登录账号发生变化')
        report?.(signedIn?'使用当前 B 站账号只读播放':'使用公开播放器')
        stopOnMediaDenial(page,stop)
        const response=await page.goto(target,{waitUntil:'domcontentloaded',timeout:15000})
        if(!response || response.status()>=400){
          report?.(videoAccessFailure(response?.status(),'播放页') ??
            (response?'播放页不可用（HTTP '+response.status()+'）':'播放页无响应'))
          return
        }
        const here=new URL(page.url())
        const safe=()=>{
          if(signedIn && !signedIn())return false
          const loc=new URL(page.url())
          if(dy)return loc.origin==='https://www.douyin.com' && /^\/video\/\d{6,24}\/?$/u.test(loc.pathname) &&
            loc.pathname===here.pathname && douyinVideoTarget(loc.href)===loc.origin+loc.pathname.replace(/\/$/u,'') &&
            (target.startsWith('https://v.douyin.com/') || douyinVideoTarget(loc.href)===target)
          const expected=new URL(target)
          return loc.origin===expected.origin && loc.pathname.replace(/\/$/u,'')===expected.pathname.replace(/\/$/u,'') &&
            (loc.searchParams.get('p')||'1')===(expected.searchParams.get('p')||'1')
        }
        if(!safe())return stop(/login|passport/iu.test(here.hostname+here.pathname)?'官网要求登录':'播放页发生变化')
        const site=dy?'douyin':'bilibili'
        const check=async(waitForVideo=false)=>{
          if(signal.aborted)return
          if(!safe())return stop('播放页或登录账号发生变化')
          const info=await page.evaluate(inspectPlayer,{site,waitForVideo} as const)
          if(info.blocked)return stop(info.blocked)
          if(!safe())return stop('播放页或登录账号发生变化')
          return info
        }
        const prefix=timeline?.initialPrefix
        const info=await check(!!prefix)
        if(!info)return
        if(prefix){
          if(!info.duration){report?.('断点恢复前无法确认当前视频');return}
          if(info.title!==prefix.title || Math.abs(info.duration-prefix.duration)>1.5 || prefix.end>info.duration+0.1){
            timeline?.checkpoint?.clear?.()
            timeline={...timeline,initialPrefix:undefined,checkpoint:{...timeline?.checkpoint,load:undefined}}
          }else if(prefix.end>=prefix.duration-0.15 && prefix.end<info.duration-0.15){
            timeline={...timeline,initialPrefix:{...prefix,duration:info.duration}}
          }
        }
        return readTimeline({site,path:here.pathname,page:Number(here.searchParams.get('p')||1)},
          async request=>{
            if(!await check())return
            const result=await bounded(()=>page.evaluate(recordPlayerClip,request),AbortSignal.any([signal,AbortSignal.timeout(82000)]))
            return await check()?result:undefined
          },async(clip,deadline)=>{
            if(!safe())return stop('播放页或登录账号发生变化')
            const note=await describe(clip,deadline)
            if(!safe())return stop('播放页或登录账号发生变化')
            return note
          },signal,progress,{...timeline,onFailure:timeline?.onFailure??report})
      },signal)
    }catch(error){
      if(!control.signal.aborted)report?.(videoExceptionDenial(error,'播放页')??(signal.aborted?'播放取消或超时':'播放器未完成本段读取'))
      return undefined
    }
    finally{control.abort();operations.delete(id);await remove(id)}
  }

  async function readDouyin(value: string, caller: AbortSignal, preview = false): Promise<DouyinRead> {
    const resolve = preview ? douyinBrowseTarget : douyinVideoTarget
    const target = resolve(value)
    if (!target) return { ok: false, reason: '请提供抖音单条公开视频链接或分享短链' }
    const id = 'douyin-public-' + randomUUID()
    const denied=new AbortController()
    const signal = AbortSignal.any([caller, denied.signal, AbortSignal.timeout(45_000)])
    try {
      return await bounded(async (): Promise<DouyinRead> => {
        const { page } = await getPage(id, signal)
        signal.throwIfAborted()
        stopOnMediaDenial(page,reason=>denied.abort(reason))
        const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15_000 })
        if (!response || response.status() >= 400) return { ok: false, reason: videoAccessFailure(response?.status(),'抖音公开页') ?? '抖音公开页暂时无法访问，未获取视频画面' }
        const url = new URL(page.url())
        if (/login|passport|captcha|verify/iu.test(url.hostname + url.pathname)) return { ok: false, reason: '抖音要求登录或验证' }
        const canonical = resolve(url.href)
        if (url.origin !== 'https://www.douyin.com' || !canonical || !/^\/video\/\d{6,24}\/?$/u.test(url.pathname) ||
          (!target.startsWith('https://v.douyin.com/') && canonical !== target)) {
          return { ok: false, reason: '分享未跳转到对应的抖音公开视频，可能需要在官方客户端确认' }
        }
        const guard=await page.evaluate(inspectPlayer,{site:'douyin'} as const)
        if(guard.blocked)return {ok:false,reason:guard.blocked}
        let samples: Awaited<ReturnType<typeof samplePublicPlayer>>
        try {
          samples = await page.evaluate(samplePublicPlayer, preview ? { path: url.pathname, preview: true } as const : url.pathname)
        } catch (error) {
          const denial = videoExceptionDenial(error, '抖音公开页')
          if (denial) return { ok: false, reason: denial }
          if (!preview || signal.aborted) throw error
          // Unavailable canvas frames do not invalidate independently visible public text.
        }
        let text: string | undefined
        if (preview) {
          const check = await page.evaluate(inspectPlayer, { site: 'douyin' } as const)
          if (check.blocked) return { ok: false, reason: check.blocked }
          text = await page.evaluate(visibleDouyinCaption, url.pathname).catch(() => undefined)
        }
        const finalGuard=await page.evaluate(inspectPlayer,{site:'douyin'} as const)
        if(finalGuard.blocked)return {ok:false,reason:finalGuard.blocked}
        // The player removes share parameters after hydration. The origin and video must not change.
        const final = new URL(page.url())
        if (signal.aborted || final.origin !== url.origin || final.pathname !== url.pathname || resolve(final.href) !== canonical)
          return { ok: false, reason: '播放页发生变化或读取已取消' }
        const caption = text ? { url: canonical, text } : undefined
        const frames = validateSamples(final.href, samples)
        return frames ? { ok: true, frames, caption } : { ok: false, reason: '公开页没有足够的可读画面，未完成视频分析', caption }
      }, signal)
    } catch {
      if(denied.signal.aborted)return {ok:false,reason:String(denied.signal.reason)}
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
