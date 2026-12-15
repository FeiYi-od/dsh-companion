import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { BrowserContext, Page } from 'playwright'
import { douyinConnection } from '../../channels/douyin/channel-client.ts'
import { createWebLogin } from './douyin-web-login.ts'

type Account = { uid: string; uname: string; relay: boolean; loggedIn: boolean }
type Proof = { conversation: string; senderName: string; eventId: string }
const entry = 'https://www.douyin.com/user/self'
export const officialPage = (p:Page) => new URL(p.url()).origin === 'https://www.douyin.com'
const clean = (s:string) => s.replace(/[\u200b\ufeff]/gu,'').trim().replace(/\s+/gu,' ')
const failed = (reason:string) => ({ok:false as const,status:'failed' as const,reason})
const uncertain = () => ({ok:false as const,status:'uncertain' as const,reason:'已提交官网，回执待核对，请勿重复发送'})

async function account() {
  const {base,headers} = douyinConnection()
  const response = await fetch(base+'/state',{headers,redirect:'error',signal:AbortSignal.timeout(3500)})
  const result=await response.json() as {ok:boolean;data:Account}
  const a=result.data
  if(!response.ok || !result.ok || !a?.loggedIn || !a.uname || !/^\d{1,24}$/u.test(a.uid)) throw Error()
  return a
}

export function isWebTarget(proof: Proof, uid: string, peer: string) {
  return /^\d{1,24}$/u.test(uid) && /^\d{1,24}$/u.test(peer) && uid!==peer &&
    proof.conversation==='douyin:dm:'+uid+':'+peer && /^\d{10,24}$/u.test(proof.eventId) &&
    !!proof.senderName.trim() && proof.senderName.length<=100
}

// A nickname only narrows the search. The channel's server message id is mandatory.
export async function openVerifiedChat(p: Page, a: Account, proof: Proof) {
  const dialog=p.locator('[data-e2e="im-dialog"]')
  if (!officialPage(p)) throw Error()
  await p.waitForFunction(name=>{
    const t=document.body.innerText
    return t.includes(name)&&/抖音号|编辑资料|我的作品/.test(t)&&!/扫码登录|未登录|身份验证/.test(t)
  },a.uname,{timeout:7500})
  await p.locator('[data-e2e="im-entry"]').click()
  await dialog.locator('[data-index]').first().waitFor()
  const rows=dialog.locator('[data-index]')
  const indexes=await rows.evaluateAll((els,name)=>els.flatMap((el,i)=>
    (el as HTMLElement).innerText.split('\n')[0]?.trim()===name ? [i] : []),proof.senderName.trim())
  if(indexes.length!==1)throw Error()
  await rows.nth(indexes[0]!).click()
  const original=dialog.locator('[data-message-server-id="'+proof.eventId+'"]')
  await original.waitFor({state:'visible'})
  const editor=dialog.locator('[data-slate-editor="true"][contenteditable="true"]')
  await editor.waitFor()
  if(!officialPage(p)||await original.count()!==1||await editor.count()!==1)throw Error()
  return {dialog,editor,original}
}

