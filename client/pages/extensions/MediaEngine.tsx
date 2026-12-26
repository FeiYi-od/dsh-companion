import {GuideDetail} from '../../components/PageGuide.tsx'
import {useEffect,useId,useRef,useState} from 'react'
import {Button,Slider} from '../../design-system/components/index.ts'
import {call,type AnyTransport} from '../../api/transport.ts'
import type {ExtensionReply} from '../../../src/contracts/extensions.ts'
import {emptyMediaProfile,qwenEditor,type ChatVoiceMode,type ChatVoiceSettings,type MediaProfile,type MediaRoute,type MediaTarget,type StudioId} from '../../../src/contracts/media.ts'
import type {LabCapabilities,LabCommand} from '../../../src/contracts/voice-lab.ts'
import {encode} from './media-encode.ts'
import {localSpeakers} from './voice-speakers.ts'
import {GpuSetup} from './GpuSetup.tsx'

const names={local:'本机或局域网',api:'外部 API'}
const order=['local','api'] as const
const platforms={qq:'QQ',wechat:'微信'}
const listens=(mode:ChatVoiceMode)=>mode==='listen'||mode==='reply'
const speaks=(mode:ChatVoiceMode)=>mode==='speak'||mode==='reply'
const modeFor=(listen:boolean,speak:boolean):ChatVoiceMode=>listen?(speak?'reply':'listen'):(speak?'speak':'off')
const chatDefaults:ChatVoiceSettings={qq:'off',wechat:'off'}
type VoicePreset=NonNullable<MediaProfile['voices']>[number]
const voiceLimit=12
const synthesis=({model,voice,speed=1}:MediaTarget|VoicePreset)=>({model:model.trim(),voice:voice.trim(),speed})
const matches=(target:MediaTarget,v:VoicePreset)=>target.model===v.model&&target.voice===v.voice&&(target.speed??1)===v.speed
const noSecrets=()=>({local:'',api:''})
const defaultComfy={comfy:true,baseUrl:'http://127.0.0.1:8188',model:'moss-int8'}
const token=()=>[...crypto.getRandomValues(new Uint8Array(16))].map(n=>n.toString(16).padStart(2,'0')).join('')

function initialSettings(id:StudioId,profile:MediaProfile){
  if(id!=='selfie'||profile.version!=='0'||order.some(name=>{
    const t=profile[name]
    return t.enabled||t.baseUrl||t.model||t.hasKey||t.voice||t.asr||t.comfy!==undefined
  }))return profile
  return {...profile,local:{...profile.local,...defaultComfy}}
}

function output(value:string){
  const [header,data]=value.split(',')
  if(!header||!data||!/^data:(?:image\/(?:png|jpeg|webp)|audio\/(?:mpeg|wav));base64$/u.test(header))throw new Error('模型返回格式不支持。')
  const raw=atob(data)
  const result=new Uint8Array(raw.length)
  for(let i=0;i<raw.length;i++)result[i]=raw.charCodeAt(i)
  return new Blob([result],{type:header.slice(5,-7)})
}

