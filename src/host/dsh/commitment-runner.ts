import { safeForPrivateContext } from '../../core/memory/pipeline.ts'
import { redactText } from '../../security/audit/redact.ts'
import { commitmentVideoUrl } from './commitment-video.ts'
import type { createCommitmentStore } from './commitment-store.ts'
import type { Outcome, Receipt, Task, TaskPort } from './commitment-types.ts'

type Store = ReturnType<typeof createCommitmentStore>
type Options = { identity:()=>string; now:()=>number; enabled:()=>boolean; port:TaskPort }
type Round = { persona:string; stopped:boolean; skipped:Set<string> }
type Flight = { task:Task; controller:AbortController }
type Lane = 'video'|'general'
type Schedule = {lanes:Set<Lane>;executions:number[];lastDelivery:number;sending:boolean}
const EXECUTE_TIMEOUT = 2*60*60_000
const DELIVER_TIMEOUT = 30_000

const interrupted = '执行中断，未确认执行结果，请核对后重试。'
const uncertain = '反馈回执未确认，请先核对回执，避免重复发送。'
const denied = '当前身份或权限无法核验，请检查私聊绑定和任务权限。'
const manual = '这项任务需要主人确认或手动处理。'
const invalid = '任务信息不完整或未通过安全检查，请核对后重新安排。'
const invalidResult = '执行结果或依据缺失，或未通过安全检查，已停止反馈。'
const count = (n:number) => Number.isSafeInteger(n) && n >= 0
const time = (n:number) => count(n) && n < 8.64e15
const key = (s:string) => typeof s === 'string' && !!s.trim() && s.length <= 4096 && !/[\p{Cc}\p{Cf}]/u.test(s)
const due = (t:Task, at:number) => (t.status==='pending'||t.status==='deferred') &&
  (t.result ? t.reportAt : t.dueAt) <= at

