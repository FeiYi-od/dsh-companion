import type {DatabaseSync} from 'node:sqlite'
import type {ComputeBudget, ComputeSnapshot, ComputeTask} from '../../contracts/compute.ts'
import {createComputeBudget} from './compute-budget.ts'
import {createComputeQueue} from './compute-queue.ts'
import {validUsageModel} from './token-usage.ts'
import {withUsageTask} from './compute-usage.ts'
import type {ModelRoutePolicy, ModelRouteStore} from './model-routing.ts'

type MediaModels=Partial<Record<'asr'|'tts'|'image',string>>
type Options={gpu?:boolean,interactive?:boolean,signal?:AbortSignal|undefined}
export type RunCompute=<T>(task:ComputeTask, work:()=>Promise<T>, opts?:Options)=>Promise<T>

// Do not infer approval to use a cloud model from an absent local model.
// Only these aliases inherit an existing policy, including its fallback order.
export function computeRoute(store:ModelRouteStore,task:ComputeTask):ModelRoutePolicy|undefined {
  switch(task){
    case 'chat':return store.select('chat')
    case 'proactive':return store.select('proactive')??store.select('chat')
    case 'memory':return store.select('memory')
    case 'review':return store.select('review')??store.select('chat')??store.selectDefault()
    case 'schedule':return store.select('schedule')??store.select('proactive')??store.select('chat')??store.selectDefault()
    case 'repair':return store.select('repair')??store.selectWriting()??store.select('chat')??store.selectDefault()
    case 'vision':return store.select('vision')
    case 'video':return store.select('video')
    case 'writing':return store.selectWriting()
    default:return undefined
  }
}

export function localInference(policy:ModelRoutePolicy|undefined){
  if(!policy)return false
  if(/^(ollama|lmstudio|local|llamacpp|vllm|lm-studio)(?:$|[-_])/i.test(policy.provider))return true
  if(!policy.baseUrl)return false
  try{
    const host=new URL(policy.baseUrl).hostname
    return /^(?:localhost$|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[::1\]$|\[f[cd][a-f\d]{2}:)|\.local$/iu.test(host)
  }catch{return false}
}

function safeModel(value:string|undefined){
  return value && validUsageModel("local",value) && !/^[a-z]:\//iu.test(value) && /^[\p{L}\d_.:/@-]{1,130}$/u.test(value) && !/(:\/\/|(?:^|\/)(sk-|key-|gh[pousr]_|github_pat_))/iu.test(value)
    ?value:undefined
}

// Limits apply to the plugin connection, never to other SQLite users of the host.
// A smaller pager evicts old pages on demand. No changes to durability or recall.
export function createPageBudget(db:DatabaseSync){
  let limit=0
  return (budget:ComputeBudget)=>{
    const next=Math.max(512,Math.min(12288,Math.round(budget.cacheMiB*1024)))
    if(next===limit||!db.isOpen||db.isTransaction)return
    try{
      db.exec('PRAGMA main.cache_size=-'+next)
      if(next<limit||budget.pressure)db.exec('PRAGMA shrink_memory')
      limit=next
    }catch{/* cache hints are optional */}
  }
}

export function createComputeRuntime(db:DatabaseSync,store:ModelRouteStore,
  monitor:ReturnType<typeof createComputeBudget>=createComputeBudget()){
  const adjust=createPageBudget(db)
  const turnHolds=new Map<string,{turn:number,release:()=>void}>()
  const select=(task:ComputeTask)=>computeRoute(store,task)
  const refresh=()=>{
    const current=monitor.read()
    adjust(current)
    return current
  }
  const queue=createComputeQueue(refresh)
  refresh()
  const timer=setInterval(refresh,30_000)
  timer.unref()
  const run:RunCompute=(task,work,opts)=>{
    const gpu=opts?.gpu??localInference(select(task))
    return queue.run(task,()=>withUsageTask(task,work),{...opts,gpu})
  }
  function snapshot(media:MediaModels):ComputeSnapshot{
    const routes:ComputeSnapshot['routes']=[]
    const plan=store.read()
    const catalog:ModelRouteStore={...store,select:key=>plan[key],read:()=>plan}
    for(const task of ['chat','proactive','memory','review','schedule','vision','video','writing','repair'] as const){
      const route=computeRoute(catalog,task)
      const model=safeModel(route?.model)
      if(model)routes.push({task,model})
    }
    for(const task of ['tts','asr','image'] as const){
      const model=safeModel(media[task])
      if(model)routes.push({task,model})
    }
    return {live:true,budget:refresh(),queue:queue.snapshot(),routes}
  }
  let disposed=false
  return {run,select,snapshot,budget:monitor.read,
    // The DSH agent keeps ownership of streamed tool calls. Reserve capacity
    // from actual turn start to end, not just during the followup enqueue.
    turn(sid:string,turn:number,start:boolean){
      if(disposed)return
      const old=turnHolds.get(sid)
      if(!start){if(old?.turn===turn)old.release();return}
      if(old?.turn===turn)return
      const done=queue.interactive()
      old?.release()
      const release=()=>{
        clearTimeout(expire)
        turnHolds.delete(sid)
        done()
      }
      const expire=setTimeout(release,5*60_000)
      expire.unref()
      turnHolds.set(sid,{turn,release})
    },
    dispose(){
      disposed=true
      clearInterval(timer)
      queue.dispose()
      for(const hold of turnHolds.values())hold.release()
      monitor.dispose()
    },
  }
}
