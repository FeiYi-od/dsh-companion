import {useCallback,useEffect,useRef,useState} from 'react'
import {WebArtViewport} from './WebArtViewport.tsx'
import {webSites,type WebArtRequest,type WebArtView,type WebSite,type WebInput} from '../../../src/contracts/web-art.ts'

const names={chatgpt:'ChatGPT',gemini:'Gemini'}
const labels={closed:'未打开',opening:'正在打开官网',login:'等待登录',verify:'等待官网验证',unknown:'请核对官网页面',ready:'已登录',failed:'官网未就绪'}
const token=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,'0')).join('')
const encode=async(b:Blob)=>{
  const data=new Uint8Array(await b.arrayBuffer())
  let chars=''
  for(let i=0;i<data.length;i+=4096)chars+=String.fromCharCode(...data.subarray(i,i+4096))
  return btoa(chars)
}
type Job={prompt:string;refs:Blob[]}
type Props=Job&{request:WebArtRequest;standalone?:boolean;disabled:boolean;onImage:(blob:Blob,source:string)=>void;portable?:()=>Promise<void>}
type Session={site:WebSite;token:string;seq:number;queue:WebInput[];screen?:number;seen?:number;running:boolean;timer?:number}
function imageBlob(url:string){
  const m=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/u.exec(url)
  if(!m?.[1]||!m[2]||m[2].length>8*1024*1024)throw Error()
  return new Blob([Uint8Array.from(atob(m[2]),c=>c.charCodeAt(0))],{type:m[1]})
}