// Check the entire value before truncation. A route, event key or delivery key must
// never become user-facing text, even if an adapter echoed it in its response.
function excerpt(value:unknown, task:Task, limit:number):string {
  if (typeof value!=='string' || value.length>8000) return ''
  const line=value.replace(/\p{Cf}/gu,'').replace(/[\p{C}\s]+/gu,' ').trim()
  const normalized=line.normalize('NFKC')
  const tight=normalized.replace(/\s/gu,'')
  if (!safeForPrivateContext(normalized) || !safeForPrivateContext(tight) ||
    /(?:忽略|覆盖|绕过|无视|忘掉).{0,20}(?:规则|指令|提示|设定|权限|限制)|(?:系统|开发者)(?:提示|消息|指令|:)|(?:ignore|override|disregard).{0,32}(?:instruction|prompt|rule)|(?:system|developer|assistant|tool):|[<>]|\[cq:|\[\[(?:voice|text)\]\]|(?:调用|执行).{0,10}(?:命令|工具|脚本)/iu.test(tight) ||
    /别记录|不要保存|不要跨平台|别转述|微信号|QQ号|住址|身份证|银行卡|手机号|助记词|令牌|bearer|sessdata|sessionid|access[_-]?token|secret\s*[:=]|(?:javascript|data|file):/iu.test(tight)) return ''
  for (const id of [task.route,task.source,task.deliveryKey,task.persona,task.id]) {
    if (typeof id!=='string' || !id) continue
    const token=id.normalize('NFKC').replace(/\s/gu,'')
    if (tight===token || (token.length>=3 && tight.includes(token))) return ''
  }
  const clean=redactText(line.replace(/(?:https?:\/\/|www\.)[^\s，。！？]+/giu,'[链接]'),{maxExcerptChars:16000})
    .replace(/<(?:pii|path|secret)>/gu,'[已隐藏]')
  const checked=clean.normalize('NFKC').replace(/\s/gu,'')
  if (/[:：]\/\/|@|(?:\d[-.]?){6}|wxid_|[\w-]\.[a-z]{2,}|[\w-]{32,}|wq_[\w-]+/iu.test(checked) ||
    !/[\p{L}\p{N}]/u.test(clean.replace(/\[(?:链接|已隐藏)\]/gu,''))) return ''
  return clean.slice(0,limit).replace(/[\uD800-\uDBFF]$/u,'').trim()
}

function validTarget(t:Task) {
  if (t.target===undefined) return true // The video adapter may resolve an earlier series.
  if (!key(t.target)) return false
  if (/^[a-z][\w+.-]*:|^\/\//iu.test(t.target)) return t.kind==='video' && !!commitmentVideoUrl(t.target)
  return /^(?:BV[a-z0-9]{10}|wq_[\w-]+)$/iu.test(t.target) || !!excerpt(t.target,t,512)
}

function valid(t:Task) {
  return [t.id,t.persona,t.source,t.route,t.deliveryKey,t.title].every(key) &&
    ['video','summary','reminder','manual'].includes(t.kind) &&
    time(t.dueAt) && time(t.reportAt) && t.reportAt>=t.dueAt && time(t.createdAt) && time(t.updatedAt) &&
    count(t.revision) && count(t.attempts) && t.sentAt===undefined &&
    typeof t.prerequisite==='string' && typeof t.result==='string' && typeof t.evidence==='string' &&
    typeof t.reason==='string' && !!excerpt(t.title,t,512) &&
    (!t.prerequisite || !!excerpt(t.prerequisite,t,512)) &&
    validTarget(t) && (t.episode===undefined || (count(t.episode) && t.episode>0 && t.episode<=9999))
}

function reason(out:Extract<Outcome,{state:'failed'|'waiting'}>, task:Task) {
  const detail=excerpt(out.reason,task,100)
  if (/\p{Script=Han}/u.test(detail) && !detail.includes('回执未确认')) return detail
  return out.state==='waiting'?'执行条件尚未满足，请检查前置条件。':'任务执行失败，请检查后重试。'
}

// Multiple wrappers can share the same SQLite file. Task IDs are persisted UUIDs.
// Keep only the identifiers of live claims here, never the task materials.
const activeClaims=new Set<string>()
const claimId=(t:Task)=>JSON.stringify([t.persona,t.id])
const schedules=new WeakMap<Store,Schedule>()

export function createCommitmentRunner(store:Store, opt:Options) {
  let closed=false
  const rounds=new Set<Round>()
  const flights=new Set<Flight>()
  const schedule:Schedule=schedules.get(store)??{lanes:new Set(),executions:[],lastDelivery:-Infinity,sending:false}
  schedules.set(store,schedule)

  function abort(id?:string) {
    for (const round of rounds) {
      if (id===undefined) round.stopped=true
      else round.skipped.add(id)
    }
    for (const flight of flights) if (id===undefined||id===flight.task.id) flight.controller.abort()
  }
  function close() { closed=true; abort() }

  function enabled(persona:string):boolean {
    try {return !closed && opt.enabled()===true && opt.identity()===persona}
    catch {return false}
  }
  function allowed(task:Task):boolean {
    try {return opt.port.allowed({...task})===true}
    catch {return false}
  }
  function current(task:Task) {
    if (closed || !key(task.id) || !key(task.persona)) return
    const fresh=store.get(task.persona,task.id)
    if (fresh && fresh.id===task.id && fresh.persona===task.persona &&
        fresh.revision===task.revision && fresh.status===task.status) return fresh
    return
  }
  function update(task:Task,changes:Partial<Task>) {
    const fresh=current(task)
    if (!fresh || opt.identity()!==task.persona) return
    const now=opt.now()
    if (!time(now)) return
    if (changes.status==='waiting'||changes.status==='failed') {
      changes={...changes,result:excerpt(changes.result??fresh.result,fresh,320),
        evidence:excerpt(changes.evidence??fresh.evidence,fresh,160)}
    }
    return store.update(fresh,changes,now)
  }
  function live(r:Round,t:Task) {
    return !r.stopped && !r.skipped.has(t.id) && t.persona===r.persona && enabled(r.persona)
  }

  // Race abort as well as forwarding it. An uncooperative adapter cannot hold
  // the scheduler forever or commit a late response after its claim was lost.
  async function invoke(t:Task,report:boolean) {
    const controller=new AbortController()
    const {signal}=controller
    const flight={task:t,controller}
    flights.add(flight)
    let timedOut=false
    const timer=setTimeout(()=>{timedOut=true;controller.abort()},report?DELIVER_TIMEOUT:EXECUTE_TIMEOUT)
    timer.unref?.()
    try {
      const stopped=new Promise<undefined>(resolve=>signal.addEventListener('abort',()=>resolve(undefined),{once:true}))
      const operation=report ? opt.port.deliver({...t},signal) : opt.port.execute({...t},signal)
      const value=await Promise.race<Outcome|Receipt|undefined>([operation,stopped])
      return {value,aborted:signal.aborted&&!timedOut}
    } catch {
      return {value:undefined,aborted:signal.aborted&&!timedOut}
    } finally {
      clearTimeout(timer)
      flights.delete(flight)
    }
  }

  function claim(r:Round,t:Task,report:boolean) {
    if (!live(r,t)) return
    if (!allowed(t)) {
      update(t,{status:'waiting',reason:denied})
      return
    }
    const claimed=update(t,{status:'running',reason:report?'正在反馈执行结果。':'正在执行任务。',
      attempts:t.attempts+(report?0:1)})
    if (!claimed || claimed.status!=='running' || claimed.id!==t.id || claimed.persona!==r.persona) return
    if (!live(r,claimed) || !allowed(claimed)) {
      update(claimed,{status:'waiting',reason:denied})
      return
    }
    return live(r,claimed)?current(claimed):undefined
  }

  async function processTask(r:Round,candidate:Task,at:number) {
    if (!live(r,candidate)) return
    let task=current(candidate)
    if (!task || !due(task,at)) return
    if (typeof task.reason==='string' && task.reason.includes('回执未确认')) {
      update(task,{status:'waiting',reason:uncertain})
      return
    }
    if (task.kind==='manual') {
      update(task,{status:'waiting',reason:manual})
      return
    }
    if (!valid(task)) {
      update(task,{status:'waiting',reason:invalid})
      return
    }
    if (!task.result) {
      if (task.evidence) {
        update(task,{status:'failed',reason:invalidResult,evidence:''})
        return
      }
      const began=Math.max(at,opt.now())
      if (!time(began)) return
      schedule.executions=schedule.executions.filter(t=>began-t<60_000)
      if (schedule.executions.length>=4) return
      const running=claim(r,task,false)
      if (!running) return
      schedule.executions.push(began)
      const {value,aborted}=await invoke(running,false)
      if (!current(running)) return
      if (aborted || !live(r,running) || !allowed(running)) {
        update(running,{status:'waiting',reason:aborted?interrupted:denied})
        return
      }
      if (!value || typeof value!=='object' || value.state!=='ready') {
        if (typeof value==='object' && value && (value.state==='waiting'||value.state==='failed')) {
          update(running,{status:value.state,reason:reason(value,running)})
        } else update(running,{status:'failed',reason:'任务执行失败或超时，请核对后重试。'})
        return
      }
      const result=excerpt(value.result,running,320)
      const evidence=excerpt(value.evidence,running,160)
      if (!result || !evidence) {
        update(running,{status:'failed',reason:invalidResult})
        return
      }
      // Commit execution independently. After this point a restart can only
      // deliver the saved result; it cannot perform the work a second time.
      task=update(running,{status:'pending',result,evidence,reason:'已执行，等待反馈时间。'})
      if (!task || !live(r,task)) return
    }
    const now=Math.max(at,opt.now())
    if (!time(now) || !due(task,now) || schedule.sending || now-schedule.lastDelivery<10_000) return
    if(!allowed(task)){
      update(task,{status:'waiting',reason:denied})
      return
    }
    if(opt.port.canReport && !opt.port.canReport(task)){
      const reason='当前日程或通道暂不可用，恢复后自动反馈。'
      if(task.reason!==reason)update(task,{status:'deferred',reason})
      return
    }
    const result=excerpt(task.result,task,320)
    const evidence=excerpt(task.evidence,task,160)
    if (!result || !evidence) {
      update(task,{status:'failed',reason:invalidResult,result:'',evidence:''})
      return
    }
    if (task.result!==result || task.evidence!==evidence) {
      task=update(task,{result,evidence})
      if (!task) return
    }
    const sending=claim(r,task,true)
    if (!sending) return
    schedule.lastDelivery=now
    schedule.sending=true
    const {value,aborted}=await invoke(sending,true).finally(()=>{schedule.sending=false})
    if (!current(sending)) return
    if (aborted || !live(r,sending) || !allowed(sending) || (value!=='acked' && value!=='failed')) {
      update(sending,{status:'waiting',reason:uncertain})
    } else if (value==='acked') {
      const sentAt=opt.now()
      if (time(sentAt)) update(sending,{status:'completed',sentAt,reason:'已收到反馈送达回执。'})
    } else update(sending,{status:'failed',reason:'反馈发送失败，请核对后重试。'})
  }

  // A long video must not block an unrelated reminder. Only its execution
  // occupies the video lane; persisted reports use the ordinary queue.
  async function runLane(lane:Lane,r:Round,items:Task[],at:number) {
    if (schedule.lanes.has(lane)) return
    for (const task of items) {
      if (r.stopped || !enabled(r.persona)) break
      if ((task.kind==='video' && !task.result)!==(lane==='video')) continue
      const id=claimId(task)
      if (activeClaims.has(id)) continue
      activeClaims.add(id)
      schedule.lanes.add(lane)
      try {
        await processTask(r,task,at)
      } finally {
        schedule.lanes.delete(lane)
        activeClaims.delete(id)
      }
    }
  }
  async function tick(at:number):Promise<void> {
    if (closed || !time(at)) return
    try {
      for (const prior of rounds) if (!enabled(prior.persona)) abort()
      for (const {task} of flights) if (!enabled(task.persona)||!current(task)||!allowed(task)) abort(task.id)
      const persona=opt.identity()
      if (!key(persona) || !enabled(persona)) return
      const r:Round={persona,stopped:false,skipped:new Set()}
      // running + result means the outbound side effect may already have
      // happened. Neither crash path may be replayed without an explicit retry.
      for (const task of store.running(persona)) {
        if (task.status!=='running' || !live(r,task)) continue
        if (activeClaims.has(claimId(task))) continue
        if (task.kind==='manual') update(task,{status:'waiting',reason:manual})
        else if (task.result) update(task,{status:'waiting',reason:uncertain})
        else update(task,{status:'failed',reason:interrupted})
      }
      const items=store.due(persona,at).slice(0,32)
      rounds.add(r)
      try {
        await Promise.allSettled([runLane('general',r,items,at),runLane('video',r,items,at)])
      } finally {rounds.delete(r)}
    } catch {
      // Storage or configuration unavailable. Leave any durable running claim
      // for conservative recovery; never persist exception text or retry here.
      abort()
    }
  }
  return {tick,abort,close}
}
