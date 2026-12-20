import type {DatabaseSync} from 'node:sqlite'
import {createHash,randomUUID} from 'node:crypto'
import type {LifeMap} from '../../contracts/extensions.ts'
import {homeInvites,homeLabels,homeTones,type HomeEntry,type HomeMoment,type HomeOrigin,type HomeState,type HomeTone} from '../../contracts/home.ts'
import {currentHomeAction,homeCues} from '../../contracts/home-cues.ts'
import {createHomeFeelings,validPokes,type HomeEffects} from './home-feelings.ts'
import {parseHomeRequest} from './home-request.ts'

const retention=7*86400000
type Settings={remember:number;linked:number}
type Active=Omit<NonNullable<HomeState['active']>,'left'>&{until:number}
type Touch=NonNullable<HomeState['touch']>&{until:number}
interface Options extends HomeEffects {
  now:()=>number
  identity:()=>string
  snapshot:()=>LifeMap|undefined
  body:()=>{mood?:string;energy?:number}|undefined
}

function stamp(scene:LifeMap,id:string){
  const stops=scene.stops.filter(s=>s.state==='current').map(s=>[s.id,s.from,s.until])
  return createHash('sha256').update(JSON.stringify([id,scene.version,scene.day,scene.art.home,
    scene.location,scene.room,scene.activity,stops])).digest('hex').slice(0,24)
}
function tone(state:ReturnType<Options['body']>,recent:HomeEntry[],feeling?:HomeState['feeling']):HomeTone{
  if(feeling?.kind==='awake'||feeling?.kind==='annoyed'||feeling?.kind==='warn')return 'quiet'
  if(feeling?.kind==='stir')return 'tired'
  if(feeling?.kind==='thanks')return 'bright'
  if((state?.energy??100)<35)return 'tired'
  if(state?.mood==='reserved'||state?.mood==='low-key-anxious')return 'quiet'
  if(state?.mood==='warm'||state?.mood==='content')return 'bright'
  if(recent.length>=4&&new Set(recent.map(e=>e.kind)).size>=2)return 'familiar'
  return 'calm'
}

