import {createHash} from 'node:crypto'
import type {InboundMedia} from '../../channels/onebot11/inbound.ts'
import type {EndpointActionOutcome} from '../../channels/onebot11/transport/transport.ts'
import type {PlatformInbound} from './deferred-delivery.ts'
import type {createMediaStudio} from './media-studio.ts'
import type {ReplyDraft} from './reply-reading.ts'
import {prepareVoiceInput} from './voice-format.ts'

type Channel='qq'|'wechat'
type Trace=(stage:'voice'|'transcribe'|'synthesis',detail:string,body?:string)=>void
type FetchClip=(source:PlatformInbound,item:InboundMedia,signal:AbortSignal)=>Promise<Buffer|undefined>
type Profile=NonNullable<ReturnType<ReturnType<typeof createMediaStudio>['chat']>>
type Plan={
  channel:Channel; accountId:string; conversation:string; requestId:string; version:string
  epoch:AbortSignal; scope:string; trace:Trace; verified?:()=>boolean; proactive?:boolean
}
export type VoicePacket={audio:Buffer;mime:string;signal:AbortSignal;plan:Plan}
export const voicePacket=Symbol('private chat voice')

function privateChannel(m:PlatformInbound):Channel|undefined{
  if(!m.botUin||!m.senderId||!m.eventId||m.conversation.includes('@chatroom')||m.conversation.includes(':group:'))return
  if(m.platform==='wechat'&&m.conversation==='wechat:dm:'+m.senderId)return 'wechat'
  if((m.platform==='qq-napcat'||m.platform==='qq-snowluma')&&m.conversation===m.endpointId+':private:'+m.senderId)return 'qq'
}
function clips(m:PlatformInbound):readonly InboundMedia[]{
  if(m.platform!=='qq-napcat'&&m.platform!=='qq-snowluma'&&m.platform!=='wechat')return []
  return (m.media??[]).filter(x=>x?.kind==='audio')
}
export function hasChatVoice(m:PlatformInbound){return !!privateChannel(m)&&clips(m).length>0}

type Heard={text:string;ok:boolean;epoch:AbortSignal;scope:string}
type Listening={sources:readonly PlatformInbound[];reply?:Plan;current:()=>boolean}
// Only the conversational draft sees speech. Owner proofs, invitations and
// durable incoming events retain the literal platform text.
export function heardDraft(heard:Listening,draft:ReplyDraft|undefined,trace:string|undefined):ReplyDraft{
  const byId=new Map(heard.sources.map(m=>[m.eventId,m]))
  return {
    trace,voice:heard.reply,continuation:draft?.continuation??false,carry:draft?.carry,quotes:draft?.quotes,
    get unanswered(){return draft?.unanswered?.map(m=>byId.get(m.eventId)??m)??heard.sources},
    get replaced(){return draft?.replaced},
    beginTyping:()=>draft?.beginTyping()??Promise.resolve(true),
    beginFallback:()=>draft?.beginFallback()??true,
    finish:()=>draft?.finish(),
  }
}

