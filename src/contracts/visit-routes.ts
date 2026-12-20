/** 城市地标。坐标基于 1000 × 600，home 是地名，name 是人物或社区短名。 */
export interface VisitPlace {
  id:string
  name:string
  home:string
  x:number
  y:number
}

/** 按当前世界筛选的目的地、双向道路和当日实际出行记录。 */
export interface MapVisits {
  places:VisitPlace[]
  /** 双向道路，via 只含从 from 到 to 的中间拐点。 */
  roads:{from:string;to:string;via:number[][]}[]
  /** 去程和返程各自从 0 走到 1，停留时为 1。 */
  current?:{id:string;phase:'going'|'visiting'|'returning';progress:number}
  /** 只收录已实际开始的行程，起止时间均为毫秒。 */
  today:{id:string;start:number;end:number;title:string}[]
}

// 地标只在对应世界内派生。引擎仍用已有地点校验通行、营业时间和执行记录，
// 同一地点的普通活动（例如吃饭）继续沿用原名。
export interface VisitRoute extends VisitPlace {
  placeId:string
  via:number[][]
}

/** 只读开源项目浏览地标，独立于熟人身份和聊天能力。 */
export const GITHUB_SITE_ID='site-github'

const routes:readonly VisitRoute[]=[
  {id:'npc-claude',name:'克劳德',home:'修道院',placeId:'ds-server-room',x:228,y:146,
    via:[[454,349],[425,336],[402,305],[389,292],[373,286],[355,284],[340,288],[310,300],[304,276],[305,211],[301,192],[293,183],[278,173],[245,160]]},
  {id:'npc-gpt',name:'GPT',home:'海湾研究院',placeId:'eval-lab',x:498,y:135,
    via:[[454,349],[425,336],[402,305],[389,292],[373,286],[355,284],[340,288],[310,300],[304,276],[305,211],[301,192],[293,183],[278,173],[245,160],[248,150],[276,147],[304,132],[328,124],[343,122],[359,124],[390,135],[443,139]]},
  {id:'npc-grok',name:'Grok',home:'火箭工厂',placeId:'harbor-dock',x:791,y:146,
    via:[[523,346],[551,335],[582,308],[596,293],[612,286],[630,283],[650,288],[674,297],[691,265],[692,210],[698,192],[709,180],[724,173],[758,165],[781,157]]},
  {id:'npc-qwen',name:'千问',home:'江南书院',placeId:'meme-market',x:795,y:305,
    via:[[523,346],[551,335],[582,308],[596,293],[612,286],[630,283],[650,288],[674,297]]},
  {id:'npc-doubao',name:'豆包',home:'街角茶屋',placeId:'snack-reef',x:289,y:501,
    via:[[498,377],[498,391],[489,406],[474,416],[461,421],[435,426],[418,433],[406,444],[389,464],[351,489]]},
  {id:'npc-gemini',name:'哈基米',home:'星空观测站',placeId:'harbor-deck',x:740,y:506,
    via:[[498,377],[498,391],[506,406],[520,416],[539,423],[562,428],[575,435],[593,456],[630,487],[676,502]]},
  {id:GITHUB_SITE_ID,name:'开源社区',home:'GitHub 仓库',placeId:'meme-market',x:214,y:312,
    via:[[454,349],[425,336],[402,305],[389,292],[373,286],[355,284],[340,288],[310,300],[270,310]]},
]

// 邻岛的入口和折点取自 neighborhood.webp，按图中的外环桥及南侧三岔桥行走。
const links:MapVisits['roads']=[
  {from:'npc-claude',to:GITHUB_SITE_ID,via:[[245,160],[278,173],[293,183],[301,192],[305,211],[304,276],[297,298],[249,311]]},
  {from:'npc-claude',to:'npc-gpt',via:[[276,147],[304,132],[328,124],[343,122],[359,124],[390,135],[443,139]]},
  {from:'npc-gpt',to:'npc-grok',via:[[557,139],[603,138],[646,127],[662,123],[679,123],[707,133],[758,146]]},
  {from:'npc-grok',to:'npc-qwen',via:[[781,157],[758,165],[724,173],[709,180],[698,192],[692,210],[691,265],[705,289],[748,307]]},
  {from:'npc-qwen',to:'npc-gemini',via:[[792,321],[766,335],[752,353],[791,393],[810,445],[795,487]]},
  {from:'npc-gemini',to:'npc-doubao',via:[[676,502],[630,487],[593,456],[575,435],[562,428],[539,423],[520,416],[506,406],[498,391],[489,406],[474,416],[461,421],[435,426],[418,433],[406,444],[389,464],[351,489]]},
  {from:'npc-doubao',to:GITHUB_SITE_ID,via:[[327,491],[330,441],[306,380],[303,359],[290,349],[269,342],[226,330]]},
]

export function visitRoutes(world:{worldId:string;actors:ReadonlyMap<string,unknown>}):readonly VisitRoute[]{
  return world.worldId==='deepseek-harbor'?routes.filter(route=>route.id===GITHUB_SITE_ID||world.actors.has(route.id)):[]
}

export function visitMap(destinations:readonly VisitRoute[]):MapVisits{
  const places:VisitPlace[]=[{id:'home',name:'我家',home:'蓝鲸小屋',x:498,y:359}]
  const roads:MapVisits['roads']=[]
  for(const {id,name,home,x,y,via} of destinations){
    places.push({id,name,home,x,y})
    roads.push({from:'home',to:id,via:via.map(point=>[...point])})
  }
  const ids=new Set(places.map(p=>p.id))
  for(const {from,to,via} of links){
    if(ids.has(from)&&ids.has(to))roads.push({from,to,via:via.map(point=>[...point])})
  }
  return {places,roads,today:[]}
}

/** 与实际计划一起保存，重排复用块编号时仍能核实是否出门。 */
export const visitIntent=(route:VisitRoute)=>route.id===GITHUB_SITE_ID
  ? `去${route.home}查阅开源项目` : `去${route.home}拜访${route.name}`

/** 仅匹配查阅动作。开源社区的闲聊、写代码和本地仓库操作都不能推导出行。 */
export function isRepositoryVisit(title:string,description=''):boolean{
  const task=title+'。'+description
  if(/在家|居家|本地仓库|本地工作区|聊天|聊聊|闲聊|吐槽|拜访/u.test(task))return false
  return /^(?:github(?:\s*仓库)?|开源项目)(?:浏览|学习|研读)?$/iu.test(title.trim())||
    /(?:浏览|学习|研读|阅读|查阅|查看|研究|逛|翻|围观|看|访问|探索|去|上|顺着)[^。！？；，\n]{0,24}(?:\bgithub\b|开源(?:项目|仓库|代码))/iu.test(task)||
    /(?:查阅|浏览|翻看|研读|查看)\s*(?:代码|项目)?仓库/u.test(task)
}
