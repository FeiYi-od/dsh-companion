import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { composeCompanion } from '../../src/index.ts'
import { companyOpportunity, personalMoment, purposeOf } from '../../src/core/proactive/initiative.ts'
import { contentShareValue } from '../../src/core/proactive/sharing-score.ts'
import { createModelRouteStore, CUSTOM_PROVIDER } from '../../src/host/dsh/model-routing.ts'
import { summarizeRound, createInitiativeStatus } from '../../src/host/dsh/initiative-status.ts'
import type { ProactiveCandidate } from '../../src/core/proactive/policy.ts'

const target={contactId:'p-owner',platform:'qq-snowluma',conversationId:'snowluma:private:110033'}
const start=Date.parse('2026-12-28T09:05:00+08:00')
const hour=3600000
const cfg={at:start,lastChat:start-6*hour,lastOutbound:0,desire:65,affection:86,target,
  feedback:{busy:false,state:'愿意分享',pending:0,silent:0}}

test('陪伴随亲密度、意愿和沉默变化，长时间无人回应不无限追问',()=>{
  const row=companyOpportunity(cfg)
  assert.ok(row)
  assert.equal(purposeOf(row,'new'),'company')
  assert.equal(companyOpportunity({...cfg,at:start+60000})?.intentKey,row.intentKey)
  assert.equal(companyOpportunity({...cfg,affection:0}),undefined)
  assert.equal(companyOpportunity({...cfg,lastChat:-Infinity}),undefined)
  assert.equal(companyOpportunity({...cfg,lastOutbound:start-1000}),undefined)
  assert.equal(companyOpportunity({...cfg,desire:20}),undefined)
  for(const change of [{pending:1},{silent:2},{busy:true},{state:'暂不打扰'}]){
    assert.equal(companyOpportunity({...cfg,feedback:{...cfg.feedback,...change}}),undefined)
  }
  assert.ok(companyOpportunity({...cfg,at:start+12*hour,feedback:{...cfg.feedback,silent:1}}))
  assert.equal(personalMoment('surprise','终于把小夜灯的开关修好了','work',.78),true)
  assert.equal(personalMoment('surprise','刷到一个有趣的视频','douyin-browse',.78),false)
  assert.equal(personalMoment('surprise','浏览失败，接口超时','study',.78),false)
  assert.equal(purposeOf({...row,purpose:'life'},'revisit'),'followup')
  assert.equal(purposeOf({...row,purpose:'life'},'new'),'life')
  assert.equal(purposeOf({...row,purpose:'interest'},'new'),'interest')
})

test('诊断仅持久化原因和计数，离开角色后隔离上次决策',()=>{
  const db=new DatabaseSync(':memory:')
  try{
    db.exec('CREATE TABLE companion_share_feedback(scope TEXT, at_ms INTEGER, kind TEXT)')
    let id='one'
    const store=createInitiativeStatus(db,()=>id)
    const round=summarizeRound(new Map([['private-key','company'],['other','life']]),[{reason:'忙碌中'}])
    store.note(start,'忙碌中',round)
    store.note(start+1000,'忙碌中',round)
    assert.equal(store.read(start+1000).lastDecision?.at,start)
    assert.equal(store.read(start+1000).breakdown?.['情感陪伴'],1)
    assert.equal(store.read(start+1000).candidates,2)
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM companion_initiative_status').all()),/private-key/)
    id='two'
    assert.deepEqual(store.read(start),{})
    store.clear()
    assert.equal(db.prepare('SELECT count(*) AS n FROM companion_initiative_status').get()?.n,0)
  }finally{db.close()}
})

for(const [category,reply] of [
  ['日常问候','早安呀，今天也想跟你打个招呼。'],
  ['情感陪伴','忽然有点想你啦，来陪你待会儿。'],
  ['生活分享','小夜灯又能亮啦，修好那个开关可真开心。'],
] as const) test('主人没有兴趣词也能收到'+category+'，预览不投递，成功回执只认一次', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-hello-'))
  const ctx=new Context()
  new SystemPrompt(ctx,{})
  new ToolRuntime(ctx,{mode:'native'})
  new AgentRegistry(ctx)
  const sent:string[]=[]
  createModelRouteStore(dir).write({proactive:{provider:CUSTOM_PROVIDER,model:'mock',baseUrl:'http://127.0.0.1:18080'}})
  const generate=t.mock.method(globalThis,'fetch',async (url:unknown,init?:RequestInit)=>{
    assert.match(String(url),/^http:\/\/127\.0\.0\.1:18080\//u)
    assert.ok(String(init?.body).includes(category))
    const content=JSON.stringify({action:'send',text:reply})
    return Response.json({choices:[{message:{content},finish_reason:'stop'}]})
  })
  const app=await composeCompanion(ctx,{dataDir:dir,now:()=>start,nowIso:new Date(start).toISOString(),ownerUin:'110033',
    utcOffsetMinutes:480,enableLifeEngine:false,syncBilibiliHistory:false,proactiveIntervalMs:3600000,
    sendOutbound:async intent=>{
      sent.push(String(intent.conversationId))
      return { action:'send_msg',kind:'ok',httpStatus:200,status:'ok',retcode:0,elapsedMs:0,echo:null,dataPresent:true }
    }})
  const db=new DatabaseSync(app.dbPath)
  try{
    const status=createInitiativeStatus(db,()=>JSON.stringify(app.identityIds()))
    const wake:ProactiveCandidate={...target,materialText:'我刚起来，想跟你说声早安。',createdAtMs:start,
      greeting:'wake',importance:.7,relevance:.63,sharingDesire:.75,materialIds:['wake'],intentKey:'share:p-owner:wake',
      dedupeKey:'share:greeting:wake',shareValue:contentShareValue({kind:'greeting',title:'睡醒后的早安',importance:.7,novelty:.85})}
    assert.ok(wake.shareValue! < .55)
    const before=generate.mock.callCount()
    const {greeting: _kind,...ordinary}=wake
    const unrelated={...ordinary,materialText:'最新的无关资讯',shareValue:.9}
    assert.equal(app.proactiveTick({candidates:[unrelated],dryRun:true}).deliveries.length,0)
    if (category==='情感陪伴') db.prepare('INSERT OR REPLACE INTO companion_chat_activity(chat_key,at_ms) VALUES(?,?)').run('owner',start-12*hour)
    const candidate:ProactiveCandidate=category==='情感陪伴'?companyOpportunity({...cfg,lastChat:start-12*hour})!:
      category==='生活分享'?{...ordinary,materialText:'终于把小夜灯的开关修好了',purpose:'life',importance:.81,dedupeKey:'share:life:lamp'}:wake
    const preview=app.proactiveTick({candidates:[candidate],dryRun:true})
    assert.equal(preview.deliveries.length,1,preview.skippedReason)
    assert.equal(generate.mock.callCount(),before)
    assert.deepEqual(status.read(start),{})
    assert.equal(app.proactiveTick({candidates:[candidate]}).deliveries.length,1)
    for(let i=0;i<80&&!status.read(start).lastSentAt;i++)await wait(15)
    assert.deepEqual(sent,[target.conversationId],status.read(start).lastDecision?.reason)
    assert.equal(status.read(start).lastSentAt,start)
    assert.equal(status.read(start).breakdown?.[category],1)
    assert.equal(app.proactiveTick({candidates:[candidate]}).deliveries.length,0)
    assert.equal(sent.length,1)
  }finally{db.close();app.dispose();rmSync(dir,{force:true,recursive:true})}
})
