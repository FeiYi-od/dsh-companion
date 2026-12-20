import type {LifeMap,Room} from '../../../src/contracts/extensions.ts'
import {currentHomeAction} from '../../../src/contracts/home-cues.ts'
import type {Action} from './home-activity.ts'
import {playScope} from './home-play.ts'

// 只使用已有动作。床边坐一会儿也不改变睡眠状态。
export const visits={
  desk:['书桌','read','翻翻书'],kitchen:['灶台','cook','搅一搅汤'],
  table:['餐桌','eat','吃点心'],lounge:['沙发','idle','歇一歇'],
  bath:['洗手台','brush','刷刷牙'],bed:['床边','idle','坐一会儿'],
} as const satisfies Record<Room,readonly [string,Action,string]>
export const visitRooms=Object.keys(visits) as Room[]
export const visitStayMs=6000
export type Visit={scope:string;origin:Room}&(
  {phase:'choose'}|{phase:'out'|'stay'|'back';target:Room}
)
export type VisitSignal={
  kind:'visit';visit:Visit;pick:(room:Room)=>void;arrived:(room:Room)=>void
}

export function visitScope(scene:LifeMap|undefined,enabled:boolean,invited:boolean){
  if(!enabled||!scene||scene.location!==scene.home||invited||scene.companion?.active||
    scene.companion?.feeling||scene.companion?.action==='sleep'||currentHomeAction(scene)==='sleep')return ''
  return JSON.stringify([playScope(scene),scene.home,scene.companion?.scope,
    scene.stops.filter(s=>s.state==='current').map(s=>[s.title,s.activityKind])])
}

// 去程、停留、返程都没有宿主写操作。迟到的到达回调不能把返程改回停留。
export function pickVisit(visit:Visit,room:Room):Visit{
  return visit.phase==='choose'&&room!==visit.origin&&Object.hasOwn(visits,room)
    ? {...visit,phase:'out',target:room}:visit
}
export function arriveVisit(visit:Visit,room:Room):Visit|undefined{
  if(visit.phase==='out'&&room===visit.target)return {...visit,phase:'stay'}
  if(visit.phase==='back'&&room===visit.origin)return
  return visit
}
export function endVisit(visit:Visit):Visit|undefined{
  if(visit.phase==='choose')return
  return visit.phase==='back'?visit:{...visit,phase:'back'}
}
