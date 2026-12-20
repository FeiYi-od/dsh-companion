import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeLogCategory, RuntimeLogEntry, RuntimeLogPage, RuntimeLogQuery } from './runtime-logs.ts'

const stages = {
  photo:['models','主人私聊照片'],
  transcribe:['models','私聊语音识别'], synthesis:['models','回复语音合成'], voice:['channels','语音消息'],
  social:['channels','动态与互动'],
  profile:['channels','自主更新平台资料'],
  quote:['channels','解析 QQ 引用'], merged:['agent','合并未答来信'], processing:['agent','开始处理'],
  superseded:['agent','收到补充，旧草稿未发出'], typing:['agent','开始打字'], proactive:['agent','主动分享'],
  video:['agent','分析视频'], skipped:['agent','跳过本次发送'],
  coverage:['agent','核对多话题回复'],
  start: ['channels', '启动接入插件'], online: ['channels', '账号已登录，收件监听运行中'],
  offline: ['channels', '通道不可用或账号未登录'], paused: ['channels', '已登录，转发关闭'],
  web: ['channels', '官方网页会话'], inbound: ['channels', '收到消息'], blocked: ['channels', '联系人已屏蔽'],
  waiting: ['agent', '已进入待处理队列'], reading: ['agent', '正在阅读'], accepted: ['agent', '已交给会话'],
  recall: ['memory', '载入会话上下文'], model: ['models', '请求模型'], usage: ['models', '模型调用结束'],
  tool: ['agent', '工具已执行'], draft: ['agent', '已生成回复'], sending: ['channels', '提交发送'],
  sent: ['channels', '平台已确认发送'], failed: ['channels', '发送被拒绝'], uncertain: ['channels', '发送结果待核对'],
  error: ['agent', '处理出错'], end: ['agent', '本轮处理结束'],
} as const
const names: Record<string,string> = { douyin:'抖音', bilibili:'B 站', qq:'QQ', 'qq-napcat':'QQ / NapCat',
  'qq-snowluma':'QQ / SnowLuma', wechat:'微信', zhihu:'知乎', xiaoheihe:'小黑盒', tieba:'贴吧', native:'本地会话' }
export type Stage = keyof typeof stages
type Entry = RuntimeLogEntry & { readonly route: string; readonly stage: Stage; readonly trace: string }
const day = 86_400_000
const capacity = 500
const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0,24)
export function privatePreview(value: string, diagnostic = false) {
  const text = value.slice(0, 4800).replace(/[\p{Cc}\p{Cf}]+/gu,' ').trim()
  if (/(?:authorization|bearer\s|cookie|password|passwd|api[-_ ]?key|验证码|校验码|短信码|动态码|口令|密码|密钥|令牌|助记词|私钥|access[_-]?token|[?&]token=|secret|sessionid|sessdata)/iu.test(text)) return '〔敏感内容已隐藏〕'
  return text.replace(/https?:\/\/\S+|data:[^ ]+|\[CQ:[^\]]*\]/giu, '〔链接或附件〕')
    .replace(/[\w.+-]+@[\w.-]+\.\w+|[A-Za-z0-9_-]{32,}|(?:\+?\d[\s-]?){6,}\d|\b\d{4,6}\b/gu,
      (part, offset: number, source: string) => diagnostic && (part === '10509' ||
        /^\d{4,6}$/u.test(part) && /^ (?:ms|tokens)\b/u.test(source.slice(offset + part.length))) ? part : '〔已隐藏〕')
    .slice(0, 1200) + (text.length > 1200 ? '…' : '')
}

