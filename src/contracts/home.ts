import {homeCues,type HomeAction} from './home-cues.ts'

/** 只传递白名单动作。聊天文本、会话 ID 和平台账号不属于住宅历史。 */
export const homeInvites=['snack','book','soup','nap','bubbles'] as const
/** 可在小屋里发起的五类短时邀请。 */
export type HomeInvite=typeof homeInvites[number]
/** 可以写入小屋记录的事件类型，邀请与完成分开记录。 */
export type HomeMoment=HomeInvite|'pet'|'blanket'|'win'|'wake'|'annoy'|'soothe'|HomeAction
/** 由角色热点判定的轻点类型，抚摸沿用 pet。 */
export type HomePoke='tap'|'knock'|'tail'
/** 睡眠敏感度，关闭时仅播放轻触动画。 */
export const homeLimits={light:3,normal:4,deep:6,off:0} as const
/** 主人为当前角色选择的唤醒阈值。 */
export type SleepMode=keyof typeof homeLimits
/** 短暂反应以宿主时钟为准。delta 是实际发生的好感变化。 */
export interface HomeFeeling {
  key:string;kind:'stir'|'awake'|'annoyed'|'comfort'|'warn'|'thanks';left:number;line:string;delta:number
}
/** 事件来自住宅面板或已验证的主人私聊。 */
export type HomeOrigin='panel'|'chat'
/** 住宅面板的互动及设置操作白名单。 */
export type HomeOp=HomeInvite|'pet'|'stop'|'win'|'clear'|'remember'|'link'|'poke'|'sensitivity'|'bond'|'help'
/** 一条可回忆的动作。at 使用宿主实时时间戳，单位为毫秒。 */
export interface HomeEntry {kind:HomeMoment;at:number;source:HomeOrigin}
/** 只影响表达，不修改角色状态的即时反馈倾向。 */
export type HomeTone='quiet'|'tired'|'bright'|'familiar'|'calm'
/** 当前人设的住宅状态。临时动作的 left 为剩余毫秒数。 */
export interface HomeState {
  scope:string
  cursor:string
  remember:boolean
  linked:boolean
  tone:HomeTone
  action:HomeAction
  sensitivity:SleepMode
  bond:boolean
  feeling?:HomeFeeling
  recent:HomeEntry[]
  active?:{key:string;id:HomeInvite;source:HomeOrigin;left:number}
  touch?:{key:string;source:HomeOrigin;kind:'pet'|'blanket'|'win'}
}
/** 面板与私聊共用的互动摘要，避免存储自由文本。 */
export const homeLabels:Record<HomeMoment,string>={
  snack:'邀请吃点心',book:'邀请一起看书',soup:'邀请一起下厨',nap:'哄她睡觉',
  bubbles:'发起戳泡泡',pet:'摸摸头',blanket:'掖好被子',win:'戳破了五颗泡泡',
  code:homeCues.code[2],read:homeCues.read[2],eat:homeCues.eat[2],cook:homeCues.cook[2],
  wash:homeCues.wash[2],brush:homeCues.brush[2],idle:homeCues.idle[2],sleep:homeCues.sleep[2],
  wake:'被连续点醒，有点委屈',annoy:'被反复逗弄，想静一静',soothe:'被轻轻安抚，平静下来',
}
/** 角色在小屋里的互动心情文案。 */
export const homeTones:Record<HomeTone,string>={
  quiet:'想安静一会儿',tired:'有点困了',bright:'兴致正好',familiar:'和你很熟啦',calm:'悠闲自在',
}
