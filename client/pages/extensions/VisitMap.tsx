import {useLayoutEffect,useRef,type ReactNode} from 'react'
import type {LifeMap} from '../../../src/contracts/extensions.ts'
import {Button} from '../../design-system/components/index.ts'
import {MapAvatar} from './Atlas.tsx'
import type {useIslandTour} from './MapDock.tsx'
import {MapIcon} from './JourneyPanel.tsx'
import {clock} from './journey.ts'
import {pointsOf,position,visitNetwork,walk,type Point,type VisitPlace,type VisitPlan} from './map-visits.ts'
import {VisitLandscape} from './VisitLandscape.tsx'

type Picker={plan:VisitPlan;pick:(id:string)=>void}
type Motion='auto'|'eco'|'off'

export function VisitPicker({plan,selected,pick}:Picker&{selected?:string}){
  return <select className="dshc-atlas-select dshc-visit-picker" aria-label="选择好友" title="选择好友查看路线"
    value={plan.friends.some(p=>p.id===selected)?selected:''} onChange={e=>pick(e.currentTarget.value)}>
    <option value="" disabled>好友</option>
    {plan.friends.map(p=><option key={p.id} value={p.id}>
      {p.name} · {p.home}
    </option>)}
  </select>
}

// 只在目标或快照位置改变时走一段。预览绝不改变引擎时间，也不会在刷新时循环播放。
function Traveler({line,fraction,phase,motion,avatar,paused}:{paused:boolean;line:Point[];fraction:number;phase:string;motion:Motion;avatar?:string}){
  const pin=useRef<HTMLDivElement|null>(null)
  const moving=useRef<Animation|undefined>(undefined)
  const previous=useRef<number|undefined>(undefined)
  const path=pointsOf(line)
  useLayoutEffect(()=>{
    const el=pin.current,old=previous.current
    previous.current=fraction
    if(!el||motion!=='auto'||document.hidden)return
    const reduced=window.matchMedia('(prefers-reduced-motion: reduce)')
    const root=el.closest('.dshc-root')
    const disabled=()=>reduced.matches||root?.getAttribute('data-dshc-motion')==='reduced'
    if(disabled())return
    const start=old??(phase==='returning'||phase==='visiting'?1:0)
    const {frames,length}=walk(line,start,fraction)
    if(!length)return
    const animation=el.animate(frames,{duration:Math.max(280,Math.min(4200,length*10)),easing:'linear'})
    moving.current=animation
    const stop=()=>{if(disabled())animation.cancel();else if(document.hidden)animation.pause();else if(el.dataset.paused!=='true')animation.play()}
    const observer=new MutationObserver(stop)
    if(root)observer.observe(root,{attributeFilter:['data-dshc-motion']})
    reduced.addEventListener('change',stop)
    document.addEventListener('visibilitychange',stop)
    return ()=>{
      observer.disconnect()
      reduced.removeEventListener('change',stop)
      document.removeEventListener('visibilitychange',stop)
      moving.current=undefined
      animation.cancel()
    }
  },[path,fraction,motion,phase])
  useLayoutEffect(()=>{
    const animation=moving.current
    if(!animation||animation.playState==='finished'||animation.playState==='idle')return
    if(paused)animation.pause()
    else if(!document.hidden)animation.play()
  },[paused,path,fraction,motion,phase])
  const {left,top}=walk(line,fraction,fraction).frames[0]!
  return <div className="dshc-atlas-pin" ref={pin} data-paused={paused} style={{left,top}} data-preview={phase==='preview'}
    role="img" aria-label={phase==='preview'?'预览位置':'实时位置'}><MapAvatar src={avatar}/></div>
}

type View=Picker&{
  scene:LifeMap;destination:VisitPlace;replay:ReactNode;tour:ReturnType<typeof useIslandTour>['tour']
}