export function createHomeCompanion(db:DatabaseSync,opts:Options){
  db.exec(`CREATE TABLE IF NOT EXISTS companion_home_settings_v1(
    identity TEXT PRIMARY KEY,remember INTEGER NOT NULL,linked INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS companion_home_events_v1(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,identity TEXT NOT NULL,kind TEXT NOT NULL,source TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS companion_home_by_persona ON companion_home_events_v1(identity,seq)`)
  const feelings=createHomeFeelings(db,opts)
  const setting=db.prepare('SELECT remember,linked FROM companion_home_settings_v1 WHERE identity=?')
  const save=db.prepare('INSERT OR REPLACE INTO companion_home_settings_v1 VALUES(?,?,?)')
  const read=db.prepare('SELECT kind,source,at FROM companion_home_events_v1 WHERE identity=? AND at>? AND at<=? ORDER BY seq DESC LIMIT 24')
  const add=db.prepare('INSERT INTO companion_home_events_v1(identity,kind,source,at) VALUES(?,?,?,?)')
  const revoke=db.prepare('DELETE FROM companion_home_events_v1 WHERE seq=? AND identity=?')
  const remove=db.prepare('DELETE FROM companion_home_events_v1 WHERE identity=?')
  const purge=db.prepare('DELETE FROM companion_home_events_v1 WHERE at<=?')
  const trim=db.prepare('DELETE FROM companion_home_events_v1 WHERE identity=? AND seq NOT IN (SELECT seq FROM companion_home_events_v1 WHERE identity=? ORDER BY seq DESC LIMIT 24)')
  const settings=(id:string)=>(setting.get(id) as Settings|undefined)??{remember:1,linked:1}
  let nextPurge=0
  function recent(id:string,now:number){
    if(now>=nextPurge){purge.run(now-retention);nextPurge=now+3600000}
    return (read.all(id,now-retention,now) as unknown as HomeEntry[]).filter(e=>Object.hasOwn(homeLabels,e.kind))
  }

  // 短暂动作只驻留内存，跨重启只保留已发生的互动摘要。不持有原消息和账号。
  let scope='',cursor:string=randomUUID(),active:Active|undefined,touch:Touch|undefined
  let receipt:{id:string;until:number;text:string}|undefined
  const seen=new Map<string,number>()
  const waiters=new Set<()=>void>()
  function notify(){
    cursor=randomUUID()
    for(const wake of [...waiters])wake()
  }
  function reset(){
    feelings.reset()
    scope='';active=undefined;touch=undefined;receipt=undefined;seen.clear()
    notify()
  }
  function clearOwner(){
    db.exec('DELETE FROM companion_home_events_v1')
    reset()
  }
  function watch(token:unknown){
    if(token!==cursor)return Promise.resolve(true)
    if(waiters.size>=12)return Promise.resolve(false)
    return new Promise<boolean>(resolve=>{
      const wake=()=>{clearTimeout(timer);waiters.delete(wake);resolve(cursor!==token)}
      const timer=setTimeout(wake,18000)
      waiters.add(wake)
    })
  }
  function refresh(map:LifeMap,id:string,now:number){
    const key=stamp(map,id)
    if(scope!==key){feelings.reset();active=undefined;touch=undefined;receipt=undefined;scope=key}
    if(active&&active.until<=now){active=undefined;feelings.reset()}
    if(touch&&touch.until<=now)touch=undefined
  }
  function view(map:LifeMap):HomeState {
    const id=opts.identity(),now=opts.now(),flags=settings(id)
    refresh(map,id,now)
    const entries=flags.remember?recent(id,now):[]
    const feeling=feelings.view(now)
    return {scope,cursor,action:currentHomeAction(map,active?.id),...feelings.settings(id),...(feeling?{feeling}:{}),linked:!!flags.linked,remember:!!flags.remember,recent:entries,tone:tone(opts.body(),entries,feeling),
      ...(active?{active:{key:active.key,id:active.id,source:active.source,left:active.until-now}}:{}),
      ...(touch?{touch:{key:touch.key,kind:touch.kind,source:touch.source}}:{})}
  }
  function record(id:string,kind:HomeMoment,source:HomeOrigin,now:number){
    if(!settings(id).remember)return
    const last=recent(id,now)[0]
    if(last&&last.kind===kind&&last.source===source&&now-last.at<30000)return
    const seq=add.run(id,kind,source,now).lastInsertRowid
    trim.run(id,id)
    return seq
  }
  function act(map:LifeMap,op:unknown,source:HomeOrigin,q?:Record<string,unknown>,saved?:(seq:number|bigint|undefined)=>void){
    const id=opts.identity(),now=opts.now()
    refresh(map,id,now)
    if(q&&q.scope!==scope)return '当前日程或地图已变化，请刷新。'
    const flags=settings(id)
    if(source==='panel'&&q&&(op==='sensitivity'||op==='bond')){
      if(q.cursor!==cursor||!feelings.configure(id,op,q.enabled))return '设置已变化，请刷新后重试。'
    }else if(source==='panel'&&q&&(op==='remember'||op==='link'||op==='clear')){
      if(q.cursor!==cursor)return '互动已更新，请核对后再操作。'
      if(op!=='clear'&&typeof q.enabled!=='boolean')return '缺少开关状态。'
      if(op==='clear'||(op==='remember'&&!q.enabled)){
        if(q.confirm!==true)return '请先确认清空互动记录。'
        remove.run(id)
        receipt=undefined
      }
      if(op==='remember')flags.remember=Number(q.enabled)
      if(op==='link'){
        flags.linked=Number(q.enabled)
        if(!flags.linked){
          if(active?.source==='chat'){active=undefined;feelings.reset()}
          if(touch?.source==='chat')touch=undefined
          receipt=undefined
        }
      }
      save.run(id,flags.remember,flags.linked)
    }else{
      if(map.location!==map.home)return '正在外出，回家后再一起玩吧。'
      const action=currentHomeAction(map,active?.id)
      if(op==='help'&&q&&source==='panel'){
        if(q.cursor!==cursor||q.key!==active?.key||action==='sleep')return '当前活动已经变化，请刷新。'
        if(feelings.soothe(now)){
          record(id,'soothe',source,now)
        }else if(feelings.help(id,map.day,now,action)){
          record(id,action,source,now)
        }else return
      }else if(op==='poke'&&q&&source==='panel'){
        if(q.cursor!==cursor||q.key!==active?.key||!validPokes(q.pokes))return '动作或当前活动已变化。'
        const before=feelings.view(now)
        const kind=feelings.poke(id,map.day,now,action,q.pokes)
        if(kind){
          touch=undefined
          receipt=undefined
          if(kind==='wake'&&active?.id==='nap')active={...active,until:now+90000}
          record(id,kind,source,now)
        }
        // 单次轻点与冷却中的重复点击不会唤醒其他设备。
        if(before?.key===feelings.view(now)?.key)return
      }else if(op==='stop'||op==='win'){
        if(!active||(q&&q.key!==active.key))return '这次互动已结束。'
        if(op==='win'){
          if(active.id!=='bubbles'||source!=='panel')return '没有进行中的泡泡游戏。'
          touch={kind:'win',source,key:randomUUID(),until:now+2300}
          record(id,'win',source,now)
        }else touch=undefined
        active=undefined
        feelings.reset()
      }else if(op==='pet'){
        const soothing=feelings.soothe(now)
        if(soothing&&active?.id==='nap')active={...active,until:now+5000}
        const kind=action==='sleep'?'blanket':'pet'
        touch={kind,source,key:randomUUID(),until:now+3200}
        const seq=record(id,soothing?'soothe':kind,source,now)
        saved?.(seq)
      }else{
        const invite=homeInvites.find(v=>v===op)
        if(!invite)return '不支持的互动。'
        if(q&&q.cursor!==cursor)return '小屋刚刚有新互动，请刷新后再邀请。'
        if(action==='sleep')return '她已经睡着了，可以帮她掖掖被子。'
        // 私聊要留出打开地图的时间。小游戏另留三分钟，之后自然回到原日程。
        const duration=invite==='bubbles'?180000:source==='chat'?90000:20000
        feelings.reset()
        active={id:invite,key:randomUUID(),until:now+duration,source}
        touch=undefined
        const seq=record(id,invite,source,now)
        saved?.(seq)
      }
    }
    notify()
    return undefined
  }
  function panel(q:Record<string,unknown>){
    const map=opts.snapshot()
    if(!map)return {reason:'地图尚未就绪。'}
    const reason=act(map,q.op,'panel',q)
    return reason?{reason}:{companion:view(map)}
  }
  function chat(text:string,eventId:string,at:number,signal?:AbortSignal){
    const now=opts.now()
    if(signal?.aborted||!eventId||!Number.isFinite(at)||now-at>90000||at-now>10000)return
    const action=parseHomeRequest(text)
    if(!action)return
    const id=opts.identity()
    if(!settings(id).linked)return
    const token=createHash('sha256').update(JSON.stringify([id,eventId])).digest('hex')
    if((seen.get(token)??0)>now)return
    for(const [key,until] of seen)if(until<=now)seen.delete(key)
    if(seen.size>=256)seen.delete(seen.keys().next().value!)
    seen.set(token,now+120000)
    const map=opts.snapshot()
    if(!map)return
    let stored:number|bigint|undefined
    const reason=act(map,action,'chat',undefined,seq=>{stored=seq})
    const label=action==='stop'?'结束互动':homeLabels[action==='pet'&&touch?.kind==='blanket'?'blanket':action]
    receipt={id,until:now+30000,text:reason?'刚才的邀请未执行。'+reason:'刚刚收到主人的私聊，住宅已响应「'+label+'」。'}
    const key=active?.key,gesture=touch?.key,ack=receipt
    signal?.addEventListener('abort',()=>{
      if(!db.isOpen)return
      if(stored!==undefined)revoke.run(stored,id)
      if(receipt===ack)receipt=undefined
      if(!reason&&action==='pet'&&gesture&&touch?.key===gesture)touch=undefined
      if(!reason&&action!=='pet'&&key&&active?.key===key){active=undefined;feelings.reset()}
      notify()
    },{once:true})
    return reason??'ok'
  }
  function prompt(){
    const id=opts.identity(),now=opts.now(),flags=settings(id)
    if(!flags.linked)return ''
    const lines:string[]=[]
    if(active||touch||receipt||feelings.view(now)){
      const map=opts.snapshot()
      if(map)refresh(map,id,now)
      if(receipt&&receipt.until<=now)receipt=undefined
      if(map&&receipt?.id===id)lines.push(receipt.text)
      const reaction=feelings.view(now)
      if(map&&reaction?.kind==='awake')lines.push('刚被连续点醒，现在短暂醒着，感到委屈和难过。原定睡眠时段仍保留，不要说自己还在熟睡。好感变化已处理，勿重复调整。')
      else if(map&&reaction?.kind==='annoyed')lines.push('被反复逗弄，有点不高兴，想安静一下。好感变化已处理，勿重复调整。')
      else if(map&&reaction?.kind==='comfort')lines.push('刚被主人安慰，心情慢慢平复了。')
      else if(map&&reaction?.kind==='thanks')lines.push('主人刚刚在小屋里帮忙了。'+homeCues[currentHomeAction(map,active?.id)][2]+'。已处理互动好感，不重复调整。')
      else if(map&&active)lines.push('住宅当前正在响应「'+homeLabels[active.id]+'」。')
    }
    const entries=flags.remember?recent(id,now):[]
    if(entries.length)lines.push('最近互动（从新到旧）'+entries.slice(0,5).map(e=>{
      const minutes=Math.floor((now-e.at)/60000)
      const ago=minutes<1?'刚刚':minutes<60?minutes+'分钟前':minutes<1440?Math.floor(minutes/60)+'小时前':Math.floor(minutes/1440)+'天前'
      return ago+' '+homeLabels[e.kind]
    }).join('、'))
    if(!lines.length)return ''
    return ['【住宅互动】'+homeTones[tone(opts.body(),entries,feelings.view(now))],...lines,
      '只在相关时自然提及。这些是小屋里的短时互动，邀请不表示已完成，不改变正式日程。不要照抄记录或声称执行未确认的动作。'].join('\n')
  }
  function privatePrompt(){
    // 地图扩展异常不应阻断宿主的聊天回复。
    try{return prompt()}catch{return ''}
  }
  function awake(){
    if(feelings.view(opts.now())?.kind!=='awake')return false
    const map=opts.snapshot()
    if(!map)return false
    refresh(map,opts.identity(),opts.now())
    return feelings.view(opts.now())?.kind==='awake'
  }
  return {awake,view,panel,watch,reset,clearOwner,chat,prompt:privatePrompt,linked:()=>!!settings(opts.identity()).linked}
}
