import {cities,type MapPack} from './map-packs.ts'

// 名称只描述画面里实际存在的地标。虚构地点全名留给详情，不能借用空位。
type Slot=typeof cities[keyof typeof cities]['slots'][number]
/** 插画上的实物短名及可匹配的地点语义。 */
export const landmarks:Record<Slot,readonly [string,RegExp]>={
  bubble:['气泡小屋',/气泡.*(?:窝|舱|屋)|桌面.*(?:家|小窝)|bubble.home/iu],
  terminal:['终端工作台',/终端窗口|终端工作|本地工作区|代码区|terminal/iu],
  community:['社区街',/浏览器社区|社区街|开源社区|网络社区/iu],
  snacks:['零食角',/零食|甜品|蛋糕|点心|snack/iu],
  abyss:['深水角',/深水|黑屏|深海|海渊|abyss/iu],
  observer:['观察窗',/观察窗|观察[舱仓台]|观测[仓舱窗]/u],
  testBench:['测试沙盒',/测试沙盒|单测台|测试台|评测室|跑分台|sandbox/iu],
  skyDeck:['星空观景台',/锁屏星空|星空窗|壁纸观景|天文台|观星台|星空观景/iu],
  download:['下载码头',/下载文件夹|剪贴板|下载码头|文件码头/iu],
  archives:['文件夹书架',/文件夹回廊|文件夹书架|小夜刊书架|文档回廊/iu],
  servers:['服务器走廊',/后台进程|内存缓存|静默廊|机房|服务器|server.room/iu],
  fan:['散热风扇',/散热|通风口|风扇|cooling/iu],
  taskbar:['任务栏',/任务栏|屏幕边缘|taskbar/iu],
  home:['住宅',/住宅|住所|住处|公寓|宿舍|小屋|民宅|宅院|^家$|^home$/iu],
  school:['学校操场',/中学|小学|学校|校园|大学|操场|school|campus/iu],
  academy:['山门院落',/书院|宗门|仙门|学堂|门派|山门/iu],
  park:['公园',/公园|花园|园林|park|garden/iu],
  station:['车站',/车站|地铁站|火车站|铁路站|station/iu],
  cafe:['餐饮街',/餐厅|小吃|饭馆|咖啡|酒馆|茶楼|cafe|restaurant/iu],
  temple:['殿阁',/神社|庙|寺院|宫殿|大殿|temple/iu],
  shop:['商街',/商街|商业街|商场|市场|集市|超市|商店|市集|shop|market/iu],
  work:['办公楼',/公司|写字楼|办公楼|办公区|office|workplace/iu],
  tower:['观光塔',/观光塔|电视塔|广播塔/u],
  theatre:['剧院',/剧院|剧场|演艺中心|音乐厅/u],
  farm:['农田',/田地|农田|稻田|农场|farm/iu],
  bridge:['桥梁',/大桥|拱桥|桥梁|石桥|桥头|^桥$|bridge/iu],
  hall:['会馆',/会馆|体育馆|礼堂/u],arena:['广场',/广场|比武台|演武场/u],
  pagoda:['古塔',/佛塔|古塔|宝塔|藏经塔/u],lake:['湖泊',/池塘|湖泊|水潭|湖畔|灵池/u],
  pavilion:['凉亭',/凉亭|水榭|亭台/u],gate:['山门',/牌坊|大门|门楼/u],
  canal:['河道',/河道|水道|运河/u],castle:['城堡',/城堡|王宫|castle/iu],
  plaza:['广场',/广场|喷泉/u],church:['教堂',/教堂|大教堂|church/iu],
  pasture:['牧场',/牧场|牧羊|羊群/u],mill:['风车',/磨坊|风车/u],
}
/** 匹配地标所需的最小地点信息。 */
export type Site={id:string;name:string;category:string}
type WorldSites={home:string;places:readonly Site[]}
export function siteKind(place:Site):Slot|undefined{
  const slots=Object.keys(landmarks) as Slot[]
  const found=slots.find(k=>landmarks[k][1].test(place.name))
  if(found)return found
  return slots.find(k=>k===place.category.toLowerCase()&&k!=='home'&&k!=='work')
}
export function assignPlaces(map:WorldSites,pack:MapPack){
  const slots=new Map<string,number>()
  if(!pack.roads.length)return slots
  const used=new Set<number>()
  for(const place of map.places){
    const kind=siteKind(place)
    // 住宅也要符合画面，例如气泡小屋不能放在普通公寓上。
    const site=place.id===map.home?kind==='bubble'?'bubble':kind&&kind!=='home'?undefined:'home':kind
    if(!site||(site==='home'||site==='bubble')&&place.id!==map.home)continue
    const i=pack.slots.indexOf(site)
    if(i<0||used.has(i))continue
    used.add(i)
    slots.set(place.id,i)
  }
  return slots
}
export function landmarkName(pack:MapPack,i:number){
  return landmarks[pack.slots[i] as Slot]?.[0]
}
export function fitMaps(map:WorldSites,needs:ReadonlySet<string>){
  return (Object.keys(cities) as (keyof typeof cities)[]).filter(key=>{
    const placed=assignPlaces(map,cities[key])
    return [...needs].every(id=>placed.has(id))
  })
}
