import type {LifeMap,Room} from '../../../src/contracts/extensions.ts'
import type {MapPack,MapPoint} from '../../../src/contracts/map-packs.ts'

export {assignPlaces} from '../../../src/contracts/map-sites.ts'

// 模型决定相邻地点的排列。地块和道路由同一组点生成，避免叠标、误用旧图位置。
export function generateDistrict(map:LifeMap):MapPack{
  const slots=map.places.map(p=>p.id)
  const columns=Math.ceil(Math.sqrt(slots.length*1.55))
  const rows=Math.ceil(slots.length/columns)
  const roads:number[][]=[]
  const points:MapPoint[]=[]
  for(let i=0;i<slots.length;i++){
    const row=Math.floor(i/columns),col=i%columns
    const count=Math.min(columns,slots.length-row*columns)
    const x=(row%2?count-col-.5:col+.5)*100/count
    const y=12+(row+.5)*76/rows
    let seed=0
    for(const ch of slots[i]!)seed=(seed*31+ch.charCodeAt(0))>>>0
    points.push([x+Math.sin(seed)*6/columns,y+Math.cos(seed)*7/rows])
    if(col)roads.push([i-1,i])
    if(row){
      const nearest=Math.min(columns-1,Math.floor(x*columns/100))
      roads.push([(row-1)*columns+(row%2?nearest:columns-1-nearest),i])
    }
  }
  return {slots,roads,points,name:'按世界生成的地图'}
}
export const distance=(a:MapPoint,b:MapPoint)=>Math.hypot((a[0]-b[0])*16,(a[1]-b[1])*9)
export function street(pack:MapPack,start:number,end:number):MapPoint[]{
  if(start===end)return [pack.points[start]!]
  const edges=pack.points.map(()=>new Set<number>())
  for(const road of pack.roads)for(let j=1;j<road.length;j++){
    const a=road[j-1]!,b=road[j]!
    edges[a]!.add(b);edges[b]!.add(a)
  }
  const cost=pack.points.map(()=>Infinity)
  const previous=new Map<number,number>()
  const pending=new Set(edges.keys())
  cost[start]=0
  while(pending.size){
    let i=-1
    for(const n of pending)if(i<0||cost[n]!<cost[i]!)i=n
    if(cost[i]===Infinity)return []
    if(i===end)break
    pending.delete(i)
    for(const n of edges[i]!){
      const next=cost[i]!+distance(pack.points[i]!,pack.points[n]!)
      if(next<cost[n]!){cost[n]=next;previous.set(n,i)}
    }
  }
  const points=[pack.points[end]!]
  for(let n=end;n!==start;){
    const last=previous.get(n)
    if(last===undefined)return []
    points.unshift(pack.points[last]!)
    n=last
  }
  return points
}

export const roomNames:Record<Room,string>={bed:'卧室',desk:'书房',kitchen:'厨房',bath:'浴室',lounge:'客厅',table:'餐桌'}