export function useMediaEngine(transport:AnyTransport,revision:number,id:StudioId){
  const [profile,setProfile]=useState<MediaProfile>(emptyMediaProfile)
  const [saved,setSaved]=useState(profile)
  const [modelEdited,setModelEdited]=useState(false)
  const initialLocal=useRef<MediaTarget|undefined>(undefined)
  const [aliases,setAliases]=useState({local:'',api:''})
  const [keys,setKeys]=useState(noSecrets)
  const [clear,setClear]=useState({local:false,api:false})
  const [draft,setDraft]=useState<'settings'|'speed'|undefined>(undefined)
  const dirty=draft!==undefined
  const [speedMessage,setSpeedMessage]=useState('')
  const [saving,setSaving]=useState(true)
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const [route,setRoute]=useState('')
  const [external,setExternal]=useState(false)
  const [map,setMap]=useState(false)
  const [open,setOpen]=useState(false)
  const pending=useRef('')
  const runId=useRef(0)
  const changes=useRef(0)
  const lock=busy||saving
  const chatHelp=useId()
  const chat={...chatDefaults,...profile.chat}
  const voices=profile.voices??[]
  // 聊天没有逐次授权步骤，外部 API 的配置与本次试听授权都不能用于开启私聊语音。
  const {local}=profile
  const fishVoice=id==='voice'&&saved.local.enabled&&saved.local.model==='cosyvoice3'&&saved.local.voice==='dafeiyu-03'
  const suggested=id==='selfie'&&local.comfy&&!saved.local.model&&!modelEdited
  const canListen=id==='voice'&&local.enabled&&!!local.asr.trim()
  const canTalk=id==='voice'&&local.enabled&&!!local.model.trim()&&!!local.voice.trim()
  const chatInvalid=id==='voice'&&Object.values(chat).some(mode=>
    (speaks(mode)&&!canTalk)||(listens(mode)&&!canListen))

  async function api(action:string,body:object={}){
    let r:ExtensionReply
    try{r=await call<ExtensionReply>(transport,'extensions',{action:'media-'+action,id,revision,...body})}
    catch{throw new Error('与插件的连接中断，操作结果待核对，请勿重复提交。')}
    if(!r.ok)throw new Error(r.reason)
    if(!r.media)throw new Error('请刷新面板，检查插件是否已更新。')
    if(action==='view')setMap(r.state.map==='on')
    return r.media
  }
  async function config(next?:MediaProfile,localOnly=false,notice='模型设置已保存。',report=setMessage){
    if(next&&chatInvalid)return
    changes.current++
    const n=++runId.current
    setSaving(true)
    setExternal(false)
    setMessage('')
    setSpeedMessage('')
    // media-save 要求提交两条路线。快捷配置只发送上次读取的外部路线，密钥草稿也留在页面。
    const keepApi=localOnly&&(profile.api!==saved.api||!!keys.api||clear.api)
    const fields=(name:MediaRoute,target:MediaTarget)=>{
      const savedApi=localOnly&&name==='api'
      // 只配置 API 时，初次展示的本机地址、模型和接口类型不落盘。
      const untouched=name==='local'&&target===initialLocal.current&&!keys.local
      const {enabled,baseUrl,model,hasKey,voice,asr,speed,comfy}=savedApi||untouched?saved[name]:target
      // MediaTarget 的两个字符串字段在图像接口中也必填，只传空值。
      return {enabled,baseUrl,model,hasKey,
        ...(id==='voice'?{voice,asr,speed:speed??1}:{voice:'',asr:'',...(name==='local'?{comfy:!!comfy}:{})}),
        ...(savedApi||draft==='speed'?{}:clear[name]?{key:''}:keys[name]?{key:keys[name]}:{}),
      }
    }
    try{
      const r=next?await api('save',{
        version:next.version,local:fields('local',next.local),api:fields('api',next.api),
        ...(id==='voice'?{chat:next.chat??chat,voices:next.voices??[]}:{}),
      }):await api('view')
      if(n!==runId.current||r.status!=='profile')return
      setSaved(r.profile);setAliases({local:'',api:''})
      const fresh=initialSettings(id,r.profile)
      initialLocal.current=fresh===r.profile?undefined:fresh.local
      setModelEdited(false)
      setProfile(keepApi?{...fresh,api:profile.api}:fresh)
      setDraft(keepApi?'settings':undefined)
      setKeys({local:'',api:keepApi?keys.api:''})
      setClear({local:false,api:keepApi&&clear.api})
      if(next){
        setOpen(keepApi)
        report(keepApi?'本地模型已保存，外部 API 的更改仍未保存。':notice)
      }
    }catch(e){if(n===runId.current)report((e as Error).message)}
    finally{if(n===runId.current)setSaving(false)}
  }
  function cancel(){
    const value=pending.current
    if(!value)return
    pending.current=''
    setBusy(false)
    void api('cancel',{token:value}).catch(()=>{})
  }
  useEffect(()=>{
    void config()
    return ()=>{runId.current++;cancel()}
  },[transport,revision,id])

  async function run(prepare:()=>Promise<object>,allowExternal=external){
    if(lock||pending.current||dirty)throw new Error('请先完成模型设置或等待上一次任务结束。')
    const value=token()
    pending.current=value
    setBusy(true);setExternal(false);setRoute('')
    const valid=()=>pending.current===value
    try{
      const payload=await prepare()
      if(!valid())throw new Error('任务已取消。')
      let r=await api('start',{token:value,version:profile.version,external:allowExternal,...payload})
      if(!valid()){
        if(r.status==='running')void api('cancel',{token:value}).catch(()=>{})
        throw new Error('任务已取消。')
      }
      const deadline=Date.now()+195000
      while(r.status==='running'){
        setRoute(names[r.route])
        await new Promise<void>(resolve=>window.setTimeout(resolve,850))
        if(!valid())throw new Error('任务已取消。')
        if(Date.now()>deadline){cancel();throw new Error('等待超时，请先核对模型端记录。')}
        r=await api('poll',{token:value})
        if(!valid())throw new Error('任务已取消。')
      }
      if(r.status!=='done')throw new Error('任务已取消。')
      setRoute(names[r.route])
      return r.value
    }finally{if(valid()){pending.current='';setBusy(false)}}
  }
  const edit=()=>{changes.current++;setDraft('settings');setExternal(false);setMessage('');setSpeedMessage('')}
  const update=(name:MediaRoute,changes:Partial<MediaTarget>)=>{
    if(id==='selfie'&&name==='local'){
      if(changes.model!==undefined)setModelEdited(true)
      if(changes.comfy===false&&suggested)changes={...changes,model:''}
      if(changes.comfy===true&&!saved.local.model&&!modelEdited&&!local.model)changes={...changes,model:defaultComfy.model}
    }
    edit()
    setProfile(prev=>({...prev,[name]:{...prev[name],...changes}}))
  }
  // 首页和高级设置共用语速值。只有单独调速时才允许从首页提交已保存配置的副本。
  const speedRoute=id==='voice'?order.find(name=>saved[name].enabled&&saved[name].model&&saved[name].voice):undefined
  const speedControl=speedRoute?{
    route:speedRoute,target:saved[speedRoute],value:profile[speedRoute].speed??1,
    changed:draft==='speed',blocked:draft==='settings'||chatInvalid,message:speedMessage,
    change(speed:number){
      if(lock||draft==='settings'||chatInvalid)return
      update(speedRoute,{speed})
      setDraft(speed===(saved[speedRoute].speed??1)?undefined:'speed')
    },
    save(){
      if(lock||draft!=='speed'||chatInvalid)return
      const speed=profile[speedRoute].speed??1
      const scope=speedRoute==='local'?'试听和主人私聊':'外部 API 试听'
      void config({...saved,[speedRoute]:{...saved[speedRoute],speed}},false,
        '语速已保存为 '+speed+'×，用于'+scope+'。',setSpeedMessage)
    },
  }:undefined
  // 每次编辑都使先前的检测和下载失去自动写入资格，即使又改回了原值。
  const snapshot=changes.current
  const chooseModel=(model:string,save:boolean)=>{
    if(snapshot!==changes.current||lock||pending.current||(!save&&!suggested))return false
    const next={...profile,local:{...local,model,enabled:save||local.enabled,comfy:true}}
    edit()
    setProfile(next)
    if(save)void config(next,true)
    return true
  }
  const setVoices=(next:VoicePreset[])=>{
    edit()
    setProfile(prev=>({...prev,voices:next}))
  }
  const voiceLibrary=(route:MediaRoute)=>{
    const name=aliases[route].trim()
    const group=voices.filter(v=>v.route===route)
    const current=synthesis(profile[route])
    const issue=voices.length>=voiceLimit?'已存满 '+voiceLimit+' 套，请先删除一套。'
      :!current.model||!current.voice?'请先填写合成模型和合成音色。'
      :group.some(v=>v.name===name)?'此路线已使用这个别名，请换一个。':''
    function add(){
      if(issue||!name)return
      setVoices([...voices,{name,route,...current}])
      setAliases({...aliases,[route]:''})
    }
    return <div className="dshc-engine-library">
      <div><strong>常用声线</strong><small>两组共 {voices.length} / {voiceLimit}</small></div>
      <div className="dshc-engine-add">
        <label>声线别名<input type="text" autoComplete="off" maxLength={32} placeholder="最多 32 字"
          value={aliases[route]} onChange={e=>setAliases({...aliases,[route]:e.currentTarget.value})}/></label>
        <Button size="sm" disabled={!name||!!issue} onClick={add}>加入常用</Button>
      </div>
      {issue?<small role="status">{issue}</small>:null}
      {group.map(v=><div className="dshc-engine-preset" key={v.name}>
        <div><strong>{v.name}</strong><small>{v.model} · {v.voice} · {v.speed}×</small></div>
        <div>
          <Button size="sm" disabled={matches(profile[route],v)} aria-label={'套用声线 '+v.name}
            onClick={()=>update(route,synthesis(v))}>{matches(profile[route],v)?'已套用':'套用'}</Button>
          <Button size="sm" variant="ghost" aria-label={'删除声线 '+v.name}
            onClick={()=>setVoices(voices.filter(item=>item!==v))}>删除</Button>
        </div>
      </div>)}
    </div>
  }
  // 快捷套用只操作已保存的配置，避免一并提交编辑中的密钥或聊天设置。
  const quickVoices=id==='voice'&&!open&&!dirty?order.flatMap(route=>{
    const target=profile[route]
    const group=voices.filter(v=>v.route===route)
    if(!target.enabled||!group.length)return []
    return [{route,label:names[route],items:group.map(v=>({
      ...v,active:matches(target,v),
      apply:()=>void config({...profile,[route]:{...target,...synthesis(v)}}),
    }))}]
  }):[]
  const chatControl=(platform:keyof ChatVoiceSettings)=>{
    const name=platforms[platform]
    const listen=listens(chat[platform]),speak=speaks(chat[platform])
    function change(mode:ChatVoiceMode){
      if(lock)return
      if(!open){
        if(!dirty&&!chatInvalid)void config({...saved,chat:{...chat,[platform]:mode}},false,'私聊设置已保存。')
        return
      }
      edit()
      setProfile(prev=>({...prev,chat:{...chatDefaults,...prev.chat,[platform]:mode}}))
    }
    const disabled=lock||(!open&&(dirty||chatInvalid))
    return <div className="dshc-voice-modes" role="group" aria-label={name+' 私聊语音'}>
      <strong>{name}</strong>
      <label>听懂语音<input type="checkbox" role="switch" aria-label={name+' 听懂语音'} aria-describedby={chatHelp}
        checked={listen} disabled={disabled||(!listen&&!canListen)} onChange={()=>change(modeFor(!listen,speak))}/></label>
      <label>自主发语音<input type="checkbox" role="switch" aria-label={name+' 自主发语音'} aria-describedby={chatHelp}
        checked={speak} disabled={disabled||(!speak&&!canTalk)} onChange={()=>change(modeFor(listen,!speak))}/></label>
    </div>
  }
  const channel=(name:MediaRoute)=>{
    const target=profile[name]
    const local=name==='local'
    const comfy=id==='selfie'&&local&&!!target.comfy
    const field=(label:string,key:'baseUrl'|'model'|'asr'|'voice',placeholder:string)=>
      <label>{label}<input type="text" value={target[key]} maxLength={key==='baseUrl'?500:160} autoComplete="off"
        placeholder={placeholder} onChange={e=>update(name,{[key]:e.currentTarget.value})}/></label>
    return <fieldset key={name} disabled={lock}>
      <legend><label><input type="checkbox" disabled={lock} checked={target.enabled} onChange={e=>update(name,{enabled:e.currentTarget.checked})}/>
        {names[name]}{local?' · 优先':' · 逐次授权'}</label></legend>
      {id==='selfie'&&local?<div className="dshc-engine-comfy">
        <label><input type="checkbox" checked={comfy} onChange={e=>update(name,{comfy:e.currentTarget.checked})}/>ComfyUI 原生接口</label>
        {comfy?<small>可在下方检测 MOSS。普通文生图模型请填完整 checkpoint 文件名（含扩展名）。多参考图编辑可用 Qwen 2.1 或切换到兼容接口。Qwen 需配套编码器与 VAE。参考图暂存于该服务，输出图保存在服务端。</small>:null}
        {comfy?<Button size="sm" disabled={target.model===qwenEditor}
          onClick={()=>update(name,{model:qwenEditor})}>填入 Qwen 2.1 编辑模型</Button>:null}
      </div>:null}
      {field('服务地址','baseUrl',comfy?'http://192.0.2.10:8188':local?'http://192.0.2.10:8000/v1':'https://api.example.com/v1')}
      {field(id==='voice'?'合成模型':'图像模型','model',id==='voice'?'只识别时可留空':comfy?'例如 model.safetensors':'服务提供的模型名称')}
      {id==='voice'?<>
        {field('合成音色','voice','服务提供的音色 ID')}
        <Slider label="模型语速" value={target.speed??1} min={.5} max={2} step={.01} unit="×"
          onChange={speed=>update(name,{speed})}/>
        {field('识别模型','asr','只合成时可留空')}
      </>:null}
      <label>访问密钥<input type="password" value={keys[name]} disabled={clear[name]} maxLength={4096}
        autoComplete="new-password" placeholder={target.hasKey?'已保存，留空保留':'服务无需密钥时留空'}
        onChange={e=>{edit();setKeys({...keys,[name]:e.currentTarget.value})}}/></label>
      {target.hasKey?<label><input type="checkbox" checked={clear[name]}
        onChange={e=>{edit();setClear({...clear,[name]:e.currentTarget.checked})}}/> 清除原密钥</label>:null}
      {comfy&&!saving?<GpuSetup request={api} revision={revision} version={profile.version}
        baseUrl={target.baseUrl.trim()} accessKey={clear.local?'':keys.local} clearing={clear.local}
        canSuggest={!!suggested} enabled={target.enabled} choose={chooseModel}/>:null}
      {id==='voice'?voiceLibrary(name):null}
    </fieldset>
  }
  const summary=order.filter(k=>profile[k].enabled).map(k=>{
    const {model,voice,speed=1,asr,comfy}=profile[k]
    const detail=id==='voice'?[model&&[model,voice,speed+'×'].join(' · '),asr].filter(Boolean).join(' / ')||'声线工坊'
      :comfy?'ComfyUI · '+model:model
    return names[k]+' · '+detail
  }).join(' → ')
  const settings=<section className="dshc-atlas-card dshc-engine">
    <div className="dshc-atlas-bar">
      {id==='voice'?<div className="dshc-voice-chat">
        <strong>私聊语音</strong>
        <small>{open?(dirty?'有未保存的更改':'调整后请保存模型设置'):dirty?
          (draft==='speed'?'请先保存或还原语速':'有未保存的更改，请打开配置模型。'):'切换后自动保存'}</small>
      </div>:<div>
        <strong>图像模型</strong><p>{dirty?'有未保存的更改':summary||'尚未配置模型'}</p>
      </div>}
      <Button size="sm" variant="ghost" disabled={lock} onClick={()=>setOpen(!open)}>{open?'收起设置':'配置模型'}</Button>
    </div>
    {id==='voice'?<div role="group" aria-label="聊天语音" className="dshc-engine-chat">
      <div className="dshc-engine-routes">{chatControl('qq')}{chatControl('wechat')}</div>
      <div id={chatHelp}>
        <small>仅限已验证的主人私聊。开启「自主发语音」后，即使主人发来文字，她也可以用语音回复，主动问候时也可以发语音。群聊和其他私聊不会触发。</small>
        {(!canTalk||!canListen)?<small role="status" data-invalid={chatInvalid}>
          {!local.enabled?'请先启用「本机或局域网」。':<>
            {!canListen?'听懂语音需要识别模型。':null}
            {!canTalk?'自主发语音需要合成模型和合成音色。':null}
          </>}
          {chatInvalid?'请在配置模型中补齐设置或关闭对应开关后再保存。':null}
        </small>:null}
        {open?<GuideDetail title="离线回退">聊天语音仅使用本机或局域网模型。模型离线时会提示或改用文字回复，发送回执不明时不重发。</GuideDetail>:null}
      </div>
    </div>:null}
    {open||id==='selfie'?<div className="dshc-engine-config" hidden={!open}>
      <small>兼容 OpenAI 的接口只填域名时自动补 /v1。请求从插件所在主机发出，在 NAS 上请使用独显主机的内网 IP。密钥保存在插件私有数据目录。</small>
      {id==='voice'?<GuideDetail title="常用声线">将合成模型、音色和语速加到本组常用声线。点击“保存模型设置”后生效，可在这里套用并保存。本地语速也用于私聊语音回复。</GuideDetail>:null}
      <div className="dshc-engine-routes">{order.map(channel)}</div>
      <div className="dshc-atlas-line">
        <Button size="sm" variant="primary" disabled={lock||!dirty||chatInvalid} onClick={()=>void config(profile)}>保存模型设置</Button>
        <Button size="sm" disabled={lock} onClick={()=>void config()}>{dirty?'放弃更改':'重新读取'}</Button>
      </div>
    </div>:null}
    {profile.api.enabled&&!dirty&&(!fishVoice||profile.api.asr)?<label className="dshc-engine-permission"><input type="checkbox" disabled={lock}
      checked={external} onChange={e=>setExternal(e.currentTarget.checked)}/>
      允许本次将{fishVoice?'录音':id==='voice'?'录音或文字':'提示词和参考图'}发往 {profile.api.baseUrl}，可能产生费用。优先使用可用的本地模型。</label>:null}
    {message?<p role="status">{message}</p>:null}
  </section>
  const available=(field:'model'|'asr')=>!dirty&&!saving&&order.some(name=>
    profile[name].enabled&&profile[name][field]&&(name==='local'||external))
  return {settings,busy,route:fishVoice&&route===names.local?'':route,cancel,ready:available('model')||available('asr'),canSpeak:available('model'),canRead:available('asr'),
    fishVoice,configured:!!summary,map,local:saved.local,version:profile.version,quickVoices,speedControl,saving,dirty,
    deviceStamp:revision+'-'+profile.version+'-'+changes.current,
    chooseDevice:(caps:LabCapabilities,picked?:number)=>{
      if(snapshot!==changes.current||lock||dirty||pending.current||!saved.local.enabled||!saved.local.hasKey)return
      const previous=saved.local
      const speaker=localSpeakers(caps,picked===undefined?previous.voice:String(picked),6).selected
      const local={...previous,
        ...(caps.vits&&(!previous.model||previous.model==='sherpa-vits')?{model:'sherpa-vits',voice:String(speaker)}:
          caps.clone&&!previous.model?{model:'qwen3-tts',voice:'personal'}:{}),
        ...(caps.asr&&!previous.asr?{asr:caps.paraformer?'paraformer':'faster-whisper'}:{})}
      if(!caps.vits&&!caps.asr&&!caps.clone)return
      void config({...saved,local},true)
    },
    applyLab:(caps:LabCapabilities,speaker:number)=>{
      if(dirty||lock)return
      const local={...saved.local,
        ...(caps.vits&&(!saved.local.model||saved.local.model==='sherpa-vits')?{model:'sherpa-vits',voice:String(speaker)}:
          caps.clone&&!saved.local.model?{model:'qwen3-tts',voice:'personal'}:{}),
        ...(caps.asr&&!saved.local.asr?{asr:caps.paraformer?'paraformer':'faster-whisper'}:{})}
      edit()
      setProfile(prev=>({...prev,local}))
      setOpen(true)
    },
    lab:(command:LabCommand,library?:string)=>api('lab',{version:profile.version,library,...command}),
    async convert(blob:Blob,voice:string,pitch:number,library:string){
      return output(await run(async()=>({kind:'convert',voice,pitch,library,audio:await encode(blob),consent:true})))
    },
    async webRequest(body:Record<string,unknown>){
      const response=await call<ExtensionReply>(transport,'extensions',{...body,action:'media-web',id:'selfie',revision})
      if(!response.ok)return {reason:response.reason}
      return response.media?.status==='web-art'?response.media:{reason:'请更新主插件并刷新。'}
    },
    async webDesktop(){
      const r=await api('desktop')
      if(r.status!=='helper'||!r.zip.startsWith('UEs'))throw Error()
      const link=document.createElement('a')
      link.href=URL.createObjectURL(new Blob([Uint8Array.from(atob(r.zip),c=>c.charCodeAt(0))],{type:'application/zip'}))
      link.download='电脑端网页生图.zip'
      link.click()
      window.setTimeout(()=>URL.revokeObjectURL(link.href),1500)
    },
    async inspiration(){
      const r=await api('inspiration')
      if(r.status!=='inspiration')throw new Error('无法读取当前场景。')
      return r.text
    },
    async image(prompt:string,refs:Blob[],size:string){
      return output(await run(async()=>({kind:'image',size,prompt,refs:await Promise.all(refs.map(encode))})))
    },
    async speak(text:string){return output(await run(async()=>({kind:'speak',text}),external&&!fishVoice))},
    async transcribe(blob:Blob){return run(async()=>({kind:'transcribe',mime:blob.type,audio:await encode(blob)}))},
  }
}
