import {useId,useLayoutEffect,useRef} from 'react'
import type {Artwork} from './map-motion-data.ts'
import {watchWeather,weatherIndoors,weatherKind,weatherPanes} from './map-weather.ts'

// 每块雨雪纹理只平移一个重复周期。小窗和城市共用图案，窗内缩小间距。
function Fall({rain,indoors,width,height}:{rain:boolean;indoors:boolean;width:number;height:number}){
  const id='dshc-weather-'+useId().replace(/[^a-zA-Z0-9]/g,'')
  const scale=indoors ? .5 : 1
  return <svg viewBox={`0 0 ${width+36} ${height+180}`} preserveAspectRatio="none">
    <defs>
      <pattern id={id} width={280*scale} height={180*scale} patternUnits="userSpaceOnUse"
        patternTransform={rain?'matrix(1 0 -.2 1 0 0)':'matrix(1 0 0 1 0 0)'}>
        <g transform={`scale(${scale})`} stroke="var(--atlas-white)" strokeLinecap="round" fill="none">
          {rain?<g strokeWidth={indoors?3:1.65}>
            <path d="M14 9v12 M69 43v17 M134 22v10 M206 52v14 M259 16v19 M44 128v15 M166 156v13 M234 102v21"/>
            <path opacity=".56" d="M24 73v8 M85 160v11 M107 100v11 M165 71v13 M192 9v7 M192 121v11 M266 148v10 M134 130v9"/>
            {indoors?<path d="M87 8v15 M111 27v19 M94 61v13 M139 79v17 M61 92v18 M119 151v14 M174 112v16"/>:null}
          </g>:<g>
            <path strokeWidth={indoors?8:4.8} d="M15 13v.1 M85 106v.1 M148 37v.1 M223 146v.1 M256 68v.1"/>
            <path strokeWidth={indoors?5:3} opacity=".72" d="M33 70v.1 M73 36v.1 M138 154v.1 M172 92v.1 M205 18v.1 M53 159v.1 M270 121v.1"/>
            {indoors?<path strokeWidth="6" d="M35 36v.1 M56 12v.1 M69 64v.1 M18 97v.1 M32 124v.1 M8 150v.1"/>:null}
          </g>}
        </g>
      </pattern>
    </defs>
    <rect width="100%" height="100%" fill={'url(#'+id+')'}/>
  </svg>
}

export function MapWeather({art,text,motion}:{art:Artwork;text:string|undefined;motion:'auto'|'eco'|'off'}){
  const layer=useRef<HTMLDivElement|null>(null)
  const kind=weatherKind(text)
  const wet=kind==='rain'||kind==='snow'
  const animate=wet&&motion==='auto'
  useLayoutEffect(()=>{
    if(animate&&layer.current)return watchWeather(layer.current)
  },[animate])
  if(kind==='none')return null
  const panes=weatherPanes(art)
  const indoors=weatherIndoors(art)
  return <div className="dshc-map-weather" ref={layer} aria-hidden="true" data-kind={kind} data-indoors={indoors}>
    {panes.map(([x,y,width,height],i)=><div key={i} className="dshc-weather-pane"
      style={{left:x/9.6+'%',top:y/5.4+'%',width:width/9.6+'%',height:height/5.4+'%'}}>
      {wet?<Fall rain={kind==='rain'} indoors={indoors} width={width} height={height}/>:null}
    </div>)}
  </div>
}