export function createChatVoice(options:{
  studio:Pick<ReturnType<typeof createMediaStudio>,'chat'>
  isOwner?:(source:PlatformInbound)=>boolean
  active:()=>boolean
  scope:()=>string
}){
  // Replacements retain the same input objects. Never put audio in the cache.
  const cache=new WeakMap<PlatformInbound,Heard>()
  const used=new WeakSet<Plan>()
  let running=0
  function profile(channel:Channel){return options.active()?options.studio.chat(channel):undefined}
  const valid=(plan:Plan)=>!plan.epoch.aborted&&options.active()&&options.scope()===plan.scope&&(!plan.verified||plan.verified())

  // 只能从可信的入站绑定或主动队列建立计划，模型不能选择收件人。
  function plan(input:{platform:string;conversation:string;sender:string;accountId:string;event:string;
    verified:()=>boolean;trace:Trace;proactive?:boolean}):Plan|undefined{
    const {platform,conversation,sender,accountId,event,verified,trace,proactive}=input
    const channel=platform==='wechat'?'wechat':platform==='qq-napcat'||platform==='qq-snowluma'?'qq':undefined
    if(!channel||!accountId||!event||!sender||!verified())return
    if(channel==='wechat'?conversation!=='wechat:dm:'+sender||!/^[\w-][\w.-]{0,127}$/u.test(sender):
      /^[^:\s/\\]+:private:([1-9]\d{3,19})$/u.exec(conversation)?.[1]!==sender)return
    const p=profile(channel)
    if(!p||!(p.mode==='reply'||p.mode==='speak')||!p.current())return
    const scope=options.scope()
    const requestId=createHash('sha256').update(JSON.stringify([scope,channel,accountId,conversation,event,!!proactive])).digest('hex').slice(0,32)
    return {channel,accountId,conversation,version:p.version,epoch:p.signal,scope,requestId,trace,verified,
      ...(proactive?{proactive:true}:{})}
  }

  async function transcribe(p:Profile,source:PlatformInbound,item:InboundMedia,load:FetchClip,
    signal:AbortSignal,trace:Trace){
    if(running>=2){trace('transcribe','本机识别繁忙');return}
    running++
    const start=Date.now()
    try{
      const raw=await load(source,item,signal)
      if(signal.aborted||!p.current())return
      if(!raw?.length||raw.length>8*1024*1024){trace('transcribe','通道未返回可用语音');return}
      const input=await prepareVoiceInput(raw,signal)
      if(signal.aborted||!p.current())return
      if(!input){trace('transcribe','音频格式无法读取');return}
      const result=await p.invoke({kind:'transcribe',...input},signal)
      if(signal.aborted||!p.current())return
      const text=result?.ok?result.value.replace(/[\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,2000):''
      if(!text){trace('transcribe','本机未识别出文字');return}
      trace('transcribe','识别成功 · '+(Date.now()-start)+' ms',text)
      return text
    }catch{if(!signal.aborted)trace('transcribe','读取或转写失败');return}
    finally{running--}
  }
  async function hear(sources:readonly PlatformInbound[],load:FetchClip,trace:Trace,signal?:AbortSignal):Promise<Listening|undefined>{
    const first=sources[0],last=sources.at(-1)
    if(!first||!last||signal?.aborted||!sources.some(hasChatVoice))return
    const channel=privateChannel(first)
    if(!channel||sources.some(m=>privateChannel(m)!==channel||m.conversation!==first.conversation||
      m.senderId!==first.senderId||m.botUin!==first.botUin||m.endpointId!==first.endpointId))return
    if(options.isOwner&&!sources.every(options.isOwner))return
    const p=profile(channel)
    if(!p||p.mode==='speak')return
    const scope=options.scope()
    const current=()=>!signal?.aborted&&p.current()&&options.active()&&options.scope()===scope&&
      (!options.isOwner||sources.every(options.isOwner))
    const deadline=AbortSignal.timeout(45000)
    const stop=AbortSignal.any([p.signal,deadline,...(signal?[signal]:[])])
    let count=0,all=true
    const enriched:PlatformInbound[]=[]
    for(const source of sources){
      if(!current())return
      const items=clips(source)
      if(!items.length){enriched.push(source);continue}
      let heard=cache.get(source)
      if(!heard||heard.epoch!==p.signal||heard.scope!==scope){
        const lines:string[]=[]
        let ok=true
        for(const clip of items.slice(0,4)){
          const text=++count<=4&&!stop.aborted?await transcribe(p,source,clip,load,stop,trace):undefined
          if(!current())return
          if(!text)ok=false
          lines.push(text?'〔语音转写〕'+JSON.stringify(text):'〔这段语音没有听清，请向对方确认，不要猜测内容〕')
        }
        if(items.length>4){lines.push('〔其余语音未识别〕');ok=false}
        const literal=source.text.replace(/\[(?:语音|音频)\]/gu,'').trim()
        heard={text:[literal,...lines].filter(Boolean).join('\n'),ok,epoch:p.signal,scope}
        cache.set(source,heard)
      }
      all&&=heard.ok
      enriched.push({...source,text:heard.text})
    }
    if(!current())return
    if(!all)trace('transcribe',deadline.aborted?'等待超时，改用文字确认':'有未识别的语音，改用文字确认')
    const requestId=createHash('sha256').update(JSON.stringify([scope,channel,last.botUin,last.conversation,last.eventId])).digest('hex').slice(0,32)
    const reply:Plan|undefined=all&&p.mode==='reply'&&clips(last).length>0?
      {channel,accountId:last.botUin,conversation:last.conversation,version:p.version,epoch:p.signal,scope,requestId,trace,verified:current}:undefined
    return {sources:enriched,reply,current}
  }
  async function speak(plan:Plan,text:string,signal?:AbortSignal):Promise<VoicePacket|undefined>{
    if(!valid(plan)||signal?.aborted||used.has(plan))return
    used.add(plan)
    const p=profile(plan.channel)
    if(!p||(p.mode!=='reply'&&p.mode!=='speak')||p.version!==plan.version)return
    if(!text.trim()||Array.from(text).length>160||/https?:\/\/|www\.|\x60|\[CQ:|验证码|密码|口令|密钥/iu.test(text)){
      plan.trace('synthesis','长回复、链接、代码或敏感信息保留文字');return
    }
    if(running>=2){plan.trace('synthesis','本机繁忙，改发文字');return}
    const start=Date.now()
    const cancel=AbortSignal.any([plan.epoch,...(signal?[signal]:[])])
    const stop=AbortSignal.any([cancel,AbortSignal.timeout(90000)])
    running++
    try{
      const r=await p.invoke({kind:'speak',text},stop)
      if(!stop.aborted&&valid(plan)&&r?.ok){
        const pos=r.value.indexOf(',')
        const header=r.value.slice(0,pos)
        if(header==='data:audio/mpeg;base64'||header==='data:audio/wav;base64'){
          const audio=Buffer.from(r.value.slice(pos+1),'base64')
          if(audio.length>0&&audio.length<=8*1024*1024){
            plan.trace('synthesis','本机合成成功 · '+(Date.now()-start)+' ms')
            return {audio,mime:header.slice(5,-7),plan,signal:cancel}
          }
        }
      }
    }catch{/* The model was the only destination. Text remains safe to send. */}
    finally{running--}
    if(!signal?.aborted)plan.trace('synthesis','合成未完成，改发文字')
  }
  return {hear,speak,plan,valid}
}

/** Missing or ambiguous receipts are never retried as a second text message. */
export async function dispatchVoice(packet:VoicePacket,send:()=>Promise<EndpointActionOutcome>){
  const {plan}=packet
  try{
    const outcome=await send()
    if(outcome.kind==='ok')return 'sent'
    if(outcome.kind==='failed'&&outcome.failure&&outcome.failure.code!=='server-error'&&!packet.signal.aborted){
      plan.trace('voice','通道明确拒绝语音，改发文字')
      return 'fallback'
    }
  }catch{/* A transport exception can occur after delivery. */}
  plan.trace('voice','语音回执待核对，未重复发送')
  return 'uncertain'
}
