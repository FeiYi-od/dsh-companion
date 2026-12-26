import {arrangeTitle,performScore,type Arrange} from './live-singing.ts'
import {randomUUID,createHash} from 'node:crypto'
import {join} from 'node:path'
import {readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs'
import {isIP} from 'node:net'
import {emptyMediaProfile,type MediaProfile,type MediaReply,type MediaRoute,type MediaTarget,type StudioId} from '../../contracts/media.ts'
import {requestMedia,type MediaJob} from './media-http.ts'
import type {RunCompute} from './compute-runtime.ts'
import {publicAddress} from './public-web.ts'
import {createVoiceLibrary,clipSeconds} from './voice-library.ts'
import {allowedVoice,convertVoice,inspectVoice,inspectDevice} from './voice-inference.ts'
import {gpuControl} from './gpu-assistant.ts'
import {bytes,referenceBytes} from './media-bytes.ts'
import {isQwenEditor} from '../../contracts/media.ts'
import type {ChatVoiceSettings,ChatVoiceMode} from '../../contracts/media.ts'

type Target=MediaTarget&{key:string}
type Profile=MediaProfile & {local:Target;api:Target}
type Album=Extract<MediaReply,{status:'album'}>
type Reply=MediaReply|{reason:string}
type Task={token:string;who:string;route:MediaRoute;abort:AbortController;timer?:NodeJS.Timeout;result?:Reply}
const routes=['local','api'] as const
const invalid=()=>{throw new Error('invalid media input')}
function field(value:unknown,max=160){
  if(typeof value!=='string'||value.length>max||/[\u0000-\u001f\u007f]/u.test(value))return invalid()
  return value.trim()
}
function base(value:unknown,mode:MediaRoute){
  const text=field(value,500)
  if(!text)return ''
  const u=new URL(text),host=u.hostname.replace(/^\[|\]$/gu,'')
  if(u.username||u.password||u.search||u.hash||!/^https?:$/u.test(u.protocol)||
    !/^[/a-zA-Z0-9_.~-]*$/u.test(u.pathname)||u.pathname.includes('//'))return invalid()
  const local=host==='localhost'||host==='::1'||isIP(host)===4&&/^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./u.test(host)
  if(mode==='local'?!local:(local||u.protocol!=='https:'||(isIP(host)?!publicAddress(host):!host.includes('.'))))return invalid()
  const path=u.pathname.replace(/\/+$/u,'')
  return u.origin+(path||'/v1')
}
function normalize(raw:unknown,id:StudioId,mode:MediaRoute,previous?:Target):Target{
  if(!raw||typeof raw!=='object')return invalid()
  const r=raw as Record<string,unknown>
  const baseUrl=base(r.baseUrl,mode),model=field(r.model),voice=field(r.voice),asr=field(r.asr)
  if(typeof r.enabled!=='boolean'||(r.enabled&&(!baseUrl||(id==='selfie'&&!model)||(id==='voice'&&model&&!voice))))return invalid()
  const key=r.key===undefined?(previous?.baseUrl===baseUrl?previous.key:''):field(r.key,4096)
  if(id==='voice'&&r.enabled&&!model&&!asr&&!(mode==='local'&&key))return invalid()
  if(key&&(!baseUrl||/[^\x21-\x7e]/u.test(key)))return invalid()
  if(previous?.key&&previous.baseUrl!==baseUrl&&r.key===undefined)return invalid()
  if(r.comfy!==undefined&&(typeof r.comfy!=='boolean'||r.comfy&&(mode!=='local'||id!=='selfie')))return invalid()
  const speed=id==='voice'&&r.speed!==undefined?rate(r.speed):1
  return {enabled:r.enabled,baseUrl,model,voice,asr,key,hasKey:!!key,...(speed===1?{}:{speed}),...(r.comfy?{comfy:true}:{})}
}
function rate(value:unknown){
  return typeof value==='number'&&Number.isFinite(value)&&value>=.5&&value<=2?value:invalid()
}
function presets(id:StudioId,raw:unknown):Pick<MediaProfile,'voices'>{
  if(id!=='voice'||raw===undefined)return {}
  if(!Array.isArray(raw)||raw.length>12)return invalid()
  const names=new Set<string>()
  const voices=raw.map(v=>{
    const name=field(v.name,32),model=field(v.model),voice=field(v.voice),speed=rate(v.speed)
    const route:MediaRoute=v.route
    const key=route+'|'+name
    if(!routes.includes(route)||!name||!model||!voice||names.has(key))return invalid()
    names.add(key)
    return {name,route,model,voice,speed}
  })
  return voices.length?{voices}:{}
}
function chatOptions(id:StudioId,raw:unknown,local:Target){
  if(id!=='voice')return {}
  if(raw!==undefined&&(!raw||typeof raw!=='object'||Array.isArray(raw)))return invalid()
  const parseMode=(key:keyof ChatVoiceSettings):ChatVoiceMode=>{
    const mode=(raw as Record<string,unknown>|undefined)?.[key]
    if(mode===undefined||mode==='off')return 'off'
    if(!local.enabled)return invalid()
    if(mode==='listen'&&local.asr)return mode
    if(local.model&&local.voice&&(mode==='speak'||(mode==='reply'&&local.asr)))return mode
    return invalid()
  }
  return {chat:{qq:parseMode('qq'),wechat:parseMode('wechat')}}
}
function visible(p:Profile):MediaProfile{
  const safe=({key:_,...rest}:Target)=>rest
  return {version:p.version,local:safe(p.local),api:safe(p.api),...(p.chat?{chat:p.chat}:{}),...(p.voices?{voices:p.voices}:{})}
}
type StudioJob=MediaJob|{kind:'convert';audio:Buffer;voice:string;pitch:number}
function parse(id:StudioId,q:Record<string,unknown>):StudioJob{
  if(id==='voice'&&q.kind==='convert'&&q.consent===true&&allowedVoice(q.voice)&&
    typeof q.pitch==='number'&&Number.isInteger(q.pitch)&&Math.abs(q.pitch)<=12){
    const audio=bytes(q.audio,2400044)
    clipSeconds(audio)
    return {kind:'convert',audio,voice:q.voice,pitch:q.pitch}
  }
  if(id==='selfie'&&q.kind==='image'){
    if(typeof q.prompt!=='string'||!q.prompt.trim()||q.prompt.length>3000||!Array.isArray(q.refs)||q.refs.length>3||
      typeof q.size!=='string'||!['1024x1024','1024x1536','1536x1024'].includes(q.size))return invalid()
    const refs=referenceBytes(q.refs)
    return {kind:'image',refs,prompt:q.prompt.trim(),size:q.size}
  }
  if(id==='voice'&&q.kind==='speak'&&typeof q.text==='string'&&q.text.trim()&&q.text.length<=1000)return {kind:'speak',text:q.text.trim()}
  if(id==='voice'&&q.kind==='transcribe'&&typeof q.mime==='string'&&['audio/mpeg','audio/wav','audio/webm','audio/mp4','audio/ogg'].includes(q.mime)){
    const audio=bytes(q.audio,8*1024*1024)
    const starts=(s:string,i=0)=>audio.toString('ascii',i,i+s.length)===s
    const match=q.mime==='audio/wav'?starts('RIFF')&&starts('WAVE',8):q.mime==='audio/ogg'?starts('OggS'):
      q.mime==='audio/mp4'?starts('ftyp',4):q.mime==='audio/webm'?audio.subarray(0,4).toString('hex')==='1a45dfa3':
      starts('ID3')||audio[0]===255&&(audio[1]!&224)===224
    if(!match)return invalid()
    return {kind:'transcribe',mime:q.mime,audio}
  }
  return invalid()
}

/** 任务由主人显式触发。每个模块只有一个执行槽，结果仅在内存保留一分钟。 */
export function createMediaStudio(directory:string,identity:()=>string,invoke:typeof requestMedia=requestMedia,
  arranger?:()=>Arrange|undefined,chatRate?:()=>number|undefined,run?:RunCompute,
  usage?:import('./token-usage.ts').TokenUsageStore){
  const request=(target:Parameters<typeof requestMedia>[0],job:MediaJob,signal:AbortSignal,local=true)=>{
    const task=job.kind==='transcribe'?'asr':job.kind==='speak'?'tts':'image'
    const work=async()=>{
      let metrics:import('@deepseek-ai/dsh-llm').TokenUsage|undefined
      const result=await invoke(target,job,signal,value=>{metrics=value})
      if(result.ok){
        // Binary audio and Comfy responses usually have no token meter.
        // Count the request once; never derive a price from file duration.
        const model=job.kind==='transcribe'?target.asr:target.model
        try{usage?.record(local?'local-media':'media-api',model,metrics,task)}catch{/* Optional accounting. */}
      }
      return result
    }
    if(!run)return work()
    return run(task,work,{gpu:local,interactive:task!=='image',signal})
  }
  function models(){
    const result:{tts?:string,asr?:string,image?:string}={}
    for(const id of ['voice','selfie'] as const){
      try{
        const p=read(id)
        for(const target of [p.local,p.api]){
          if(!target.enabled)continue
          if(id==='voice'){
            if(target.model)result.tts??=target.model
            if(target.asr)result.asr??=target.asr
          }else if(target.model)result.image??=target.model
        }
      }catch{/* A missing profile must not obscure the other routes. */}
    }
    return result
  }
  const jobs=new Map<StudioId,Task>(),seen=new Map<string,number>()
  const library=createVoiceLibrary(directory,identity)
  let voiceEpoch=new AbortController()
  let testing=false
  const resetVoice=()=>{voiceEpoch.abort();voiceEpoch=new AbortController()}
  let photoEpoch=new AbortController(), rendering=false
  const resetPhoto=()=>{photoEpoch.abort();photoEpoch=new AbortController()}
  const path=(id:StudioId)=>join(directory,'media-'+id+'.json')
  function read(id:StudioId):Profile{
    let raw
    try{raw=JSON.parse(readFileSync(path(id),'utf8'))}
    catch(err){if((err as NodeJS.ErrnoException).code!=='ENOENT')throw err;raw=emptyMediaProfile()}
    const local=normalize(raw.local,id,'local')
    return {version:field(raw.version),local,api:normalize(raw.api,id,'api'),...chatOptions(id,raw.chat,local),...presets(id,raw.voices)}
  }
  function save(file:string,p:Profile|Album){
    const temp=file+'.'+randomUUID()+'.tmp'
    writeFileSync(temp,JSON.stringify(p),{mode:0o600,flag:'wx'})
    try{renameSync(temp,file)}catch(err){try{unlinkSync(temp)}catch{/* 不覆盖已有配置 */}throw err}
  }
  // 相册按角色、世界隔离。授权只对保存时的本机服务有效，换主机要重新开启。
  function album(p:Profile){
    const hash=(value:string)=>createHash('sha256').update(value).digest('hex')
    const scope=hash(identity())
    const file=join(directory,'selfie-'+scope+'.json')
    const service=hash(JSON.stringify([p.local.baseUrl,!!p.local.comfy]))
    let raw
    try{raw=JSON.parse(readFileSync(file,'utf8'))}
    catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
    const revision=raw===undefined?'empty':field(raw.version)
    const enabled=raw?.service===service&&p.local.enabled&&!!p.local.model&&
      (!p.local.comfy||isQwenEditor(p.local.model)===!!raw?.refs?.length)
    const result:Album={status:'album',version:hash(JSON.stringify([scope,revision,p.version])),
      refs:raw===undefined?[]:referenceBytes(raw.refs).map(b=>b.toString('base64')),
      qq:enabled&&raw.qq===true,wechat:enabled&&raw.wechat===true}
    return {file,service,result}
  }
  function albumAction(q:Record<string,unknown>,p:Profile):Reply{
    try{
      const {file,service,result}=album(p)
      if(q.action==='media-album')return result
      if(q.version!==result.version)return {reason:'角色、模型或参考图已变化，请重新读取再保存。'}
      if(typeof q.qq!=='boolean'||typeof q.wechat!=='boolean')return invalid()
      const refs=referenceBytes(q.refs).map(b=>b.toString('base64'))
      if(q.qq||q.wechat){
        if(!p.local.enabled||!p.local.model)return {reason:'请先启用并保存本机或局域网图像模型。'}
        if(p.local.comfy&&isQwenEditor(p.local.model)!==!!refs.length)
          return {reason:refs.length?'请选择支持参考图的本地模型。':'Qwen 2.1 编辑需要至少一张常用参考。'}
      }
      const record={status:'album' as const,version:randomUUID(),service,refs,qq:q.qq,wechat:q.wechat}
      save(file,record)
      resetPhoto()
      return album(p).result
    }catch{return {reason:'参考图读写失败，请检查 JPEG 格式、大小和数据目录。'}}
  }
  function photo(platform:'qq'|'wechat'){
    try{
      const p=read('selfie'),stored=album(p).result
      if(!stored[platform])return
      const scope=identity(),epoch=photoEpoch.signal
      const current=()=>!epoch.aborted&&identity()===scope
      return {epoch,scope,current,async render(prompt:string,size:string,cancel:AbortSignal){
        const task=jobs.get('selfie')
        if(!current()||cancel.aborted||rendering||task&&!task.result)return
        rendering=true
        try{
          const signal=AbortSignal.any([epoch,cancel,AbortSignal.timeout(150000)])
          const value=await request(p.local,{kind:'image',prompt,size,refs:referenceBytes(stored.refs)},signal)
          if(current()&&!signal.aborted&&value.ok)return value.value
        }finally{rendering=false}
      }}
    }catch{return}
  }
  function stop(id:StudioId){
    if(id==='voice')resetVoice()
    else resetPhoto()
    clearJob(id)
  }
  function clearJob(id:StudioId){
    const task=jobs.get(id)
    if(!task)return
    jobs.delete(id)
    clearTimeout(task.timer)
    task.abort.abort()
  }
  function finish(id:StudioId,task:Task,result:Reply){
    if(jobs.get(id)!==task||task.result)return
    clearTimeout(task.timer)
    task.result=result
    task.timer=setTimeout(()=>{if(jobs.get(id)===task)clearJob(id)},60000)
    task.timer.unref()
  }
  async function execute(id:StudioId,t:Task,p:Profile,options:MediaRoute[],job:StudioJob){
    try{
      for(const route of options){
        if(t.abort.signal.aborted||t.who!==identity())break
        t.route=route
        const target=p[route]
        const r=job.kind==='convert'
          ?await (run?run('tts',()=>convertVoice(target,job,t.abort.signal),{gpu:true,signal:t.abort.signal}):convertVoice(target,job,t.abort.signal))
          :await request(target,job,t.abort.signal,route==='local')
        if(t.abort.signal.aborted||t.who!==identity())break
        if(r.ok)return finish(id,t,{status:'done',route,value:r.value})
        if(!r.fallback||route===options.at(-1))return finish(id,t,{reason:r.reason})
      }
      finish(id,t,{reason:'任务已取消或角色已切换。'})
    }catch{finish(id,t,{reason:'未能确认模型处理结果，请核对服务记录，未自动重试。'})}
  }
  function handle(id:StudioId,q:Record<string,unknown>):Reply{
    const token=q.token,who=identity()
    let task=jobs.get(id)
    if(task&&task.who!==who){stop(id);task=undefined}
    if(q.action==='media-poll'||q.action==='media-cancel'){
      if(!task||task.token!==token)return {reason:'任务不存在、已过期或角色已切换。'}
      if(q.action==='media-cancel'){clearJob(id);return {status:'cancelled',route:task.route}}
      if(task.result){clearJob(id);return task.result}
      return {status:'running',route:task.route}
    }
    let p:Profile
    try{p=read(id)}catch{return {reason:'模型配置读取失败，请检查插件数据目录中的配置文件。'}}
    if(q.action==='media-view')return {status:'profile',profile:visible(p)}
    if(id==='selfie'&&(q.action==='media-album'||q.action==='media-album-save'))return albumAction(q,p)
    if(q.version!==p.version)return {reason:'模型配置已更新，请重新读取后再操作。'}
    if(task&&!task.result)return {reason:'本模块已有模型任务进行中。'}
    if(q.action==='media-save'){
      try{
        const local=normalize(q.local,id,'local',p.local)
        const next={version:randomUUID(),local,api:normalize(q.api,id,'api',p.api),...chatOptions(id,q.chat===undefined?p.chat:q.chat,local),
          ...presets(id,q.voices===undefined?p.voices:q.voices)}
        save(path(id),next)
        if(id==='voice'){
          resetVoice()
          // A changed service/key or a different voice must require fresh consent.
          if(p.local.key===next.local.key){
            try{library.keepSample(p,next)}catch{/* fail closed: the old consent stays bound to the old version */}
          }
        }else resetPhoto()
        return {status:'profile',profile:visible(next)}
      }catch{return {reason:'保存失败。请检查地址、模型名和音色。更改地址时请重填或清除原密钥。'}}
    }
    if(q.action!=='media-start'||typeof token!=='string'||!/^[a-f0-9]{32}$/u.test(token))return {reason:'无效的任务请求。'}
    for(const [key,until] of seen)if(until<=Date.now())seen.delete(key)
    if(seen.has(token)||seen.size>=256)return {reason:'任务已提交或请求过于频繁，请勿重复提交。'}
    let job:StudioJob
    try{job=parse(id,q)}catch{return {reason:'内容格式或大小不符合要求，请检查输入。'}}
    if(id==='selfie'&&rendering)return {reason:'正在生成私聊照片，请稍后再试。'}
    if(job.kind==='convert'){
      try{if(q.library!==library.view(p).version)return {reason:'角色或曲库已变化，请重新读取。'}}
      catch{return {reason:'无法读取曲库。'}}
    }
    if(job.kind==='speak'){
      try{
        const reference=library.reference(p)
        if(reference)job={...job,reference}
      }catch{return {reason:'无法读取角色声线，请重新配置。'}}
    }
    const localOnly=job.kind==='convert'||(job.kind==='speak'&&!!job.reference)
    const choices=routes.filter(name=>p[name].enabled&&(name==='local'||(!localOnly&&q.external===true))&&
      (job.kind==='transcribe'?p[name].asr:job.kind==='convert'?p[name].key:p[name].model))
    if(!choices[0])return {reason:'没有可用路线，请保存对应模型或允许本次使用外部 API。'}
    clearJob(id)
    seen.set(token,Date.now()+5*60_000)
    const t:Task={token,who,route:choices[0],abort:new AbortController()}
    jobs.set(id,t)
    t.timer=setTimeout(()=>{
      finish(id,t,{reason:'模型处理超时，结果待核对，未重复提交。'})
      t.abort.abort()
    },job.kind==='image'||job.kind==='convert'?180000:90000)
    t.timer.unref()
    void execute(id,t,p,choices,job)
    return {status:'running',route:t.route}
  }
  /** 只暴露本地模型调用，聊天不能借用面板的一次性外发许可。 */
  function chat(platform:keyof ChatVoiceSettings){
    try{
      const p=read('voice'),mode=p.chat?.[platform]
      if(!mode||mode==='off')return
      const who=identity(),signal=voiceEpoch.signal
      const current=()=>!signal.aborted&&identity()===who
      return {mode,current,signal,version:p.version,
        invoke:(job:MediaJob,cancel:AbortSignal)=>{
          if(!current()||cancel.aborted)return
          const stop=AbortSignal.any([signal,cancel])
          if(job.kind==='transcribe'&&mode!=='speak')return request(p.local,job,stop)
          if(job.kind==='speak'&&(mode==='reply'||mode==='speak')){
            const reference=library.reference(p)
            const factor=chatRate?.()
            const target=factor!==undefined&&factor>=.9&&factor<=1.1
              ? {...p.local,speed:Math.max(.5,Math.min(2,Math.round((p.local.speed??1)*factor*100)/100))}
              : p.local
            return request(target,reference?{...job,reference}:{kind:'speak',text:job.text},stop)
          }
        }}
    }catch{return}
  }
  async function gpu(q:Record<string,unknown>):Promise<Reply>{
    if(q.action==='media-helper'||q.action==='media-desktop'){
      try{
        const file=q.action==='media-helper'?'dsh-models.zip':'web-art-desktop.zip'
        const url=new URL((import.meta.url.endsWith('.ts')?'../../../scripts/':'../scripts/')+file,import.meta.url)
        return {status:'helper',zip:readFileSync(url).toString('base64')}
      }catch{return {reason:'安装助手不在当前插件包中，请更新主插件。'}}
    }
    try{
      const p=read('selfie'),epoch=photoEpoch.signal
      if(q.version!==p.version)return {reason:'模型配置已更新，请刷新后重新检测。'}
      const baseUrl=base(q.baseUrl,'local')
      if(!baseUrl)return {reason:'请先填写本机或局域网的 ComfyUI 地址。'}
      const key=q.key===undefined?(baseUrl===p.local.baseUrl?p.local.key:''):field(q.key,4096)
      const target={baseUrl,key,model:p.local.baseUrl===baseUrl?p.local.model:''}
      return await gpuControl(target,String(q.action),q.modelId,AbortSignal.any([epoch,AbortSignal.timeout(18000)]))
    }catch{
      return {reason:q.action==='media-gpu'?'检测失败，请检查 ComfyUI 是否启动、地址及权限。NAS 上应填算力机内网地址。':
        '未能确认下载操作，请检查助手密钥并刷新状态，不要重复提交。'}
    }
  }
  function archive(channel:'qq'|'wechat',title:string){
    try{return library.lookup(channel,title,read('voice'),voiceEpoch.signal)}catch{return}
  }
  let singing=false
  function song(channel:'qq'|'wechat'|undefined,title:string){
    try{
      const p=read('voice')
      const match=library.score(channel,title,p,voiceEpoch.signal)
      if(!match)return
      const compose=match==='missing'?arranger?.():undefined
      if(match==='missing'&&!compose)return 'missing' as const
      const scope=identity(),epoch=voiceEpoch.signal
      const revision=match==='missing'?library.view(p).version:''
      const source=match==='missing'?{
        id:revision,scope,epoch,score:undefined,
        current:()=>scope===identity()&&library.view(p).version===revision&&library.score(channel,title,p,epoch)==='missing',
      }:match
      const current=()=>!source.epoch.aborted&&source.current()&&read('voice').version===p.version
      return {...source,current,async render(signal:AbortSignal){
        if(singing||signal.aborted||!current())return
        singing=true
        try{
          const reference=library.reference(p)
          const stop=AbortSignal.any([source.epoch,signal,AbortSignal.timeout(150000)])
          const score=source.score??(compose&&await arrangeTitle(title,compose))
          if(!score||stop.aborted||!current())return
          const output=await performScore(score,async text=>{
            if(stop.aborted||!current())return
            const r=await request(p.local,{kind:'speak',text,...(reference?{reference}:{})},stop)
            if(!r.ok||!/^data:audio\/(?:wav|mpeg);base64,/u.test(r.value))return
            return Buffer.from(r.value.slice(r.value.indexOf(',')+1),'base64')
          },stop)
          if(!stop.aborted&&current()&&output)return output
        }finally{singing=false}
      }}
    }catch{return}
  }
  async function lab(q:Record<string,unknown>):Promise<Reply>{
    try{
      if(q.op==='helper'){
        const url=new URL((import.meta.url.endsWith('.ts')?'../../../scripts/':'../scripts/')+'voice-lab.zip',import.meta.url)
        return {status:'helper',zip:readFileSync(url).toString('base64')}
      }
      const p=read('voice')
      if(q.version!==p.version)return {reason:'请先刷新语音模型设置。'}
      if(q.op==='view'||q.op==='play-song')return library.manage(q,p)
      if(testing||jobs.get('voice')&&!jobs.get('voice')?.result)return {reason:'语音服务忙，请稍后再试。'}
      if(q.op==='sing-preview'){
        const libraryView=library.manage({op:'view'},p)
        if(!('status' in libraryView)||libraryView.status!=='library'||libraryView.version!==q.library)
          return {reason:'乐谱已更新，请刷新后重试。'}
        const piece=typeof q.title==='string'&&song(undefined,q.title)
        if(!piece||piece==='missing')return {reason:'请检查本地合成声线和乐谱。'}
        if(singing)return {reason:'正在演唱另一首歌，请稍后再试。'}
        const audio=await piece.render(piece.epoch)
        if(!audio)return {reason:piece.score?'现场演唱未完成，请检查声线、歌词与语音服务。':'未能完成试唱。可检查语音服务或提供更准确的简谱。'}
        return {status:'clip',audio:audio.toString('base64')}
      }
      if(q.op==='device'||q.op==='install'||q.op==='cancel'){
        if(!p.local.enabled||!p.local.key)return {reason:'请先保存本地声线工坊地址和密钥。'}
        const epoch=voiceEpoch.signal,scope=identity()
        testing=true
        try{
          const result=await inspectDevice(p.local,q.op,epoch,q.fishy===true)
          if(epoch.aborted||identity()!==scope||read('voice').version!==p.version)return {reason:'配置已变化，请重新检测。'}
          return result
        }catch{return {reason:'未确认工坊状态，请检查地址、密钥和版本。若已提交下载，请先重新检测。'}}
        finally{testing=false}
      }
      if(q.op==='inspect'||q.op==='sample-switch'&&q.enabled===true){
        if(!p.local.enabled||!p.local.key)return {reason:'请先启用本地声线服务，填写地址、密钥和模型并保存。'}
        const who=identity(),signal=voiceEpoch.signal
        testing=true
        try{
          const caps=await inspectVoice(p.local,signal)
          if(signal.aborted||who!==identity()||p.version!==read('voice').version)return {reason:'角色或配置已变化，请刷新。'}
          if(q.op==='inspect')return caps
          if(!caps.clone)return {reason:'当前本地服务未启用授权音色合成。'}
        }catch{return {reason:'声线服务未连接。请核对本地工坊的地址、密钥与运行情况。'}}
        finally{testing=false}
      }
      const result=library.manage(q,p)
      if('status' in result&&result.status==='library')stop('voice')
      return result
    }catch{return {reason:'操作未完成，请核对歌曲名、音频时长、音量和存储状态。'}}
  }
  return {handle,stop,chat,photo,gpu,archive,song,lab,models}
}
