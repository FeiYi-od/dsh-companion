import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {resolve} from 'node:path'
import {createCompanionGrowth} from '../../src/host/dsh/companion-growth.ts'
import type {OpenTopic} from '../../src/host/dsh/open-topics.ts'

function room(t:TestContext){
  const db=new DatabaseSync(':memory:')
  let persona='one',clock=Date.parse('2026-07-12T01:00:00Z'),calls=0
  let act: (prompt:string)=>Promise<string>=async()=>JSON.stringify({changes:[]})
  const start=()=>createCompanionGrowth(db,{
    offset:480,now:()=>clock,day:at=>new Date(at+480*60000).toISOString().slice(0,10),
    identity:()=>persona,whale:()=>false,assets:resolve('assets'),search:async()=>[],
    generate:async()=>'{}',decideThreads:prompt=>{calls++;return act(prompt)},
  })
  let g=start()
  t.after(()=>{g.close();db.close()})
  const list=()=> (g.handle({action:'view'}) as {topics:OpenTopic[]}).topics.filter(x=>x.kind==='conversation')
  const send=(role:'user'|'assistant'|'share',id:string,text:string,route='owner-session')=>g.record(role,id,text,clock,undefined,route)
  const move=(minutes:number)=>{clock+=minutes*60000}
  const run=async(...changes:unknown[])=>{
    act=async()=>JSON.stringify({changes})
    move(1)
    await g.threads.tick(clock)
  }
  return {db,send,list,run,move,calls:()=>calls,g:()=>g,now:()=>clock,offers:()=>g.threads.opportunities(clock),
    swap:(id:string)=>{persona=id},output:(fn:typeof act)=>{act=fn},restart:()=>{g.close();g=start()}}
}

test('双方的未完话题跨日和重启保留，时机由模型决定，补答、放下和再次提及分别处理',async t=>{
  const r=room(t)
  r.send('user','a','我把手工望远镜送去返修，旧琴也交给老师调音了。','qq')
  r.send('assistant','b','你选好下周要穿的演出服了吗？','qq')
  await r.run({action:'open',source:0,quote:'手工望远镜送去返修',afterMinutes:250},
    {action:'open',source:0,quote:'旧琴也交给老师调音了'},
    {action:'open',source:1,quote:'选好下周要穿的演出服了吗',afterMinutes:80})
  assert.equal(r.list().length,3)
  r.move(79);assert.equal(r.offers().length,0)
  r.restart();r.move(2)
  assert.equal(r.offers()[0]?.text,'选好下周要穿的演出服了吗')
  assert.match(r.g().context('终于忙完了，回来啦'),/旧琴/)
  r.send('user','c','演出服就定那件白色的啦，旧琴就别提了','wechat')
  assert.equal(r.offers().length,0)
  // The caller inspects the actual evidence order. No fixture relies on an arbitrary ID.
  r.output(async prompt=>{
    assert.match(prompt,/演出服就定那件白色/)
    assert.match(prompt,/旧琴就别提/)
    const data=JSON.parse(prompt.split('对话资料').at(-1)!.trim())
    const index=(word:string)=>data.threads.findIndex((th:{text:string})=>th.text.includes(word))
    return JSON.stringify({changes:[{action:'close',index:index('演出服'),source:0},{action:'dismiss',index:index('旧琴'),source:0}]})
  })
  r.move(2);await r.g().threads.tick(r.now())
  assert.equal(r.list().find(x=>x.text.includes('演出服'))?.status,'done')
  assert.equal(r.list().find(x=>x.text.includes('旧琴'))?.status,'dismissed')
  r.move(300)
  assert.equal(r.offers().length,1)
  assert.match(r.offers()[0]!.text,/望远镜/)
  r.g().threads.retire(r.offers()[0]!.revision,true)
  r.move(7*1440)
  assert.equal(r.offers().length,0)
  assert.doesNotMatch(r.g().context('今天在家'),/望远镜/)
})

test('延后和主动可相互转换，谈到一次未获回应不会无限重问',async t=>{
  const r=room(t)
  r.send('share','s','海边那只小猫后来怎么样啦？')
  await r.run({action:'open',source:0,quote:'海边那只小猫'})
  r.move(3000)
  assert.equal(r.offers().length,0)
  r.send('user','c','救助站那边等会儿给我消息')
  await r.run({action:'offer',source:0,index:0,afterMinutes:60})
  r.move(60)
  assert.equal(r.offers().length,1)
  r.send('user','d','那边说还要再等等')
  await r.run({action:'wait',source:0,index:0})
  assert.equal(r.offers().length,0)
  assert.match(r.g().context('我回来啦'),/海边那只小猫/)
  r.send('assistant','e','救助站有小猫的消息了吗？')
  await r.run({action:'asked',source:0,index:0})
  assert.doesNotMatch(r.g().context('今天有点累'),/海边那只小猫/)
})

test('人工标记优先。撤回、主人解绑与不同身份互不泄漏，关掉话题不安排模型',async t=>{
  const r=room(t)
  r.send('assistant','x','书房的窗帘选了什么颜色？')
  await r.run({action:'open',source:0,quote:'书房的窗帘',afterMinutes:30})
  const item=r.list()[0]!
  r.move(31)
  r.swap('two')
  assert.equal(r.list().length,0)
  assert.equal(r.offers().length,0)
  r.swap('one')
  r.g().handle({action:'dismiss',id:item.id})
  assert.equal(r.offers().length,0)
  r.g().forget('x');assert.equal(r.list().length,0)
  r.g().handle({action:'settings',topics:false})
  r.send('user','z','有件事还没说完')
  await r.run()
  assert.equal(r.calls(),1)
  r.g().handle({action:'settings',topics:true})
  r.send('assistant','y','画室搬迁的进度顺利吗？')
  await r.run({action:'open',source:0,quote:'画室搬迁'})
  r.swap('two');r.g().clear('all');r.swap('one')
  assert.equal(r.list().length,0)
})

test('决策期间有新来信时旧结论不得生效，等待合并判断，失败后可重试',async t=>{
  const r=room(t)
  r.send('user','p','小提琴考级的名单一会儿就贴出来了')
  await r.g().threads.tick(r.now())
  assert.equal(r.calls(),0)
  r.output(async()=>{r.send('user','q','出来了，我考过啦')
    return JSON.stringify({changes:[{action:'open',source:0,quote:'小提琴考级'}]})})
  r.move(1)
  await r.g().threads.tick(r.now())
  assert.equal(r.list().length,0)
  await r.run({action:'open',source:0,quote:'没有的事'})
  assert.equal(r.list().length,0)
  r.output(async p=>{assert.match(p,/我考过啦/);return '{"changes":[]}'})
  r.move(3);await r.g().threads.tick(r.now())
  assert.equal(r.calls(),3)
  assert.equal(r.db.prepare('select count(*) as n from companion_thread_input').get()?.n,0)
})

test('不收未确认的草稿、敏感文字或重复回执，撤回决策来源可以恢复状态',async t=>{
  const r=room(t)
  r.send('user','secret','这是密码，不要记')
  r.g().record('failure','fail','delivery',r.now())
  await r.run()
  assert.equal(r.calls(),0)
  r.send('assistant','a','种在阳台的薄荷活了吗')
  r.send('assistant','a','种在阳台的薄荷活了吗')
  await r.run({action:'open',source:0,quote:'种在阳台的薄荷'})
  r.send('user','b','薄荷活了')
  await r.run({action:'close',source:0,index:0})
  assert.equal(r.list()[0]?.status,'done')
  r.g().forget('b')
  assert.equal(r.list()[0]?.status,'open')
})
