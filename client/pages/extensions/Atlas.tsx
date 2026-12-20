import {useEffect,useMemo,useRef,useState} from 'react'
import type {LifeMap,Room} from '../../../src/contracts/extensions.ts'
import {cities,homes,type MapPack,type MapPoint} from '../../../src/contracts/map-packs.ts'
import {assignPlaces,distance,roomNames,street,generateDistrict} from './map-geometry.ts'
import {landmarkName} from '../../../src/contracts/map-sites.ts'
import {BubblePlay} from './BubblePlay.tsx'
import type {HomePoke} from '../../../src/contracts/home.ts'
import type {ResidentFrame} from './resident-frames.ts'
import {HomeResident} from './HomeResident.tsx'
import type {Action} from './home-activity.ts'
import {visits,type VisitSignal} from './home-visit.ts'
import {District} from './District.tsx'
import {startMotion} from './map-motion.ts'
import {daylightStyle} from './daylight.ts'
import {MapWeather} from './MapWeather.tsx'

const position=([x,y]:MapPoint)=>({left:x+'%',top:y+'%'})
export function MapAvatar({src}:{src?:string}){
  const [failed,setFailed]=useState('')
  return src&&src!==failed?<img src={src} alt="" onError={()=>setFailed(src)}/>:
    <svg viewBox="0 0 56 48" aria-hidden="true">
      <path d="M8 28C5 5 27 1 38 14Q45 20 43 29Q48 20 54 23Q52 40 34 41Q12 46 8 28" fill="var(--atlas-whale)" stroke="var(--atlas-outline)" strokeWidth="2"/>
      <ellipse cx="25" cy="30" rx="16" ry="10" fill="var(--atlas-belly)"/><path d="M12 23h4M30 23h4" stroke="var(--atlas-eye)" strokeWidth="4" strokeLinecap="round"/>
      <path d="M19 27q4 4 8 0" stroke="var(--atlas-eye)" strokeWidth="2" fill="none"/>
    </svg>
}

function movement(points:MapPoint[]){
  let total=0
  const keys=points.map((point,i)=>{
    if(i)total+=distance(points[i-1]!,point)
    return {...position(point),offset:total}
  })
  return keys.map(frame=>({...frame,offset:frame.offset/total}))
}

