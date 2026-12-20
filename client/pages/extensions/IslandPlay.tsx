import {useEffect,useId,useState,type ReactNode} from 'react'

type Motion='auto'|'eco'|'off'
const driftMs=7400

// neighborhood.webp 原画坐标。流星穿过钟楼、展馆和发射塔之间的天空。
const stars=[
  [62,20,7],[178,14,11],[328,33,6],[497,24,8],[568,12,5],[711,16,7],
  [882,11,5],[1027,17,9],[1111,33,6],[1210,11,8],[1397,26,9],[1549,16,6],[1630,35,10],
] as const
const meteors=[
  [1254,-5,1,0.55],[661,-9,.91,1.45],[1555,-6,.76,2.38],
] as const

function NightSky({watching}:{watching:boolean}){
  const id='dshc-island-'+useId().replace(/[^a-zA-Z0-9]/g,'')
  const paint=(name:string)=>'url(#'+id+name+')'
  return <>
    <defs>
      <linearGradient id={id+'night'} x2="0" y2="1">
        <stop stopColor="var(--atlas-ink)" stopOpacity=".64"/>
        <stop offset=".36" stopColor="var(--atlas-eye)" stopOpacity=".58"/>
        <stop offset=".69" stopColor="var(--atlas-eye)" stopOpacity=".48"/>
        <stop offset="1" stopColor="var(--atlas-ink)" stopOpacity=".62"/>
      </linearGradient>
      <radialGradient id={id+'lamp'}>
        <stop stopColor="var(--atlas-wool)" stopOpacity=".94"/>
        <stop offset=".17" stopColor="var(--atlas-sun)" stopOpacity=".53"/>
        <stop offset="1" stopColor="var(--atlas-sun)" stopOpacity="0"/>
      </radialGradient>
      <radialGradient id={id+'halo'}>
        <stop stopColor="var(--atlas-white)"/>
        <stop offset=".23" stopColor="var(--atlas-belly)" stopOpacity=".62"/>
        <stop offset="1" stopColor="var(--atlas-whale)" stopOpacity="0"/>
      </radialGradient>
      <linearGradient id={id+'tail'}>
        <stop stopColor="var(--atlas-white)"/>
        <stop offset=".42" stopColor="var(--atlas-belly)" stopOpacity=".78"/>
        <stop offset="1" stopColor="var(--atlas-whale)" stopOpacity="0"/>
      </linearGradient>
    </defs>
    <g className="dshc-island-sky" opacity={watching?1:0}>
      <rect width="1672" height="941" fill={paint('night')}/>
      <g fill={paint('lamp')}>
        <circle cx="379" cy="204" r="42"/><circle cx="333" cy="437" r="51"/>
        <circle cx="855" cy="449" r="62"/><circle cx="1354" cy="358" r="52"/>
        <circle cx="426" cy="733" r="58"/><circle cx="1240" cy="749" r="61"/>
      </g>
      <g fill={paint('halo')}>
        <circle cx="834" cy="197" r="57"/><circle cx="1347" cy="212" r="42"/>
        <circle cx="1309" cy="576" r="47"/><circle cx="1238" cy="690" r="31"/>
      </g>
      {stars.map(([x,y,r])=><g key={x} transform={`translate(${x} ${y}) scale(${r/10})`}>
        <circle r="22" fill={paint('halo')}/>
        <path d="M0-12Q1-1 9 0Q1 1 0 12Q-1 1-9 0Q-1-1 0-12" fill="var(--atlas-foam)"/>
      </g>)}
      {watching?meteors.map(([x,y,scale,delay],i)=>
        <g key={x} transform={`translate(${x} ${y}) rotate(-16) scale(${scale})`}>
          <g className="dshc-island-meteor" data-main={i===0} style={{'--island-delay':delay+'s'}} opacity="0">
            <path d="M0-3L148 0 0 3Z" fill={paint('tail')}/>
            <circle r="22" fill={paint('halo')}/><circle r="4" fill="var(--atlas-white)"/>
          </g>
        </g>):null}
    </g>
  </>
}

function PaperBoat({launch}:{launch:number}){
  const fold=launch%2?'var(--atlas-sun)':'var(--atlas-petal)'
  return <g style={{'--island-drift':driftMs+'ms'}}>
    <g fill="none" stroke="var(--atlas-foam)" strokeWidth="2.5" opacity=".85">
      <ellipse className="dshc-island-ring" cx="812" cy="750" rx="45" ry="11" opacity="0"/>
      <ellipse className="dshc-island-ring" cx="653" cy="914" rx="45" ry="11" opacity="0"
        style={{'--island-delay':driftMs*.9+'ms'}}/>
    </g>
    <g className="dshc-island-boat" transform="translate(820 810)">
      <ellipse rx="40" ry="7" fill="var(--atlas-ink)" opacity=".43"/>
      <path d="M-23 4L0 12 25 4M-9 15h13" stroke={fold} fill="none" strokeWidth="3" opacity=".57"/>
      <path d="M-34-5C-74 6-5 18 34 9M25-4Q65 0 48 6M-38 9l13 3" stroke="var(--atlas-foam)"
        fill="none" strokeWidth="2.5" strokeLinecap="round" opacity=".87"/>
      <g className="dshc-island-paper" strokeLinejoin="round">
        <path d="M-46-27L-20-22-2-46 20-22 46-27 23 0H-23Z" fill="var(--atlas-belly)" stroke="var(--atlas-ink)" strokeWidth="3"/>
        <path d="M-2-46L-25-15 0-9Z" fill="var(--atlas-white)"/>
        <path d="M-46-27L0-10 46-27 23 0H-23Z" fill="var(--atlas-wool)"/>
        <path d="M-46-27L0-10-23 0ZM0-10L46-27 23 0Z" fill={fold}/>
        <path d="M-46-27L0-10 46-27M-23 0L0-10 23 0" stroke="var(--atlas-white)" strokeWidth="2" fill="none"/>
      </g>
    </g>
  </g>
}

export function useIslandPlay(enabled:boolean,motion:Motion):{layer:ReactNode;buttons:ReactNode}{
  const [watching,setWatching]=useState(false)
  const [launch,setLaunch]=useState(0)
  const still=motion==='off'
  useEffect(()=>{
    if(!enabled){
      setWatching(false)
      setLaunch(0)
      return
    }
    if(!launch)return
    // 再按就从桥下重新出发。静态模式也会收回纸船，不依赖 animationend。
    const timer=window.setTimeout(()=>setLaunch(n=>n===launch?0:n),still?2600:driftMs+800)
    return ()=>window.clearTimeout(timer)
  },[enabled,launch,still])

  if(!enabled)return {layer:null,buttons:null}
  const layer=<svg className="dshc-island-play" data-motion={motion} viewBox="0 0 1672 941"
    preserveAspectRatio="none" aria-hidden="true" focusable="false">
    <NightSky watching={watching}/>
    {launch?<PaperBoat key={launch} launch={launch}/>:null}
  </svg>
  const buttons=<>
    <button type="button" onClick={()=>setLaunch(n=>n+1)}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 9l10 4 10-4-5 8H7ZM7 11l5-7 5 7M12 4v9M4 20q2 2 4 0t4 0 4 0 4 0"/>
      </svg>放纸船
    </button>
    <button type="button" aria-pressed={watching} onClick={()=>setWatching(value=>!value)}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 3q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9ZM19 2v6m-3-3h6m-2 11v4m-2-2h4"/>
      </svg>{watching?'结束观星':'观星'}
    </button>
  </>
  return {layer,buttons}
}
