import { randomUUID } from 'node:crypto'
import type { Page, Frame } from 'playwright'

export function loginPhase(text: string) {
  if (/验证码错误|验证码不正确|验证码已失效|验证码有误/u.test(text)) return 'invalid'
  if (/操作频繁|登录受限|存在风险|访问频繁|稍后再试|安全验证|人机验证|拖动滑块/u.test(text)) return 'restricted'
  if (/接收短信验证码|发送短信验证|身份验证|验证身份/u.test(text)) return 'challenge'
  if (/刷新二维码|二维码已失效|二维码已过期|二维码失效|点击刷新/u.test(text)) return 'expired'
  if (/已扫码|扫码成功|(?:请|需)在手机|手机上进行确认|取消登录|点击确认登录|等待确认|请在抖音/u.test(text)) return 'scanned'
  if (/扫码登录|登录后即可|未登录/u.test(text)) return 'qr'
  if (/编辑资料|我的作品|抖音号/u.test(text)) return 'profile'
  return 'loading'
}

const official=(frame:Frame)=>{
  try{
    const u=new URL(frame.url())
    return u.protocol==='https:' && (u.hostname==='douyin.com'||u.hostname.endsWith('.douyin.com'))
  }catch{return false}
}
const transientNavigation=(e:unknown)=>e instanceof Error &&
  /execution context was destroyed|frame (?:was |has been )?detached|cannot find context|navigation interrupted|ERR_ABORTED/iu.test(e.message)
const transitions:Record<string,string>={
  loading:'正在加载登录页',qr:'等待扫码',scanned:'已扫码，等待手机确认',challenge:'等待身份验证',
  requesting:'已选择接收短信验证',sms:'等待输入短信验证码',submitted:'已提交验证，等待官网确认',
  checking:'刷新核对接入账号',expired:'会话结束或二维码过期',restricted:'官网需要其他安全验证',
  invalid:'验证码未通过',cooldown:'短信发送冷却中',online:'登录校验通过',
  account:'未取到通道登录状态',launch:'启动浏览器或打开官网失败',origin:'官网地址不匹配，已停止',
  read:'未能读取官网状态',select:'无法选择接收短信验证',request:'官网未确认短信请求',
  submit:'官网未确认验证码提交',refresh:'刷新核对账号失败',save:'接入账号变更或验证状态保存失败',
  timeout:'官网响应超时',connection:'未能连接官网',closed:'验证页面已关闭',retry:'首次打开官网失败，重新连接一次',
}
type Options = {
  report?:(detail:string)=>void
  account:()=>Promise<{uid:string;uname:string}>
  launch:()=>Promise<Page>
  ready:(uid:string)=>Promise<void>
  close:()=>Promise<void>
}