export function createDouyinWeb(options:{
  modulePath: string; executablePath:string; owner:()=>string|undefined
  log:(conversation:string,detail:string)=>void
}) {
  const profile=join(homedir(),'.dsh-douyin-web')
  const marker=join(profile,'companion.json')
  let enabled=''
  try {
    const data=JSON.parse(readFileSync(marker,'utf8')) as {uid?:string}
    if(data.uid && /^\d{1,24}$/u.test(data.uid))enabled=data.uid
  }catch{ /* Web replies are opt-in. */ }
  let context:BrowserContext|undefined
  let activePage:Page|undefined
  let idle:ReturnType<typeof setTimeout>|undefined
  let busy=false,disposed=false
  let proof: Proof | undefined
  let last='idle'
  const close=async()=>{
    clearTimeout(idle)
    activePage=undefined
    if(last==='verified')last='idle'
    const old=context
    context=undefined
    await old?.close().catch(()=>{})
  }
  async function launch(){
    clearTimeout(idle)
    if(disposed||!isAbsolute(options.modulePath)||!isAbsolute(options.executablePath)) throw Error()
    if(activePage&&!activePage.isClosed()&&officialPage(activePage)){
      await activePage.goto(entry,{waitUntil:'domcontentloaded',timeout:18000})
      if(!officialPage(activePage))throw Error()
      return activePage
    }
    if(context)await close()
    mkdirSync(profile,{recursive:true,mode:0o700})
    if(!lstatSync(profile).isDirectory()) throw Error()
    chmodSync(profile,0o700)
    const {chromium}=await import(pathToFileURL(options.modulePath).href) as typeof import('playwright')
    context=await chromium.launchPersistentContext(profile,{
      chromiumSandbox:true, headless:true, executablePath:options.executablePath,
      acceptDownloads:false,locale:'zh-CN',viewport:{width:1360,height:850},
      args:['--disable-background-networking','--disable-extensions'],
    })
    if(disposed){await close();throw Error()}
    const p=context.pages()[0]??await context.newPage()
    activePage=p
    context.on('page',other=>{if(other!==p)void other.close().catch(()=>{})})
    p.setDefaultTimeout(5500)
    await p.goto(entry,{waitUntil:'domcontentloaded',timeout:18000})
    if(!officialPage(p))throw Error()
    return p
  }
  function keep(){
    clearTimeout(idle)
    idle=setTimeout(()=>{void close()},30*60_000)
    idle.unref()
  }
  const login=createWebLogin({account,launch,close,report:detail=>options.log('',detail),ready:async uid=>{
    const live=await account()
    if(uid!==live.uid||disposed)throw Error()
    writeFileSync(marker,JSON.stringify({uid}),{mode:0o600})
    enabled=uid
    last='verified'
    keep()
  }})
  async function send(source:Proof, text:string) {
    const route=source.conversation
    const allowed=(a:Account)=>!disposed && a.relay && enabled===a.uid && isWebTarget(source,a.uid,options.owner()??'')
    let submitted=false
    try {
      const a=await account()
      if(!allowed(a)||!clean(text)||text.length>2000) return failed('官网账号、主人绑定或消息长度不符合要求')
      options.log(route,'核对接入账号和原始私信编号')
      const p=await launch()
      const {editor,dialog,original}=await openVerifiedChat(p,a,source)
      if(clean(await editor.innerText()))return failed('保留已有草稿，未提交回复')
      const bubbles=dialog.locator('[data-message-server-id]')
      const previous=await bubbles.evaluateAll(es=>es.map(e=>e.getAttribute('data-message-server-id')))
      await editor.click()
      await p.keyboard.insertText(text)
      if(clean(await editor.innerText())!==clean(text)||!await original.isVisible()||!officialPage(p)||
        !allowed(await account())||!await editor.evaluate(e=>e===document.activeElement))return failed('官网输入核对失败')
      submitted=true
      await editor.press('Enter')
      const id=await p.waitForFunction(({previous,want})=>{
        for(const e of document.querySelectorAll<HTMLElement>('[data-e2e="im-dialog"] [data-message-server-id]')){
          const id=e.dataset['messageServerId']
          if(!id||!/^\d{10,24}$/u.test(id)||previous.includes(id))continue
          const body=e.innerText.replace(/[\u200b\ufeff]/gu,'').trim().replace(/\s+/gu,' ')
          if(body===want || body.startsWith(want+' ') || Array.from(e.querySelectorAll<HTMLElement>('span,div')).some(n=>
            n.innerText?.replace(/[\u200b\ufeff]/gu,'').trim().replace(/\s+/gu,' ')===want))return id
        }
        return ''
      },{previous,want:clean(text)},{timeout:8500}).then(h=>h.jsonValue())
      if(!id||!officialPage(p))return uncertain()
      // Check a fresh page as well. An optimistic local bubble isn't proof of delivery.
      await p.goto(entry,{waitUntil:'domcontentloaded',timeout:16000})
      const again=await openVerifiedChat(p,a,source)
      await again.dialog.locator('[data-message-server-id="'+id+'"]').waitFor({state:'visible'})
      options.log(route,'刷新后已核对官网消息编号')
      last='verified'
      return {ok:true as const,status:'acked' as const,chunks:1}
    }catch{
      last=submitted?'uncertain':'check'
      options.log(route,submitted?'官网提交后未确认，停止重试':'登录状态或原始消息未能核对，未提交')
      return submitted?uncertain():failed('官网账号或私信未核对，请在抖音管理页重新验证')
    }finally{
      if(!disposed && last==='verified')keep()
      else await close()
    }
  }
  let tail=Promise.resolve()
  return {
    remember(input:Proof){
      if(enabled && isWebTarget(input,enabled,options.owner()??''))proof={conversation:input.conversation,senderName:input.senderName,eventId:input.eventId}
    },
    reply(route:string,text:string){
      const source=proof
      if(!enabled||!source||route!==source.conversation||!isWebTarget(source,enabled,options.owner()??''))return undefined
      const task=tail.then(async()=>{
        if(disposed||login.active())return failed('官网正在验证或连接已关闭')
        busy=true
        try{return await send(source,text)}finally{busy=false}
      })
      tail=task.then(()=>{},()=>{})
      return task
    },
    async panel(action:unknown){
      if(action===undefined)return {enabled:!!enabled,last,busy:busy||login.active()}
      if(busy||disposed)return {phase:'busy'}
      return login.action(action)
    },
    async logout(){
      enabled='';proof=undefined;last='idle'
      rmSync(marker,{force:true})
      await login.cancel()
      await close()
    },
    dispose(){disposed=true;void login.cancel();void close()},
  }
}
