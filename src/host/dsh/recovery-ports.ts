import type {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {changeMemoryStatus} from '../../core/memory/lifecycle.ts'
import type {createRecoveryControl,Channel} from './recovery-control.ts'
import {faultOf} from './recovery-control.ts'
import type {EndpointActionOutcome} from '../../channels/onebot11/transport/transport.ts'
import type {OutboundIntent} from '../../contracts/events.ts'

type Sample=ReturnType<typeof createRecoveryControl>['sample']
export function monitorSender(send:(intent:OutboundIntent)=>Promise<EndpointActionOutcome>,sample:Sample){
  return async(intent:OutboundIntent)=>{
    const channel=intent.platform
    sample(channel,'send','pending')
    try{
      const outcome=await send(intent)
      if(outcome.kind==='ok'){
        sample(channel,'send','ok')
        sample(channel,'receipt','ok')
      }else if(outcome.kind==='failed'){
        const kind=outcome.failure?.code==='auth-failed'?'auth':outcome.failure?.code==='unreachable'?'network':faultOf(outcome.failure?.message??'')
        sample(channel,'send','failed',kind)
        sample(channel,'receipt','failed',kind)
      }else{
        // Do not turn an ambiguous receipt into a failure that triggers replay.
        sample(channel,'send','unknown')
        sample(channel,'receipt','pending')
      }
      return outcome
    }catch(err){
      sample(channel,'send','failed','network')
      sample(channel,'receipt','unknown')
      throw err
    }
  }
}

export function monitorBrowse<I extends {signal?:AbortSignal},T extends readonly unknown[]>(
  site:Channel, browse:(i:I)=>Promise<T>,sample:Sample){
  return async (input:I)=>{
    try{
      const items=await browse(input)
      // A filter, disabled source, or exhausted feed can return no new content.
      if(!input.signal?.aborted&&items.length)sample(site,'browse','ok')
      return items
    }catch(err){
      if(!input.signal?.aborted)sample(site,'browse','failed',faultOf(err instanceof Error?err.message:''))
      throw err
    }
  }
}

export function changeAlertMemory(db:DatabaseSync,uid:string,to:'active'|'archived',at:number){
  const row=db.prepare("SELECT revision,status FROM memory WHERE mem_uid=? AND idem_key LIKE 'conn-alert:%' AND scope_owner_id='p-owner' AND deleted_at IS NULL").get(uid)
  if(!row||row.status!==(to==='active'?'candidate':'active'))return false
  return changeMemoryStatus(db,{memUid:uid,expectedRevision:Number(row.revision),to,
    actor:'connection-alert',reason:to==='active'?'掉线通知已送达':'通道恢复，结束提醒',now:at}).ok
}

type Client={resumePolling?:()=>boolean;status:()=>{loggedIn:boolean;channelOnline?:boolean}}
type Probe={resumePolling?:()=>boolean;receiving?:()=>boolean;status:()=>Promise<{kind:string}>}
export function channelReconnector(clients:()=>Partial<Record<Exclude<Channel,'qq'>,Client|undefined>>,probe:Probe|undefined){
  return async (id:Channel,signal:AbortSignal)=>{
    if(signal.aborted)return false
    const port=id==='qq'?probe:clients()[id]
    if(!port?.resumePolling)return false
    // Never cancel a queue drain, open a second receiver, or mark a kicked poll as a recovery.
    if(!port.resumePolling())return false
    for(const ms of [120,350,850,1500]){
      try{await delay(ms,undefined,{signal})}catch{return false}
      if(id==='qq'){
        if(probe?.receiving?.()&&(await probe.status()).kind==='connected')return !signal.aborted
      }else{
        const client=clients()[id]
        if(!client||client!==port)return false
        const status=client.status()
        if(status.loggedIn&&status.channelOnline!==false)return true
      }
    }
    return false
  }
}