export function Atlas({map,inside,focus,marker,onSelect,onTap,action,onReact,onCare,onPoke,onHelp,helping,reaction,signal,onPop,preview,showNames,showPaths,motion}:{
  map:LifeMap;inside:boolean;focus:string;marker:string;onSelect:(key:string)=>void;onTap:()=>void;preview:boolean
  signal?:{kind:'pet'|'cheer'}|VisitSignal|undefined;onPop?:(()=>void)|undefined
  onPoke?:((kind:HomePoke)=>void)|undefined
  onHelp?:(()=>void)|undefined
  helping?:boolean|undefined
  reaction?:ResidentFrame['reaction']
  onCare?:(()=>void)|undefined
  showNames:boolean;showPaths:boolean;action:Action;onReact:(response:string)=>void
  motion:'auto'|'eco'|'off'
}){
  const key=inside?map.art.home:map.art.city
  const guide=signal?.kind==='visit'&&inside&&!preview&&marker===map.room&&map.location===map.home&&
    action!=='sleep'&&!map.companion?.active&&!reaction?signal:undefined
  const visit=guide?.visit
  const choosing=visit?.phase==='choose'
  const target=visit&&(visit.phase==='out'||visit.phase==='stay')?visit.target:undefined
  const residentRoom=target??marker
  const pack:MapPack=useMemo(()=>inside?homes[map.art.home]:map.art.city==='custom'?generateDistrict(map):cities[map.art.city],[inside,map])
  const nodes=inside?pack.slots.map(id=>({id,name:roomNames[id as Room]})):map.places
  const slots=inside||key==='custom'?new Map(pack.slots.map((id,i)=>[id,i])):assignPlaces(map,pack)
  const shown=new Map<number,{id:string;name:string}>()
  for(const p of nodes){
    if(inside&&!choosing&&p.id!==residentRoom&&!map.rooms.includes(p.id as Room))continue
    const i=slots.get(p.id)
    if(i===undefined)continue
    const current=shown.get(i)
    if(!current||p.id===focus||(p.id===marker&&current.id!==focus))shown.set(i,p)
  }
  const routes=new Map<string,{planned:boolean;path:string}>()
  if(!inside&&showPaths){
    let last:number|undefined
    for(const stop of map.stops){
      const i=slots.get(stop.place)
      if(stop.state==='missed'||stop.state==='cancelled')continue
      if(i===undefined){last=undefined;continue}
      if(last!==undefined&&i!==last&&stop.travel!==null){
        const id=[last,i].sort().join('/')
        const planned=stop.state==='planned'
        if(!routes.has(id)||!planned){
          const points=street(pack,last,i)
          if(points.length)routes.set(id,{planned,path:'M'+points.map(p=>p.join(',')).join(' L')})
        }
      }
      last=i
    }
  }
  const [failed,setFailed]=useState('')
  const [loaded,setLoaded]=useState('')
  const layer=useRef<HTMLCanvasElement|null>(null)
  useEffect(()=>{
    if(layer.current&&loaded===key)return startMotion(layer.current,key,motion)
  },[key,loaded,motion])
  const pin=useRef<HTMLButtonElement|null>(null)
  const previous=useRef<{scene:string;slot:number|undefined;preview:boolean}|undefined>(undefined)
  const slot=slots.get(marker)
  const point:MapPoint|undefined=slot===undefined?undefined:pack.points[slot]
  const scene=map.version+'/'+map.day+'/'+key
  useEffect(()=>{
    const old=previous.current
    previous.current={scene,slot,preview}
    if(inside||!pin.current||motion==='off'||old?.scene!==scene||old.slot===undefined||slot===undefined||old.slot===slot||
      old.preview!==preview||window.matchMedia('(prefers-reduced-motion: reduce)').matches)return
    const path=street(pack,old.slot,slot)
    if(path.length<2)return
    const animation=pin.current.animate?.(movement(path),{duration:preview?1400:2600,easing:'ease-in-out'})
    return ()=>animation?.cancel()
  },[scene,slot,inside,preview,pack,motion])
  return <div className="dshc-atlas-world" data-art={key} data-names={showNames}>
    {key==='custom'?<District map={map} pack={pack}/>:<img className="dshc-atlas-art" key={key} alt={pack.name} src={'/dsh-companion/extensions/art?name='+key}
      onError={()=>{setFailed(key);setLoaded('')}} onLoad={()=>{setFailed('');setLoaded(key)}}/>}
    {loaded===key&&motion!=='off'?<canvas className="dshc-atlas-motion" ref={layer} aria-hidden="true"/>:null}
    <MapWeather art={key} text={map.weather} motion={motion}/>
    <div className="dshc-atlas-daylight" aria-hidden="true" style={daylightStyle(key,map.now,map.offset)}>
      <span className="dshc-atlas-dawn"/><span className="dshc-atlas-dusk"/>
    </div>
    {failed===key?<div className="dshc-atlas-error" role="status">底图未加载，请刷新页面。仍可从日程查看地点。</div>:null}
    {routes.size?<svg viewBox="0 0 100 100" width="100%" height="100%" preserveAspectRatio="none" aria-hidden="true">
      {[...routes].sort((a,b)=>Number(b[1].planned)-Number(a[1].planned)).map(([id,r])=><g key={id} fill="none" strokeLinecap="round" strokeLinejoin="round" strokeDasharray={r.planned?'1.3 1.1':undefined}>
        <path d={r.path} stroke="var(--atlas-white)" strokeWidth="1.05" opacity=".85"/>
        <path d={r.path} stroke={r.planned?'var(--atlas-planned)':'var(--atlas-visited)'} strokeWidth=".55"/>
      </g>)}
    </svg>:null}
    {Array.from(shown,([i,p])=><button type="button" key={p.id} title={p.name} aria-label={p.name} className="dshc-atlas-target"
      data-occupied={inside&&p.id===residentRoom} data-visit={choosing&&p.id!==marker}
      aria-pressed={(target??focus)===p.id} aria-disabled={choosing&&p.id===marker}
      onClick={()=>{if(guide&&choosing)guide.pick(p.id as Room);else onSelect(p.id)}} style={position(pack.points[i]!)}>
        {showNames?<span>{inside||key==='custom'?p.name.split(/[（(]/u)[0]:landmarkName(pack,i)}</span>:null}</button>)}
    {inside&&point&&onPop?<BubblePlay motion={motion} onFinish={onPop}/>:null}
    {point&&inside?<HomeResident signal={signal?.kind==='visit'?undefined:signal} reaction={reaction}
      onPoke={guide?undefined:onPoke} onHelp={guide?undefined:onHelp} helping={helping}
      onCare={guide?undefined:onCare} onArrive={guide?.arrived}
      key={'resident/'+key} house={map.art.home} room={residentRoom as Room}
      action={target?visits[target][1]:action} preview={preview||!!visit&&!choosing} motion={motion} onTap={onReact}/>:point?<button type="button" ref={pin} className="dshc-atlas-pin" data-preview={preview} style={position(point)} onClick={onTap}
      aria-label={preview?'查看回放地点':'和角色打招呼'}>
      <MapAvatar src={map.avatar}/>
    </button>:null}
  </div>
}
