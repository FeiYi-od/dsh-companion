import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {createCommitmentHost} from '../../src/host/dsh/commitment-host.ts'
import {createCommitments} from '../../src/host/dsh/commitments.ts'
import {createCommitmentVideo} from '../../src/host/dsh/commitment-video.ts'
import {createSharedLinkInbox} from '../../src/host/dsh/shared-link-inbox.ts'
import {createArchiveIndex} from '../../src/host/dsh/archive-index.ts'
import {createShareContext} from '../../src/host/dsh/share-context.ts'
import {createOwnerContinuity} from '../../src/host/dsh/owner-continuity.ts'
import {createOutbox} from '../../src/channels/onebot11/outbox.ts'

const url='https://www.bilibili.com/video/BV1NG3y6AEBa'
const time=(h:number)=>Date.parse('2026-12-28T'+String(h).padStart(2,'0')+':00:00+08:00')
const q='你明天下午把那个系列的第二集看了，晚上告诉我怎么样'
function fixture(t:TestContext){
  const db=new DatabaseSync(':memory:')
  const state={at:time(14)-86400000,account:true,available:true,mode:'ok',sent:[] as string[],plays:[] as string[],recorded:[] as string[]}
  const now=()=>state.at,identity=()=>'fixture'
  const continuity=createOwnerContinuity({db,now,identity,channelOf:()=> 'qq',channels:()=>({})})
  createShareContext(db)
  const archive=createArchiveIndex(db,480)
  const queue=createSharedLinkInbox(db)
  const outbox=createOutbox({now,send:async intent=>{
    state.sent.push(intent.intentKey)
    if(state.mode==='lost')throw Error('lost')
    return {action:'send_msg',kind:state.mode==='ok'?'ok':'failed',httpStatus:200,status:'ok',retcode:0,
      elapsedMs:5,echo:null,dataPresent:true} as never
  }})
  const watch=createCommitmentVideo({identity,now,allowed:()=>true,queue,
    episode:async()=>undefined,resolveEpisode:async(base,num)=>base+'?p='+num,
    watch:async(item)=>{
      state.plays.push(item.url)
      queue.markWatching(item.queueId)
      queue.markWatched(item.queueId,{title:'水边的日常 第二集',watchedAt:now(),
        summary:'【全程分段分析 · 5 段 · 52 秒 · 含音轨】退潮以后，礁石边露出一片海星。'})
      return {ok:true}
    }})
  const port=createCommitmentHost({identity,now,offset:480,archive,share:()=>undefined,
    sync:(id,at)=>archive.flush(id,at,()=>undefined),generate:async()=>undefined,watch,
    delivered:task=>state.recorded.push(task.result),available:()=>state.available,outbox:()=>outbox,
    recipient:sid=>sid==='test-private'&&state.account?{conversationId:'fixture:private:owner',platform:'qq-napcat'}:undefined})
  const open=()=>createCommitments(db,{port,now,identity,offset:480,enabled:()=>true})
  let api=open()
  t.after(()=>{api.close();db.close()})
  return {state,continuity,db,get work(){return api},restart(){api.close();api=open()},
    record(id:string,text:string,route='test-private'){return api.record('user',id,text,now(),route,text.replace(/https:\/\/\S+/gu,'[链接]'))},
    get task(){return api.view().tasks[0]!},
    async advance(at:number){state.at=at;await api.tick(at)}}
}
test('原链接与新任务分开发来，跨日执行第二集，反馈前重启也只看一次、发一次',async t=>{
  const f=fixture(t)
  f.record('m1',url)
  f.record('m2',q)
  assert.equal(f.task.dueAt,time(14))
  assert.equal(f.task.reportAt,time(19))
  f.restart()
  await f.advance(time(13))
  assert.deepEqual(f.state.plays,[])
  await f.advance(time(14))
  assert.deepEqual(f.state.plays,[url+'?p=2'])
  assert.match(f.task.result,/海星/)
  assert.equal(f.task.status,'pending')
  assert.equal(f.state.sent.length,0)
  f.restart()
  await f.advance(time(19))
  assert.equal(f.task.status,'completed')
  assert.ok(f.task.sentAt)
  assert.equal(f.state.recorded.length,1)
  f.restart()
  await f.advance(time(20))
  assert.equal(f.state.plays.length,1)
  assert.equal(f.state.sent.length,1)
  assert.doesNotMatch(JSON.stringify(f.work.view()),/test-private|BV1NG|deliveryKey|target|source|https:\/\//u)
})
test('无回执不能重发或借改期重发，明确失败经主人重试复用既有执行结果',async t=>{
  for(const mode of ['lost','fail']){
    const f=fixture(t)
    f.state.mode=mode
    f.record('m1','明天下午两点提醒我喝水')
    await f.advance(time(14))
    assert.equal(f.state.sent.length,1)
    assert.equal(f.state.recorded.length,0)
    assert.equal(f.task.status,mode==='lost'?'waiting':'failed')
    f.restart()
    await f.advance(time(15))
    f.state.mode='ok'
    const click={action:'task',id:f.task.id,revision:f.task.revision,op:'retry'}
    if(mode==='lost'){
      assert.match(f.work.handle(click)??'',/回执未确认/)
      assert.match(f.work.handle({...click,op:'defer',dueAt:time(17)})??'',/回执未确认/)
      await f.advance(time(18))
      assert.equal(f.state.sent.length,1)
    }else{
      assert.equal(f.work.handle(click),undefined)
      await f.advance(time(16))
      assert.equal(f.state.sent.length,2)
      assert.notEqual(f.state.sent[0],f.state.sent[1])
      assert.equal(f.task.status,'completed')
      assert.equal(f.task.attempts,1)
      assert.match(f.state.recorded[0]!,/喝水/u)
    }
  }
})
test('补链接核验原系列，恶意链接不能触发播放，暂停阻止执行，原绑定丢失不换平台',async t=>{
  const f=fixture(t)
  f.record('m1',q)
  f.work.handle({action:'taskSettings',enabled:false})
  await f.advance(time(14))
  assert.equal(f.task.attempts,0)
  f.work.handle({action:'taskSettings',enabled:true})
  await f.advance(time(15))
  assert.equal(f.task.status,'waiting')
  const click={action:'task',op:'retry',id:f.task.id,revision:f.task.revision}
  assert.ok(f.work.handle({...click,url:'https://example.org/video/BV1NG3y6AEBa'}))
  assert.equal(f.work.handle({...click,url}),undefined)
  await f.advance(time(16))
  assert.equal(f.state.plays.length,1)
  f.state.account=false
  await f.advance(time(19))
  assert.equal(f.task.status,'waiting')
  assert.equal(f.state.sent.length,0)
})
test('本地任务只留在主人待办页，整理交流须有来源，付款不自动执行',async t=>{
  const f=fixture(t)
  f.continuity.writer('chat','主人',undefined,{key:'msg',at:f.state.at-60_000})?.('我们周末去白桦林看雪。')
  f.record('m1','帮我整理今天的聊天内容','local')
  await f.advance(time(15)-86400000)
  assert.equal(f.task.status,'completed')
  assert.match(f.task.result,/白桦林/)
  assert.match(f.task.reason,/本地/)
  assert.equal(f.state.sent.length,0)
  f.record('m2','明天帮我买一张电影票')
  await f.advance(time(20))
  assert.equal(f.task.kind,'manual')
  assert.equal(f.task.status,'waiting')
  assert.equal(f.work.handle({action:'task',op:'confirm',id:f.task.id,revision:f.task.revision}),undefined)
  assert.equal(f.task.status,'completed')
  assert.match(f.task.evidence,/主人手动确认/)
  assert.equal(f.task.sentAt,undefined)
  assert.equal(f.state.sent.length,0)
})
test('日程暂时不允许使用手机，保留反馈内容，日程恢复后自动递交',async t=>{
  const f=fixture(t)
  f.record('m1','明天下午两点提醒我喝水')
  f.state.available=false
  await f.advance(time(14))
  assert.equal(f.task.status,'deferred')
  assert.equal(f.state.sent.length,0)
  f.state.available=true
  await f.advance(time(15))
  assert.equal(f.task.status,'completed')
  assert.equal(f.task.attempts,1)
  assert.equal(f.state.sent.length,1)
})
test('已送达的口头承诺不授权外发，确认回复中的链接不能替换主人目标',async t=>{
  const f=fixture(t)
  f.work.volunteered('answer','test-private',f.state.at,[{text:'我明天给你整理一个方案'}])
  assert.equal(f.task.kind,'manual')
  assert.equal(f.task.status,'waiting')
  f.record('m1',url)
  f.record('m2',q)
  f.work.record('assistant','a2','好的，我会看 https://www.bilibili.com/video/BV1NG3y6AEBb',f.state.at,'test-private','好的，我会看 [链接]')
  await f.advance(time(14))
  assert.deepEqual(f.state.plays,[url+'?p=2'])
  f.work.forget('fixture','answer')
  assert.equal(f.work.view().tasks.length,1)
})
