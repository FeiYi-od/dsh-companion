import assert from 'node:assert/strict'
import {test} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {createOwnerContinuity} from '../../src/host/dsh/owner-continuity.ts'
import {recallMemoryByTopic} from '../../src/core/memory/recall-topics.ts'
import type {RecallOutcome} from '../../src/core/memory/recall.ts'
import {createContinuityTurns, renderContinuity} from '../../src/host/dsh/continuity-turns.ts'

function result(...keys:string[]):RecallOutcome {
  const hits=keys.map((memoryId,i)=>({memoryId,content:memoryId.split('/')[0]!,reason:{injected:true,rank:i+1}}))
  const candidates=hits.map(h=>({row:{mem_uid:h.memoryId},explanation:h.reason,injectedText:h.content}))
  return {hits,candidates,truncated:false,degraded:false,usedChars:0} as unknown as RecallOutcome
}
test('五条预算逐话题轮转，共同命中和文字重复各取一次，日志与注入一致',()=>{
  const calls:string[]=[]
  const output=recallMemoryByTopic(['蓝色','蓝色','音乐','游戏'],q=>{
    calls.push(q)
    return q==='蓝色'?result('海','蓝','云','天','船'):q==='音乐'?result('海','海/相同','笛','歌'):result('积木')
  })
  assert.deepEqual(calls,['蓝色','音乐','游戏'])
  const ids=output.hits.map(h=>h.memoryId)
  assert.deepEqual(ids,['海','笛','积木','蓝','歌'])
  assert.deepEqual(output.candidates.filter(c=>c.explanation.injected).map(c=>c.row.mem_uid),ids)
  assert.deepEqual(output.hits.map(h=>h.reason.rank),[1,2,3,4,5])
  assert.equal(output.usedChars,6)
  assert.ok(output.truncated)
  assert.equal(output.candidates.find(c=>c.row.mem_uid==='海/相同')?.dropped,'deduped')
})
test('缺少第一题时保留第二题序号，并区分分享渠道和视频来源',()=>{
  const now=Date.now()
  const turns=createContinuityTurns(()=>'甲',()=>now,480)
  turns.enqueue('a','one').texts.push('之前那款火车游戏叫什么？还有你在微信分享的B站视频是什么？')
  turns.claim('a','one',1)
  const search=turns.query('a')
  assert.equal(search.topics[1]?.platform,'wechat')
  assert.equal(search.topics[1]?.sourcePlatform,'bilibili')
  const message={role:'share' as const,at:now-10,text:'这条星空视频太美了',source:'哔哩哔哩 · 天文摄影'}
  const prompt=renderContinuity(search,[
    {...message,id:'one',platform:'wechat'},
    {...message,id:'two',platform:'qq',source:'B站 · 金星合月'},
    {...message,id:'three',platform:'wechat',source:'抖音 · 北极光'},
  ],480)
  assert.match(prompt,/话题序号为 1。/)
  assert.match(prompt,/【话题2】/)
  assert.match(prompt,/天文摄影/)
  assert.doesNotMatch(prompt,/【话题1】|金星合月|北极光/)
  turns.enqueue('a','two').texts.push('你刚才发的贴吧帖子说的什么？')
  turns.claim('a','two',2)
  const post=turns.query('a')
  assert.equal(post.topics[0]?.platform,undefined)
  assert.equal(post.topics[0]?.sourcePlatform,'tieba')
  assert.match(renderContinuity(post,[{role:'share',at:now-100,platform:'qq',id:'post',
    text:'刚看到有人发帖子问雪山路线',source:'贴吧 · 雪山路线讨论'}],480),/雪山路线/)
})
test('重置当前人设不波及其他世界，解绑仍清除所有身份并阻止迟到的写入',t=>{
  let identity='甲'
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const store=createOwnerContinuity({db,identity:()=>identity,now:()=>Date.now(),channelOf:()=> 'qq',channels:()=>({})})
  store.writer('a','主人')?.('青瓷花瓶')
  const late=store.writer('a','你')
  identity='乙'
  store.writer('a','主人')?.('青松山水')
  store.clear('甲')
  assert.deepEqual(store.events('a').map(e=>e.text),['青松山水'])
  identity='甲'
  late?.('延迟答复')
  assert.deepEqual(store.events('a'),[])
  store.clear()
  identity='乙'
  assert.deepEqual(store.events('a'),[])
})
test('总字数有限且单个话题无结果，不回填无关项',()=>{
  const output=recallMemoryByTopic(['甲','乙','丙'],q=>q==='甲'?result('超长的内容','蓝'):q==='乙'?result():result('笛'),{maxItems:5,maxChars:2})
  assert.deepEqual(output.hits.map(h=>h.content),['蓝','笛'])
  assert.equal(output.usedChars,2)
  assert.equal(recallMemoryByTopic([],()=>assert.fail('空查询不检索')).hits.length,0)
})
test('已领取的同轮多问不自召回，批次撤回、结束、角色变化和未领取消息互不污染',()=>{
  let identity='甲'
  const now=Date.now()
  const turns=createContinuityTurns(()=>identity,()=>now,480)
  const abort=new AbortController()
  const first=turns.enqueue('a','1',abort.signal)
  first.texts.push('昨天下午的小说呢？')
  first.quotes.push('引用内容不能当作记忆')
  turns.enqueue('a','2').texts.push('陶艺呢？')
  turns.enqueue('a','3').texts.push('尚未进入对话')
  turns.claim('a','1',1)
  turns.claim('a','2',1)
  assert.equal(turns.query('a').topics.length,2)
  assert.deepEqual(turns.meta('a',2),{})
  assert.doesNotMatch(renderContinuity(turns.query('a'),[
    {platform:'qq',role:'user',text:'陶艺秘密',id:'a',at:now,turn:first.id}
  ],480),/秘密|引用内容/u)
  abort.abort()
  assert.equal(turns.query('a').raw,'陶艺呢？')
  assert.equal(turns.query('b').raw,'')
  identity='乙'
  assert.equal(turns.query('a').raw,'')
  turns.discard('a','3')
  identity='甲'
  turns.finish('a')
  turns.claim('a','3',2)
  assert.equal(turns.query('a').raw,'')
})
