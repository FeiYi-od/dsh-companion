import type { Photo } from './character-profiles.ts'

export type ImageContext = {
  conversation:string, messageId?:string, at?:number, imageCount?:number, signal?:AbortSignal,
}
export type ImageCorrection = { conversation:string, text:string, at:number, replyTo?:string }
type RecentImage = {
  persona:string, conversation:string, messageId?:string, at:number, hash:string,
  photo?:Photo, features:string[], version:string, multiple:boolean, signal?:AbortSignal,
}
const WINDOW=5*60_000
const clarify='请告诉我指的是哪一张，引用对应的单图消息或单独重发那张图。'

// Parse a complete assertion from the verified sender. Never look for a partial
// match in quoted material, a caption, OCR output, or an assistant reply.
function assertion(text:string,quoted:boolean){
  const s=text.trim().replace(/[。！!]+$/u,'')
  if(s.length>80||/[?？\n\r“”「」"'《》]|可能|也许|好像|应该|是不是|还是|或者|大概|如果|假如|比如|不确定|猜|似乎|[吗么吧呢嘛]/u.test(s))return
  const subject=/^(?:这个角色|这个人物|这张图里(?:的角色)?|这张图|这张|这个|这幅图|图中(?:的角色)?|图里(?:的角色)?|刚才那张|这)/u.exec(s)
  if(!subject&&!quoted)return
  const body=s.slice(subject?.[0].length??0).trim()
  const m=/^(?:不是([\p{L}·]{1,16})[，,]\s*(?:而)?|(?:其实|也|就|才)?)(是|叫|名叫)\s*([\p{L}\p{N}·._（）() -]{1,30}?)(?:[，,]\s*(?:只是|只不过|不过)?(?:换成了?|换上了?|换了|穿上了?|穿了|穿着|是)?([\p{L}\p{N}]{1,8}(?:服|装|裙|衣|版|画风)|常比例|等身|侧面|侧脸))?$/u.exec(body)
  if(!m)return
  const label=m[3]!.trim()
  if(!label||/[不或和也还你我他她它]/u.test(m[4]??''))return
  return {reject:m[1],naming:m[2]!=='是',label,variant:m[4]??''}
}

export function createImageCorrections(now:()=>number){
  let recent:RecentImage[]=[]
  const prune=()=>{const t=now();recent=recent.filter(r=>r.at<=t&&t-r.at<=WINDOW)}
  function remember(persona:string,ctx:ImageContext,hash:string,photo?:Photo){
    prune()
    const at=ctx.at??now()
    if(!ctx.conversation.trim()||!Number.isSafeInteger(at)||at>now()||now()-at>WINDOW)return
    const same=recent.filter(r=>r.persona===persona&&r.conversation===ctx.conversation&&ctx.messageId&&r.messageId===ctx.messageId)
    const multiple=(ctx.imageCount??1)!==1||same.some(r=>r.hash!==hash||r.multiple)
    if(multiple)for(const r of same)r.multiple=true
    const duplicate=same.find(r=>r.hash===hash)
    if(duplicate)return duplicate
    const item:RecentImage={persona,conversation:ctx.conversation,messageId:ctx.messageId,at,hash,photo,signal:ctx.signal,
      features:[],version:'',multiple}
    recent.push(item)
    if(recent.length>48)recent.shift()
    // Keep a marker even for unreadable, evicted or non-fictional pictures.
    // Otherwise an ambiguous "this one" could silently bind to an older image.
    let size=0
    for(let i=recent.length-1;i>=0;i--){
      const r=recent[i]!
      size+=r.photo?.bytes.length??0
      if(size>24*1024*1024)r.photo=undefined
    }
    return item
  }
  function resolve(persona:string,input:ImageCorrection,identities:()=>{names:string[],selfName:string}){
    const {conversation,text,at,replyTo}=input
    const change=assertion(text,replyTo!==undefined)
    if(!change)return
    const {names,selfName}=identities()
    const {label,reject,naming,variant}=change
    const selfLabels=['你','你自己',selfName]
    const self=selfLabels.includes(label)
    if(self&&naming||reject&&(reject.toLowerCase()===label.toLowerCase()||self&&selfLabels.includes(reject)))return
    const known=names.find(name=>name.toLowerCase()===label.toLowerCase())
    // A new third-party name needs an explicit naming/correction phrase.
    if(!self&&!known&&(!reject&&!naming||!/^[\p{L}·]{2,12}$/u.test(label)||
      /[你我他她它的和或不]|别人|自己|另一个|其他|谁|路人|陌生人|有人|一个|角色|朋友|同学|同事/u.test(label)))return
    prune()
    if(!Number.isSafeInteger(at)||Math.abs(now()-at)>WINDOW||!conversation.trim())return clarify
    const matches=recent.filter(r=>r.persona===persona&&r.conversation===conversation&&
      (replyTo===undefined||!!replyTo&&replyTo===r.messageId))
    const item=matches[0]
    if(matches.length!==1||!item?.photo||item.multiple||item.signal?.aborted||at<item.at||at-item.at>WINDOW)return clarify
    return {photo:item.photo,fields:{self,name:self?selfName:known??label,variant:variant||item.version,
      ...(item.features.length?{features:item.features}:{})}}
  }
  return {remember,resolve,
    invalidate(persona:string,hash:string){
      for(const r of recent)if(r.persona===persona&&r.hash===hash)r.photo=undefined
    },
    clear(persona?:string){recent=persona===undefined?[]:recent.filter(r=>r.persona!==persona)},
  }
}
