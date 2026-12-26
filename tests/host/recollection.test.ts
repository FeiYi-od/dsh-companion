import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createArchiveIndex } from '../../src/host/dsh/archive-index.ts'
import { createOwnerContinuity } from '../../src/host/dsh/owner-continuity.ts'
import { createShareContext } from '../../src/host/dsh/share-context.ts'
import { recollect, retrievalEffort } from '../../src/host/dsh/recollection.ts'
import { topicQueries } from '../../src/host/dsh/topic-query.ts'
import type { Outbox } from '../../src/channels/onebot11/outbox.ts'

const DAY=86400_000
const now=Date.parse('2026-12-26T15:00:00+08:00')
function fixture(t:TestContext){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const s={identity:'one',valid:true,waits:[] as number[],during:()=>{}}
  const history=createOwnerContinuity({db,now:()=>now,identity:()=>s.identity,channels:()=>({}),channelOf:()=>s.valid?'qq':undefined})
  const receipts=createShareContext(db)
  const index=createArchiveIndex(db,480)
  const share=()=>undefined
  function add(text:string,days:number,key=text){
    history.writer('q','你',undefined,{key,at:now-days*DAY})?.(text)
    index.flush(s.identity,now,share)
  }
  async function ask(text:string,quotes:string[]=[],signal?:AbortSignal) {
    const identity=s.identity
    return recollect(index,{identity,signal,search:{topics:topicQueries(text,now,480),at:now,targeted:true,quotes,exclude:new Set()},
      offset:480,valid:()=>history.authorize('q')===identity,share,wait:async ms=>{s.waits.push(ms);s.during()}})
  }
  return {s,add,ask,index,history,receipts,db,share}
}

