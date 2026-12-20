import {homes,type MapPack,type MapPoint} from '../../../src/contracts/map-packs.ts'
import type {Room} from '../../../src/contracts/extensions.ts'
import {street} from './map-geometry.ts'
import {measureWalk} from './resident-walk.ts'

export const actions={
  idle:['客厅休息','lounge'],code:['写代码','desk'],read:['看书','desk'],eat:['吃饭','table'],
  cook:['下厨','kitchen'],wash:['洗碗','kitchen'],brush:['洗漱','bath'],sleep:['睡觉','bed'],
} as const
export type Action=keyof typeof actions
export type Pose=Action|'walk'
export type House=keyof typeof homes
export const poses=Object.keys(actions) as Action[]
export {actionFor} from '../../../src/contracts/home-cues.ts'
export const responses:Record<Pose,readonly [string,string]> = {
  walk:['脚步没停，身边冒出一颗小心心。','带着一颗小心心继续往前走。'],
  idle:['挥挥手，朝你眨了眨眼。','举起手来，又跟你打了声招呼。'],
  code:['指尖停了一拍，又敲了几下。','从屏幕前探出头来。'],
  read:['从书页上方偷偷瞄了一眼。','指尖轻轻压住页角。'],
  eat:['鼓着腮帮子点了点头。','慢慢嚼着，眼睛弯成了月牙。'],
  cook:['探头闻了闻锅里的香气。','手里的勺子轻轻转了一圈。'],
  wash:['手背上挂着一串小泡泡。','啪嗒，一个泡泡破了。'],
  brush:['嘴角沾了一点白泡沫。','咕噜咕噜～'],
  sleep:['睡梦里轻轻蹭了蹭枕头。','轻轻动了动，又睡熟了。'],
}

// 脚底对应地板或椅面，躺下改用被脚。热点坐标仍指向家具，二者分开保存。
const marks:Record<House,Record<Room,MapPoint>>={
  nook:{bed:[130,192],desk:[485,232],bath:[835,159],kitchen:[852,340],table:[678,433],lounge:[263,406]},
  house:{bed:[164,179],desk:[501,147],bath:[695,151],kitchen:[808,224],table:[584,431],lounge:[294,363]},
  courtyard:{bed:[179,182],desk:[485,146],bath:[774,151],kitchen:[693,285],table:[760,490],lounge:[215,381]},
  cottage:{bed:[225,164],desk:[483,146],bath:[735,137],kitchen:[649,285],table:[666,443],lounge:[309,357]},
}

// 在 960 × 540 原画上量脚底路径。房间和岔口按名称共用节点，折线中间的拐点只属于该路段。
function floor<J extends string>(key:House,junctions:Record<J,MapPoint>,paths:(Room|NoInfer<J>|MapPoint)[][]):MapPack{
  const {name,slots}=homes[key]
  const names:string[]=[...slots,...Object.keys(junctions)]
  const pixels:MapPoint[]=[...slots.map(room=>marks[key][room]),...Object.values<MapPoint>(junctions)]
  const roads=paths.map(path=>path.map(p=>typeof p==='string'?names.indexOf(p):pixels.push(p)-1))
  const points=pixels.map(([x,y]):MapPoint=>[x/9.6,y/5.4])
  return {name,slots,points,roads}
}
const floors:Record<House,MapPack>={
  // 衣柜下方横过门槛，再沿书桌左侧出门。餐椅左侧留给进餐，冰箱前留一条横向通道。
  nook:floor('nook',{
    rug:[401,268],study:[485,268],shelf:[625,222],hall:[485,322],
    aisle:[388,358],sofa:[375,405],dining:[612,336],chair:[612,388],corner:[625,308],counter:[667,336],
  },[
    ['bed',[205,212],[333,212],[376,212],[399,237],'rug','study',[550,268],[600,251],'shelf'],
    ['desk','study','hall','dining','counter',[712,336],'kitchen'],
    ['lounge',[303,405],[321,439],[356,439],'sofa','aisle','rug'],
    ['rug','hall','aisle','study','dining','corner','shelf'],
    ['shelf','hall','sofa','dining'],['study','chair'],['corner','counter'],
    ['sofa',[486,385],'chair','dining'],
    ['hall','chair',[612,425],[631,452],[659,452],'table'],
    // 浴室和书房间没有画门。横向过墙的部分在绘制时遮挡，进门后沿马桶前沿到脚垫。
    ['shelf',[646,196],[675,196],[675,180],[769,180],[787,159],'bath'],
  ]),
  // 三扇门分别对准横廊，厨房入口在餐边柜背后，餐椅从左侧绕过桌腿。
  house:floor('house',{study:[418,239],hall:[510,240],bathDoor:[652,236],aisle:[510,338]},[
    ['bed',[259,184],[303,188],[320,204],[321,224],[338,239],'study','hall','bathDoor',
      [678,237],[721,237],[755,237],[783,237],'kitchen'],
    ['desk',[451,142],[428,146],[418,161],'study'],
    ['bath',[666,149],[653,166],'bathDoor'],
    ['hall','aisle',[510,404],[534,431],'table'],
    ['aisle',[482,355],[461,372],[425,372],[377,363],'lounge'],
  ]),
  // 上排经屏风两端，在月洞门正中转入长廊。餐桌从左边长凳外侧绕到前排。
  courtyard:floor('courtyard',{study:[481,188],gate:[481,265],hall:[481,384]},[
    ['bed',[246,191],[289,173],[343,173],[415,173],'study',[535,165],[568,150],[676,150],'bath'],
    ['desk','study',[481,241],'gate','hall'],
    ['gate',[560,278],[614,278],[636,285],'kitchen'],
    ['lounge',[326,382],[390,385],'hall',[544,395],[584,395],[585,411],[610,418],[624,433],[626,470],[650,495],[685,495],'table'],
  ]),
  // 床右侧绕开木箱和花盆。灶台封住右上门，从下方门洞沿餐桌左侧上行。
  cottage:floor('cottage',{study:[483,157],landing:[483,185],hall:[483,387],dining:[553,386]},[
    ['bed',[275,147],[316,148],[365,172],[414,183],'landing','study','desk'],
    ['study',[514,137],[633,137],[662,137],[701,144],'bath'],
    ['landing','hall'],
    ['lounge',[329,360],[353,377],[385,389],'hall','dining',[554,341],[566,315],[597,308],[616,286],'kitchen'],
    ['dining',[557,425],[574,441],[608,445],'table'],
  ]),
}
export function homePack(key:House):MapPack{
  return floors[key]
}
export function anchor(key:House,room:Room){
  const pack=homePack(key)
  return pack.points[pack.slots.indexOf(room)]!
}
export function trip(key:House,from:Room,to:Room){
  const pack=homePack(key)
  return street(pack,pack.slots.indexOf(from),pack.slots.indexOf(to))
}
export function follow(path:readonly MapPoint[],elapsed:number,duration:number){
  return measureWalk(path).at(elapsed,duration)
}
export function duration(path:readonly MapPoint[],preview:boolean){
  return measureWalk(path).seconds(preview)
}
