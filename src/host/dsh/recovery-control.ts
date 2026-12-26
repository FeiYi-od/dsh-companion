import { execFile } from 'node:child_process'
import type { FaultKind, Feature, HealthEvent, HealthSignal, Incident, ServiceName } from './recovery-types.ts'

export type Channel = Exclude<ServiceName,'model'|'sandbox'>
const supported = new Set(['qq','wechat','bilibili','zhihu','douyin','xiaoheihe','tieba'])
export function recoveryChannel(value: string): Channel | undefined {
  if (value==='qq-napcat'||value==='qq-snowluma') return 'qq'
  return supported.has(value) ? value as Channel : undefined
}

export function faultOf(reason:string):FaultKind {
  if (/429|限流|受限|风控|验证码|暂停|封禁|risk|challenge|验证|频繁|冻结|请求过多|频率限制|rate limit/iu.test(reason)) return 'limited'
  if (/401|403|凭据|过期|登录|扫码|异地|被踢|鉴权|未授权|失效|unauthorized|forbidden|login required|not logged/iu.test(reason)) return 'auth'
  if (/refused|没起来|通道未启动|进程退出|服务停止/iu.test(reason)) return 'service'
  if (/timeout|超时|网络|fetch failed|EAI_AGAIN|ENOTFOUND|RESET/iu.test(reason)) return 'network'
  return 'offline'
}
export function failureLabel(reason:string) {
  return {auth:'需要重新登录',limited:'平台要求验证或暂时限制访问',network:'网络暂时不可用',
    service:'通道服务不可用',offline:'接收连接中断',unknown:'状态无法核验',model:'模型不可用',sandbox:'程序运行失败'}[faultOf(reason)]
}

// Only a deliberately enrolled, failed, user-level channel unit may be started.
// No root helper, shell, arbitrary command, automatic install or restart of the shared DSH process.
type UnitOp = (action:'is-failed'|'start',unit:string)=>Promise<string>
const systemd:UnitOp=(action,unit)=>new Promise(resolve=>{
  execFile('/usr/bin/systemctl',['--user',action,unit],{timeout:5000,maxBuffer:4096,windowsHide:true},
    (err,out)=>resolve(err?'error':out.trim()||'ok'))
})
export function channelStarter(allow:string|undefined, run:UnitOp=systemd) {
  const units=new Set((allow??'').split(',').map(s=>s.trim()))
  return async (id:Channel) => {
    if (!supported.has(id)||id==='qq'||!units.has(id)||(run===systemd&&process.platform!=='linux')) return false
    const unit='dsh-channel-'+id+'.service'
    if(await run('is-failed',unit)!=='failed')return false
    return await run('start',unit)==='ok'
  }
}
type RecoveryStore={
  record(event:HealthEvent):void
  signal(event:HealthSignal):void
  current(name:ServiceName,feature:Feature):Incident|undefined
}
type Result='restored'|'retry'|'manual'
type Options={
  ledger:RecoveryStore
  now:()=>number
  reconnect:(name:Channel,signal:AbortSignal)=>Promise<boolean>
  start?:(name:Channel)=>Promise<boolean>
  log?:(message:string)=>void
}
const delays=[60_000,120_000,300_000]
export function createRecoveryControl({ledger,now,reconnect,start,log}:Options){
  const active=new Map<Channel,AbortController>()
  const ignored=new Map<Channel,number>()
  let closed=false
  const emit=(event:HealthEvent)=>{
    if(closed)return
    ledger.record(event)
    log?.([event.service,event.feature,event.kind,event.action,event.phase].join(' · '))
  }
  function sample(name:string, feature:Feature, state:HealthSignal['state'], kind:FaultKind='unknown'){
    const service=recoveryChannel(name)
    if(!service||closed)return
    const at=now()
    ledger.signal({service,feature,state,at})
    const last=ledger.current(service,feature)
    if(state==='ok'){
      if(last&&last.phase!=='recovered')emit({service,feature,kind:last.kind,action:'observe',phase:'recovered',at})
    }else if(state==='failed'&&(!last||last.phase==='recovered'||last.kind!==kind)){
      emit({service,feature,kind,action:'observe',phase:'observed',at})
    }
  }
  function observed(name:string,online:boolean,reason:string,ever:boolean){
    const service=recoveryChannel(name)
    if(!service||closed||ignored.has(service))return
    if(online)active.get(service)?.abort()
    sample(service,'login',online?'ok':ever?'failed':'unknown',faultOf(reason))
  }
  async function recover(name:string,reason:string):Promise<Result>{
    const service=recoveryChannel(name)
    if(!service||closed||ignored.has(service))return 'manual'
    if(active.has(service))return 'retry'
    const at=now()
    const last=ledger.current(service,'login')
    const kind=faultOf(reason)
    const base={service,feature:'login' as const,kind}
    if(kind==='limited'||kind==='auth'){
      if(last?.phase!=='waiting'||last.kind!==kind)emit({...base,action:'manual',phase:'waiting',at})
      return 'manual'
    }
    if(last?.phase==='paused')return 'manual'
    if(last?.nextAt&&at<last.nextAt)return 'retry'
    const tries=last&&last.phase!=='recovered'?last.attempts:0
    if(tries>=delays.length){
      emit({...base,action:'manual',phase:'paused',at})
      return 'manual'
    }
    if(!tries&&(!last||last.phase==='recovered'||at-last.firstAt<30_000)){
      if(last?.phase!=='waiting')emit({...base,action:'retry',phase:'waiting',at,nextAt:at+30_000})
      return 'retry'
    }
    const controller=new AbortController()
    active.set(service,controller)
    const valid=()=>!closed&&!controller.signal.aborted&&active.get(service)===controller
    const nextAt=at+delays[tries]!
    try{
      let started=false
      if(tries>=1&&start){
        try{started=await start(service)}catch{/* fall back to the local client */}
      }
      if(!valid())return 'retry'
      const action=started?'restart':'reconnect'
      emit({...base,action,phase:'retrying',at,nextAt})
      let restored=false
      try{restored=await reconnect(service,controller.signal)}catch{/* Verify on the next tick. */}
      if(!valid())return 'retry'
      if(restored){
        ledger.signal({service,feature:'login',state:'ok',at:now()})
        emit({...base,action,phase:'recovered',at:now()})
        return 'restored'
      }
      if(tries+1>=delays.length){
        emit({...base,action,phase:'paused',at:now()})
        return 'manual'
      }
      emit({...base,action,phase:'waiting',at:now(),nextAt})
      return 'retry'
    }finally{
      if(active.get(service)===controller)active.delete(service)
    }
  }
  function forget(name:string){
    const service=recoveryChannel(name)
    if(!service)return
    active.get(service)?.abort()
    ignored.set(service,now()+60_000)
    ledger.signal({service,feature:'login',state:'unknown',at:now()})
  }
  return {observed,recover,sample,forget,
    suppressed(name:string,online:boolean){
      const service=recoveryChannel(name)
      if(!service||!ignored.has(service))return false
      if(online&&now()<ignored.get(service)!)return true
      ignored.delete(service)
      return false
    },
    pause(){for(const job of active.values())job.abort()},
    close(){closed=true;for(const job of active.values())job.abort();active.clear()}}
}
