import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {homeCues,type HomeAction} from '../../contracts/home-cues.ts'
import {homeLimits,type HomeFeeling,type HomePoke,type SleepMode} from '../../contracts/home.ts'

type Kind='wake'|'annoy'|'comfort'
export interface HomeEffects {
  react?:(kind:Kind)=>boolean
  adjust?:(delta:number,reason:string)=>number
}
type Preference={sensitivity:SleepMode;bond:boolean}
type Reaction=Omit<HomeFeeling,'left'>&{until:number;applied:boolean}
const modes=new Set(['tap','knock','tail'])
export function validPokes(value:unknown):value is HomePoke[]{
  return Array.isArray(value)&&value.length>0&&value.length<=6&&value.every(v=>modes.has(v))
}

/** 只有宿主计数和结算。连续手势按房间、日程和邀请隔离，刷新不会免除冷却。 */
export function createHomeFeelings(db:DatabaseSync,effects:HomeEffects){
  db.exec(`CREATE TABLE IF NOT EXISTS companion_home_touch_v1 (
    identity TEXT PRIMARY KEY, sensitivity TEXT NOT NULL, bond INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS companion_home_limits_v1 (
    id INTEGER PRIMARY KEY CHECK(id=1), last_effect INTEGER NOT NULL, day TEXT NOT NULL, spent INTEGER NOT NULL)`)
  db.exec(`CREATE TABLE IF NOT EXISTS companion_home_help_v1 (
    id INTEGER PRIMARY KEY CHECK(id=1),last_effect INTEGER NOT NULL,day TEXT NOT NULL,activities TEXT NOT NULL)`)
  const rewards=db.prepare('SELECT last_effect,day,activities FROM companion_home_help_v1 WHERE id=1')
  const keep=db.prepare('INSERT OR REPLACE INTO companion_home_help_v1 VALUES(1,?,?,?)')
  const get=db.prepare('SELECT sensitivity,bond FROM companion_home_touch_v1 WHERE identity=?')
  const set=db.prepare('INSERT OR REPLACE INTO companion_home_touch_v1 VALUES(?,?,?)')
  const budget=db.prepare('SELECT last_effect,day,spent FROM companion_home_limits_v1 WHERE id=1')
  const update=db.prepare('INSERT OR REPLACE INTO companion_home_limits_v1 VALUES(1,?,?,?)')
  let feeling:Reaction|undefined
  let taps:number[]=[]
  let target=''
  function reset(){feeling=undefined;taps=[];target=''}
  function settings(id:string):Preference{
    const row=get.get(id)
    const value=String(row?.sensitivity)
    return {sensitivity:Object.hasOwn(homeLimits,value)?value as SleepMode:'normal',bond:row?.bond!==0}
  }
  function configure(id:string,op:'sensitivity'|'bond',value:unknown){
    const prefs=settings(id)
    if(op==='sensitivity'){
      if(typeof value!=='string'||!Object.hasOwn(homeLimits,value))return false
      prefs.sensitivity=value as SleepMode
      reset()
    }else{
      if(typeof value!=='boolean')return false
      prefs.bond=value
    }
    set.run(id,prefs.sensitivity,Number(prefs.bond))
    return true
  }
  function view(now:number):HomeFeeling|undefined{
    if(!feeling)return
    if(feeling.until<=now){
      // 提醒结束只淘汰超出窗口的点按，最近的几下仍应计入连续动作。
      feeling=undefined
      taps=taps.filter(t=>now>=t&&now-t<4000)
      return
    }
    const {key,kind,until,line,delta}=feeling
    return {key,kind,left:until-now,line,delta}
  }
  function react(kind:HomeFeeling['kind'],line:string,until:number,delta=0,applied=false){
    feeling={kind,line,key:randomUUID(),until,delta,applied}
  }
  // 冷却覆盖刷新、换设备、改世界和重启。账本只保存计数和时间，不保存动作内容。
  function apply(kind:'wake'|'annoy',day:string,now:number,enabled:boolean){
    const row=budget.get()
    if(row&&now-Number(row.last_effect)<20*60000)return {delta:0,applied:false}
    const spent=row?.day===day?Number(row.spent):0
    const requested=Math.min(kind==='wake'?2:1,Math.max(0,4-spent))
    const applied=effects.react?.(kind)??false
    const reason=kind==='wake'?'小屋里被反复点醒':'在小屋里被反复打扰'
    const delta=enabled&&requested?(effects.adjust?.(-requested,reason)??0):0
    update.run(now,day,spent+Math.abs(delta))
    return {delta,applied}
  }
  function help(id:string,day:string,now:number,action:HomeAction){
    const current=view(now)
    if(current?.kind==='thanks'||current?.kind==='comfort'||action==='sleep')return false
    reset()
    let delta=0
    const row=rewards.get()
    const acts=row?.day===day?String(row.activities).split(','):[]
    const last=Number(budget.get()?.last_effect??0)
    // 只奖励不同的协助，避免反复点同一动作，或在打扰后立即加回好感。
    if(acts.length<2&&!acts.includes(action)&&(!row||now-Number(row.last_effect)>=20*60000)&&(!last||now-last>=20*60000)){
      const enabled=settings(id).bond
      if(enabled)delta=effects.adjust?.(1,homeCues[action][2])??0
      effects.react?.('comfort')
      keep.run(now,day,[...acts,action].join(','))
    }
    react('thanks',homeCues[action][1],now+4200,delta)
    return true
  }
  function poke(id:string,day:string,now:number,action:HomeAction,events:HomePoke[]){
    const sleeping=action==='sleep'
    const prefs=settings(id)
    const threshold=homeLimits[prefs.sensitivity]
    if(!threshold)return
    const current=view(now)
    if(current&&(current.kind==='awake'||current.kind==='annoyed'||current.kind==='comfort'))return
    for(const event of events){
      const spot=sleeping?'sleep':event==='tail'?'tail':action
      if(spot!==target){reset();target=spot}
      taps=taps.filter(t=>now>=t&&now-t<4000)
      taps.push(now)
      const limit=sleeping?threshold:5
      if(taps.length>=limit){
        const kind=sleeping?'wake':'annoy'
        const {delta,applied}=apply(kind,day,now,prefs.bond)
        const line=spot==='tail'?'尾巴也会疼的，先让我静一会儿吧。':homeCues[action][4]
        react(sleeping?'awake':'annoyed',line,now+(sleeping?90000:35000),delta,applied)
        taps=[]
        return kind
      }
      if(taps.length>=2){
        const line=spot==='tail'?'尾巴有点痒，轻一点嘛。':homeCues[action][3]
        react(sleeping?'stir':'warn',line,taps[0]!+4000)
      }
    }
  }
  function soothe(now:number){
    const current=view(now)
    taps=[];target=''
    if(current?.kind==='comfort')return false
    if(current?.kind!=='awake'&&current?.kind!=='annoyed'){feeling=undefined;return false}
    if(feeling?.applied)effects.react?.('comfort')
    react('comfort',current.kind==='awake'?'她慢慢放松下来，抱着被子重新睡着了。':'她轻轻蹭了蹭你的手，慢慢平静下来。',now+5000)
    return true
  }
  return {reset,settings,configure,view,poke,soothe,help}
}
