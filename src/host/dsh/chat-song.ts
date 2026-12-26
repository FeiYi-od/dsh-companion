import {createHash} from 'node:crypto'
import type {EndpointActionOutcome} from '../../channels/onebot11/transport/transport.ts'
import {dispatchVoice,type VoicePacket} from './chat-voice.ts'
import type {ReplyDraft} from './reply-reading.ts'
import {prepareVoiceInput} from './voice-format.ts'

type Channel='qq'|'wechat'
type Song={
  id:string;scope:string;epoch:AbortSignal;current:()=>boolean;render:(signal:AbortSignal)=>Promise<Buffer|undefined>
}
type Plan={voice:VoicePacket['plan'];song:Song;valid:()=>boolean}
type Result='sent'|'failed'|'uncertain'|'cancelled'|'skip'

function validTitle(title:string){
  return !!title&&title.length<=48&&/[\p{L}\p{N}]/u.test(title)&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}《》<>[\]{}]/u.test(title)
}

// 裸歌名只接受短名称。泛指、引述、否定或带后续动作的句子不能作为查库条件。
function plainTitle(name:string){
  if(!/^(?:[\p{L}\p{N}]{1,12}|[a-zA-Z0-9]+(?:[ '-][a-zA-Z0-9]+){1,2})$/u.test(name))return false
  if(/^(?:歌(?:曲|听|哄|来|陪|$)|曲子|随便|任意|什么)|的(?:歌曲?)?$|这首|那首|一首|歌词|歌名|副歌/u.test(name))return false
  if(/什么|怎么|意思|这句|这段|这几个字|例子|举例|示例|引用|解释|说明|指令|命令/u.test(name))return false
  if(/然后|之后|接着|顺[便带]|同时|另外|还有|以及|算了|取消|请|给|转发|群[里聊]|唱|拍照/u.test(name))return false
  return !/.(?:再|并|和|或|别|发|帮|不要|不用|不许|不行|不准|不是)|\b(?:and|then|send)\b/iu.test(name)
}

/** 只认整句请求。书名号外只允许请求语气和“给我听”，不从说明或引文中提取歌名。 */
export function songRequest(text:string):string|undefined{
  if(!text||text.length>96||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))return
  const request=/^(?:请你?|麻烦你?|你)?(?:能不能|可不可以|可以|能)?(?:给我|为我)?唱\s*(一?首)?\s*(.*)$/u.exec(text.trim())
  if(!request)return
  const name=request[2]!.replace(/[~～.。!！?？]+$/u,'').trimEnd()
    .replace(/(?:好不好|可以吗|行吗|好吗|吧|呗|嘛|吗|呀|啦|哦|啊)$/u,'').trimEnd()
    .replace(/给我听听?$/u,'').trim()
  if(name.startsWith('《')&&name.endsWith('》')){
    const title=name.slice(1,-1).trim()
    return validTitle(title)?title:undefined
  }
  if((request[1]||/^(?:请你?|麻烦你?|你)?(?:能不能|可不可以|可以|能)?(?:给我|为我)唱/u.test(text.trim()))&&validTitle(name)&&plainTitle(name))return name
}

export function createChatSong(opts:{
  active:()=>boolean
  lookup:(channel:Channel,title:string)=>undefined|'missing'|Song
}){
  const plans=new WeakMap<ReplyDraft,Plan>()
  const seen=new Map<string,number>()

  function attach(input:{
    draft?:ReplyDraft|undefined;platform:string;accountId:string;conversation:string;sender:string
    event:string;title:string;valid:()=>boolean;trace:(detail:string)=>void
  }):ReplyDraft|'missing'|undefined{
    const {platform,accountId,conversation,sender,event,title,trace}=input
    const channel=platform==='wechat'?'wechat':platform==='qq-napcat'||platform==='qq-snowluma'?'qq':undefined
    if(!channel||!accountId?.trim()||!event?.trim()||!sender||!validTitle(title)||input.draft?.replaced||
      (input.draft&&plans.has(input.draft))||!opts.active()||!input.valid())return
    if(channel==='wechat'?conversation!=='wechat:dm:'+sender||!/^[\w-][\w.-]{0,127}$/u.test(sender):
      /^[^:\s/\\]+:private:([1-9]\d{3,19})$/u.exec(conversation)?.[1]!==sender)return

    // 同一条原消息只能占用一次，换草稿、改歌名或更新曲库都不能触发重发。
    const requestId=createHash('sha256').update(JSON.stringify(['song',channel,accountId,conversation,event])).digest('hex').slice(0,32)
    const now=Date.now()
    for(const [key,until] of seen)if(until<=now)seen.delete(key)
    if(seen.has(requestId)||seen.size>=256)return
    const song=opts.lookup(channel,title)
    if(!song)return
    if(song!=='missing'&&(!song.id||!song.scope||song.epoch.aborted||!song.current()))return
    const expires=now+600000
    seen.set(requestId,expires)
    if(song==='missing')return 'missing'

    const draft=input.draft??{continuation:false,beginTyping:async()=>true,beginFallback:()=>true,finish(){}}
    const voice:VoicePacket['plan']={channel,accountId,conversation,requestId,version:song.id,scope:song.scope,
      epoch:song.epoch,trace:(_stage,detail)=>trace(detail)}
    const valid=()=>Date.now()<expires&&!draft.replaced&&opts.active()&&input.valid()&&song.current()
    plans.set(draft,{voice,song,valid})
    trace('已收到私聊点歌请求')
    return draft
  }

  async function deliver(draft:ReplyDraft,destination:string,signal:AbortSignal|undefined,canSend:()=>boolean,
    send:(packet:VoicePacket)=>Promise<EndpointActionOutcome>):Promise<Result>{
    const plan=plans.get(draft)
    if(!plan)return 'skip'
    plans.delete(draft)
    const {voice,song}=plan
    const stop=signal?AbortSignal.any([signal,voice.epoch]):voice.epoch
    const valid=()=>!stop.aborted&&destination===voice.conversation&&canSend()&&plan.valid()
    if(!valid())return 'cancelled'
    let audio:Buffer|undefined
    try{
      voice.trace('voice','正在用当前声线按谱演唱')
      const bytes=await song.render(stop)
      if(!valid())return 'cancelled'
      if(bytes?.toString('latin1',0,4)==='RIFF')audio=(await prepareVoiceInput(bytes,stop))?.audio
    }catch{/* 声线服务中断或乐谱失效。 */}
    if(!valid())return 'cancelled'
    if(!audio){voice.trace('voice','现场演唱未完成，未发送');return 'failed'}
    const packet:VoicePacket={audio,mime:'audio/wav',signal:stop,plan:voice}
    const result=await dispatchVoice(packet,()=>send(packet))
    return result==='fallback'?'failed':result
  }
  return {attach,deliver}
}
