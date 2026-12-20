import type {LabCapabilities,VoiceDeviceReport} from '../../contracts/voice-lab.ts'
import type {MediaTarget} from '../../contracts/media.ts'
import {readBody} from './media-http.ts'
import {clipSeconds} from './voice-library.ts'

type Local=MediaTarget&{key:string}
export const allowedVoice=(id:unknown):id is string=>typeof id==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N} _.-]{0,79}$/u.test(id)&&!id.includes('..')

// 只接受 media-studio 已验证的本地路线。禁止重定向，也不把服务错误正文发到浏览器。
async function audioService(local:Local,path:string,signal:AbortSignal,body?:string){
  if(!local.enabled||!local.baseUrl||!local.key)throw Error('Local service unavailable')
  const headers=new Headers({Authorization:'Bearer '+local.key})
  if(body)headers.set('Content-Type','application/json')
  const response=await fetch(local.baseUrl+'/audio/'+path,{
    headers,signal,redirect:'error',credentials:'omit',cache:'no-store',...(body?{method:'POST',body}:{}),
  })
  if(!response.ok||response.redirected||!response.body||signal.aborted){
    void response.body?.cancel().catch(()=>{})
    throw Error('Local service rejected request')
  }
  return readBody(response,path==='convert'?2400044:32*1024,signal)
}
export async function inspectVoice(local:Local,signal:AbortSignal):Promise<LabCapabilities>{
  const body=await audioService(local,'capabilities',AbortSignal.any([signal,AbortSignal.timeout(7500)]))
  const reply=JSON.parse(body.toString('utf8'))
  if(!Array.isArray(reply.voices)||['clone','convert','asr'].some(k=>typeof reply[k]!=='boolean'))throw Error('Bad capability response')
  const voices=Array.from(new Set<string>(reply.voices.filter((v:unknown)=>allowedVoice(v)&&!v.includes(local.key)))).slice(0,100)
  const count=reply.speakers
  const vits=reply.vits===true&&Number.isSafeInteger(count)&&count>=1&&count<=10000
  const fishy=vits&&(reply.fishy===1||reply.fishy===2)&&count===187+reply.fishy
  return {status:'capabilities',clone:reply.clone,convert:reply.convert&&voices.length>0,asr:reply.asr,voices,
    ...(fishy?{fishy:1 as const}:{}),
    ...(vits?{vits:true,speakers:fishy?188:Number(count)}:{}),...(reply.paraformer===true&&reply.asr?{paraformer:true}:{})}
}

export async function inspectDevice(local:Local,op:'device'|'install'|'cancel',epoch:AbortSignal,fishy=false):Promise<VoiceDeviceReport>{
  const signal=AbortSignal.any([epoch,AbortSignal.timeout(14000)])
  const route=op==='device'?'setup':op
  const data=await audioService(local,route,signal,op==='device'?undefined:JSON.stringify({id:'cpu-zh',...(op==='install'&&fishy?{fishy:true}:{})}))
  const r=JSON.parse(data.toString('utf8'))
  const number=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:0
  const label=(s:unknown)=>typeof s==='string'&&!s.includes(local.key)&&!/[\p{Cc}\p{Cf}\\/]/u.test(s)?s.slice(0,120):''
  if(typeof r.canInstall!=='boolean'||typeof r.ready!=='boolean')throw Error('Missing setup API')
  const caps=await inspectVoice(local,signal)
  const result:VoiceDeviceReport={status:'device',caps,cpu:label(r.cpu),cores:number(r.cores),
    ram:number(r.ram),free:number(r.free),gpu:label(r.gpu),vram:number(r.vram),vfree:number(r.vfree),
    disk:number(r.disk),canInstall:r.canInstall,ready:r.ready&&!!caps.vits&&!!caps.paraformer}
  const j=r.job
  if(j){
    if(j.id!=='cpu-zh'||!['downloading','done','failed','cancelled'].includes(j.state))throw Error('Unknown job')
    if(j.state==='done'&&!result.ready)throw Error('Service inactive')
    result.job={id:'cpu-zh',state:j.state,bytes:number(j.bytes),total:number(j.total),
      ...(j.state==='failed'?{reason:'请检查工坊网络、可用空间和文件校验，或按说明导入离线包。'}:{})}
  }
  return result
}
export async function convertVoice(local:Local,job:{voice:string;pitch:number;audio:Buffer},signal:AbortSignal){
  try{
    const caps=await inspectVoice(local,signal)
    if(!caps.convert||!caps.voices.includes(job.voice))throw Error('Unavailable voice')
    const output=await audioService(local,'convert',signal,JSON.stringify({
      audio:'data:audio/wav;base64,'+job.audio.toString('base64'),voice:job.voice,pitch:job.pitch,
    }))
    const length=clipSeconds(output)
    if(Math.abs(length-clipSeconds(job.audio))>.6)throw Error('Unexpected length')
    return {ok:true as const,value:'data:audio/wav;base64,'+output.toString('base64')}
  }catch{return {ok:false as const,fallback:false,reason:'本地歌声转换失败，请检查声线和服务状态。已保留原人声。'}}
}
