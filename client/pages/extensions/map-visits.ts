import type {LifeMap,Stop} from '../../../src/contracts/extensions.ts'
import {onMap} from './journey.ts'

export type Visits=NonNullable<LifeMap['visits']>
export type VisitPlace=Visits['places'][number]
export type Point={x:number;y:number}
const distance=(a:Point,b:Point)=>Math.hypot(b.x-a.x,b.y-a.y)
export const pointsOf=(line:Point[])=>line.map(p=>p.x+','+p.y).join(' ')
export const position=({x,y}:Point)=>({left:x/10+'%',top:y/6+'%'})

// today 只含实际开始的行程，不能把已完成的拜访当作过期计划。
export function visitPlan(scene:LifeMap){
  const data=scene.visits
  if(!data)return
  const friends=data.places.filter(p=>p.id.startsWith('npc-'))
  const find=(id?:string)=>data.places.find(p=>p.id===id)
  const matches=(item:Visits['today'][number],s:Stop)=>
    item.start===s.from&&(item.title===s.title||item.id===s.place)
  const today=data.today.filter(item=>{
    const stop=scene.stops.find(s=>matches(item,s))
    return find(item.id)&&(!stop||onMap(stop,scene.now))
  })
  const current=data.current
  const live=find(current?.id)
  const forStop=(s:Stop)=>today.find(item=>matches(item,s))?.id??
    (s.state==='planned'&&s.place!=='home'?find(s.place)?.id:undefined)
  return {data,friends,find,today,current,live,forStop}
}
export type VisitPlan=NonNullable<ReturnType<typeof visitPlan>>

// 地标是路口，via 是拐点。路面、高亮和双向行走共用同一条折线。
export function visitNetwork({places,roads}:Visits,origin='home'){
  const sites=new Map(places.map(p=>[p.id,p]))
  const lines:Point[][]=[]
  const edges=new Map<string,{to:string;length:number;points:Point[]}[]>()
  for(const p of places)edges.set(p.id,[])
  for(const road of roads){
    const from=sites.get(road.from),to=sites.get(road.to)
    if(!from||!to)continue
    const line:Point[]=[from,...road.via.map(([x,y])=>({x:x!,y:y!})),to]
    if(!line.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)))continue
    const length=line.slice(1).reduce((sum,p,i)=>sum+distance(line[i]!,p),0)
    if(!length)continue
    lines.push(line)
    edges.get(from.id)!.push({to:to.id,length,points:line.slice(1)})
    edges.get(to.id)!.push({to:from.id,length,points:line.slice(0,-1).reverse()})
  }
  const home=sites.get('home')
  const paths=new Map<string,Point[]>()
  const costs=new Map([[origin,0]])
  const pending=new Set<string>()
  const from=sites.get(origin)
  if(from){paths.set(origin,[from]);pending.add(origin)}
  while(pending.size){
    const id=[...pending].reduce((a,b)=>costs.get(a)!<=costs.get(b)!?a:b)
    pending.delete(id)
    for(const edge of edges.get(id)!){
      const cost=costs.get(id)!+edge.length
      if(cost>=(costs.get(edge.to)??Infinity))continue
      costs.set(edge.to,cost)
      paths.set(edge.to,[...paths.get(id)!,...edge.points])
      pending.add(edge.to)
    }
  }
  return {lines,paths,home}
}

// 用实际路程归一化，截取两次引擎快照间的折线，不按设备时间推算实时进度。
export function walk(line:Point[],start:number,end:number){
  let total=0
  const stops=line.map((p,i)=>{
    if(i)total+=distance(line[i-1]!,p)
    return {p,at:total}
  })
  function at(d:number){
    for(let i=1;i<stops.length;i++){
      const a=stops[i-1]!,b=stops[i]!
      if(b.at<d||a.at===b.at)continue
      const t=(d-a.at)/(b.at-a.at)
      return {x:a.p.x+(b.p.x-a.p.x)*t,y:a.p.y+(b.p.y-a.p.y)*t}
    }
    return line[line.length-1]!
  }
  const from=start*total,to=end*total,length=Math.abs(to-from)
  const middle=stops.filter(s=>s.at>Math.min(from,to)&&s.at<Math.max(from,to))
  if(from>to)middle.reverse()
  const frames=[
    {...position(at(from)),offset:0},
    ...middle.map(s=>({...position(s.p),offset:Math.abs(s.at-from)/length})),
    {...position(at(to)),offset:1},
  ]
  return {frames,length}
}