export function createChannelJournal(options: { directory?: string; now?: () => number } = {}) {
  const clock = options.now ?? Date.now
  const dir = options.directory
  const file = dir && join(dir, 'channel-events.json')
  let records: Entry[] = []
  let persistent = !!file
  let pending: ReturnType<typeof setTimeout> | undefined
  const prune = () => { records = records.filter(r => Date.parse(r.time) > clock()-day).slice(-capacity) }
  const known = (x: Entry) => x && Object.hasOwn(stages,x.stage) && typeof x.time==='string' &&
    Number.isFinite(Date.parse(x.time)) && Number.isSafeInteger(x.id) && x.id>0 &&
    typeof x.trace==='string' && /^[a-f0-9]{10}$/u.test(x.trace) &&
    typeof x.route==='string' && /^[a-f0-9]{24}$/u.test(x.route) && typeof x.message==='string' &&
    typeof x.component==='string' && Object.values(names).includes(x.component) &&
    ['info','warn','error'].includes(x.level) && x.category===stages[x.stage][0]
  try {
    if (file && lstatSync(file).isFile() && lstatSync(file).size < 4_000_000) {
      const parsed: unknown = JSON.parse(readFileSync(file,'utf8'))
      if (Array.isArray(parsed)) records = parsed.slice(-capacity).filter(known).map((x: Entry) => ({
        id:x.id,time:x.time,level:x.level,stage:x.stage,category:x.category,component:x.component,code:'DM_'+x.stage.toUpperCase(),
        trace:x.trace,route:x.route,message:privatePreview(x.message, true).slice(0,230),
        ...(typeof x.body==='string' ? {body:privatePreview(x.body)} : {}),
      }))
    }
  } catch { /* Empty first run or damaged sidecar. */ }
  prune()
  let next = (records.at(-1)?.id ?? 0) + 1
  const flush = () => {
    clearTimeout(pending)
    pending = undefined
    if (!file || !dir) return
    prune()
    const tmp = file+'.'+randomUUID()+'.tmp'
    try {
      mkdirSync(dir,{recursive:true,mode:0o700})
      writeFileSync(tmp,JSON.stringify(records),{flag:'wx',mode:0o600})
      chmodSync(tmp,0o600)
      renameSync(tmp,file)
      persistent=true
    } catch {
      persistent=false
      try { rmSync(tmp,{force:true}) } catch { /* best effort */ }
    }
  }
  const routes = new Map<string,{trace:string; at:number}>()
  const inboundTraces = new Map<string,string>()
  const sourceKey = (conversation:string,id:string) => digest(JSON.stringify([conversation,id]))
  function inbound(platform:string, conversation:string, detail:string, body:string, id:string) {
    const trace = event(platform,conversation,'inbound',detail,body)
    if (trace) inboundTraces.set(sourceKey(conversation,id),trace)
    if(inboundTraces.size>capacity) inboundTraces.delete(inboundTraces.keys().next().value!)
    return trace
  }
  function link(conversation:string, ids:readonly string[]) {
    const route = digest(conversation)
    const keys = new Set(ids.map(id=>inboundTraces.get(sourceKey(conversation,id))).filter(x=>x!==undefined))
    const trace = keys.values().next().value
    if (!trace) return undefined
    if (keys.size>1) {
      records=records.map(row=>row.route===route && keys.has(row.trace)?{...row,trace}:row)
      for(const id of ids) inboundTraces.set(sourceKey(conversation,id),trace)
      if(keys.has(routes.get(route)?.trace??'')) routes.set(route,{trace,at:clock()})
    }
    return trace
  }
  function event(platform:string, conversation:string, stage:Stage, detail='', body?:string, trace?:string) {
    if (!Object.hasOwn(names,platform)) return
    const component=names[platform]!
    const at=clock()
    const route=digest(conversation || 'connect:'+platform)
    const old=routes.get(route)
    const key=trace ?? (old && at-old.at<10*60_000 && stage!=='inbound' && stage!=='proactive' ? old.trace : randomUUID().slice(0,8)+randomUUID().slice(0,2))
    if(stage!=='proactive' && (!trace || old?.trace===key)) routes.set(route,{trace:key,at})
    if(routes.size>capacity)routes.delete(routes.keys().next().value!)
    const [category,label]=stages[stage]
    records.push({ id:next++,time:new Date(at).toISOString(),stage,trace:key,route,component,
      level:stage==='error'||stage==='failed'?'error':stage==='offline'||stage==='uncertain'?'warn':'info',
      code:'DM_'+stage.toUpperCase(),category,message:label+(detail?' · '+privatePreview(detail, true).slice(0,180):''),
      ...(body && ['inbound','transcribe','quote','draft','sending','sent','failed','uncertain'].includes(stage) ? {body:privatePreview(body)} : {}) })
    prune()
    if(file&&!pending){pending=setTimeout(flush,600);pending.unref()}
    return key
  }
  function recent(q:RuntimeLogQuery):RuntimeLogPage {
    prune()
    const byLevel={info:0,warn:0,error:0}
    const byCategory:Record<RuntimeLogCategory,number>={lifecycle:0,channels:0,agent:0,memory:0,life:0,models:0,panel:0,other:0}
    const list:RuntimeLogEntry[]=[]
    const limit=Math.min(100,Math.max(1,q.limit??80))
    const keyword=q.q?.trim().toLowerCase()
    for(const entry of records.toReversed()){
      const {route:_route,body,stage:_stage,...row}=entry
      byLevel[row.level]++
      byCategory[row.category]++
      if ((q.before&&row.id>=q.before)||(q.level&&row.level!==q.level)||(q.category&&row.category!==q.category))continue
      if(keyword && ![row.component,row.message,row.code,row.trace,q.details ? body : ''].join(' ').toLowerCase().includes(keyword))continue
      list.push({...row,...(q.details&&body?{body}:{})})
    }
    return {items:list.slice(0,limit),byLevel,byCategory,retained:records.length,capacity,persistent,
      ...(list.length>limit?{nextBefore:list[limit-1]!.id}:{})}
  }
  function delivery(conversation:string){
    prune()
    const route=digest(conversation)
    const events=records.filter(r=>r.route===route)
    const inbound=events.findLast(r=>r.stage==='inbound')
    if(!inbound)return undefined
    const outcome=events.findLast(r=>r.trace===inbound.trace && r.id>inbound.id&&['sent','failed','uncertain','waiting','accepted','draft'].includes(r.stage))
    return {time:inbound.time,body:inbound.body,stage:outcome?.stage,message:outcome?.message}
  }
  const cleanup=file?setInterval(flush,30*60_000):undefined
  cleanup?.unref()
  return {event, inbound, link, recent, delivery, flush, dispose(){clearInterval(cleanup);flush()}}
}
