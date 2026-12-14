import {useEffect, useRef, useState} from 'react'
import {call,type AnyTransport} from '../../api/transport.ts'
import {Button, Modal} from '../../design-system/components/index.ts'

const status:Record<string,string>={
  loading:'正在核对当前抖音登录状态…',qr:'请用已接入的抖音账号扫码',scanned:'已扫码 · 请在手机上确认登录',
  challenge:'已确认 · 正在检查可用验证方式',requesting:'正在向绑定手机请求短信验证码…',
  sms:'请输入绑定手机收到的验证码',submitted:'已提交 · 正在核对登录状态',invalid:'验证码未通过，请检查后重试',
  checking:'已登录 · 正在刷新核对账号',online:'官网验证通过，回发时会核对主人和原始消息',
  expired:'验证已过期，请重新获取二维码',restricted:'抖音要求其他安全验证，已暂停。请在官方客户端查看提示。',
  busy:'当前已有验证或回发任务，稍后再试',error:'未能完成验证，请核对接入账号和浏览器配置',
  cooldown:'短信发送冷却中，请稍候',
}
type View={phase:string;key?:string;image?:string;retryAfter?:number;canSend?:boolean;sent?:boolean}
const done=new Set(['expired','online','error','restricted','busy'])

export function DouyinReplyLogin({transport, close}:{transport:AnyTransport;close:()=>void}){
  const [state,setState]=useState<View>({phase:'loading'})
  const [code,setCode]=useState('')
  const [working,setWorking]=useState(false)
  const [seconds,setSeconds]=useState(0)
  const action=useRef<(kind:string,code?:string)=>void>(()=>{})
  useEffect(()=>{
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
      }catch{if(!stopped){setState({phase:'error'});setCode('');cleanup()}}
      finally{
        pending=false
        if(next&&!stopped){const n=next;next=undefined;void run(n.kind,n.code)}
        else if(!stopped)setWorking(false)
      }
    }
    action.current=(kind,value)=>{setWorking(true);setCode('');void run(kind,value)}
    timer=setTimeout(()=>void run('start'),0)
    return ()=>{stopped=true;next=undefined;clearTimeout(timer);clearInterval(countdown);if(!pending)cleanup()}
  },[transport])
  const sms=['sms','invalid','submitted'].includes(state.phase)
  const submit=()=>{if(!working&&code.length>=4)action.current('submit',code)}
  return <Modal open size="sm" title="验证抖音私信回发" onClose={close}
    footer={<Button onClick={close}>{state.phase==='online'?'完成':'关闭'}</Button>}>
    <div className="dshc-stack">
      {state.phase==='qr' && state.image?.startsWith('data:image/png;base64,') &&
        <img src={state.image} alt="抖音登录二维码" width={224} height={224} style={{justifySelf:'center'}}/>}
      <p role="status" aria-live="polite">{status[state.phase]}</p>
      {sms && <>
        <input type="password" inputMode="numeric" autoComplete="one-time-code" className="dshc-input"
          aria-label="抖音短信验证码" placeholder="短信验证码" value={code}
          onChange={e=>setCode(e.currentTarget.value.replace(/\D/gu,'').slice(0,8))}
          onKeyDown={e=>{if(e.key==='Enter')submit()}}/>
        <div className="dshc-row">
          <Button disabled={working||code.length<4} onClick={submit}>提交验证码</Button>
          <Button variant="ghost" disabled={working||seconds>0||!state.canSend} onClick={()=>action.current('resend')}>
            {seconds>0?seconds+' 秒后可重发':'重新发送验证码'}
          </Button>
        </div>
      </>}
      {!done.has(state.phase)&&<small className="dshc-read__meta">仅验证当前接入账号。抖音要求短信验证时会自动请求一次，请勿向他人提供验证码。</small>}
    </div>
  </Modal>
}
