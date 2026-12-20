import {createHash} from 'node:crypto'
import type {createMediaStudio} from './media-studio.ts'
import type {ReplyDraft} from './reply-reading.ts'
import type {EndpointActionOutcome} from '../../channels/onebot11/transport/transport.ts'

type Channel='qq'|'wechat'
type Kind='selfie'|'outfit'
type Source=NonNullable<ReturnType<ReturnType<typeof createMediaStudio>['photo']>>
type Plan={
  channel:Channel;kind:Kind;requestId:string;accountId:string;conversation:string
  source:Source;valid:()=>boolean;trace:(detail:string)=>void
}
export const photoPacket=Symbol('owner requested photo')
export type PhotoPacket={
  channel:Channel;requestId:string;accountId:string;conversation:string;scope:string
  image:Buffer;mime:string;signal:AbortSignal;valid:()=>boolean
}
type Result='sent'|'failed'|'uncertain'|'cancelled'|'skip'

/** 只接受直接原话的完整请求。引用、语音、模型生成文字不参与触发。 */
export function photoRequest(text:string):Kind|undefined{
  if(!text||text.length>64)return
  const s=text.trim().replace(/[\s，,]/gu,'').replace(/[~～.。!！?？]+$/u,'')
    .replace(/^(?:请|麻烦)?(?:可不可以|可以|能不能|能)?(?:给我|让我)?/u,'')
    .replace(/(?:好不好|可以吗|行吗|好吗|吧|呗|嘛|吗|呀|啦|哦|啊)$/u,'')
  if(/^(?:来|发|发我|拍|拍给我|给我发|生成)(?:一)?(?:张|个)?(?:你|你的)?(?:今天的|现在的)?自拍(?:照|照片)?(?:给我|看看|给我看看)?$/u.test(s)||
    /^(?:我想看|看看|看一下)(?:你|你的)?(?:今天的|现在的)?自拍(?:照|照片)?$/u.test(s))return 'selfie'
  if(/^(?:看看|看一下|我想看|来|拍|发|发我)(?:一?张)?(?:你|你的)?(?:今天的|今天|今日|现在的)?穿搭(?:照|照片)?(?:给我|看看|给我看看)?$/u.test(s))return 'outfit'
}

export function photoPrompt(kind:Kind,day:string,scene:string){
  const palettes=['雾蓝与米白','月白与靛青','暖杏与奶白','薄荷绿与象牙白','淡紫与深蓝','浅灰与海蓝','柔粉与云白']
  const hue=palettes[createHash('sha256').update(day).digest()[0]!%palettes.length]
  const subject=kind==='outfit'?'全身日常穿搭照，从头到鞋完整入画，衣物层次与材质清晰。':
    '自然随手的近景自拍，面向镜头，神态放松，画面有生活感。'
  return [subject,scene,'如有参考图，以第一张为角色外观、发型、五官与画风的主要依据，其余仅辅助。保留角色标志性配饰。',
    '今日穿搭配色采用'+hue+'，服饰与天气、场合相符。单人，穿戴整齐，不加文字、水印或界面。'].filter(Boolean).join(' ')
}

export function createChatPhoto(opts:{
  studio:Pick<ReturnType<typeof createMediaStudio>,'photo'>
  active:()=>boolean; scene:()=>Promise<string>; day:()=>string
}){
  const plans=new WeakMap<ReplyDraft,Plan>()
  const seen=new Map<string,number>()
  function attach(input:{
    draft?:ReplyDraft|undefined;platform:string;accountId:string;conversation:string;sender:string
    event:string;kind:Kind;valid:()=>boolean;trace:(detail:string)=>void
  }){
    const {platform,accountId,conversation,sender,event,kind,trace}=input
    const channel=platform==='wechat'?'wechat':platform==='qq-napcat'||platform==='qq-snowluma'?'qq':undefined
    if(!channel||!sender||!accountId||!event||!opts.active()||!input.valid())return
    if(channel==='wechat'?conversation!=='wechat:dm:'+sender||sender.includes('@chatroom'):
      !/^[^:\s]+:private:[1-9]\d{3,19}$/u.test(conversation)||!conversation.endsWith(':'+sender))return
    const source=opts.studio.photo(channel)
    if(!source)return
    const requestId=createHash('sha256').update(JSON.stringify([channel,accountId,conversation,event,source.scope])).digest('hex').slice(0,32)
    const valid=()=>source.current()&&opts.active()&&input.valid()
    const plan={channel,accountId,conversation,requestId,source,kind,trace,valid} satisfies Plan
    const draft=input.draft??{continuation:false,beginTyping:async()=>true,beginFallback:()=>true,finish(){}}
    plans.set(draft,plan)
    trace(kind==='outfit'?'已收到穿搭照请求':'已收到自拍请求')
    return draft
  }
  async function deliver(draft:ReplyDraft,destination:string,signal:AbortSignal|undefined,canSend:()=>boolean,
    send:(packet:PhotoPacket)=>Promise<EndpointActionOutcome>):Promise<Result>{
    const plan=plans.get(draft)
    if(!plan)return 'skip'
    plans.delete(draft)
    const {conversation,channel,accountId,requestId,source,kind,trace}=plan
    const stop=signal?AbortSignal.any([signal,source.epoch]):source.epoch
    const valid=()=>!stop.aborted&&destination===conversation&&canSend()&&plan.valid()
    if(!valid())return 'cancelled'
    const start=Date.now()
    for(const [key,until] of seen)if(until<=start)seen.delete(key)
    if(seen.has(requestId)||seen.size>=256)return 'skip'
    seen.set(requestId,start+600000)
    let submitted=false
    try{
      const scene=await opts.scene().catch(()=>'')
      if(!valid())return 'cancelled'
      trace('正在调用本机图像模型')
      const value=await source.render(photoPrompt(kind,source.scope+opts.day(),scene),
        kind==='outfit'?'1024x1536':'1024x1024',stop)
      if(!valid())return 'cancelled'
      const header=value?.slice(0,32).match(/^data:(image\/(?:png|jpeg|webp));base64,/u)
      if(!value||!header?.[1]){trace('未取得有效图片，未发送');return 'failed'}
      const image=Buffer.from(value.slice(header[0].length),'base64')
      if(!image.length||image.length>10*1024*1024)return 'failed'
      trace('生成完成 · '+(Date.now()-start)+' ms')
      submitted=true
      const result=await send({channel,accountId,conversation,requestId,image,mime:header[1],signal:stop,scope:source.scope,valid})
      if(result.kind==='ok')return 'sent'
      if(result.kind==='failed'&&result.failure?.code!=='server-error'&&result.httpStatus<500)return 'failed'
    }catch{
      if(!submitted){trace('生成未完成');return valid()?'failed':'cancelled'}
    }
    trace('发送回执待核对，未重复提交')
    return 'uncertain'
  }
  return {attach,deliver}
}
