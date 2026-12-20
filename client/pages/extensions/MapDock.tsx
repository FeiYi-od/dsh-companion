import {useEffect,useState,type ReactNode} from 'react'
import {MapIcon} from './JourneyPanel.tsx'
import type {VisitPlan} from './map-visits.ts'

const circuit=['site-github','npc-claude','npc-gpt','npc-grok','npc-qwen','npc-gemini','npc-doubao','home']
type Step={index:number;paused:boolean}
export function useIslandTour(plan?:VisitPlan){
  const [step,setStep]=useState<Step|undefined>(undefined)
  const ids=circuit.filter(id=>plan?.find(id))
  const count=ids.length
  const to=step&&ids[step.index]
  // 一圈回到小屋就结束。切后台保留剩余停留时间，不追赶错过的站点。
  useEffect(()=>{
    if(!step||step.paused||!to)return
    let timer=0,remaining=6200,started=0
    const sync=()=>{
      window.clearTimeout(timer)
      if(document.hidden){
        if(started)remaining=Math.max(0,remaining-(performance.now()-started))
        started=0
        return
      }
      started=performance.now()
      timer=window.setTimeout(()=>setStep(old=>old===step?
        (old.index+1<count?{index:old.index+1,paused:false}:undefined):old),remaining)
    }
    document.addEventListener('visibilitychange',sync)
    sync()
    return ()=>{window.clearTimeout(timer);document.removeEventListener('visibilitychange',sync)}
  },[step,count,to])
  const stop=()=>setStep(undefined)
  const tour=step&&to?{from:ids[step.index-1]??'home',to,paused:step.paused,index:step.index,count}:undefined
  return {tour,stop,start:()=>setStep({index:0,paused:false}),
    controls:tour?<div className="dshc-tour-controls">
      <span>{tour.index+1} / {count}</span>
      <button type="button" onClick={()=>setStep({index:tour.index,paused:!tour.paused})}>{tour.paused?'继续巡游':'暂停巡游'}</button>
      <button type="button" disabled={tour.index+1===count} onClick={()=>setStep({index:tour.index+1,paused:tour.paused})}>下一岛</button>
      <button type="button" onClick={stop}><MapIcon name="stop"/>结束巡游</button>
    </div>:null}
}

export function MapDock({plan,islands,explore,repository,locate,next,enter,play,cruise,fish}:{
  fish:boolean;plan:VisitPlan|undefined;islands:boolean;explore:()=>void;repository:()=>void;locate:()=>void
  next:(()=>void)|undefined;enter:()=>void;play:ReactNode;cruise:ReturnType<typeof useIslandTour>
}){
  const [feeding,setFeeding]=useState(false)
  useEffect(()=>{
    if(!feeding)return
    const timer=window.setTimeout(()=>setFeeding(false),5500)
    return ()=>window.clearTimeout(timer)
  },[feeding])
  useEffect(()=>setFeeding(false),[islands,fish])
  return <div className="dshc-map-dock" role="group" aria-label="地图互动">
    <button type="button" onClick={locate}><MapIcon name="pin"/>回到角色</button>
    {cruise.controls??<>
      {islands||!next?null:<button type="button" onClick={next}><MapIcon name="route"/>定位下一站</button>}
      {!islands?<button type="button" onClick={enter}><MapIcon name="home"/>回家看看</button>:null}
      {plan&&plan.data.places.length>1?<button type="button" onClick={explore}>
        <MapIcon name="compass"/>{islands?'沿桥巡游':'探索邻岛'}</button>:null}
      {plan?.find('site-github')?<button type="button" onClick={repository}><MapIcon name="repo"/>仓库足迹</button>:null}
      {fish?<button type="button" className="dshc-feed-koi" disabled={feeding} onClick={e=>{
        const canvas=e.currentTarget.closest('.dshc-lens-panel')?.querySelector('canvas.dshc-atlas-motion')
        if(!(canvas instanceof HTMLCanvasElement))return
        canvas.dataset.meal=String(performance.now())
        setFeeding(true)
      }}><MapIcon name="fish"/>{feeding?'锦鲤进食中':'喂鱼'}</button>:null}
      {islands?play:null}
    </>}
  </div>
}
