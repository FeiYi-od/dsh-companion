import { test } from 'node:test'
import assert from 'node:assert/strict'
import {reviewReply} from '../../src/host/dsh/reply-coverage.ts'
import type {ReplyDraft} from '../../src/host/dsh/reply-reading.ts'
function fixture(a:string,b:string,quote=false):ReplyDraft {
  return {unanswered:[{eventId:'one',text:a,...(quote?{quoteId:'12'}:{})},{eventId:'two',text:b}],
    quotes:new Map([['one','书名']]),carry:new Map([['one','看得到，是上次那本书。']])} as unknown as ReplyDraft
}
test('能读到引用和读到哪一章是两个问题，旧答案保留，已答过的不重复',async()=>{
  const d=fixture('能看到刚才那条引用吗','你读到哪里了',true)
  const result=await reviewReply(d,'看到第十章了。',async()=>{throw Error()})
  assert.equal(result?.text,'看得到，是上次那本书。\n\n看到第十章了。')
  assert.equal((await reviewReply(d,'引用看到了。读到第十章了。',async()=>''))?.count,0)
  d.quotes?.clear()
  assert.match((await reviewReply(d,'读完开头了。',async()=>''))!.text,/原文我没读到/u)
})
test('异题核对不改原答，不恢复取消的问题，不发工具指令、链接或越界内容',async()=>{
  const d=fixture('早上吃的啥？','天气怎么样？')
  const result=await reviewReply(d,'今天阴天。',async()=>JSON.stringify([
    {number:1,answer:'吃了面包。'},{number:2,answer:'https://example.com'},{number:3,answer:'额外内容'}]))
  assert.equal(result?.text,'吃了面包。\n\n今天阴天。')
  d.carry?.set('one','早上吃了面。')
  assert.equal((await reviewReply(d,'今天晴天。',async()=>'[{"number":1,"answer":"reuse"}]'))?.text,'早上吃了面。\n\n今天晴天。')
  assert.equal((await reviewReply(d,'今天晴天。',async()=>'not json'))?.text,'今天晴天。')
  const cancelled=fixture('能看到引用吗？','算了，不用答了',true)
  assert.equal((await reviewReply(cancelled,'好',async()=>'[]'))?.text,'好')
})
