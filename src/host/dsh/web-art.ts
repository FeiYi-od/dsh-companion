import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import type {Download} from 'playwright'
import {webSites,type WebSite,type WebArtView,type WebArtReply} from '../../contracts/web-art.ts'
import {checkProfile,installed,launchArt,sendInput,validInput,webOrigin,type WebOptions} from './web-art-browser.ts'
import {inspectSite,prepareSite} from './web-art-sites.ts'
import {receiveArt} from './web-art-download.ts'
import {referenceBytes} from './media-bytes.ts'

type Live=Awaited<ReturnType<typeof launchArt>>
type Session={
  site:WebSite; token:string; identity:string; abort:AbortController; browser?:Live
  phase:WebArtView['phase']; tip?:string; active:number; timer?:NodeJS.Timeout; loading?:Promise<void>
  running:boolean; prepared:boolean; downloading:boolean; image?:string; lastInput:number; frameHash?:string
}
type Query=Record<string,unknown>
const fail=(reason:string)=>({reason})
const gone='网页会话已结束，请重新打开。'
const siteName=(v:unknown):v is WebSite=>v==='gemini'||v==='chatgpt'
const frameOptions={type:'jpeg' as const,quality:76,timeout:3200}

export function createWebArt(options:WebOptions,launch=launchArt){
  const root=options.root??join(homedir(),'.dsh-web-art')
  const native=!!options.native
  let live:Session|undefined,disposed=false,closing:Promise<void>|undefined
  const current=(s:Session)=>live===s&&!s.abort.signal.aborted&&!disposed&&s.identity===options.identity()
  function stop(){
    const old=live
    if(!old)return closing??Promise.resolve()
    live=undefined
    old.abort.abort()
    clearTimeout(old.timer)
    delete old.image
    const done=(async()=>{
      await old.loading?.catch(()=>{})
      await old.browser?.close().catch(()=>{})
    })()
    closing=done
    void done.finally(()=>{if(closing===done)closing=undefined})
    return done
  }
  function renew(s:Session){
    clearTimeout(s.timer)
    const time=Math.min(native?180000:90000,15*60000-(Date.now()-s.active))
    s.timer=setTimeout(()=>{if(live===s)void stop()},Math.max(0,time))
    s.timer.unref()
  }
  function view(site:WebSite,s?:Session):WebArtView{
    return {status:'web-art',site,native,phase:s?.phase??'closed',available:installed(options),
      saved:checkProfile(root,site,'read'),proxy:options.hasProxy?.()??!!options.proxy?.(),
      ...(s?{tip:s.tip,prepared:s.prepared,downloading:s.downloading,hasImage:!!s.image}:{})}
  }
  async function download(s:Session,d:Download){
    if(!current(s)||s.downloading||s.image||s.browser?.page()!==d.page()){
      await d.cancel().catch(()=>{});await d.delete().catch(()=>{})
      return
    }
    s.downloading=true
    try{
      const image=await receiveArt(d,s.site,s.abort.signal)
      if(current(s)){s.image=image;s.tip='已收到官网图片，请确认导入预览。'}
    }catch{if(current(s))s.tip='下载未能导入。请选择官网原图，支持 6 MB 内的 PNG、JPEG、WebP。'}
    finally{s.downloading=false}
  }
  async function open(s:Session){
    let started=false
    try{
      const browser=await launch(options,root,s.site,s.abort.signal,{
        download:d=>{void download(s,d).catch(()=>{})},
        blocked:()=>{s.tip='网页尝试离开受支持的官网，已停止该次跳转。'},
        closed:()=>{if(live===s)void stop()},
      })
      s.browser=browser
      started=true
      if(!current(s))return
      await browser.home()
      s.phase='unknown'
    }catch{
      if(!current(s))return
      s.phase='failed'
      s.tip=started?'宿主机未能打开官网。请检查网络，或在「设置 → VPN 与代理」中测试连接。':'浏览器未能启动。请检查运行环境、专用目录和网络设置。'
      await s.browser?.close().catch(()=>{})
      delete s.browser
    }
  }
  async function frame(s:Session,seen:unknown):Promise<WebArtReply>{
    const b=s.browser
    if(!b||s.phase==='opening'||s.phase==='failed')return view(s.site,s)
    const p=b.page(),n=b.screen(),origin=p&&webOrigin(p.url(),s.site)
    if(!origin||!p||p.isClosed()){
      s.phase='unknown'
      return {...view(s.site,s),tip:'正在切换页面。若未恢复，请返回官网。'}
    }
    const entered=origin===new URL(webSites[s.site]).origin
    const phase=entered?await inspectSite(p,s.site).catch(()=>'unknown' as const):'login'
    const shot=native?undefined:await p.screenshot(frameOptions).catch(()=>undefined)
    if(!current(s))return fail(gone)
    if(n!==b.screen()||p!==b.page()||webOrigin(p.url(),s.site)!==origin)
      return {...view(s.site,s),phase:'unknown'}
    s.phase=phase
    const result={...view(s.site,s),origin,screen:n}
    if(!shot||shot.length>1500000)return result
    const digest=createHash('sha256').update(shot).digest('hex')
    if(seen===n&&digest===s.frameHash)return {...result,unchanged:true}
    s.frameHash=digest
    return {...result,frame:'data:image/jpeg;base64,'+shot.toString('base64')}
  }
  async function handle(q:Query):Promise<WebArtReply>{
    try{
      const {site,token,op}=q
      if(disposed||!siteName(site))return fail('网页生图不可用。')
      if(live&&!current(live))await stop()
      if(op==='info')return view(site)
      if(op==='forget'){
        if(closing)await closing
        if(disposed||live||q.confirm!==true)return fail('请先关闭内置浏览器，再确认清除该站登录资料。')
        checkProfile(root,site,'forget')
        return view(site)
      }
      if(typeof token!=='string'||!/^[a-f0-9]{32}$/u.test(token))return fail(gone)
      if(op==='open'){
        if(!installed(options))return fail('宿主机未配置 Chromium 和 Playwright。可使用电脑端网页生图。')
        if(closing)await closing
        if(disposed)return fail(gone)
        if(live)return fail('已有网页会话，请在原面板关闭或等待空闲释放。')
        const s:Session={site,token,identity:options.identity(),abort:new AbortController(),phase:'opening',
          active:Date.now(),running:false,prepared:false,downloading:false,lastInput:0}
        live=s
        renew(s)
        s.loading=open(s)
        return view(site,s)
      }
      const s=live
      if(!s||s.token!==token||s.site!==site||!current(s))return fail(gone)
      if(op==='close'){await stop();return view(site)}
      if(s.running)return fail('浏览器正在处理上一项操作。')
      if(op!=='poll')s.active=Date.now()
      if(Date.now()-s.active>15*60000){void stop();return fail(gone)}
      renew(s)
      s.running=true
      try{
        if(op==='poll')return await frame(s,q.seen)
        const b=s.browser
        if(!b||s.phase==='opening'||s.phase==='failed')return fail('请等待官网加载，或关闭后重试。')
        if(op==='home'&&q.confirm===true){
          s.prepared=false
          delete s.tip
          s.phase='opening'
          s.loading=b.home().then(()=>{s.phase='unknown'},()=>{s.phase='failed';s.tip='官网加载失败，请检查宿主机网络后重试。'})
          return view(site,s)
        }
        if(op==='image'&&q.confirm===true&&s.image){
          const image=s.image
          delete s.tip;delete s.image
          return {...view(site,s),image}
        }
        const p=b.page()
        if(!p||p.isClosed()||!webOrigin(p.url(),site)||b.screen()!==q.screen)return fail('网页已切换，请等画面更新后重试。')
        if(op==='input'&&!native&&Array.isArray(q.events)&&q.events.length&&q.events.length<=24&&q.events.every(validInput)){
          if(!Number.isSafeInteger(q.seq)||Number(q.seq)<=s.lastInput)return fail('重复的网页操作已忽略。')
          s.lastInput=Number(q.seq)
          for(const e of q.events){
            if(!current(s)||b.screen()!==q.screen||p!==b.page())return fail('网页已切换，已停止后续操作。')
            await sendInput(p,e)
          }
          return current(s)?view(site,s):fail(gone)
        }
        if(op==='prepare'&&q.confirm===true&&typeof q.prompt==='string'&&q.prompt.trim()&&q.prompt.length<=3000){
          if(s.prepared)return fail('本次已填入。请先检查官网草稿，再开始新对话。')
          const refs=referenceBytes(q.refs)
          if(!current(s)||s.phase!=='ready')return fail('请先在官网完成登录并打开新对话。')
          try{await prepareSite(p,site,q.prompt.trim(),refs,s.abort.signal)}
          catch(e){return fail(e instanceof Error&&/^[\p{Script=Han}，。、\sA-Z]{1,72}$/u.test(e.message)?e.message:'请检查官网输入框和附件。')}
          if(!current(s))return fail(gone)
          s.prepared=true
          s.tip='请核对官网输入框和附件，确认后在官网发送。出图后点官网「下载」。'
          return view(site,s)
        }
        return fail('请核对本次操作和授权。')
      }finally{s.running=false}
    }catch{return fail('网页操作未完成，请检查专用浏览器和本次素材。')}
  }
  return {handle,stop,dispose(){disposed=true;return stop()}}
}
