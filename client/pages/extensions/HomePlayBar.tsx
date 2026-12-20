import {useEffect,useState,useRef} from 'react'
import {Button} from '../../design-system/components/index.ts'
import type {LifeMap} from '../../../src/contracts/extensions.ts'
import {currentHomeAction,homeCues} from '../../../src/contracts/home-cues.ts'
import {choices,invitations,playScope,type Invitation} from './home-play.ts'
import {arriveVisit,endVisit,pickVisit,visitRooms,visitScope,visits,visitStayMs,type Visit,type VisitSignal} from './home-visit.ts'

import type {SendHome} from './HomeJournal.tsx'
type Signal={kind:'pet'|'cheer'}
export function useHomePlay(scene:LifeMap|undefined,enabled:boolean,notify:(s:string)=>void,send?:SendHome){
  const [expanded,expand]=useState(false)
  const [round,setRound]=useState<{id:Invitation;scope:string;done?:boolean;key?:string;left?:number}|undefined>(undefined)
  const [signal,setSignal]=useState<Signal|undefined>(undefined)
  const [outing,setOuting]=useState<Visit|undefined>(undefined)
  const scope=enabled&&scene&&scene.location===scene.home?playScope(scene):''
  const remote=scope?scene?.companion:undefined
  const seen=useRef('')
  const ended=useRef('')
  const id=round?.scope===scope?round.id:undefined
  const action=id?invitations[id].action:scene?currentHomeAction(scene):'idle'
  const upset=remote?.feeling?.kind==='awake'||remote?.feeling?.kind==='annoyed'
  const asleep=action==='sleep'&&!upset
  const routeScope=visitScope(scene,enabled,!!id)
  const visit=routeScope&&outing?.scope===routeScope?outing:undefined
  const guide:VisitSignal|undefined=visit?{
    kind:'visit',visit,
    pick:room=>setOuting(old=>old===visit?pickVisit(visit,room):old),
    arrived:room=>setOuting(old=>old===visit?arriveVisit(visit,room):old),
  }:undefined
  useEffect(()=>{
    if(outing&&!visit)setOuting(undefined)
    if(visit?.phase!=='stay')return
    const timer=window.setTimeout(()=>setOuting(old=>old===visit?endVisit(visit):old),visitStayMs)
    return ()=>window.clearTimeout(timer)
  },[outing,visit])
  function beginVisit(){
    if(!scene||!routeScope||visit)return
    expand(false)
    setSignal(undefined)
    notify('')
    setOuting({scope:routeScope,origin:scene.room,phase:'choose'})
  }
  function stopVisit(){
    setOuting(old=>old&&endVisit(old))
  }
  const helpLabel=remote&&!upset&&!asleep&&id!=='bubbles'?homeCues[action][0]:undefined
  function reset(){
    setRound(undefined);expand(false);setSignal(undefined);setOuting(undefined)
  }
  useEffect(()=>{
    reset()
    notify('')
  },[scope,notify])
  useEffect(()=>{
    if(!remote||!scope)return
    const {active,touch}=remote
    if(touch?.kind==='win'&&!active){
      if(seen.current!==touch.key){
        seen.current=touch.key
        setSignal({kind:'cheer'})
        notify('五颗全中！送你一颗小星星。')
        setRound({id:'bubbles',scope,done:true})
      }
      return
    }
    if(active&&active.key===ended.current)return
    setRound(old=>active?(active.key===old?.key&&active.left===old.left?old:{id:active.id,scope,key:active.key,left:active.left}):undefined)
    if(active)expand(false)
    if(touch&&touch.key!==seen.current){
      seen.current=touch.key
      if(touch.source==='chat'){setOuting(undefined);setSignal({kind:'pet'})}
    }
  },[scope,remote,notify])
  useEffect(()=>{
    if(!round||(round.id==='bubbles'&&!round.done&&!round.key))return
    const timer=window.setTimeout(()=>{
      if(round.key)ended.current=round.key
      setRound(undefined)
      if(!round.done)notify('陪伴结束，回到原来的日程。')
    },round.done?2300:round.left??20000)
    return ()=>window.clearTimeout(timer)
  },[round,notify])
  function start(next:Invitation){
    if(!scope||asleep||upset||visit)return
    if(send)send(next)
    else setRound({id:next,scope})
    expand(false)
    notify('')
  }
  function finish(){
    if(id!=='bubbles')return
    if(send){send('win');return}
    setSignal({kind:'cheer'})
    notify('五颗全中！送你一颗小星星。')
    setRound({id,scope,done:true})
  }
  function pet(){
    if(scope&&!visit){setSignal({kind:'pet'});send?.('pet')}
  }
  function help(){
    if(!scope||!send||visit)return
    if(asleep||upset)pet()
    else if(helpLabel){notify('');send('help')}
  }
  function end(){
    if(round?.key)ended.current=round.key
    if(id&&!round?.done)send?.('stop')
    reset()
  }
  return {help,helpLabel,upset,end,available:!!scope&&!visit,bubbles:id==='bubbles'&&!round?.done,
    expanded,expand,id,start,reset,pet,finish,signal:guide??signal,asleep,
    guide,canVisit:!!routeScope,beginVisit,stopVisit}
}

