import {useEffect,useRef,useState} from 'react'
import type {ExtensionReply,LifeMap} from '../../../src/contracts/extensions.ts'
import {homeLabels,homeTones,type HomePoke,type SleepMode,type HomeOp,type HomeState} from '../../../src/contracts/home.ts'
import {call,type AnyTransport} from '../../api/transport.ts'
import {Button} from '../../design-system/components/index.ts'

export type SendHome=(op:HomeOp,enabled?:boolean|SleepMode,poke?:HomePoke)=>void

// 长轮询只回一个变更标志。没有互动时不重复读头像、地标和日历。
export function useHomeSync(
  transport:AnyTransport,revision:number,scene:LifeMap|undefined,enabled:boolean,
  update:(fn:(current:LifeMap|undefined)=>LifeMap|undefined)=>void,refresh:()=>Promise<void>,
){
  const [error,setError]=useState('')
  const home=scene?.companion
  const latest=useRef(refresh)
  useEffect(()=>{latest.current=refresh})
  const inflight=useRef(false)
  const cursor=enabled?home?.cursor:undefined
  useEffect(()=>{setError('')},[home?.scope])
  useEffect(()=>{
    if(!cursor)return
    let closed=false,pending=false,timer=0,refreshTimer=0
    const run=async()=>{
      if(closed||pending||document.hidden)return
      pending=true
      let delay=1000
      try{
        const result=await call<ExtensionReply>(transport,'extensions',{action:'home-watch',cursor,revision})
        if(closed||document.hidden)return
        if(result.ok&&result.changed){
          // 本机操作的响应会直接带回最新状态，合并同一事件的两个回执。
          refreshTimer=window.setTimeout(()=>{
            if(!closed&&!document.hidden&&!inflight.current)void latest.current()
          },200)
        }else if(!result.ok)delay=15000
      }catch{delay=12000}
      finally{
        pending=false
        if(!closed&&!document.hidden)timer=window.setTimeout(run,delay)
      }
    }
    function visibility(){
      window.clearTimeout(timer)
      window.clearTimeout(refreshTimer)
      if(!document.hidden)void run()
    }
    document.addEventListener('visibilitychange',visibility)
    void run()
    return ()=>{closed=true;window.clearTimeout(timer);window.clearTimeout(refreshTimer);document.removeEventListener('visibilitychange',visibility)}
  },[transport,cursor,revision])
  const state=useRef(home)
  useEffect(()=>{state.current=home},[home])
  const queue=useRef<{op:HomeOp;value?:boolean|SleepMode;scope:string;key?:string;at:number;pokes?:HomePoke[]}[]>([])
  const timer=useRef(0)
  useEffect(()=>{
    const cancel=()=>{window.clearTimeout(timer.current);timer.current=0;queue.current=[]}
    document.addEventListener('visibilitychange',cancel)
    return ()=>{cancel();document.removeEventListener('visibilitychange',cancel)}
  },[home?.scope,enabled,revision])
  async function drain(){
    if(inflight.current)return
    inflight.current=true
    try{
      while(queue.current.length){
        const req=queue.current.shift()!,base=state.current
        if(!base||req.scope!==base.scope||performance.now()-req.at>2400||document.hidden)continue
        if(req.key!==base.active?.key&&req.op!=='remember'&&req.op!=='link')continue
        const result=await call<ExtensionReply>(transport,'extensions',{
          action:'home-act',op:req.op,revision,scope:req.scope,cursor:base.cursor,key:req.key,
          pokes:req.pokes,enabled:req.value,confirm:req.op==='clear'||(req.op==='remember'&&req.value===false),
        })
        if(result.ok&&result.companion){
          const next=result.companion
          if(state.current?.scope!==next.scope||state.current.cursor!==base.cursor)continue
          state.current=next
          update(current=>current?.companion?.scope===next.scope&&current.companion.cursor===base.cursor?
            {...current,companion:next}:current)
        }else{
          queue.current=[]
          setError(result.ok?'未收到互动状态，请刷新。':result.reason)
          await latest.current()
        }
      }
    }catch{
      queue.current=[]
      setError('未能确认这次互动，刷新后可核对结果。')
    }finally{inflight.current=false}
  }
  function send(op:HomeOp,value?:boolean|SleepMode,poke?:HomePoke){
    if(!home||queue.current.length>=10)return
    setError('')
    const last=queue.current.at(-1)
    if(op==='poke'&&poke&&last?.pokes&&last.pokes.length<6&&last.key===home.active?.key){
      last.pokes.push(poke)
      return
    }
    queue.current.push({op,at:performance.now(),scope:home.scope,...(value===undefined?{}:{value}),
      ...(home.active?{key:home.active.key}:{}),...(poke?{pokes:[poke]}:{})})
    if(op==='poke'){
      if(!timer.current)timer.current=window.setTimeout(()=>{timer.current=0;void drain()},85)
    }else{
      window.clearTimeout(timer.current);timer.current=0;void drain()
    }
  }
  useEffect(()=>{
    const active=home?.active
    if(!active||!enabled)return
    const timer=window.setTimeout(()=>{
      update(current=>{
        if(current?.companion?.active!==active)return current
        const {active:_,feeling:__,...rest}=current.companion
        return {...current,companion:rest}
      })
    },active.left)
    return ()=>window.clearTimeout(timer)
  },[home?.active,enabled,update])
  useEffect(()=>{
    const feeling=home?.feeling
    if(!feeling||!enabled)return
    const timer=window.setTimeout(()=>{
      update(current=>{
        if(current?.companion?.feeling?.key!==feeling.key)return current
        const {feeling:_,...rest}=current.companion
        return {...current,companion:rest}
      })
    },feeling.left)
    return ()=>window.clearTimeout(timer)
  },[home?.feeling,enabled,update])
  return {send:home&&enabled?send:undefined,error}
}

