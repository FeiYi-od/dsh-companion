import {useId,useLayoutEffect,useRef,useState} from 'react'
import type {LifeMap,Stop} from '../../../src/contracts/extensions.ts'
import {roomNames} from './map-geometry.ts'
import {clock,onMap,stateNames,type journeyFor} from './journey.ts'

const paths={
  fish:'M3 6 9 10Q16 3 22 12 16 21 9 14L3 18l2-6Zm14 5h.1M12 8q3 4 0 8',
  compass:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM17 7l-3 7-7 3 3-7Z',
  repo:'M6 18a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h13v14H6a2 2 0 0 0 0 4h13M8 7v6m8 4v4',
  pin:'M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  city:'M3 21V5l11-2v18M3 21h18V9h-7M7 9h3m-3 4h3m-3 4h3m7-4h1m-1 4h1',
  home:'M3 10 12 3l9 7v10H3ZM9 20v-7h6v7',
  route:'M8 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm13 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM8 6h9a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h9',
  refresh:'M20 10a8 8 0 1 0-.8 6M20 4v6h-6',
  replay:'M4 10a8.3 8.3 0 1 1 .8 6M4 4v6h6m1 0 4 2.5-4 2.5Z',
  stop:'M6 6h12v12H6z',
  expand:'m6 9 6 6 6-6',
}
export function MapIcon({name}:{name:keyof typeof paths}){
  return <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>
}

type TimelineProps={
  scene:LifeMap;journey:ReturnType<typeof journeyFor>;replay?:Stop;awake:boolean
}
type Locate={locate:(stop:Stop)=>void;selected:(stop:Stop)=>boolean}

export function StopTimeline({scene,journey,stops,replay,awake,locate,selected,located}:TimelineProps&Partial<Locate>&{stops:Stop[];located?:string}){
  const {current,next,progress,travel}=journey
  const listId=useId()
  const list=useRef<HTMLOListElement|null>(null)
  const anchor=useRef<HTMLLIElement|null>(null)
  // 地点日程是全日行程的子集。下一次到访不一定是全日的下一站。
  const priority=stops.findLast(s=>s.state==='current')??stops.find(s=>s.state==='planned'&&s.until>scene.now)
  const limit=locate?5:3
  const start=!locate&&stops.length<=limit?0:priority?stops.indexOf(priority):Math.max(0,stops.length-limit)
  const nextIndex=next?stops.indexOf(next):-1
  // 多段已取消或未执行的活动可能隔在当前与下一站之间。展开后还原完整时序。
  const preview=current&&current===priority&&nextIndex>start+2
    ?[current,...stops.slice(nextIndex,nextIndex+limit-1)]
    :stops.slice(start,start+limit)
  const [expanded,setExpanded]=useState(()=>located!==undefined&&!preview.some(s=>s.id===located))
  const collapsible=preview.length<stops.length&&!replay
  const visible=collapsible&&!expanded?preview:stops
  useLayoutEffect(()=>{
    // 只滚动时间线，回放时保持地图和键盘焦点在原位。
    const el=list.current,row=anchor.current
    if(!el)return
    if(!row){el.scrollTop=0;return}
    const top=row.getBoundingClientRect().top-el.getBoundingClientRect().top
    if(top<0||top+row.offsetHeight>el.clientHeight)el.scrollTop+=top
  },[replay?.id,replay?.from,priority?.id,located,expanded])

  const location=(s:Stop)=>s.place===scene.home?'住宅 · '+roomNames[s.room]:
    scene.places.find(p=>p.id===s.place)?.name??'未知地点'
  return <div className="dshc-timeline" data-local={!locate} data-full={expanded||!!replay}>
    {collapsible?<button type="button" className="dshc-timeline-toggle" aria-expanded={expanded}
      aria-controls={listId} onClick={()=>setExpanded(!expanded)}>
      <MapIcon name="expand"/>{expanded?'收起行程':'查看全部 '+stops.length+' 段'}
    </button>:null}
    <ol ref={list} id={listId} className="dshc-atlas-stops" aria-label={locate?'今日时间线':'地点时间线'}
      tabIndex={!locate?0:undefined}>
      {visible.map(stop=>{
        const live=stop===current,upcoming=stop===next,playing=stop===replay
        const label=live&&awake?'暂时醒着':upcoming?'下一站':stateNames[stop.state]
        const content=<>
          <span className="dshc-stop-time"><time>{clock(stop.from,scene.offset)}</time> – <time>{clock(stop.until,scene.offset)}</time></span>
          <span className="dshc-stop-state">
            {playing?<b>回放中</b>:null}
            {stop.changed?<span>已改期</span>:null}
            <span>{label}</span>
          </span>
          <strong className="dshc-stop-title">{stop.title}</strong>
          {locate?<span className="dshc-stop-place">
            <MapIcon name={stop.place===scene.home?'home':'pin'}/>{location(stop)}
          </span>:null}
          {locate&&live&&progress!==undefined?<span className="dshc-stop-progress">
            <progress value={progress} max={100} aria-label="当前活动进度"/>{progress}%
          </span>:null}
          {locate&&upcoming?<span className="dshc-stop-travel"><MapIcon name="route"/>{travel}</span>:null}
        </>
        return <li key={stop.id} ref={playing||located===stop.id?anchor:undefined} data-state={stop.state}
          data-live={live} data-next={upcoming} data-replay={playing} aria-current={live?'time':undefined}>
          {locate&&onMap(stop,scene.now)?<button className="dshc-stop" type="button" aria-pressed={selected?.(stop)}
            title={'定位到'+location(stop)} onClick={()=>locate(stop)}>{content}</button>:
            <div className="dshc-stop" data-located={located===stop.id}>{content}</div>}
        </li>
      })}
    </ol>
  </div>
}

export function JourneyPanel(props:TimelineProps&Locate){
  const {count,stops}=props.journey
  return <section className="dshc-atlas-card dshc-journey" aria-label="今日行程">
    <div className="dshc-atlas-bar">
      <h2><MapIcon name="route"/>今日行程</h2>
      <small>已记录 {count} 段</small>
    </div>
    {stops.length?<StopTimeline {...props} stops={stops}/>:<p>今天尚无日程。</p>}
  </section>
}
