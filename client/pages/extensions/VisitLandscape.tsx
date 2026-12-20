import {useEffect,useRef,useState} from 'react'
import type {LifeMap} from '../../../src/contracts/extensions.ts'
import {daylightStyle} from './daylight.ts'
import {MapWeather} from './MapWeather.tsx'
import {startMotion} from './map-motion.ts'

// 邻岛和城市共用天气、日夜、离屏暂停及低帧率降级。底图只在进入邻岛时加载。
export function VisitLandscape({scene,motion}:{scene:LifeMap;motion:'auto'|'eco'|'off'}){
  const layer=useRef<HTMLCanvasElement|null>(null)
  const [state,setState]=useState<'loading'|'ready'|'failed'>('loading')
  useEffect(()=>{
    if(layer.current&&state==='ready')return startMotion(layer.current,'neighborhood',motion)
  },[state,motion])
  return <>
    <img className="dshc-atlas-art" src="/dsh-companion/extensions/art?name=neighborhood"
      alt="星海邻岛 · 蓝鲸小屋、开源图书馆与六处熟人住址" draggable={false}
      onLoad={()=>setState('ready')} onError={()=>setState('failed')}/>
    {state==='ready'&&motion!=='off'?<canvas className="dshc-atlas-motion" ref={layer} aria-hidden="true"/>:null}
    <MapWeather art="neighborhood" text={scene.weather} motion={motion}/>
    <div className="dshc-atlas-daylight" aria-hidden="true" style={daylightStyle('neighborhood',scene.now,scene.offset)}>
      <span className="dshc-atlas-dawn"/><span className="dshc-atlas-dusk"/>
    </div>
    {state==='failed'?<div className="dshc-atlas-error" role="status">邻岛底图未加载，请刷新页面。</div>:null}
  </>
}
