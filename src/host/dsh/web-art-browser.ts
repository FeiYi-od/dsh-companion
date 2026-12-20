import {existsSync,lstatSync,mkdirSync,chmodSync,rmSync} from 'node:fs'
import {isAbsolute,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import type {BrowserContext,Page,Download} from 'playwright'
import {createBrowserNetwork} from './browser-network.ts'
import {webSites,type WebSite,type WebInput} from '../../contracts/web-art.ts'

export type WebOptions={
  modulePath:string; executablePath:string; proxy?:()=>string
  native?:boolean;systemNetwork?:boolean;identity:()=>string;root?:string
  resolveProxy?:()=>Promise<string>
  hasProxy?:()=>boolean
}
const loginHosts=['accounts.google.com','accounts.youtube.com']
const chatHosts=['chatgpt.com','auth.openai.com','auth0.openai.com','auth.chatgpt.com','login.live.com','login.microsoftonline.com','appleid.apple.com','account.apple.com']
const resources=['gstatic.com','google.com','googleapis.com','googleusercontent.com','googlevideo.com','ggpht.com','youtube.com',
  'oaistatic.com','oaiusercontent.com','chatgpt.com','openai.com','cloudflare.com','hcaptcha.com','auth0.com','msauth.net','msftauth.net','cdn-apple.com']

/** 顶层导航只允许站点和对应登录服务。禁止任意跳转、下载器地址和调试端口。 */
export function webOrigin(raw:string,site:WebSite,asset=false){
  try{
    const u=new URL(raw)
    if(u.protocol!=='https:'||u.username||u.password||u.port)return ''
    const h=u.hostname
    const allowed=loginHosts.includes(h)||(site==='gemini'?h==='gemini.google.com':chatHosts.includes(h))
    if(allowed||asset&&resources.some(s=>h===s||h.endsWith('.'+s)))return u.origin
  }catch{/* 非网站页面 */}
  return ''
}
export function checkProfile(root:string,site:WebSite,action:'read'|'create'|'forget'){
  if(!isAbsolute(root)||!Object.hasOwn(webSites,site))throw Error()
  const path=join(root,site)
  for(const dir of [root,path]){
    if(action==='create')mkdirSync(dir,{mode:0o700,recursive:true})
    const stat=lstatSync(dir,{throwIfNoEntry:false})
    if(!stat)return false
    if(!stat.isDirectory()||stat.isSymbolicLink()||process.getuid&&stat.uid!==process.getuid())throw Error()
    if(action==='create'&&process.platform!=='win32')chmodSync(dir,0o700)
  }
  if(action==='forget')rmSync(path,{recursive:true,maxRetries:2})
  return action!=='forget'
}
export function installed(options:WebOptions){
  return [options.modulePath,options.executablePath].every(p=>isAbsolute(p)&&existsSync(p))
}

const coords=(n:unknown)=>typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=1
export function validInput(v:unknown):v is WebInput{
  if(!v||typeof v!=='object'||Array.isArray(v))return false
  const e=v as WebInput
  if(e.kind==='text')return typeof e.text==='string'&&e.text.length>0&&e.text.length<=128&&!/[\p{Cc}\p{Cs}]/u.test(e.text)
  if(e.kind==='key')return ['Enter','Tab','Backspace','Escape','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Delete','Home','End'].includes(e.key)
  return (e.kind==='click'||e.kind==='wheel'&&Number.isFinite(e.dy)&&Math.abs(e.dy)<=700)&&coords(e.x)&&coords(e.y)
}
export async function sendInput(page:Page,e:WebInput){
  if(e.kind==='text')await page.keyboard.insertText(e.text)
  else if(e.kind==='key')await page.keyboard.press(e.key)
  else{
    const x=Math.min(1199,Math.round(1200*e.x)),y=Math.min(799,Math.round(800*e.y))
    if(e.kind==='click')await page.mouse.click(x,y)
    else{await page.mouse.move(x,y);await page.mouse.wheel(0,e.dy)}
  }
}

export type BrowserHooks={download:(d:Download)=>void;closed:()=>void;blocked:()=>void}
export async function launchArt(options:WebOptions,profileRoot:string,site:WebSite,signal:AbortSignal,hooks:BrowserHooks){
  if(!installed(options))throw Error()
  const driver=await import(pathToFileURL(options.modulePath).href) as typeof import('playwright')&{default?:typeof import('playwright')}
  const chromium=driver.chromium??driver.default?.chromium
  if(!chromium)throw Error()
  signal.throwIfAborted()
  // 只有独立的桌面宿主可显式选用操作系统网络。NAS 使用已有的公共网络过滤与上游设置。
  const selected=await options.resolveProxy?.()??options.proxy?.()??''
  signal.throwIfAborted()
  const network=options.systemNetwork?undefined:await createBrowserNetwork(()=>selected,u=>!!webOrigin(u.href,site,true))
  let ctx:BrowserContext|undefined,stopping=false
  const shutdown=async()=>{
    if(stopping)return
    stopping=true
    try{await ctx?.close()}catch{/* 已关窗 */}
    finally{await network?.close().catch(()=>{})}
  }
  try{
    signal.throwIfAborted()
    checkProfile(profileRoot,site,'create')
    const context=await chromium.launchPersistentContext(join(profileRoot,site),{
      executablePath:options.executablePath,headless:!options.native,chromiumSandbox:true,timeout:15000,
      proxy:network?.options,acceptDownloads:true,serviceWorkers:'block',locale:'zh-CN',
      viewport:options.native?null:{width:1200,height:800},
      args:['--disable-extensions','--disable-background-networking','--disable-quic','--disable-sync','--disable-notifications',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',...(network?['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1']:[])],
    })
    ctx=context
    signal.throwIfAborted()
    context.setDefaultTimeout(5000)
    let screen=1
    const tabs:Page[]=[]
    const page=()=>tabs.at(-1)
    const watch=(p:Page)=>{
      if(tabs.includes(p))return
      if(tabs.length>=3){void p.close().catch(()=>{});return}
      tabs.push(p);screen++
      p.on('dialog',d=>{void d.dismiss().catch(()=>{})})
      p.on('download',hooks.download)
      p.on('framenavigated',f=>{
        if(f!==p.mainFrame())return
        screen++
        if(!webOrigin(f.url(),site)&&f.url()!=='about:blank'){
          hooks.blocked()
          if(tabs.length>1)void p.close().catch(()=>{})
        }
      })
      p.on('close',()=>{
        const i=tabs.indexOf(p)
        if(i>=0)tabs.splice(i,1)
        screen++
        if(!tabs.length&&!stopping)hooks.closed()
      })
    }
    context.on('close',()=>{if(!stopping)hooks.closed()})
    context.on('page',watch)
    await context.route('**/*',async route=>{
      try{
        const r=route.request()
        const top=r.isNavigationRequest()&&!r.frame().parentFrame()
        if(webOrigin(r.url(),site,!top))await route.continue()
        else{
          if(top)hooks.blocked()
          await route.abort('blockedbyclient')
        }
      }catch{await route.abort().catch(()=>{})}
    })
    await context.routeWebSocket('**/*',ws=>{
      const url=ws.url()
      if(url.startsWith('wss://')&&webOrigin('https:'+url.slice(4),site,true))ws.connectToServer()
      else void ws.close().catch(()=>{})
    })
    const first=context.pages()[0]??await context.newPage()
    for(const extra of context.pages().slice(1))await extra.close()
    watch(first)
    const home=async()=>{
      const main=tabs[0]
      if(!main)throw Error()
      for(const extra of tabs.slice(1))await extra.close()
      signal.throwIfAborted()
      const res=await main.goto(webSites[site],{waitUntil:'commit',timeout:20000})
      if(!res||res.status()>=500||!webOrigin(main.url(),site))throw Error()
    }
    return {page,home,screen:()=>screen,close:shutdown}
  }catch{await shutdown();throw Error()}
}