type Controls=ReturnType<typeof useHomePlay>
const paths={
  pet:'M12 20S3 15 3 8.8C3 4.4 9 3 12 7c3-4 9-2.6 9 1.8C21 15 12 20 12 20Z',
  bubbles:'M15 14a6 6 0 1 1-12 0 6 6 0 1 1 12 0ZM21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM6.3 13q.3-1 1.5-1.6M18 17h3m-1.5-1.5v3',
  snack:'M3 13h18a9 8 0 0 1-18 0ZM6 9Q4 7 6 5m5 4q-2-2 0-4m4 6 6-7',
  book:'M12 6q-5-3-10-1v14q6-2 10 1 4-3 10-1V5q-5-2-10 1Zm0 0v14',
  soup:'M4 10h16v6q0 4-4 4H8q-4 0-4-4ZM2 7h20M10 4h4M1 12h3m16 0h3',
  nap:'M20 15A9 9 0 0 1 9 4 9 9 0 1 0 20 15ZM17 3v6m-3-3h6',
}
function Glyph({name}:{name:keyof typeof paths}){
  return <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
    <path d={paths[name]} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
}
export function HomePlayBar({play,end}:{play:Controls;end:()=>void}){
  if(play.guide){
    const {visit,pick}=play.guide
    const choosing=visit.phase==='choose'
    const label=choosing?'选择目的地':visit.phase==='back'?'正在沿路返回':
      visit.phase==='out'?'正在走向'+visits[visit.target][0]:
      visits[visit.target][0]+' · '+visits[visit.target][2]+'，稍后自动返回'
    return <div className="dshc-home-play dshc-home-visit" role="group" aria-label="带她走走" data-phase={visit.phase}>
      <span role="status">{label}</span>
      {visit.phase!=='back'?<button type="button" onClick={play.stopVisit}>{choosing?'取消带路':'提前结束'}</button>:null}
      {choosing?<div className="dshc-home-choices">
        {visitRooms.filter(room=>room!==visit.origin).map(room=>
          <button key={room} type="button" onClick={()=>pick(room)}>{visits[room][0]} · {visits[room][2]}</button>)}
      </div>:null}
    </div>
  }
  if(!play.available)return null
  const {id,expanded,asleep}=play
  return <div className="dshc-home-play" role="group" aria-label="小屋互动">
    <button type="button" onClick={play.pet}><Glyph name="pet"/>{play.upset?'哄一哄':asleep?'掖掖被子':'摸摸头'}</button>
    {play.helpLabel?<button type="button" onClick={play.help}>{play.helpLabel}</button>:null}
    {play.canVisit?<button type="button" onClick={play.beginVisit}>
      <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm12 13a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM9 5.5h7a3.25 3.25 0 0 1 0 6.5H8a3.25 3.25 0 0 0 0 6.5h7" fill="none" stroke="currentColor" strokeWidth="1.7"/>
      </svg>带她走走
    </button>:null}
    {id?<Button size="sm" variant="ghost" onClick={end}>结束互动</Button>:
      !asleep&&!play.upset?<button type="button" aria-expanded={expanded} onClick={()=>play.expand(!expanded)}>
        <Glyph name="bubbles"/>{expanded?'收起互动':'陪她玩'}
      </button>:null}
    {expanded&&!id&&!asleep&&!play.upset?<div className="dshc-home-choices">
      {choices.map(key=><button type="button" key={key} onClick={()=>play.start(key)}>
        <Glyph name={key}/>{invitations[key].label}
      </button>)}
    </div>:null}
  </div>
}