// 同一座建筑在日程、实况、巡游和单点预览中共用一个入口。
export function islandView({scene,plan,destination,pick,replay,tour}:View){
  const {data,today,live}=plan
  const current=!replay&&!tour&&live===destination?plan.current:undefined
  const phase=current?.phase??'preview'
  const progress=Math.max(0,Math.min(1,current?.progress??1))
  const returning=phase==='returning'
  const fraction=returning?1-progress:phase==='going'?progress:1
  const overview=destination.id==='home'&&!tour
  const network=visitNetwork(data,tour?.from)
  const line=overview?undefined:network.paths.get(destination.id)
  const visible=new Set(['home',destination.id,...today.map(t=>t.id)])
  if(live)visible.add(live.id)
  const places=overview||tour?data.places:data.places.filter(p=>visible.has(p.id))
  const label=overview?'星海邻岛':tour?'巡游预览':replay?'足迹回放':phase==='preview'?'路线预览':phase==='going'?'实时 · 前往':returning?'实时 · 返程':
    destination.id==='site-github'?'实时 · 浏览中':'实时 · 拜访中'
  const address=destination.id==='home'?destination.home:destination.name+' · '+destination.home
  const status=<div className="dshc-atlas-bar dshc-visit-status">
    <div className="dshc-atlas-line" role="status">
      <strong data-preview={!current&&!overview}><MapIcon name="route"/>{label}</strong>
      {line&&(phase==='going'||returning)?<small>{Math.round(progress*100)}%</small>:null}
      <span>{overview?(data.places.length-1)+' 处目的地':returning&&network.home?address+' → '+network.home.home:address}</span>
      {!line&&!overview?<small>暂无连通路线</small>:null}
    </div>
    {replay}
    <div className="dshc-atlas-line">
      {live&&!current?<Button size="sm" onClick={()=>pick('')}>跟随实时</Button>:null}
      {!overview&&!tour?<Button size="sm" variant="ghost" onClick={()=>pick('home')}>全部邻岛</Button>:null}
      <Button size="sm" variant="ghost" onClick={()=>pick('city')}>返回城市</Button>
    </div>
  </div>
  const events=today.filter(t=>t.id===destination.id).map(t=><div key={t.start} className="dshc-atlas-line dshc-visit-event">
    <time>{clock(t.start,scene.offset)} – {clock(t.end,scene.offset)}</time><span>{t.title}</span>
  </div>)
  return {status,events,line,places,phase,fraction,overview}
}

export function VisitMap({scene,view,destination,pick,showNames,showPaths,motion,tour,layer}:Omit<View,'replay'|'plan'>&{
  view:ReturnType<typeof islandView>;showNames:boolean;showPaths:boolean;motion:Motion;layer:ReactNode
}){
  const {phase,line,places,overview,fraction}=view
  return <div className="dshc-atlas-world dshc-visit-world" data-art="neighborhood" data-names={showNames} data-phase={phase} data-to={destination.id}>
    <VisitLandscape scene={scene} motion={motion}/>
    {layer}
    {line&&showPaths?<svg viewBox="0 0 1000 600" preserveAspectRatio="none" aria-hidden="true" className="dshc-visit-route">
      <g fill="none" strokeLinejoin="round" strokeLinecap="round">
        <polyline points={pointsOf(line)} stroke="var(--atlas-white)" opacity=".9" strokeWidth="7"/>
        <polyline points={pointsOf(line)} stroke={phase==='preview'?'var(--atlas-planned)':'var(--atlas-highlight)'}
          strokeWidth="3.8" strokeDasharray={phase==='preview'?'7 7':undefined}/>
      </g>
    </svg>:null}
    {places.map(p=>{
      const home=p.id==='home'
      const name=home?p.home:p.name+' · '+p.home
      return <button type="button" key={p.id} style={position(p)} className="dshc-visit-target" data-site={p.id}
        title={home?'返回城市':name} aria-label={home?'返回城市地图':name} aria-pressed={!overview&&p===destination}
        onClick={()=>pick(home?'city':p.id)}>{showNames?<span>{p.home}</span>:null}</button>
    })}
    {line?<Traveler key={destination.id+'-'+(tour?.from??(phase==='preview'?'preview':'real'))} line={line} fraction={fraction}
      paused={!!tour?.paused} phase={phase} motion={motion} avatar={scene.avatar}/>:null}
  </div>
}
