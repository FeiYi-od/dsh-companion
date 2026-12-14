import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createReplyReading, createDraftTracker, type ReadBatch } from '../../src/host/dsh/reply-reading.ts'
import { createDeferredDelivery } from '../../src/host/dsh/deferred-delivery.ts'
import { DatabaseSync } from 'node:sqlite'
import { createPlatformActivity } from '../../src/host/dsh/platform-activity.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function message(text: string, senderId = 'peer', conversation = 'wechat:dm:test') {
  return { platform: 'wechat' as const, botUin: 'bot', endpointId: 'test', eventId: text, senderName: senderId, senderId,
    conversation, receivedAt: new Date().toISOString(), atMe: true, text, raw: null }
}
function fixture() {
  const received: ReadBatch[] = []
  const reading = createReplyReading({
    deliver: async batch => { received.push(batch); return true }, error: () => assert.fail('delivery failed'),
  })
  function say(text: string, sender?: string, chat?: string, scope = 'character') {
    const abort = new AbortController()
    reading.receive({ message: message(text, sender, chat), signal: abort.signal, done() {} }, scope, 2, 4)
    return abort
  }
  return { received, reading, say }
}

test('连续短句只读一轮，撤回单句后保留其他有效消息', async () => {
  const {received, reading, say} = fixture()
  say('明天')
  say('中午').abort()
  say('一起吃饭吗')
  await delay(35)
  assert.deepEqual(received.map(r => r.message.text), ['明天\n一起吃饭吗'])
  assert.equal(received[0]?.sources.length, 2)
  reading.dispose()
})
test('模型还在思考时补充说明会拦下旧回复，开始打字后再来的消息另起一轮', async () => {
  const {received, reading, say} = fixture()
  say('想吃面')
  await delay(20)
  const first = received[0]!.draft
  say('改成米饭')
  assert.equal(await first.beginTyping(), false)
  const second = received[1]!.draft
  assert.equal(second.continuation, true)
  assert.equal(await second.beginTyping(), true)
  say('再带一瓶水')
  await delay(20)
  assert.equal(received[2]!.draft.continuation, false)
  assert.equal(await second.beginTyping(), true)
  reading.dispose()
})
test('补充句被撤回时不吞上一轮回复，原生回合结束后仍可完成打字', async () => {
  const {received, reading, say} = fixture()
  say('第一句')
  await delay(20)
  const tracker = createDraftTracker()
  tracker.track('a','one',received[0]!.draft)
  tracker.claim('a','one',4)
  const draft = tracker.lookup('a',4)!
  say('补充').abort()
  tracker.end('a',4,true)
  assert.equal(await draft.beginTyping(),true)
  assert.equal(received.length,1)
  reading.dispose()
})
test('群聊换人形成边界，即使同名也不跨账号、会话和角色合并', async () => {
  const {received, reading, say} = fixture()
  say('甲一','a','wechat:group:x')
  say('乙一','b','wechat:group:x')
  say('甲二','a','wechat:group:x')
  say('甲三','a','wechat:group:x')
  say('丙','a','wechat:group:y')
  say('丁','a','wechat:group:x','other')
  await delay(35)
  assert.deepEqual(received.filter(r=>r.message.conversation.endsWith(':x') && r.scope === 'character').map(r=>r.message.text),['甲一','乙一','甲二\n甲三'])
  assert.equal(received.length,5)
  assert.ok(received.every(r=>!r.draft.continuation))
  reading.dispose()
})
test('等待阅读的消息先写入收件箱，正常排队不重复投递，重启后恢复未确认部分', async t => {
  const root=mkdtempSync(join(tmpdir(),'reading-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const attempts: string[] = []
  const open = () => createDeferredDelivery({
    file:join(root,'messages.json'),sqliteFile:join(root,'messages.db'),scope:()=> 'character',
    availability:()=>({available:true}),canDeliver:()=>true,mergeReplies:()=>false,
    deliver:async m=>{attempts.push(m.text);return 'accepted'},onFault:()=>assert.fail('queue failed'),
  })
  const inbox=open()
  const first=inbox.holdForReading(message('first'))!
  inbox.holdForReading(message('second'))
  inbox.holdForReading(message('third'))
  await inbox.drain()
  assert.deepEqual(attempts,[])
  first.done(true)
  inbox.dispose()
  const resumed=open()
  await resumed.drain()
  resumed.dispose()
  assert.deepEqual(attempts,['second','third'])
})
test('活动按角色和平台隔离，默认不自动标记，拒绝未读和外站链接', () => {
  const db=new DatabaseSync(':memory:')
  const item={title:'会动的星图',summary:'星空'.repeat(45),source:'日程',at:new Date().toISOString(),url:'https://www.zhihu.com/question/123456?auth=example'}
  let id='one'
  const activity=createPlatformActivity(db,{identity:()=>id,history:()=>[item,{...item,url:'https://example.com/'}],now:Date.now})
  activity.observed(id,'zhihu',item,['星图'])
  const view=activity.query('zhihu')!
  assert.equal(view.history.length,1)
  assert.equal(view.history[0]!.url,'https://www.zhihu.com/question/123456')
  assert.equal(view.marks.length,0)
  assert.equal(activity.query('zhihu',{kind:'like',url:'https://example.com/',enabled:true}),undefined)
  activity.query('zhihu',{kind:'auto',enabled:true})
  activity.observed(id,'zhihu',item,['星图'])
  assert.equal(activity.query('zhihu')!.marks.length,2)
  assert.equal(activity.query('douyin')!.history.length,0)
  id='two'
  assert.equal(activity.query('zhihu')!.marks.length,0)
  db.close()
})
