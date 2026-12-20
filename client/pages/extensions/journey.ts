import type {LifeMap,Stop} from '../../../src/contracts/extensions.ts'

export const stateNames={visited:'已到访',current:'进行中',planned:'计划',cancelled:'已取消',missed:'未执行'}
export const clock=(ms:number,offset:number)=>new Date(ms+offset*60000).toISOString().slice(11,16)

export const onMap=(stop:Stop,now:number)=>stop.state==='visited'||stop.state==='current'||
  (stop.state==='planned'&&stop.until>now)

// 日程详情保留历史记录。只把有效站点交给地标分配器，避免闲置地点占走同类图位。
export function mapForToday(scene:LifeMap):LifeMap{
  const stops=scene.stops.filter(s=>onMap(s,scene.now)).sort((a,b)=>a.from-b.from)
  const ids=new Set(stops.map(s=>s.place))
  ids.add(scene.location)
  const rooms=new Set(stops.filter(s=>s.place===scene.home).map(s=>s.room))
  if(scene.location===scene.home)rooms.add(scene.room)
  const friends=new Set(scene.visits?.places.filter(p=>p.id!=='home').map(p=>p.id))
  const places=scene.places.filter(p=>ids.has(p.id)&&!friends.has(p.id))
  // 固定插画里同类地标可能只有一个，优先给当前位置。自绘分区仍保持模型的排列。
  if(scene.art.city!=='custom')places.sort((a,b)=>Number(b.id===scene.location)-Number(a.id===scene.location))
  return {...scene,places,rooms:[...rooms],stops}
}

// 同一天重排时可能复用原来的块 ID。时间推进、天气和互动游标的变化无需重置回放。
export function journeyScope(scene:LifeMap){
  return JSON.stringify([scene.version,scene.day,scene.home,scene.location,scene.room,scene.activity,
    scene.art.city,scene.art.home,scene.companion?.scope,
    scene.stops.map(s=>[s.id,s.from,s.until,s.place,s.room,s.title,s.activityKind,s.state,s.changed])])
}

export function journeyFor(scene:LifeMap,inside:boolean){
  const stops=[...scene.stops].sort((a,b)=>a.from-b.from)
  const current=stops.findLast(s=>s.state==='current')
  const next=stops.find(s=>s.state==='planned'&&s.until>scene.now)
  const history=stops.filter(s=>s.state==='visited'||s.state==='current')
  const recorded=inside?history.filter(s=>s.place===scene.home):history
  // 以宿主快照为准。引擎时间可能停留在一个轮次，不能用浏览器时钟外推。
  const progress=current&&current.until>current.from
    ? Math.floor(Math.max(0,Math.min(1,(scene.now-current.from)/(current.until-current.from)))*100)
    : undefined
  const destination=next&&scene.places.find(p=>p.id===next.place)
  const minutes=destination?destination.minutes:next?.travel
  const travel=!next?'':next.place===scene.location?'同一地点':minutes==null?'不可达':'预计路程约 '+minutes+' 分钟'
  return {stops,current,next,progress,travel,recorded,count:history.length}
}

export function journeyTarget(scene:LifeMap,stop:Stop){
  const inside=stop.place===scene.home
  return {inside,focus:inside?stop.room:stop.place}
}

export type Replay={index:number;paused:boolean}
/** 暂停时仍处于回放，不能把预览中的摸头、连点或帮忙送给宿主。 */
export function liveAtHome(scene:LifeMap|undefined,inside:boolean,demo:boolean,play:Replay|undefined){
  return !!scene&&inside&&scene.location===scene.home&&!demo&&!play
}

export function stepReplay(play:Replay,length:number,step:'tick'|'previous'|'next'|'toggle'):Replay|undefined{
  if(play.index<0||play.index>=length)return
  if(step==='toggle')return {...play,paused:!play.paused}
  if(step==='tick'){
    if(play.paused)return play
    return play.index+1<length?{index:play.index+1,paused:false}:undefined
  }
  return {index:Math.max(0,Math.min(length-1,play.index+(step==='next'?1:-1))),paused:true}
}