function saveBlob(name:string,blob:Blob){
  const a=document.createElement('a')
  a.download=name
  a.href=URL.createObjectURL(blob)
  a.click()
  window.setTimeout(()=>URL.revokeObjectURL(a.href),1000)
}
export function WebArtPanel({request,onImage,prompt,refs,standalone=false,disabled,portable}:Props){
  const [expanded,expand]=useState(standalone)
  const [site,select]=useState<WebSite>('chatgpt')
  const [view,setView]=useState<WebArtView|undefined>(undefined)
  const [busy,lock]=useState(false)
  const [error,warn]=useState('')
  const [confirm,ask]=useState<'prepare'|'forget'|'home'|undefined>(undefined)
  const session=useRef<Session|null>(null)
  const latest=useRef(request)
  latest.current=request
  const generation=useRef(0)
  const connected=!!session.current
  const secure=window.isSecureContext&&(location.protocol==='https:'||['localhost','127.0.0.1','[::1]'].includes(location.hostname))
  function finish(){
    const s=session.current
    session.current=null
    generation.current++
    if(s){
      clearTimeout(s.timer)
      s.queue.length=0
      void latest.current({op:'close',site:s.site,token:s.token}).catch(()=>{})
    }
  }
  useEffect(()=>{
    if(!expanded)return
    let alive=true
    const stamp=++generation.current
    setView(undefined);ask(undefined);warn('');lock(false)
    void latest.current({site,op:'info'}).then(r=>{
      if(alive&&stamp===generation.current){
        if('reason' in r)warn(r.reason)
        else setView(r)
      }
    }).catch(()=>{if(alive&&stamp===generation.current)warn('无法读取宿主机浏览器状态。')})
    return ()=>{alive=false;finish()}
  },[site,expanded])
  useEffect(()=>{
    const clear=()=>{if(document.hidden&&session.current)session.current.queue.length=0}
    document.addEventListener('visibilitychange',clear)
    return ()=>document.removeEventListener('visibilitychange',clear)
  },[])
  const pump=useRef<()=>void>(()=>{})
  function later(s:Session,ms:number){
    clearTimeout(s.timer)
    if(session.current===s)s.timer=window.setTimeout(()=>pump.current(),ms)
  }
  // 同一会话只发送一个请求。页面切换时清空未发送的事件，发生超时不重放。
  pump.current=()=>{
    const s=session.current
    if(!s||s.running)return
    if(document.hidden&&!standalone){later(s,2500);return}
    const events=s.queue.splice(0,24)
    const op=events.length?'input':'poll'
    s.running=true
    void latest.current({site:s.site,token:s.token,op,...(events.length?{screen:s.screen,seq:++s.seq,events}:{seen:s.seen})}).then(r=>{
      if(session.current!==s)return
      if('reason' in r){
        s.queue.length=0;warn(r.reason)
        if(op==='poll'){finish();setView(undefined);return}
      }else if(op==='poll'){
        if(r.screen!==s.screen){s.queue.length=0;ask(undefined)}
        s.screen=r.screen
        s.seen=r.frame||r.unchanged?r.screen:undefined
        setView(v=>r.unchanged&&v?.origin===r.origin&&v?.screen===r.screen?{...r,frame:v?.frame}:r)
        if(r.phase==='failed')return
      }
      later(s,s.queue.length?0:op==='input'?100:standalone?1500:'unchanged'in r&&r.unchanged?1400:650)
    }).catch(()=>{
      if(session.current===s){finish();setView(undefined);warn('与宿主机断开连接，已停止网页操作。请核对官网后再试。')}
    }).finally(()=>{s.running=false})
  }
  const input=useCallback((event:WebInput)=>{
    const s=session.current
    if(!s||s.screen===undefined||s.queue.length>=48)return
    s.queue.push(event)
    if(!s.running)later(s,25)
  },[])
  async function command(op:'open'|'prepare'|'home'|'forget'|'image'){
    if(busy||disabled)return
    const cur=session.current
    const stamp=++generation.current
    warn('');ask(undefined);lock(true)
    if(cur){
      clearTimeout(cur.timer);cur.queue.length=0
      while(cur.running&&cur===session.current)await new Promise(resolve=>setTimeout(resolve,30))
      if(cur!==session.current||stamp!==generation.current)return
      clearTimeout(cur.timer);cur.running=true
    }
    const s=op==='open'?{site,token:token(),seq:0,queue:[],running:false}:cur
    try{
      if(op==='open')session.current=s
      const materials=op==='prepare'?{prompt,refs:await Promise.all(refs.map(encode))}:{}
      if(stamp!==generation.current)return
      const r=await request({op,site,token:s?.token,confirm:true,screen:cur?.screen,...materials})
      if(stamp!==generation.current)return
      if('reason' in r){
        if(op==='open')session.current=null
        warn(r.reason)
        return
      }
      if(r.image)onImage(imageBlob(r.image),names[site])
      if(op==='home'&&cur)cur.seen=undefined
      setView(old=>({...r,image:undefined,...(op==='prepare'||op==='image'?{origin:old?.origin,frame:old?.frame,screen:old?.screen}:{})}))
    }catch{
      if(stamp!==generation.current)return
      if(op==='open')finish()
      warn('操作未完成。请先核对官网状态，避免重复提交。')
    }finally{
      if(cur)cur.running=false
      if(stamp===generation.current||session.current===null)lock(false)
      if(session.current===s&&s)later(s,100)
    }
  }
  function close(){
    finish();ask(undefined);lock(false);warn('')
    setView(v=>v?{status:'web-art',phase:'closed',native:v.native,site,available:v.available,saved:v.saved,proxy:v.proxy}:undefined)
    const stamp=generation.current
    void request({op:'info',site}).then(r=>{if(stamp===generation.current&&'status'in r)setView(r)}).catch(()=>{})
  }
  const actionDisabled=busy||disabled
  const phase=view?.phase??'closed'
  const canPrepare=phase==='ready'&&!view?.prepared&&!!prompt.trim()&&prompt.length<=3000
  return <section className="dshc-webart" aria-label="网页生图">
    <div className="wa-heading">
      <div><strong>网页生图</strong><p>{standalone?'使用电脑上的独立浏览器窗口':'使用宿主机的内置浏览器，登录资料按平台分开保存。'}</p></div>
      {!standalone&&<button type="button" aria-expanded={expanded} onClick={()=>expand(!expanded)}>{expanded?connected?'关闭并收起':'收起':'登录与生图'}</button>}
    </div>
    {expanded&&<>
      <div className="wa-sites">{(['chatgpt','gemini'] as const).map(id=>
        <button key={id} type="button" disabled={connected||busy} aria-pressed={site===id} onClick={()=>select(id)}>
          <span className={'wa-mark '+id} aria-hidden="true">{id==='chatgpt'?'◎':'✦'}</span>
          <span><b>{names[id]}</b><small>{new URL(webSites[id]).hostname}</small></span>
        </button>)}</div>
      <div className="wa-row">
        <span className="wa-status" role="status" data-state={phase}>{phase==='closed'&&view?.saved?'已有独立资料 · 登录待核对':labels[phase]}</span>
        <small>{view?.native?'本机窗口':view?.proxy?'宿主机 · 已配置网页网络':'宿主机浏览器'}</small>
        {!connected?<button type="button" className="wa-primary" disabled={actionDisabled||!view?.available||!secure} onClick={()=>void command('open')}>打开 {names[site]}</button>
          :<button type="button" onClick={close}>关闭浏览器</button>}
        {!connected&&view?.saved&&<button type="button" disabled={busy} onClick={()=>ask('forget')}>清除登录资料</button>}
      </div>
      {!secure&&<p className="wa-note">当前连接不适合远程登录。请通过 HTTPS 或 localhost 访问面板，或在电脑端打开独立窗口。</p>}
      {view&&!view.available&&<p className="wa-note">宿主机未配置 Chromium 和 Playwright，请检查浏览器运行环境。</p>}
      {(secure||view?.native)&&<p>{view?.native?'请在独立的浏览器窗口中登录和操作。':'请只在内置浏览器的官网页面内登录。'}{!connected?'关闭窗口会保留登录资料，共用设备请在用完后清除。':'在官网确认发送。出图后点官网「下载」，再导入预览。'}</p>}
      {view?.tip&&<p className="wa-note">{view.tip}</p>}
      {error&&<p role="alert">{error}</p>}
      {connected&&phase!=='opening'&&phase!=='failed'&&<div className="wa-row">
        <button type="button" className="wa-primary" disabled={!canPrepare||actionDisabled} onClick={()=>ask('prepare')}>填入官网</button>
        <small>提示词 {prompt.length} 字 · 参考图 {refs.length} 张</small>
        <button type="button" disabled={actionDisabled} onClick={()=>ask('home')}>新对话</button>
        {view?.downloading&&<small>正在检查下载的图片…</small>}
        {view?.hasImage&&<button type="button" className="wa-primary" disabled={actionDisabled} onClick={()=>void command('image')}>导入成图</button>}
      </div>}
      {confirm&&<div className="wa-confirm">
        {confirm==='prepare'?<><p>本次将下列提示词和 {refs.length} 张参考图交给 {names[site]}。填入时图片可能立即上传，请确认有权分享。提交生成仍需在官网操作。</p><blockquote>{prompt}</blockquote></>:
          <p>{confirm==='home'?'返回官网新对话会离开当前页面，未发送的草稿可能丢失。':'仅移除本机保存的 '+names[site]+' 专用浏览器资料。账号及云端对话不会删除。'}</p>}
        <div className="wa-row"><button type="button" className="wa-primary" disabled={actionDisabled||confirm==='prepare'&&!canPrepare} onClick={()=>void command(confirm)}>
          {confirm==='prepare'?'确认填入':confirm==='home'?'确认新对话':'确认清除'}</button>
        <button type="button" onClick={()=>ask(undefined)}>取消</button></div>
      </div>}
      {connected&&view?.frame&&view.origin&&!view.native&&secure&&<WebArtViewport src={view.frame} origin={view.origin} disabled={!!confirm||busy} onInput={input}/>}
      {!standalone&&<details open={!secure||phase==='failed'}>
        <summary>使用电脑端浏览器</summary>
        <p>宿主机无法联网时，可在电脑解压工具，运行「启动网页生图」，再导入导出的任务。任务文件含提示词和参考图，请妥善保管。工具需要 Node.js 22 以上和 Chrome 或 Edge。</p>
        <div className="wa-row">
          {portable&&<button type="button" disabled={actionDisabled} onClick={()=>{lock(true);void portable().catch(()=>warn('未取得电脑端工具，请检查主插件版本。')).finally(()=>lock(false))}}>获取电脑端工具</button>}
          <button type="button" disabled={actionDisabled||!prompt.trim()} onClick={async()=>{
            const data={format:'dsh-art-1',prompt,refs:await Promise.all(refs.map(encode))}
            saveBlob('网页生图任务.json',new Blob([JSON.stringify(data)],{type:'application/json'}))
          }}>导出本次任务</button>
          <label className="wa-upload">导入已下载的成图<input type="file" accept="image/png,image/jpeg,image/webp" disabled={actionDisabled} onChange={async e=>{
            const file=e.currentTarget.files?.[0]
            e.currentTarget.value=''
            if(!file)return
            try{
              if(file.size>6*1024*1024||!['image/png','image/jpeg','image/webp'].includes(file.type))throw Error()
              const bitmap=await createImageBitmap(file)
              try{
                if(!bitmap.width||!bitmap.height||Math.max(bitmap.width,bitmap.height)>4096)throw Error()
                const c=document.createElement('canvas')
                c.width=bitmap.width;c.height=bitmap.height
                const ctx=c.getContext('2d')
                if(!ctx)throw Error()
                ctx.drawImage(bitmap,0,0)
                const safe=await new Promise<Blob|null>(resolve=>c.toBlob(resolve,'image/webp',.97))
                c.width=c.height=0
                if(!safe)throw Error()
                onImage(safe,'电脑端')
                warn('')
              }finally{bitmap.close()}
            }catch{warn('请检查图片，支持 6 MB 内的 PNG、JPEG 或 WebP。')}
          }}/></label>
        </div>
      </details>}
      {!standalone&&<p>如果官网不接受内置浏览器登录，请使用受支持的浏览器。<a href={webSites[site]} target="_blank" rel="noreferrer">在此设备打开 {names[site]} 官网 ↗</a></p>}
    </>}
  </section>
}
