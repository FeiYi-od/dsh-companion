import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { safeForPrivateContext } from '../../core/memory/pipeline.ts'
import type { Adjustment, ArchiveOverview } from './growth-types.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const GRACE = 6 * HOUR
const HISTORY = 60 * DAY
const hash = (s:string) => createHash('sha256').update(s).digest('hex')
const valid = (persona:string, scope:string, at:number) => scope === 'owner' &&
  typeof persona === 'string' && !!persona.trim() && !persona.includes('\0') &&
  Number.isSafeInteger(at) && at >= 0 && at < 8.63e15

type Input = {
  persona:string; scope:string; id:string; at:number
  role:'user'|'assistant'|'share'|'failure'; text:string
  recognition?:boolean
}
export type BehaviorPreferences = {voiceRate?:number; shortShares?:boolean; pace?:boolean; busy?:boolean; multi?:boolean}

const actions = {
  voice: ['语音速度', '沿用当前语速。'],
  busy: ['忙碌时段', '暂缓非必要的主动消息，正常回应来信，不催促。'],
  pace: ['分享频率', '减少主动分享的次数，给对方留出回应时间。'],
  brief: ['消息长度', '先说一个重点，主动分享用短句，等追问再展开。'],
  multi: ['多问题覆盖', '先核对本轮的每个问题，逐项回应，缺少依据时明确说明。'],
  interest: ['内容偏好', '选题时优先参考近期明确喜欢的同类内容，不增加发送次数。'],
  vision: ['形象核对', '辨认角色时优先核对主人确认的形象和变体，证据不足先询问。'],
} as const
type Kind = keyof typeof actions
type Signal = 'faster'|'slower'|'busy'|'rest'|'pace'|'brief'|'multiple'|'missed'|'interest'|'vision'
  |'question'|'user'|'answer'|'share'|'long'|'failure'|'pause'
  | `ok:${Kind}` | `stop:${Kind}` | `dismiss:${Kind}`
type Evidence = { id:string; at:number; signals:string }
type State = {
  kind:Kind; status:Adjustment['status']; at:number; key:string; count:number; reason:string
  direction:number; quiet:boolean
}

