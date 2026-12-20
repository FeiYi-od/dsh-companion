import {neighborhoodLights,type Artwork} from './map-motion-data.ts'

function fade(hour:number,start:number,end:number){
  const t=Math.min(1,Math.max(0,(hour-start)/(end-start)))
  return t*t*(3-2*t)
}

/** 使用日程快照的世界时钟，和设备时区、动画开关无关。 */
export function daylight(now:number,offset:number){
  const local=now+offset*60000
  const hour=Number.isFinite(local)?((local%86400000+86400000)%86400000)/3600000:12
  return {
    dawn:fade(hour,4.75,6.5)-fade(hour,6.5,8.75),
    dusk:fade(hour,16.5,18.5)-fade(hour,18.5,20.5),
    night:1-fade(hour,4.5,7.75)+fade(hour,17,20.5),
    lamps:1-fade(hour,5.25,7.5)+fade(hour,17.25,19.5),
  }
}

// 底图按 960 × 540 量取的灯芯位置及光晕半径。百分比随地图和放大镜等比缩放。
type Lamp=readonly [x:number,y:number,radius:number]
export const lampPositions={
  // 床头、书桌、沙发旁落地灯与矮柜上的提灯。
  nook:[[205,57,101],[424,95,116],[114,282,135],[77,444,68]],
  // 床头灯、书桌灯、客厅书架与廊下灯笼。
  house:[[87,153,88],[534,60,103],[203,245,124],[86,476,84]],
  // 卧室立灯、月洞门两侧、灶火、客厅和餐厅的纸灯。
  courtyard:[[324,105,98],[389,198,82],[570,198,82],[670,266,91],[87,298,118],[886,332,116]],
  // 壁炉和烤炉、床边及桌上烛台、走廊壁灯。
  cottage:[[111,350,132],[612,217,93],[856,214,81],[117,148,67],[323,77,72],[498,80,68],
    [424,258,57],[523,258,57],[244,377,65],[659,321,78]],
  // 城市的光点沿桥、街市、楼窗和地标布置。
  neighborhood:[
    ...neighborhoodLights.map(([x,y,r])=>[x,y,r*2] as const),
    // 教堂拱门、书窗、小屋圆窗、庭院正厅、面包房橱窗和天文台。
    [220,114,21],[194,245,28],[489,225,20],[777,241,27],[235,415,26],[711,397,23],
  ],
  desktop:[[140,34,18],[204,82,25],[260,240,24],[489,254,49],[660,116,22],[782,242,34],
    [887,110,24],[112,406,23],[348,430,29],[552,381,22],[612,381,22],[666,381,22],[864,404,25]],
  metro:[[121,214,28],[280,248,21],[327,208,36],[370,236,22],[437,170,19],[493,179,27],
    [589,232,27],[655,226,29],[724,148,21],[844,162,16],[913,145,16],[600,115,17],
    [105,363,19],[258,410,17],[462,390,24],[437,433,22],[407,477,19],[372,514,17],[682,332,15],[821,374,18]],
  'river-town':[[90,56,28],[101,144,19],[166,155,19],[325,175,28],[423,209,23],[515,201,36],
    [568,190,20],[677,164,16],[839,84,18],[228,346,21],[619,322,22],[672,354,16],[728,386,25],[766,406,18]],
  gufeng:[[113,65,23],[148,181,26],[399,107,21],[478,95,40],[521,114,18],[565,208,16],[654,196,16],
    [751,182,19],[830,160,24],[885,219,28],[86,320,22],[388,244,18],[462,331,26],[716,324,21],[858,375,29],[366,467,26]],
  xianxia:[[119,121,35],[344,107,21],[426,74,38],[507,96,18],[593,200,30],[736,171,25],[859,84,20],
    [679,257,26],[401,300,31],[599,289,24],[749,406,25],[907,437,29],[157,362,19]],
  western:[[78,128,17],[166,119,31],[256,155,18],[389,223,22],[467,89,20],[544,87,38],[608,92,22],
    [858,163,20],[547,280,31],[623,260,19],[778,341,27],[852,397,24],[363,333,20],[551,478,26]],
  custom:[[77,56,13],[271,31,10],[606,64,15],[830,35,11],[899,175,14],[69,384,12],[356,463,11],[779,494,14]],
} as const satisfies Record<Artwork,readonly Lamp[]>

const pct=(n:number,scale:number)=>(n/scale).toFixed(2)+'%'
function glow([x,y,r]:Lamp){
  return `radial-gradient(ellipse ${pct(r,9.6)} ${pct(r,5.4)} at ${pct(x,9.6)} ${pct(y,5.4)},var(--atlas-wool) 3%,var(--atlas-sun) 9%,var(--atlas-amber-shadow) 60%,transparent)`
}

// 同一幅底图只拼一次渐变，世界时间变化时只调整各层的透明度。
const lightMaps=Object.fromEntries(Object.entries(lampPositions).map(([key,points])=>[key,points.map(glow).join(',')]))

export function daylightStyle(key:Artwork,now:number,offset:number){
  const {dawn,dusk,night,lamps}=daylight(now,offset)
  if(!dawn&&!dusk&&!night&&!lamps)return {display:'none'}
  return {
    '--daylight-dawn':dawn,
    '--daylight-dusk':dusk,
    '--daylight-night':night,
    '--daylight-lamps':lamps,
    '--daylight-map':lightMaps[key],
  }
}
