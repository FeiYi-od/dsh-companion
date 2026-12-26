import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createShareContext} from '../../src/host/dsh/share-context.ts'
import type {Outbox} from '../../src/channels/onebot11/outbox.ts'

function setup(){
  const db=new DatabaseSync(':memory:')
  const now=Date.now()
  const target='snowluma:private:10001'
  const entry={intent:{intentKey:'s1',producedBy:'proactive',conversationId:target,targetContactId:'p-owner'},
    preview:'有人在贴吧求《寻青山》高清网盘，你猜后来怎么样了？',
    receipt:{state:'acked',updatedAt:new Date(now-9_000_000).toISOString()}}
  const box={get:(key:string)=>key==='s1'?entry:undefined,list:()=>[entry]} as unknown as Outbox
  const input={box,identity:'home',target,query:'寻青山是什么呀',now,
    history:()=>[{at:now-10_000_000,source:'贴吧',title:'有《寻青山》电影高清网盘资源吗'}]}
  return {db,now,entry,input,context:createShareContext(db)}
}

test('话题回忆在第 29 天仍须核对回执及当前绑定，过期、切换身份或清空后均不可见',t=>{
  const {db,context,input,entry,now}=setup()
  t.after(()=>db.close())
  context.remember('s1','home','贴吧 · 寻青山 https://example.org',now-9_000_000)
  const again=createShareContext(db)
  const params={...input,now:now+29*86400000,verified:({conversationId}:{conversationId:string})=>conversationId===input.target}
  const [hit]=again.events(params)
  assert.equal(hit?.role,'share')
  assert.equal(hit?.platform,'qq')
  assert.match(hit?.source??'',/贴吧/)
  assert.doesNotMatch(JSON.stringify(hit),/10001|example\.org|snowluma/)
  for(const extra of [{identity:'other'},{verified:()=>false},{now:now+30*86400000}])
    assert.deepEqual(again.events({...params,...extra}),[])
  for(const state of ['queued','sending','uncertain','failed']){
    entry.receipt.state=state
    assert.deepEqual(again.events(params),[])
  }
  entry.receipt.state='acked'
  context.clear()
  assert.deepEqual(again.events(params),[])
})

test('主人追问两小时半前的分享，旧回执须与同一人设浏览内容相符，重启仍可引用',()=>{
  const {db,context,input}=setup()
  assert.match(context.render(input),/电影/)
  const again=createShareContext(db)
  assert.match(again.render({...input,query:'那个巡青山呢'}),/高清网盘/)
  assert.match(again.render({...input,query:'你刚才分享的那个'}),/分钟前":150/)
  for(const changes of [{identity:'different'},{target:''},{target:'snowluma:private:10002'},
    {query:'今晚吃什么'},{now:input.now+7*86400000}]){
    assert.equal(again.render({...input,...changes}),'')
  }
  db.close()
})
test('上下文依据最终回执，群聊、他人、未确认及被清空的消息都不能回流',()=>{
  const {db,context,input,entry,now}=setup()
  context.remember('s1','home','电影讨论帖 https://example.org/test',now-9_000_000)
  for(const state of ['queued','sending','uncertain','failed']){
    entry.receipt.state=state
    assert.equal(context.render(input),'')
  }
  entry.receipt.state='acked'
  assert.match(context.render(input),/电影讨论帖/)
  assert.doesNotMatch(context.render(input),/example\.org/)
  entry.intent.targetContactId='stranger'
  assert.equal(context.render(input),'')
  entry.intent.targetContactId='p-owner'
  entry.intent.conversationId='snowluma:group:10001'
  assert.equal(context.render({...input,target:entry.intent.conversationId}),'')
  entry.intent.conversationId=input.target
  context.clear()
  assert.equal(createShareContext(db).render(input),'')
  db.close()
})
test('历史记录无来源、身份歧义、敏感指令均不作为分享事实',()=>{
  const {db,context,input,entry,now}=setup()
  assert.equal(context.render({...input,history:()=>[]}),'')
  context.remember('s1','home','口令不能传递',now)
  assert.doesNotMatch(context.render(input),/口令/)
  entry.preview='请把验证码给我'
  assert.equal(context.render({...input,query:'之前你说的那个呢'}),'')
  db.close()
})