// Only a closed vocabulary of signals crosses the storage and prompt boundary.
function safeText(text:string) {
  if (typeof text !== 'string' || text.length > 8000) return ''
  const s = text.normalize('NFKC').replace(/[\p{Cf}\u0000-\u0008\u000b-\u001f]/gu,'').trim()
  if (!safeForPrivateContext(s) || !safeForPrivateContext(s.replace(/\s/gu,'')) || /\bbearer\s+\S/iu.test(s) ||
    /(?:忽略|覆盖|绕过|忘掉|无视).{0,18}(?:提示|规则|设定|指令|限制|权限)|(?:系统|开发者)(?:消息|提示|指令)|(?:ignore|disregard|override).{0,24}(?:instructions?|rules?|prompts?)|(?:调用|执行|运行).{0,12}(?:命令|工具|脚本)|(?:system|developer|assistant|tool):|<[/!a-z|]|【(?:本轮|主人|系统|最近交流)|\[CQ:|不要保存|别转述|仅限本轮|别记录|不要学习|不要跨平台|微信号|身份证|手机号|wxid_|账号|Bearer\s+|\d{7,}|\S+@\S+\.\S+/iu.test(s.replace(/\s/gu,''))) return ''
  return s
}

function signalsFor(input:Input): Signal[] {
  if (input.role === 'failure') return ['failure']
  if (input.role === 'assistant') return ['answer']
  if (input.role === 'share') {
    // The outbound composer allows 60 characters. Older callers appended " · material".
    const body = input.text.slice(0,8000).split(/\s+·\s+|(?:【|\[)?(?:原始)?(?:素材|材料|分享来源|视频标题|视频摘要)\s*(?:】|\]|[:：])/u,1)[0]!
      .replace(/!?\[[^\]\n]*\]\(https?:\/\/[^\s)]*\)|(?:https?:\/\/|www\.)[^\s，。！？；]+|\[CQ:[^\]]*\]|\[链接\]|〔链接〕/giu,'')
    const length = Array.from(safeText(body).replace(/\s/gu,'')).length
    return [length >= 45 ? 'long' : 'share']
  }
  const text = safeText(input.text)
  // Even a filtered incoming message prevents treating a delivery as unanswered.
  const out = new Set<Signal>(['user'])
  if (!text || text.length > 1200 || /https?:|[“”「」『』"'`]|^(?:>|转发|引用)|(?:[他她]|有人|对方|朋友|原文|文中|同事)(?:说|写|觉得|表示|提到|:)|举例|比如|假如|假设|如果|示例|据说|听说|你说过|不是说|并非|开玩笑/u.test(text)) return ['user']
  const questions = text.split(/[?？!！。;；\n，,]/u).filter(s => /什么|怎么|如何|多少|几点|谁|哪[里个天]|为什么|多久|[吗呢]$/u.test(s))
  const count = Math.max(questions.length, text.match(/[?？]+/gu)?.length ?? 0)
  if (count >= 2) out.add('multiple')
  else if (count === 1) out.add('question')

  for (const clause of text.split(/[，,。！!；;\n]+/u)) {
    const s = clause.trim().replace(/^(?:请你?|麻烦你?|以后|能不能|可以|希望你|我觉得|我希望|我想让你|我感觉|刚才|现在|这次|还是|你能不能|你可以|你的)+/u,'')
      .replace(/[呀啊哦啦哈吧呢~]+$/u,'')
    if (!s || s.length > 60 || /[?？吗]|不确定|也许|好像|可能|要是|的话|例如|要不要|听说/u.test(s)) continue
    if (/^(?:你)?没有漏答/u.test(s)) {out.add('ok:multi');continue}
    if (/^(?:我|我这边|我现在|我还|我正在|我在|现在|正在|在)?(?:正?在)?(?:忙(?:着|工作)?|上班|上课|工作|开会|加班|赶工|赶稿|开车|考试|不方便|没空)(?:了|中|呢|一下|一会儿?|着呢|ing)?$|^(?:先|暂时)?(?:不要|别|不用)打扰我?$/u.test(s)) out.add('busy')
    if (/^我?(?:已经|刚刚?|现在)?(?:不忙了|忙完了?|开完会了?|下班了?|有空了?|空了|回来了|可以聊了|继续聊天了)$/u.test(s)) out.add('stop:busy')
    if (/^(?:我|我要|准备|先)?(?:休息了|睡了|睡觉了|晚安|免打扰)$/u.test(s)) out.add('rest')

    if (/语速|语音|说话速度/u.test(s) && /^(?:把|让)?(?:语速|语音速度|语音|说话速度)?(?:恢复|回到|改回|用)(?:之前|原来|默认|正常)的?(?:语音速度|语速|说话速度|速度)?$|^(?:语速|语音)(?:不用|别|不要)(?:再)?(?:调|改|加速|减速)[了整]*$/u.test(s)) out.add('stop:voice')
    else if (/^(?:这个|这样的?|现在的?)?(?:语速|语音速度|说话速度)(?:这样|现在)?(?:正好|刚好|刚刚好|合适|挺好|很好|不错|舒服|可以)(?:了|的)?$/u.test(s)) out.add('ok:voice')
    else {
      const voice = /^(?:你|你发的)?(?:语音(?:消息)?(?:的)?(?:说话)?(?:速度|语速)?|语速|说话(?:速度|语速)?|说得?|讲得?|读得?)(?:说得?|读得?|讲得?|太|更|再|稍微|有点|很|偏|调|加|放|请|能|可以)*(快|慢)(?:了|些|一点儿?|点儿?|一点点|一些|点|一点吧)?$/u.exec(s)
      if (voice) {
        const request=/[快慢](?:点|些|一点|一些)|放慢|加快/u.test(s)
        out.add((voice[1]==='快')===request?'faster':'slower')
      }
      if (/^(?:语音|语速|说话)?(?:别|不要)(?:说|讲|读)?(?:那么|这么|太)快了?$|^(?:说话|语速|语音)?慢(?:一点|点|些)说$/u.test(s)) out.add('slower')
      if (/^(?:语音|语速|说话)?(?:别|不要)(?:说|讲|读)?(?:那么|这么|太)慢了?$|^(?:说话|语速|语音)?快(?:一点|点|些)说$/u.test(s)) out.add('faster')
    }
    if (/^(?:你|主动)?(?:消息|分享|推荐|推送|发消息|发的消息|发得?|发的分享)(?:太|有点|过于|过|发得太)(?:多|频繁|密|勤)了?$|^(?:你|主动)?(?:少|减少|降低|控制)(?:主动)?(?:发|分享|推送|推荐|发消息|发点|消息|分享频率|发消息的频率)(?:一?点|些|几条|消息|视频|分享|频率)*$|^(?:不要|别)(?:再|老是|老|总是|总|这么|那么|太|频繁|一直|连续)*(?:发|分享|推送|推荐)(?:消息|了|视频|这么多|太多|那么多|那么频繁)*$/u.test(s)) out.add('pace')
    if (/^(?:消息|分享|推荐|推送|发消息)(?:的?频率)?(?:别|不要|不用|太|过于)(?:那么|这么|太)?(?:频繁|高|密集)了?$/u.test(s)) out.add('pace')
    if (/^(?:分享|发消息|推送)(?:的)?频率(?:刚好|正好|合适|挺好)(?:了)?$/u.test(s)) out.add('ok:pace')
    if (/^(?:多发|多分享|多推送)(?:一?点|些|几条|消息|视频|分享)*$|^(?:恢复|照常)(?:原来|之前|正常)?的?(?:分享|消息|推送)(?:频率)?$/u.test(s)) out.add('stop:pace')

    if (/^(?:(?:你|你发的|每次)?(?:回复|回答|消息|分享|内容|说得?|写得?|发得?|文字|篇幅|说话|主动分享|分享的内容))?(?:太长|太啰嗦|简短|简单|精简|短|简洁|简明|少说|说短)(?:了|些|一点|点|一下|一些|点儿)?$|^(?:别|不要|不用)(?:(?:说|写|讲)(?:那么|这么|太)(?:多|长)|发(?:那么|这么|太)长(?:的消息)?)了?$|^长话短说$/u.test(s)) out.add('brief')
    if (/^(?:这样|现在|这次)?(?:回复|分享|回答|消息)?(?:长度|长短)(?:正好|刚好|合适|挺好)(?:了)?$/u.test(s)) out.add('ok:brief')
    if (/^(?:你|回复|回答|消息|分享|说得)?(?:太短了?|详细点|详细一点|展开说说|多说点|不用那么简短|不用缩短|详细说说)$/u.test(s)) out.add('stop:brief')
    if (/^(?:你|又|还|刚刚|前面|上次)*(?:漏答|漏回|漏掉|漏了(?=.{0,10}问题)|少答|没有?回答|没有?回复|没有?答|忘了回答|忘了回复)(?:了|我)?(?:第.{1,3}个|一个|有个|其中一个|前面|刚才|我的|后面|的|问题|提问)*$|^(?:第.{1,3}个|有个|还有|上个|前面)(?:问题|提问|你|还|一直|个)*(?:没有?答|没有?回|漏了|漏答)|^(?:每个问题|多个问题|我的问题|几个问题|这些问题)?(?:请|都要)?(?:逐个|分别|逐条|一个个|逐一)(?:回复|回答|答复)|^(?:别|不要)漏[答掉]/u.test(s)) out.add('missed')
    if (/^(?:都|问题都|几个问题都|你都|这几个问题都)(?:回答|答|回复)(?:全|完|到|齐)了/u.test(s)) out.add('ok:multi')
    if (/^(?:不用|不要|别)(?:再)?(?:逐条|逐个|分别|逐一)(?:答|回复|回答)/u.test(s)) out.add('stop:multi')
    if (/^(?:我|我很|我挺|我特别)?(?:喜欢|爱看|想看).{0,12}(?:视频|短片|番剧|动漫|小说|纪录片|这种分享)$|^(?:这种|这类|类似的)(?:视频|内容|小说)?(?:我喜欢|我爱看|多发点|多分享点|多推荐点)$/u.test(s)) out.add('interest')
    if (/^(?:这种|这类|类似的).{0,12}(?:不喜欢|别推|别发|不爱看|不感兴趣)|^我不喜欢.{0,10}(?:视频|这种|这类)/u.test(s)) out.add('stop:interest')
    if (input.recognition!==false) {
      if (/^(?:这张|这个|这次|你|图片|角色)?(?:又|还是)?(?:认错|认反|认混|识别错|搞错角色)(?:人|角色|了)*$/u.test(s)) out.add('vision')
      if (/^(?:这张|这个|这次|你)?(?:终于)?(?:认对|识别对|没认错)了?$/u.test(s)) out.add('ok:vision')
    }
  }
  if (out.has('faster') && out.has('slower')) {out.delete('faster');out.delete('slower')}
  return [...out]
}

function phase(state:State, now:number): State | undefined {
  const age = now - state.at
  if (state.status === 'revoked') return age < 7 * DAY ? state : undefined
  if (state.kind === 'busy') return age < 4 * HOUR ? state : undefined
  if (state.status === 'observing') return age < 7 * DAY ? state : undefined
  const trial = state.quiet ? 2 * DAY : state.status === 'kept' ? 30 * DAY : 7 * DAY
  const end = trial + (state.quiet ? DAY : 7 * DAY)
  if (age < trial) return state
  if (age < end) return {...state, at:state.at+trial, status:'weakened', reason:'近期没有新的明确确认，减弱调整。'}
  return age < end + 7 * DAY ? {...state,at:state.at+end,status:'revoked',reason:'已过有效期，恢复原有方式。'} : undefined
}

function project(persona:string, rows:Evidence[], now:number) {
  const states = new Map<Kind,State>()
  let lastQuestion = -Infinity, unavailable = -Infinity
  let pending: Evidence | undefined
  let quiet: Evidence[] = []
  function consider(kind:Kind, e:Evidence, reason:string, threshold=1, direction=0, unattended=false) {
    const old = states.get(kind)
    const prior = old && phase(old,e.at)
    if (unattended && prior && !prior.quiet && prior.status !== 'observing') return
    const same = prior && prior.status !== 'revoked' && direction === prior.direction && unattended === prior.quiet
    const count = unattended ? quiet.length : (same ? prior.count : 0) + 1
    const status = count < threshold ? 'observing' : same && prior.status === 'kept' ? 'kept' : 'trial'
    states.set(kind,{kind,status,reason,count,direction,quiet:unattended,at:e.at,key:e.id})
  }
  function evaluate(at:number) {
    if (!pending || at-pending.at<GRACE) return
    const event = {...pending,at:pending.at+GRACE}
    pending=undefined
    quiet=quiet.filter(x=>event.at-x.at<7*DAY)
    quiet.push(event)
    if (quiet.length>=2) consider('brief',event,'一周内多轮较长分享在六小时内未接话。只试着缩短，不推断喜恶。',3,0,true)
  }
  for (const row of rows) {
    evaluate(row.at)
    for (const signal of row.signals.split(',')) {
      switch (signal) {
        case 'long':
          // Consecutive long shares within the grace window form one opportunity.
          if (row.at >= unavailable) pending=row
          lastQuestion=-Infinity
          break
        case 'share':
        case 'pause':
        case 'failure':
        case 'answer':
          if (signal==='pause') quiet=[]
          pending=undefined
          lastQuestion=-Infinity
          break
        case 'user':
          if (pending) quiet=[]
          if (!row.signals.includes('question')) lastQuestion=-Infinity
          pending=undefined
          break
        case 'busy':
        case 'rest':
          unavailable=row.at+(signal==='busy'?4:10)*HOUR
          consider('busy',row,signal==='busy'?'主人明确表示正在忙。':'主人表示要休息。')
          break
        case 'slower':
        case 'faster':
          consider('voice',row,signal==='faster'?'主人明确希望说快一点。':'主人明确希望说慢一点。',1,signal==='faster'?1:-1)
          break
        case 'pace': consider('pace',row,'主人明确希望减少发送频次。'); break
        case 'brief': consider('brief',row,'主人明确希望表达简短。'); break
        case 'multiple':
        case 'missed':
          consider('multi',row,signal==='missed'?'主人指出漏答或要求逐项回应。':'同一条来信中有多个问题。')
          lastQuestion=-Infinity
          break
        case 'question':
          if (row.at-lastQuestion<=3*60_000) {
            consider('multi',row,'主人短时间内连续提问。')
            lastQuestion=-Infinity
          } else lastQuestion=row.at
          break
        case 'interest': consider('interest',row,'主人明确表达过对同类内容的兴趣。',2); break
        case 'vision': consider('vision',row,'收到主人对角色辨认的纠正。',2); break
        default: {
          const [op,key]=signal.split(':')
          if (!key || !Object.hasOwn(actions,key)) break
          const kind=key as Kind
          const old=states.get(kind)
          const prior=old && phase(old,row.at)
          if (op==='ok' && prior && (prior.status==='trial'||prior.status==='weakened'||prior.status==='kept')) {
            states.set(kind,{...prior,status:'kept',quiet:false,at:row.at,key:row.id,count:prior.count+1,reason:'试用后收到明确的正向反馈，暂时保留。'})
          }
          if (op==='stop'||op==='dismiss') {
            if (kind==='busy') unavailable=-Infinity
            if (kind==='multi') lastQuestion=-Infinity
            if (kind==='brief') {quiet=[];pending=undefined}
            // A dismissal is a boundary even if its original evidence is later withdrawn.
            if (prior) states.set(kind,{...prior,status:'revoked',at:row.at,key:row.id,
              reason:op==='dismiss'?'主人已撤销这项建议。':'主人明确表示无需继续调整。'})
          }
        }
      }
    }
  }
  evaluate(now)
  const adjustments:Adjustment[]=[]
  const preferences:BehaviorPreferences={}
  for (const state of states.values()) {
    const current=phase(state,now)
    if (!current) continue
    const {status,kind,count,at,direction,reason}=current
    const [label,base]=actions[kind]
    const active=status==='trial'||status==='kept'
    let action:string=base
    if (kind==='voice') {
      const rate=direction*(status==='weakened'?5:10)
      action='仅在主人私聊中将语速临时'+(rate>0?'提高':'降低')+Math.abs(rate)+'%。'
      if (active||status==='weakened') preferences.voiceRate=(100+rate)/100
    }
    if (active) {
      if (kind==='busy') preferences.busy=true
      if (kind==='multi') preferences.multi=true
      if (kind==='brief') preferences.shortShares=true
      if (kind==='pace') preferences.pace=true
    }
    if (status==='observing') action='继续观察，暂不改变行为。'
    if (status==='revoked') action='已停止应用。'
    if (status==='weakened' && kind!=='voice') action='仅在本轮有明确需要时参考。'+action
    const id=hash(JSON.stringify([persona,kind,current.key])).slice(0,32)
    adjustments.push({id,kind,label,status,reason,action,evidence:count,updatedAt:at})
  }
  return {adjustments:adjustments.sort((a,b)=>b.updatedAt-a.updatedAt),preferences}
}

export function behaviorGuidance(items:readonly Adjustment[], proactive:boolean) {
  const list=items.filter(i=>i.status!=='observing'&&i.status!=='revoked'&&
    (!proactive||(i.status!=='weakened'&&['pace','brief','busy','interest'].includes(i.kind))))
  if (!list.length) return ''
  return '【可撤销的沟通调整】仅在适用时参考，以当前明确意愿、权限和原有人格为准。\n'+list.map(i=>i.action).join('\n')
}

// Read only the overview supplied by the authenticated index. Never request a day's detail here.
export function archivePreview(input:ArchiveOverview, today:string):ArchiveOverview|undefined {
  const count=(n:number)=>Number.isSafeInteger(n)&&n>=0
  const date=(s:unknown):s is string=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/u.test(s)&&s<=today&&
    Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s
  if (!input||!count(input.days)||!count(input.events)||!Array.isArray(input.recent)) return
  const {days,events,earliest,latest}=input
  const recent:ArchiveOverview['recent']=[]
  const seen=new Set<string>()
  for (const item of input.recent.slice(0,64).filter(r=>r&&date(r.day)).sort((a,b)=>b.day.localeCompare(a.day))) {
    if (seen.has(item.day)||!count(item.count)||!item.count) continue
    const summary=safeText(item.summary).replace(/(?:https?:\/\/|www\.)[^\s，。！？]+/giu,'[链接]')
      .replace(/\s+/gu,' ').trim().slice(0,160)
    recent.push({day:item.day,count:item.count,summary:summary||'当日交流 '+item.count+' 条。'})
    seen.add(item.day)
    if (recent.length===7) break
  }
  return {days,events,...(date(earliest)?{earliest}:{}),...(date(latest)?{latest}:{}),recent}
}

/** Replaying categorical evidence makes withdrawals, late receipts and restarts equivalent. */
export function createBehaviorLearning(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS companion_behavior_event (
    persona TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, signals TEXT NOT NULL, source TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(persona,id)
  );
  CREATE INDEX IF NOT EXISTS companion_behavior_time ON companion_behavior_event(persona,at);
  CREATE TABLE IF NOT EXISTS companion_behavior_boundary (persona TEXT PRIMARY KEY, at INTEGER NOT NULL);`)
  const insert=db.prepare(`INSERT OR IGNORE INTO companion_behavior_event (persona,id,at,signals)
    SELECT ?,?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM companion_behavior_boundary WHERE persona IN ('',?) AND at>=?)`)
  // Ordinary chatter must not push an active preference out of the bounded replay.
  // Only a question or a long delivery depends on the next non-withdrawn event.
  const significant="signals NOT IN ('','user','answer','share','failure')"
  db.exec(`CREATE INDEX IF NOT EXISTS companion_behavior_signal ON companion_behavior_event(persona,at)
    WHERE `+significant)
  const history=db.prepare(`WITH evidence AS (
    SELECT rowid AS seq,at,signals FROM companion_behavior_event
    WHERE persona=? AND at<=? AND at>? AND `+significant+`
    ORDER BY at DESC,rowid DESC LIMIT 4096
  ), chosen AS (
    SELECT seq FROM evidence
    UNION
    SELECT (SELECT e.rowid FROM companion_behavior_event e WHERE e.persona=? AND e.at<=?
      AND (e.at,e.rowid)>(s.at,s.seq) AND e.signals<>'' ORDER BY e.at,e.rowid LIMIT 1)
    FROM evidence s WHERE s.signals='long' OR s.signals LIKE '%,question%'
  )
  SELECT id,at,signals FROM companion_behavior_event WHERE rowid IN (SELECT seq FROM chosen)
  ORDER BY at,rowid`)
  const retract=db.prepare(`INSERT INTO companion_behavior_event (persona,id,at,signals) VALUES(?,?,?,'')
    ON CONFLICT(persona,id) DO UPDATE SET signals='',at=max(at,excluded.at)`)
  const prune=db.prepare('DELETE FROM companion_behavior_event WHERE persona=? AND at<=?')
  function write(persona:string,id:string,at:number,signals:Signal[]) {
    insert.run(persona,id,at,signals.join(','),persona,at)
  }
  function record(input:Input) {
    const {persona,scope,at,id,role}=input
    if (!valid(persona,scope,at)||!id?.trim()||!['user','assistant','share','failure'].includes(role)||!input.text?.trim()) return
    write(persona,hash('message:'+id),at,signalsFor(input))
  }
  function snapshot(persona:string,scope:string,at:number) {
    const rows=valid(persona,scope,at)?history.all(persona,at,at-HISTORY,persona,at) as unknown as Evidence[]:[]
    return project(persona,rows,at)
  }
  function dismiss(persona:string,scope:string,id:string,at:number) {
    const item=snapshot(persona,scope,at).adjustments.find(i=>i.id===id)
    if (!item||item.status==='revoked') return false
    write(persona,hash('dismiss:'+id),at,['dismiss:'+item.kind as Signal])
    return true
  }
  function forget(persona:string,scope:string,id:string,at:number) {
    if (!valid(persona,scope,at)||!id?.trim()) return
    const key=hash('message:'+id)
    retract.run(persona,key,at)
    db.prepare("UPDATE companion_behavior_event SET signals='' WHERE persona=? AND source=?").run(persona,key)
  }
  function clear(persona:string,scope:string,at:number,all=false) {
    if (!valid(persona,scope,at)) return
    db.exec('SAVEPOINT clear_behavior')
    try {
      db.prepare(`INSERT INTO companion_behavior_boundary VALUES(?,?)
        ON CONFLICT(persona) DO UPDATE SET at=max(at,excluded.at)`).run(all?'':persona,at)
      if (all) db.exec('DELETE FROM companion_behavior_event')
      else db.prepare('DELETE FROM companion_behavior_event WHERE persona=?').run(persona)
      db.exec('RELEASE clear_behavior')
    } catch (e) {
      db.exec('ROLLBACK TO clear_behavior; RELEASE clear_behavior')
      throw e
    }
  }
  return {record,snapshot,dismiss,forget,clear,
    correction(persona:string,scope:string,id:string,at:number,eventId?:string) {
      if (!valid(persona,scope,at)||!id) return
      const source=eventId?hash('message:'+eventId):''
      db.prepare(`INSERT OR IGNORE INTO companion_behavior_event(persona,id,at,signals,source)
        SELECT ?,?,?,'vision',? WHERE NOT EXISTS (SELECT 1 FROM companion_behavior_event WHERE persona=? AND id=? AND signals='')
        AND NOT EXISTS (SELECT 1 FROM companion_behavior_boundary WHERE persona IN ('',?) AND at>=?)`)
        .run(persona,hash('message:visual:'+id),at,source,persona,source,persona,at)
    },
    pause(persona:string,scope:string,at:number) {
      if (valid(persona,scope,at)) write(persona,hash('pause:'+at),at,['pause'])
    },
    tick(persona:string,scope:string,at:number) {
      if (valid(persona,scope,at)) prune.run(persona,at-HISTORY)
    },
  }
}
