import type {MediaReply} from './media.ts'
import type {MapArt,MapStyle} from './map-packs.ts'
import type {HomeState} from './home.ts'
import type {MapVisits} from './visit-routes.ts'

/** 随主插件提供的可选模块。 */
export type ExtensionId = 'creative' | 'map' | 'selfie' | 'voice'
/** 未安装、已安装但停用、已启用。 */
export type ExtensionMode = 'absent' | 'off' | 'on'
/** 宿主级安装状态。变更须带最近读到的修订号。 */
export interface ExtensionState {
  revision: number
  creative: ExtensionMode
  map: ExtensionMode
  selfie: ExtensionMode
  voice: ExtensionMode
}
/** 住宅的六个功能区。 */
export type Room = 'bed' | 'bath' | 'kitchen' | 'table' | 'desk' | 'lounge'
/** 当日一段日程。时间为毫秒，travel 为估计的分钟数。 */
export interface Stop {
  id:string
  title:string
  activityKind?:string
  from:number
  until:number
  place:string
  room:Room
  state:'visited'|'current'|'planned'|'missed'|'cancelled'
  changed:boolean
  travel:number|null
}
/** 公开仓库访问记录 */
export interface RepositoryEvent {
  at:number
  actor:'chat'|'study'
  action:'search'|'readme'|'read'|'list'|'repo'|'note'
  status:'running'|'ok'|'error'
  repo?:string
  info:string
}
/** 当前世界的角色位置、布局与日程快照。 */
export interface LifeMap {
  visits?:MapVisits
  repositoryEvents?:RepositoryEvent[]
  weather?:string
  companion?:HomeState
  version:string
  art:MapArt
  preference:MapStyle
  day:string
  now:number
  offset:number
  name:string
  home:string
  location:string
  activity:string
  room:Room
  avatar?:string
  layout:'local'|'model'
  selection?:'pending'|'fallback'|'ready'|'manual'
  selectionIssue?:string
  landscape?:'sea'|'forest'|'night'|'sand'
  theme:'coast'|'garden'|'dusk'
  rooms:Room[]
  places:{id:string;name:string;category:string;open:boolean;minutes:number|null}[]
  stops:Stop[]
}
/** 主人面板的扩展操作回执。 */
export type ExtensionReply = {ok:true;state:ExtensionState;media?:MediaReply;vpn?:import('./vpn.ts').VpnView;scene?:LifeMap;companion?:HomeState;changed?:boolean}|{ok:false;reason:string}
