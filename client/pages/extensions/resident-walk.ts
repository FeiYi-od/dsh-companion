import type {Room} from '../../../src/contracts/extensions.ts'
import type {MapPack,MapPoint} from '../../../src/contracts/map-packs.ts'
import type {House} from './home-activity.ts'
import {distance,street} from './map-geometry.ts'

// 中途换目的地时从脚下接回所在的路段，不能直接连向最近的房间。
export function redirect(pack:MapPack,point:MapPoint,room:Room){
  const end=pack.slots.indexOf(room)
  const vertex=pack.points.findIndex(p=>distance(point,p)<1e-6)
  if(vertex!==-1)return street(pack,vertex,end)
  for(const road of pack.roads)for(let i=1;i<road.length;i++){
    const a=road[i-1]!,b=road[i]!
    const from=pack.points[a]!,to=pack.points[b]!
    if(distance(from,point)+distance(point,to)-distance(from,to)>1e-6)continue
    const start=pack.points.length
    return street({...pack,points:[...pack.points,point],roads:[...pack.roads,[a,start,b]]},start,end)
  }
  return []
}

// 蓝鲸小屋浴室的墙没有可见的门洞。沿墙横过的短段作遮挡，
// 到两侧地板再显现。起点和终点都在可见区，掉头时使用相同的遮挡位置。
export function walkOpacity(house:House,point:MapPoint){
  if(house!=='nook'||point[1]*5.4>197)return 1
  const x=point[0]*9.6
  return Math.min(1,Math.max(0,(665-x)/18,(x-690)/21))
}

// 前景木柱在底图里。行走时只裁掉与木柱重叠的一条，不把整个人盖住。
// [柱左, 柱右, 过道上沿, 过道下沿]，单位为原画像素。
const posts:Partial<Record<House,readonly (readonly [number,number,number,number])[]>>={
  courtyard:[[351,372,153,205],[646,672,130,168],[585,606,260,286],
    [381,401,368,402],[560,581,370,409]],
  cottage:[[640,660,124,156]],
}
export function walkClip(house:House,point:MapPoint){
  const screens=posts[house]
  if(!screens)return ''
  const x=point[0]*9.6,y=point[1]*5.4
  for(const [a,b,top,bottom] of screens){
    if(y<top||y>bottom||x<a-78||x>b+78)continue
    // 和角色定位共用地图容器，放大或改变窗口时无需逐帧读 DOM 尺寸。
    const edge=(v:number)=>'clamp(0%, calc(50% + '+((v-x)/9.6).toFixed(3)+'cqi), 100%)'
    const l=edge(a),r=edge(b)
    return 'polygon(0 0,'+l+' 0,'+l+' 100%,'+r+' 100%,'+r+' 0,100% 0,100% 100%,0 100%)'
  }
  return ''
}

// 每次换路时只量一次原画上的像素距离，朝向和累计路程由实况和回放共用。
export function measureWalk(path:readonly MapPoint[],facingLeft=false){
  let total=0
  let direction:boolean|undefined
  const legs=path.slice(1).map((b,i)=>{
    const a=path[i]!
    const dx=(b[0]-a[0])*9.6,dy=(b[1]-a[1])*5.4
    const length=Math.hypot(dx,dy)
    // 近似竖直的路段不因脚点几像素的偏差翻面。起步就纵走时看向下一个横向出口。
    if(Math.abs(dx)>Math.abs(dy)*.2)direction=dx<0
    const start=total
    total+=length
    return {a,b,start,length,left:direction}
  })
  const first=legs.find(leg=>leg.left!==undefined)?.left??facingLeft
  function seconds(preview:boolean){
    // 住宅回放每站五秒，留至少两秒展示到达后的动作。
    return Math.max(.65,Math.min(preview?3:5.4,total/(preview?300:168)))
  }
  function at(elapsed:number,duration:number){
    const u=duration>0?Math.min(1,Math.max(0,elapsed/duration)):1
    // 整条路只缓入缓出一次，拐角不停车。
    const distance=total*(u-Math.sin(2*Math.PI*u)*.072)
    if(u<1)for(const {a,b,start,length,left} of legs){
      if(!length||distance>start+length)continue
      const f=(distance-start)/length
      const point:MapPoint=[a[0]+(b[0]-a[0])*f,a[1]+(b[1]-a[1])*f]
      return {point,left:left??first,distance}
    }
    return {point:path.at(-1)!,left:direction??first,distance:total}
  }
  return {seconds,at}
}
