import {useId} from 'react'
import type {LifeMap} from '../../../src/contracts/extensions.ts'
import type {MapPack} from '../../../src/contracts/map-packs.ts'
import {siteKind} from '../../../src/contracts/map-sites.ts'

const palettes={
  sea:['azure','belly','sage','leaf'],
  forest:['pine','sage','leaf','moss'],
  sand:['cane','wool','sage','oak'],
  night:['ink','highlight','whale','azure'],
} as const
const tint=(key:string)=>'var(--atlas-'+key+')'

// 未知地标保留中性的方位标。模型只能选配色和排列，不能注入 SVG。
function Landmark({kind}:{kind:string|undefined}){
  if(kind==='park'||kind==='farm'||kind==='pasture')return <g>
    <path d="M-14 0v-24 M9 0v-30" stroke={tint('oak')} strokeWidth="4"/>
    <path d="M-28 -9l14 -29 14 29 M-8 -12l17 -38 17 38" fill={tint('pine')}/>
    <path d="M-23 -19l9 -19 9 19 M-2 -26l11 -24 11 24" fill={tint('leaf')}/>
  </g>
  if(kind==='lake'||kind==='abyss'||kind==='canal')return <g>
    <ellipse rx="29" ry="12" fill={tint('azure')} stroke={tint('foam')} strokeWidth="2"/>
    <path d="M-16 1q5 -4 10 0t10 0t10 0" stroke={tint('foam')} fill="none"/>
  </g>
  if(kind==='home'||kind==='school'||kind==='shop'||kind==='cafe'||kind==='work'||kind==='bubble')return <g>
    <path d="M-19 1V-20L-4 -34 11 -20V1Z" fill={tint('wool')}/>
    <path d="M11 1L23 -5V-24L11 -20Z" fill={tint('cane')}/>
    <path d="M-24 -18L-4 -39 12 -42 27 -24 11 -17 -4 -33 -19 -16Z" fill={tint(kind==='home'||kind==='bubble'?'azure':'red')}/>
    <path d="M-6 1V-12H2V1 M-15 -12h5v6h-5" fill={tint('oak')}/>
    <circle cy="-22" cx="-4" r="4" fill={tint('sun')} stroke={tint('oak')}/>
    {kind==='school'?<path d="M-4 -39V-54l12 5 -12 4" fill={tint('red')} stroke={tint('oak')}/>:null}
  </g>
  return <g>
    <ellipse rx="18" ry="6" fill={tint('foam')} opacity=".62"/>
    <path d="M0 -4L-11 -22 0 -42 11 -22Z" fill={tint('foam')} stroke={tint('highlight')} strokeWidth="2"/>
    <path d="M0 -4V-42L11 -22Z" fill={tint('whale')}/>
  </g>
}

export function District({map,pack}:{map:LifeMap;pack:MapPack}){
  const id=useId().replace(/[^a-zA-Z0-9]/g,'')
  const [deep,pale,soil,cliff]=palettes[map.landscape??'sea']
  const scale=Math.min(1.35,3.1/Math.sqrt(pack.points.length))
  return <svg viewBox="0 0 960 540" role="img" aria-label="根据当前世界地点生成的分区地图">
    <defs>
      <linearGradient id={id} x2="0.25" y2="1">
        <stop stopColor={tint(pale)}/><stop offset="1" stopColor={tint(deep)}/>
      </linearGradient>
      <pattern id={id+'p'} width="118" height="76" patternUnits="userSpaceOnUse">
        <path d="M0 29q9 -5 18 0t18 0 M58 54q12 4 24 -1 M89 8h14" fill="none" stroke={tint('white')} strokeWidth="1.7" opacity=".32"/>
        <circle cx="43" cy="7" r="2" fill={tint('white')} opacity=".38"/>
      </pattern>
    </defs>
    <rect width="960" height="540" fill={'url(#'+id+')'}/>
    <rect width="960" height="540" fill={'url(#'+id+'p)'}/>
    {pack.roads.map((edge,i)=><polyline key={i} stroke={tint('foam')} fill="none" strokeWidth="4" strokeDasharray="6 5" opacity=".8"
      points={edge.map(n=>{const [x,y]=pack.points[n]!;return [9.6*x,5.4*y].join(',')}).join(' ')}/>)}
    {pack.points.map(([x,y],i)=>{
      const place=map.places[i]!
      return <g key={place.id} transform={'translate('+x*9.6+' '+y*5.4+') scale('+scale+')'}>
        <ellipse cy="11" rx="62" ry="27" fill="none" stroke={tint('foam')} strokeWidth="2" opacity=".56"/>
        <ellipse cy="7" rx="53" ry="23" fill={tint(cliff)}/>
        <ellipse rx="54" ry="23" fill={tint(soil)} stroke={tint('wool')} strokeWidth="3"/>
        <ellipse rx="26" ry="7" fill={tint('ink')} opacity=".18"/>
        <path d="M-40 0l6 -25 6 25M25 -3l7 -30 8 30" fill={tint('pine')}/>
        <circle cx="-31" cy="4" r="4" fill={tint('leaf')}/><circle cx="36" cy="2" r="5" fill={tint('petal')}/>
        <Landmark kind={place.id===map.home?'home':siteKind(place)}/>
      </g>
    })}
  </svg>
}