function displayTime(at:number){
  const d=new Date(at),pad=(n:number)=>String(n).padStart(2,'0')
  return (d.getMonth()+1)+'/'+d.getDate()+' '+pad(d.getHours())+':'+pad(d.getMinutes())
}
export function HomeJournal({home,send}:{home:HomeState;send:SendHome}){
  const [confirm,setConfirm]=useState<'remember'|'clear'|undefined>(undefined)
  const entries=home.recent
  const last=entries.at(0)
  useEffect(()=>setConfirm(undefined),[home.scope,home.cursor])
  return <details className="dshc-home-journal">
    <summary>小屋时光 <span>{homeTones[home.tone]}</span>
      <small>{!home.remember?'记录已关':last?homeLabels[last.kind]+' · '+displayTime(last.at):'还没有互动'}</small>
    </summary>
    <div className="dshc-atlas-line">
      <label><input type="checkbox" checked={home.linked} onChange={()=>send('link',!home.linked)}/> 私聊联动</label>
      <label><input type="checkbox" checked={home.remember} onChange={()=>home.remember?setConfirm('remember'):send('remember',true)}/> 记住互动</label>
      <label><input type="checkbox" checked={home.bond} onChange={()=>send('bond',!home.bond)}/> 互动影响好感</label>
      <label>连点反应<select className="dshc-atlas-select" value={home.sensitivity} onChange={e=>send('sensitivity',e.currentTarget.value as SleepMode)}>
        <option value="light">浅眠 · 3 下醒</option><option value="normal">普通 · 4 下醒</option>
        <option value="deep">熟睡 · 6 下醒</option><option value="off">关闭打扰</option>
      </select></label>
      {entries.length?<Button variant="ghost" size="sm" onClick={()=>setConfirm('clear')}>清空记录</Button>:null}
    </div>
    {confirm?<div className="dshc-atlas-line" role="group" aria-label="确认清空">
      <small>{confirm==='remember'?'关闭将同时删除当前角色的互动记录。':'删除当前角色的全部小屋记录？'}</small>
      <Button variant="ghost" size="sm" onClick={()=>setConfirm(undefined)}>取消</Button>
      <Button size="sm" onClick={()=>send(confirm,false)}>确认清空</Button>
    </div>:null}
    <div className="dshc-home-policy">
      {home.sensitivity!=='off'?<span>4 秒内连点可能吵醒她，清醒时连点 5 下会让她不高兴。</span>:null}
      <span>{home.bond?'帮忙增加好感，反复打扰会扣好感。两项各冷却 20 分钟，每天最多增加 2 点、扣 4 点。':'互动不改变好感。'}</span>
      <span>{home.linked?'主人私聊可发起邀请、提及近期互动。':'私聊联动已关闭。'}
        {home.remember?'保留近 7 天最多 24 条，按本机时间显示。':'不保存新记录。'}</span>
    </div>
    {entries.length?<ol>{entries.map((entry,index)=><li key={entry.at+'-'+index}>
      <time dateTime={new Date(entry.at).toISOString()}>{displayTime(entry.at)}</time>
      <strong>{homeLabels[entry.kind]}</strong><small>{entry.source==='chat'?'主人私聊':'住宅'}</small>
    </li>)}</ol>:null}
  </details>
}
