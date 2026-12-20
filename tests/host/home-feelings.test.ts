import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHomeCompanion} from '../../src/host/dsh/home-companion.ts'
import type {LifeMap} from '../../src/contracts/extensions.ts'

function fixture(t:TestContext){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const state={now:Date.now(),id:'one',energy:70,mood:'calm'}
  const map:LifeMap={day:'2026-12-19',now:state.now,offset:480,art:{city:'desktop',home:'nook'},version:'v1',
    preference:{city:'auto',home:'nook'},home:'a',location:'a',name:'小屋',room:'desk',activity:'写代码',layout:'local',
    theme:'coast',places:[],rooms:[],stops:[]}
  const reactions:string[]=[],deltas:number[]=[]
  const open=()=>createHomeCompanion(db,{snapshot:()=>map,now:()=>state.now,identity:()=>state.id,body:()=>state,react:kind=>{reactions.push(kind);return true},adjust:delta=>{deltas.push(delta);return delta}})
  const home=open()
  const view=()=>home.view(map)
  const send=(op:string,params:object={})=>{
    const s=view()
    return home.panel({scope:s.scope,cursor:s.cursor,op,key:s.active?.key,...params})
  }
  const poke=(n:number,spot='tap')=>send('poke',{pokes:Array(n).fill(spot)}).companion?.feeling
  return {db,state,map,open,home,view,send,poke,reactions,deltas}
}


for(const [room,title,action,hint] of [
  ['desk','写代码','code','小黄鸭'],['desk','看书','read','书'],['table','午餐','eat','纸巾'],
  ['kitchen','做饭','cook','汤'],['kitchen','洗碗','wash','盘子'],['bath','刷牙','brush','毛巾'],
  ['lounge','休息','idle','手心'],['bed','整理床铺','idle','手心'],
] as const)test(title+'时有自己的协助、提醒和打断反馈，不能叫醒',t=>{
  const {map,view,send,poke,home,deltas,state}=fixture(t)
  map.room=room;map.activity=title
  assert.equal(view().action,action)
  const good=send('help').companion?.feeling
  assert.equal(good?.kind,'thanks')
  assert.ok(good.line.includes(hint))
  assert.equal(view().recent[0]?.kind,action)
  assert.equal(good.delta,1)
  send('help')
  assert.deepEqual(deltas,[1])
  state.now+=5000
  assert.equal(poke(1),undefined)
  assert.equal(poke(3,'knock')?.kind,'warn')
  const upset=poke(1)
  assert.equal(upset?.kind,'annoyed')
  assert.equal(upset.delta,-1)
  assert.equal(home.awake(),false)
  assert.equal(view().tone,'quiet')
  assert.doesNotMatch(home.prompt(),/被连续点醒/)
  poke(6)
  assert.deepEqual(deltas,[1,-1])
  send('pet')
  assert.equal(view().feeling?.kind,'comfort')
  assert.deepEqual(deltas,[1,-1])
  state.now+=5001
  assert.equal(view().feeling,undefined)
  assert.equal(view().action,action)
})

test('只在真实睡眠中点醒，醒来后仍保留排班，安抚或到期恢复',t=>{
  const {map,view,send,poke,home,deltas,reactions,state}=fixture(t)
  map.room='bed';map.activity='夜间睡眠'
  assert.ok(send('help').reason)
  assert.equal(poke(2)?.kind,'stir')
  send('pet')
  assert.equal(view().recent[0]?.kind,'blanket')
  assert.equal(poke(3)?.kind,'stir')
  const latest=view()
  const waking=poke(1,'tail')
  assert.equal(waking?.kind,'awake')
  assert.equal(waking.left,90000)
  assert.equal(home.awake(),true)
  assert.match(home.prompt(),/刚被连续点醒/)
  assert.deepEqual(deltas,[-2])
  assert.deepEqual(reactions,['wake'])
  assert.ok(send('poke',{cursor:latest.cursor,pokes:['tap']}).reason)
  state.now+=90001
  assert.equal(home.awake(),false)
  assert.equal(view().action,'sleep')
  assert.equal(poke(4)?.delta,0)
  send('pet')
  assert.equal(view().feeling?.kind,'comfort')
  assert.deepEqual(reactions,['wake'])
  assert.equal(home.awake(),false)
  assert.equal(map.activity,'夜间睡眠')
})

test('连续手势按四秒滚动窗口、部位和当前日程分开计数',t=>{
  const {state,map,view,poke,send}=fixture(t)
  poke(1)
  state.now+=3600
  poke(2)
  state.now+=600
  assert.equal(poke(2)?.kind,'warn')
  assert.equal(poke(1)?.kind,'annoyed')
  state.now+=35000
  assert.equal(view().feeling,undefined)
  assert.equal(poke(3,'tail')?.kind,'warn')
  assert.equal(poke(1),undefined)
  const old=view()
  map.activity='看书'
  assert.ok(send('poke',{scope:old.scope,pokes:['tap']}).reason)
  assert.equal(poke(4,'tail')?.kind,'warn')
  assert.match(poke(1,'tail')!.line,/尾巴/)
  map.location='school'
  assert.equal(view().feeling,undefined)
  assert.ok(send('help').reason)
  assert.ok(send('poke',{pokes:['knock']}).reason)
})

test('协助和打扰受实际日预算和冷却限制，关闭好感和打扰的设置可恢复',t=>{
  const {home,state,map,view,send,poke,open,deltas}=fixture(t)
  const tick=()=>{state.now+=1200001}
  send('help');tick();send('help')
  map.activity='看书';send('help')
  tick();map.room='table';map.activity='晚饭';send('help')
  assert.deepEqual(deltas,[1,1])
  map.room='bed';map.activity='睡觉'
  send('sensitivity',{enabled:'light'})
  assert.equal(poke(3)?.delta,-2)
  const reload=open()
  const s=reload.view(map)
  assert.equal(s.sensitivity,'light')
  assert.equal(reload.panel({op:'poke',scope:s.scope,cursor:s.cursor,pokes:Array(4).fill('tap')}).companion?.feeling?.delta,0)
  tick()
  send('sensitivity',{enabled:'deep'})
  assert.equal(poke(5)?.kind,'stir')
  assert.equal(poke(1)?.delta,-2)
  tick();assert.equal(poke(6)?.delta,0)
  assert.deepEqual(deltas,[1,1,-2,-2])
  tick();map.day='2026-12-20'
  send('bond',{enabled:false})
  assert.equal(poke(6)?.delta,0)
  assert.equal(open().view(map).bond,false)
  send('sensitivity',{enabled:'off'})
  tick();assert.equal(poke(6),undefined)
  assert.equal(home.awake(),false)
  assert.deepEqual(deltas,[1,1,-2,-2])
  assert.equal(view().sensitivity,'off')
})

test('短时小睡允许叫醒，恢复后继续原先活动，拒绝非法数据和已结束邀请',t=>{
  const {state,view,send,poke}=fixture(t)
  for(const pokes of [null,[],Array(7).fill('tap'),['other'],['tap',0]])assert.ok(send('poke',{pokes}).reason)
  assert.ok(send('sensitivity',{enabled:'constructor'}).reason)
  assert.ok(send('bond',{enabled:1}).reason)
  send('nap')
  const key=view().active?.key
  state.now+=19000
  assert.equal(poke(4)?.kind,'awake')
  assert.equal(view().active?.left,90000)
  send('pet')
  assert.equal(view().active?.left,5000)
  state.now+=5100
  assert.equal(view().action,'code')
  assert.ok(send('poke',{key,pokes:['tap']}).reason)
})