export function createWebLogin(options:Options){
  let current: {key:string;uid:string;name:string;page?:Page;selected?:boolean;refreshed?:boolean;until:number;transient:number} | undefined
  let timeout:ReturnType<typeof setTimeout>|undefined
  let working=false
  let smsAfter=0
  let previous=''
  function report(stage:string){
    if(transitions[stage] && stage!==previous){
      previous=stage
      options.report?.(transitions[stage]!)
    }
  }
  async function cancel(){
    clearTimeout(timeout)
    if(!current)return
    current=undefined
    await options.close()
  }
  async function step(input:unknown) {
    if(!input||typeof input!=='object')return {phase:'error'}
    const {kind,key,code} = input as {kind?:unknown;key?:unknown;code?:unknown}
    if(working)return {phase:'busy'}
    working=true
    let reason='account'
    try{
      if(kind==='start'){
        if(current)return {phase:'busy'}
        const a=await options.account()
        const attempt={key:randomUUID(),uid:a.uid,name:a.uname,until:Date.now()+300_000,transient:0}
        current=attempt
        timeout=setTimeout(()=>{report('expired');void cancel()},300_000)
        timeout.unref()
        reason='launch'
        let page:Page
        try{page=await options.launch()}
        catch(error){
          if(current!==attempt) return {phase:'expired'}
          if(!(error instanceof Error) || !/net::ERR_(?:CONNECTION_(?:CLOSED|RESET|ABORTED)|ABORTED|NETWORK_CHANGED)|has been closed|SingletonLock/iu.test(error.message))throw error
          report('retry')
          await options.close()
          await new Promise(resolve=>setTimeout(resolve,900))
          if(current!==attempt)return {phase:'expired'}
          page=await options.launch()
        }
        if(current!==attempt){await options.close();return {phase:'expired'}}
        current.page=page
        return {phase:'loading',key:current.key}
      }
      const c=current
      if(!c?.page||key!==c.key)return {phase:'expired'}
      if(kind==='cancel'||Date.now()>=c.until){await cancel();return {phase:'expired'}}
      const p=c.page
      reason='origin'
      if(new URL(p.url()).origin!=='https://www.douyin.com')throw Error()
      reason='read'
      const snap=await p.evaluate(name=>{
        const t=document.body.innerText
        const image=[...document.images].find(i=>i.clientWidth>135&&i.clientWidth<=245&&i.clientHeight===i.clientWidth&&
          i.src.startsWith('data:image/png;base64,')&&/扫码|扫描|二维码/u.test(i.parentElement?.parentElement?.parentElement?.innerText??''))
        return {match:!!name&&t.includes(name),text:t.slice(0,2000),qr:image?.src}
      },c.name)
      const phase=loginPhase(snap.text)
      if(phase==='restricted'||phase==='expired'){await cancel();return {phase}}
      // Only interact with a visible official identity challenge. Never use the ordinary phone login field.
      for(const frame of p.frames().filter(official)){
        if(frame.isDetached?.())continue
        const receive=frame.getByText('接收短信验证码',{exact:true})
        if(!c.selected && await receive.count()===1 && await receive.isVisible()){
          if(Date.now()<smsAfter)return {phase:'cooldown',retryAfter:Math.ceil((smsAfter-Date.now())/1000)}
          smsAfter=0
          reason='select'
          await receive.click({timeout:2500})
          c.selected=true
          return {phase:'requesting'}
        }
        if(!c.selected)continue
        const field=frame.locator('input[placeholder*="验证码"]:visible,input[autocomplete="one-time-code"]:visible')
        const section=frame.getByText(/^(?:身份验证|短信验证|接收短信验证码|验证身份|请输入短信验证码)$/u)
        if(!await section.first().isVisible()||await field.count()!==1)continue
        const resend=frame.getByText(/^(?:获取验证码|获取短信验证码|发送验证码|重新发送|重新获取|重发验证码|重新获取验证码)$/u)
        const text=await frame.locator('body').innerText({timeout:1800})
        const seconds=Number(/(\d{1,3})\s*(?:s|秒)(?:后|重新|重发|$)/imu.exec(text)?.[1])
        if(seconds>0)smsAfter=Math.max(smsAfter,Date.now()+Math.min(600,seconds)*1000)
        const canSend=await resend.count()===1&&await resend.isVisible()&&await resend.isEnabled()
        if((kind==='resend'||(!smsAfter&&kind==='poll'))&&canSend&&Date.now()>=smsAfter){
          reason='request'
          smsAfter=Date.now()+60_000
          await resend.click({timeout:2000})
          return {phase:'sms',retryAfter:60,sent:true}
        }
        if(kind==='submit'){
          reason='submit'
          if(typeof code!=='string'||!/^\d{4,8}$/u.test(code))return {phase:'invalid'}
          if(!official(frame)||current!==c)throw Error()
          await field.fill(code,{timeout:1800})
          const confirm=frame.getByText(/^(?:确认|确定|提交|验证|下一步|确认验证)$/u)
          if(await confirm.count()===1&&await confirm.isVisible()&&await confirm.isEnabled())await confirm.click({timeout:1800})
          return {phase:'submitted'}
        }
        return {phase:loginPhase(text)==='invalid'?'invalid':'sms',retryAfter:Math.max(0,Math.ceil((smsAfter-Date.now())/1000)),canSend}
      }
      if(phase==='profile'&&snap.match){
        if(!c.refreshed){
          reason='refresh'
          await p.reload({waitUntil:'domcontentloaded',timeout:15000})
          c.refreshed=true
          return {phase:'checking'}
        }
        if(current!==c)throw Error()
        reason='save'
        await options.ready(c.uid)
        clearTimeout(timeout)
        current=undefined
        return {phase:'online'}
      }
      if(c.selected)return {phase:'requesting'}
      if(phase==='qr')return {phase,image:snap.qr}
      return {phase:phase==='profile'?'checking':phase}
    }catch(error){
      // During the hand-off from the QR to the identity dialog a frame can disappear.
      // Only repeat a passive status read. Never reissue an SMS or submit a code here.
      if(kind==='poll' && current?.page && reason==='read' && transientNavigation(error) &&
        current.transient<6 && !current.page.isClosed?.()){
        current.transient++
        return {phase:'loading'}
      }
      if(error instanceof Error && ['launch','read','refresh'].includes(reason)){
        if(error.name==='TimeoutError')reason='timeout'
        else if(/net::ERR_/u.test(error.message))reason='connection'
        else if(/has been closed/iu.test(error.message))reason='closed'
      }
      await cancel()
      return {phase:'error',reason}
    }
    finally{working=false}
  }
  async function action(input:unknown){
    const view=await step(input)
    const kind=(input as {kind?:unknown}|null)?.kind
    if(kind==='cancel')return view
    if(view.phase==='error')report(view.reason??'read')
    else if(view.phase!=='expired'||!current)report(view.phase)
    if(current && kind==='poll' && view.phase!=='loading')current.transient=0
    return view
  }
  return {active:()=>!!current,action,cancel}
}
