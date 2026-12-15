import {test} from 'node:test'
import assert from 'node:assert/strict'
import {replyId,cleanInboundText,directOneBotActionText,extractText,type InboundMessage} from '../../src/channels/onebot11/inbound.ts'
import {createDialogueContext} from '../../src/host/dsh/dialogue-context.ts'
import {createChannelJournal} from '../../src/host/dsh/channel-journal.ts'
import {createReplyReading,type ReadBatch} from '../../src/host/dsh/reply-reading.ts'
const message=(text:string,quoteId?:string):InboundMessage=>({platform:'qq-snowluma',botUin:'11',endpointId:'test',
  conversation:'test:private:22',senderId:'22',senderName:'peer',eventId:text,media:[],receivedAt:new Date().toISOString() as InboundMessage['receivedAt'],
  raw:null,atMe:true,text,...(quoteId?{quoteId}:{})})

test('QQ quoted context handles strings, structured replies and message scope without granting action rights',async()=>{
  const event={message:'[CQ:reply,id=-123]这句怎么理解'}
  assert.equal(replyId(event),'-123')
  assert.equal(cleanInboundText(extractText(event),'11'),'这句怎么理解')
  assert.equal(directOneBotActionText(event),'')
  assert.equal(replyId({message:[{type:'reply',data:{id:'90071992547409930'}}]}),'90071992547409930')
  let calls=0
  const c=createDialogueContext(async id=>{
    calls++
    return {message_id:id,message_type:'private',sender:{user_id:id==='5'?33:22},
      message:[{type:'text',data:{text:'旧话题'}},{type:'image',data:{url:'not-for-model'}}]}
  })
  const query=message('这句怎么理解','-123')
  const context=await c.compose([query],()=>{})
  assert.match(context!,/旧话题\[图片\]/u)
  assert.equal(query.text,'这句怎么理解')
  assert.doesNotMatch(context!,/not-for-model/u)
  assert.match((await c.compose([message('谁说的','5')],()=>{}))!,/原文不可用/u)
  assert.match((await c.compose([{...query,conversation:'test:group:88'}],()=>{}))!,/原文不可用/u)
  c.remember(query.conversation,'-123','')
  assert.doesNotMatch((await c.compose([query],()=>{}))!,/旧话题/u)
  assert.equal(calls,3)
  c.remember(query.conversation,'-8','先前回答','你之前的回复')
  assert.match((await c.compose([message('为什么','-8')],()=>{}))!,/你之前的回复.*先前回答/u)
})
test('Three topics survive pre-typing replacement, are paired with their own quotes, and are admitted only once',async()=>{
  const batches:ReadBatch[]=[]
  const reading=createReplyReading({deliver:async b=>{batches.push(b);return true},error:()=>assert.fail()})
  const c=createDialogueContext(async()=>undefined)
  const say=(text:string,ref?:string)=>new Promise<boolean>(done=>reading.receive({message:message(text,ref),signal:new AbortController().signal,done},'scope',0,0))
  c.remember('test:private:22','3','一只鸟')
  c.remember('test:private:22','4','一棵树')
  await say('这是什么','3')
  await say('树有多高','4')
  await say('还下雨吗')
  assert.equal(await batches[0]!.draft.beginTyping(),false)
  assert.equal(await batches[1]!.draft.beginTyping(),false)
  const last=batches[2]!
  assert.deepEqual(last.sources.map(s=>s.text),['还下雨吗'])
  const context=await c.compose(last.draft.unanswered!,()=>{})
  assert.match(context!,/一只鸟.*这是什么.*一棵树.*树有多高.*还下雨吗/su)
  assert.equal(await last.draft.beginTyping(),true)
  await say('新话题')
  assert.deepEqual(batches[3]!.draft.unanswered?.map(s=>s.text),['新话题'])
  reading.dispose()
})
test('Journal preserves one chronological reply trace with private quotes, receipts and separate proactive events',()=>{
  const j=createChannelJournal()
  const t=j.inbound('qq','c','私信','原话','a')
  j.inbound('qq','c','私信','补充','b')
  assert.equal(j.link('c',['a','b']),t)
  j.event('qq','c','quote','第一条','验证码 456789',t)
  j.event('qq','c','merged','2 条',undefined,t)
  const later=j.inbound('qq','c','私信','别的消息','d')
  j.event('qq','c','sent','','原话的回复',t)
  assert.equal(j.event('qq','c','reading'),later)
  assert.notEqual(j.event('qq','c','proactive'),later)
  assert.ok(j.recent({}).items.every(x=>!x.body))
  const rows=j.recent({q:t!,details:true}).items
  assert.deepEqual(rows.map(x=>x.code),['DM_SENT','DM_MERGED','DM_QUOTE','DM_INBOUND','DM_INBOUND'])
  assert.equal(rows[2]!.body,'〔敏感内容已隐藏〕')
  assert.equal(rows[0]!.body,'原话的回复')
  j.dispose()
})
