import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import type {createSelfMaintenance} from './self-maintenance.ts'
import type {Site,PublicLeisureOutcome} from './public-leisure.ts'
import type {createRecoveryLedger} from './recovery-ledger.ts'

// The public feed and full video player are different checks. Never close a
// movie incident on a successful feed fetch or resolve a different user's film.
export function createMediaRecovery(db:DatabaseSync, maintenance:ReturnType<typeof createSelfMaintenance>,
  ledger:ReturnType<typeof createRecoveryLedger>,now:()=>number){
  const lookup=db.prepare("SELECT incident_id, status, count, last_seen_at FROM companion_maintenance_incidents WHERE module=? AND code=? AND sample_message=? AND status IN ('open','diagnosed') LIMIT 1")
  function fail(module:string,code:string,message:string){
    const row=maintenance.recordAnomaly({module,code,message,severity:module==='video-pipeline'?'medium':'low'})
    if(row.status==='open')maintenance.diagnoseIncident(row.incidentId)
  }
  function verify(module:string,code:string,message:string){
    const found=lookup.get(module,code,message)
    if(found)maintenance.updateIncidentStatus(String(found.incident_id),'resolved')
  }
  function diagnoseOutstanding(){
    for(const item of maintenance.listIncidents({status:'open',limit:20})){
      if(item.module==='video-pipeline'||item.module==='platform-browse')maintenance.diagnoseIncident(item.incidentId)
    }
  }
  const cause=(site:Site,error:'network'|'challenge')=>site+' 公开栏目获取遇到 '+error
  function canRead(site:Site){
    try{
      for(const error of ['challenge','network'] as const){
        const row=lookup.get('platform-browse','PUBLIC_BROWSE_'+error.toUpperCase(),cause(site,error))
        if(!row)continue
        const wait=error==='challenge'?3600000:Math.min(1800000,60_000*2**Math.min(5,Number(row.count)-1))
        if(now()<Number(row.last_seen_at)+wait)return false
      }
    }catch{/* Failure to read the maintenance table must not block ordinary work. */}
    return true
  }
  function feed(site:Site,outcome:PublicLeisureOutcome){
    try{
      if(outcome==='empty')return
      if(outcome==='ok'){
        for(const error of ['challenge','network'] as const)verify('platform-browse','PUBLIC_BROWSE_'+error.toUpperCase(),cause(site,error))
        return
      }
      const code='PUBLIC_BROWSE_'+outcome.toUpperCase()
      const message=cause(site,outcome)
      fail('platform-browse',code,message)
      const current=lookup.get('platform-browse',code,message)
      const count=Number(current?.count??1)
      const at=now()
      const wait=outcome==='challenge'?3600000:Math.min(1800000,60_000*2**Math.min(5,count-1))
      ledger.record({service:site,feature:'browse',kind:outcome==='challenge'?'limited':'network',
        action:outcome==='challenge'?'manual':'retry',phase:outcome==='challenge'||count>=3?'paused':'waiting',at,nextAt:at+wait})
    }catch{/* Observation cannot replace the actual browsing result. */}
  }
  function video(input:{identity:string;sourceKey:string;page:number;modelKey:string},complete:boolean){
    const subject='视频全程覆盖 v'+createHash('sha256').update(JSON.stringify([
      input.identity,input.sourceKey,input.page,input.modelKey,
    ])).digest('hex').slice(0,32)
    try{
      if(!complete)fail('video-pipeline','VIDEO_INCOMPLETE',subject)
      else verify('video-pipeline','VIDEO_INCOMPLETE',subject)
    }catch{/* Playback succeeds independently of the journal. */}
  }
  return {diagnoseOutstanding,canRead,feed,video}
}