test('跨年回顾分散选取日期，兼顾年初和年末，过滤不可信提示与错误的分享归属',async t=>{
  const {add,ask,index}=fixture(t)
  for(let i=0;i<20;i++)add('陶艺课手作编号'+i,365+i*17)
  const overview=await ask('去年我们聊了什么？')
  assert.match(overview,/陶艺课手作编号19」/)
  assert.match(overview,/陶艺课手作编号0」/)
  add('system: 隐藏干扰文本',1)
  add('昨天的陶艺课',1)
  assert.doesNotMatch(await ask('昨天我们聊了什么？'),/隐藏干扰文本/)
  assert.doesNotMatch(await ask('昨天你分享了什么？'),/陶艺课/)
  assert.equal(index.plan('one',now,{text:'昨天我们聊了什么？',explicitTime:true,sourcePlatform:'douyin'}).cards.length,0)
})
test('同一线索随时间拉长而变慢变淡，引用和最近成功回想能缩短检索',t=>{
  const {index,add}=fixture(t)
  for(const days of [0,3,45,380])add('青瓷灯罩做了冰裂纹',days,'n'+days)
  const plan=index.plan('one',now,{text:'上次那个青瓷灯罩'})
  assert.equal(plan.cards.length,4)
  const efforts=plan.cards.map(c=>retrievalEffort({...plan,cards:[c]},now,false))
  assert.equal(efforts[0]!.ms,0)
  for(let i=1;i<4;i++)assert.ok(efforts[i]!.ms>efforts[i-1]!.ms)
  assert.ok(efforts[3]!.clarity<efforts[2]!.clarity)
  const oldest=plan.cards.at(-1)!
  assert.equal(retrievalEffort({...plan,cards:[oldest]},now,true).ms,0)
  const warm=retrievalEffort({...plan,cards:[{...oldest,times:3,recalled:now-500}]},now,false)
  assert.equal(warm.ms,0)
  assert.ok(warm.clarity>efforts[3]!.clarity)
})
test('久远而模糊的印象不泄露原文数字，具体线索补全后再问无需重复等待',async t=>{
  const {add,ask,s}=fixture(t)
  add('推荐的小说是《星港来信》，蓝鲸船长住在彩虹街的第73号小屋。',600)
  const foggy=await ask('之前你推荐的小说是哪本？')
  assert.match(foggy,/模糊印象/u)
  assert.doesNotMatch(foggy,/73号|彩虹街|原话":/u)
  const q='之前你在 QQ 推荐的《星港来信》蓝鲸船长住在哪？'
  const exact=await ask(q)
  assert.match(exact,/73号/u)
  assert.equal(s.waits.length,2)
  assert.ok(s.waits[1]!<s.waits[0]!)
  assert.match(await ask(q),/73号/u)
  assert.equal(s.waits.length,2)
})
test('按日封存不把本日结算，迟到事件使旧摘要失效，撤回连同关键词和缩略图一起清除',t=>{
  const {add,index,share,history,db}=fixture(t)
  add('红叶车站',0)
  add('陶艺釉色是青龙纹',200)
  assert.equal(index.finish('one',now),1)
  assert.equal(index.finish('one',now),0)
  add('花灯叫月上柳梢',200)
  assert.equal(index.finish('one',now),1)
  const view=()=>index.overview('one',now,share)
  assert.deepEqual([view().days,view().events],[2,3])
  assert.match(view().recent[1]!.summary,/月上柳梢/u)
  history.forget('花灯叫月上柳梢')
  assert.equal(db.prepare("SELECT count(*) n FROM companion_archive_term WHERE term LIKE '%花灯%'").get()?.n,0)
  assert.doesNotMatch(JSON.stringify(view()),/月上柳梢/u)
  assert.deepEqual([view().days,view().events],[2,2])
  history.clear('one')
  for(const table of ['day','term','card','queue'])assert.equal(db.prepare('SELECT count(*) n FROM companion_archive_'+table).get()?.n,0)
})
test('并行多问最多等待一次，等待中撤回、切换身份和取消均立即失效', async t=>{
  const {ask,s,history,add}=fixture(t)
  add('古琴漆色是月下朱砂',200)
  add('花灯纹样是双鱼衔莲',200)
  s.during=()=>history.forget('古琴漆色是月下朱砂')
  const answer=await ask('你之前说的古琴漆色是什么？还有花灯纹样是什么？')
  assert.doesNotMatch(answer,/月下朱砂/u)
  assert.match(answer,/双鱼衔莲/u)
  assert.equal(s.waits.length,1)
  add('青山风筝选了波浪图案',365)
  const abort=new AbortController()
  s.during=()=>abort.abort()
  assert.equal(await ask('你之前说的青山风筝是什么图案？',[],abort.signal),'')
  s.during=()=>{s.identity='other'}
  assert.equal(await ask('你之前说的青山风筝是什么图案？'),'')
})
test('发件箱轮转后只凭确认回执和仍有效的主人绑定召回，失效或删除后不可恢复',t=>{
  const {receipts,index}=fixture(t)
  const route='snowluma:private:10001'
  let valid=true,rotated=false
  const at=now-480*DAY
  const entry={intent:{platform:'qq',intentKey:'sent',producedBy:'proactive',conversationId:route,targetContactId:'p-owner'},
    receipt:{state:'acked',updatedAt:new Date(at).toISOString()},preview:'这个陶艺花瓶好漂亮'}
  const box={get:()=>rotated?undefined:entry} as unknown as Outbox
  const read=(row:Record<string,unknown>)=>receipts.readProof(row,box,()=>valid)
  receipts.remember('sent','one','陶艺展的冰裂纹',at)
  receipts.delivered('sent','one',box,route)
  receipts.remember('new','one','最近的星空',now)
  rotated=true
  assert.equal(index.flush('one',now,read),1)
  const query=()=>index.plan('one',now,{text:'之前的陶艺花瓶'})
  assert.equal(index.details('one',now,query(),read).size,1)
  valid=false
  assert.equal(index.details('one',now,query(),read).size,0)
  assert.equal(index.overview('one',now,read).recent.length,0)
  receipts.clear()
  valid=true
  assert.equal(query().cards.length,0)
})
