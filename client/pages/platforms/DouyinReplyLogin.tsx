import {useEffect, useRef, useState} from 'react'
import {call,PanelApiError,type AnyTransport} from '../../api/transport.ts'
import {Button} from '../../design-system/components/index.ts'

const status:Record<string,string>={
  loading:'正在核对当前抖音登录状态…',qr:'请用已接入的抖音账号扫码',scanned:'已扫码 · 请在手机上确认登录',
  challenge:'已确认 · 正在检查可用验证方式',requesting:'正在向绑定手机请求短信验证码…',
  sms:'请输入绑定手机收到的验证码',submitted:'已提交 · 正在核对登录状态',invalid:'验证码未通过，请检查后重试',
  checking:'已登录 · 正在刷新核对账号',online:'官网验证通过，回发时会核对主人和原始消息',
  expired:'验证已过期，请重新获取二维码',restricted:'抖音要求其他安全验证，已暂停。请在官方客户端查看提示。',
  busy:'当前已有验证或回发任务，稍后再试',error:'未能完成验证，请核对接入账号和浏览器配置',
  cooldown:'短信发送冷却中，请稍候',
}
const failures:Record<string,string>={
  account:'抖音接入账号暂未就绪，请先刷新账号状态，确认在线后重试。',
  launch:'NAS 未能打开抖音官网，请稍后重新获取，仍失败请检查 NAS 浏览器服务。',
  origin:'验证页离开了抖音官网，已停止验证。',read:'暂时无法读取官网验证状态，请重新获取。',
  select:'官网的短信验证入口暂不可用，请稍后重试。',request:'未能确认短信是否已发送，请稍后重试。',
  submit:'官网未确认验证码提交结果，请重新核对登录状态。',refresh:'已进入官网，刷新核对接入账号时失败，请重新验证。',
  save:'接入账号已变化或 NAS 未能保存验证状态，请刷新账号后重试。',
  timeout:'NAS 访问抖音官网超时，请稍后重新获取。',connection:'NAS 连接抖音官网失败，请检查网络后重新获取。',
  closed:'NAS 验证页面已关闭，请重新获取。',session:'面板登录已过期或缺少主人权限，请重新登录管理面板。',
  network:'面板与 NAS 的连接中断，请检查网络后重新获取。',response:'验证服务返回异常，请刷新面板后重试。',
}
type View={phase:string;key?:string;image?:string;retryAfter?:number;canSend?:boolean;sent?:boolean;reason?:string}
const done=new Set(['expired','online','error','restricted','busy'])

export function DouyinReplyLogin({transport, close}:{transport:AnyTransport;close:()=>void}){
  const [attempt,setAttempt]=useState(0)
  const [state,setState]=useState<View>({phase:'loading'})
  const [code,setCode]=useState('')
  const [working,setWorking]=useState(false)
  const [seconds,setSeconds]=useState(0)
  const action=useRef<(kind:string,code?:string)=>void>(()=>{})
  const region=useRef<HTMLElement|null>(null)
  const phase=state.phase
  const reason=phase==='error'&&state.reason&&Object.hasOwn(failures,state.reason)?failures[state.reason]:undefined
  const image=phase==='qr'&&state.image?.startsWith('data:image/png;base64,')?state.image:undefined
  const hasImage=!!image
  useEffect(()=>{
    if(hasImage || phase==='sms')region.current?.scrollIntoView({block:'nearest'})
  },[hasImage,phase])
  useEffect(()=>{
    setState({phase:'loading'})
    setWorking(false)
    setCode('')
    setSeconds(0)
    let key='',stopped=false,pending=false,timer:ReturnType<typeof setTimeout>,until=0
    let next:{kind:string;code?:string}|undefined
    const send=(kind:string,value?:string)=>call<View>(transport,'douyinProxy',{
      path:'/agent/web',method:'POST',body:{kind,...(key?{key}:{}),...(value?{code:value}:{})},
    })
    const cleanup=()=>{if(key)void send('cancel').catch(()=>{})}
    const countdown=setInterval(()=>setSeconds(Math.max(0,Math.ceil((until-Date.now())/1000))),500)
    async function run(kind:string,value?:string){
      if(stopped)return
      if(pending){next={kind,code:value};return}
      pending=true
      clearTimeout(timer)
      try{
        const result=await send(kind,value)
        if(result?.key)key=result.key
        if(stopped){cleanup();return}
        if(!result||!Object.hasOwn(status,result.phase))throw Error()
        setState(result)
        if(result.retryAfter){
          until=Date.now()+result.retryAfter*1000
          setSeconds(result.retryAfter)
        }
        if(done.has(result.phase)){setCode('');next=undefined;return}
        timer=setTimeout(()=>void run('poll'),1250)
      }catch(error){
        next=undefined
        if(!stopped){
          const reason=error instanceof PanelApiError?
            ['UNAUTHORIZED','FORBIDDEN_SCOPE','ROLE_TOO_LOW','CSRF_FAILED'].includes(error.code)?'session':'network':'response'
          setState({phase:'error',reason});setCode('');cleanup()
        }
      }
      finally{
        pending=false
        if(next&&!stopped){const n=next;next=undefined;void run(n.kind,n.code)}
        else if(!stopped)setWorking(false)
      }
    }
    action.current=(kind,value)=>{setWorking(true);setCode('');void run(kind,value)}
    timer=setTimeout(()=>void run('start'),0)
    return ()=>{stopped=true;next=undefined;clearTimeout(timer);clearInterval(countdown);if(!pending)cleanup()}
  },[transport,attempt])
  const sms=['sms','invalid','submitted'].includes(state.phase)
  const submit=()=>{if(!working&&code.length>=4)action.current('submit',code)}
  return <section className="dshc-reply-auth" ref={region} aria-label="验证抖音私信回发">
    {image && <img className="dshc-reply-auth__qr" src={image} alt="抖音登录二维码" width={240} height={240}/>}
    <div className="dshc-reply-auth__body">
      <strong role="status" aria-live="polite">{phase==='qr'&&!image?'二维码加载中…':reason??status[phase]}</strong>
      {sms && <>
        <input type="password" inputMode="numeric" autoComplete="one-time-code" className="dshc-input"
          aria-label="抖音短信验证码" placeholder="短信验证码" value={code}
          onChange={e=>setCode(e.currentTarget.value.replace(/\D/gu,'').slice(0,8))}
          onKeyDown={e=>{if(e.key==='Enter')submit()}}/>
      </>}
      {!done.has(phase)&&<small className="dshc-read__meta">请使用接入账号。需要短信验证时会自动请求一次，验证码只在这里填写。</small>}
      <div className="dshc-activity__actions">
        {sms&&<>
          <Button size="sm" disabled={working||code.length<4} onClick={submit}>提交验证码</Button>
          <Button size="sm" variant="ghost" disabled={working||seconds>0||!state.canSend} onClick={()=>action.current('resend')}>
            {seconds>0?seconds+' 秒后可重发':'重新发送验证码'}
          </Button>
        </>}
        {['expired','error','busy'].includes(phase)&&<Button size="sm" onClick={()=>setAttempt(v=>v+1)}>重新获取</Button>}
        <Button size="sm" variant="ghost" onClick={close}>{phase==='online'?'完成':'关闭'}</Button>
      </div>
    </div>
  </section>
}
