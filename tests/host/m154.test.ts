import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createProfileAutomation,publicSignature} from '../../src/host/dsh/profile-automation.ts'
import {groupTopics} from '../../client/pages/memory-graph/orbit-topics.ts'
import {createTiebaBrowse} from '../../src/host/dsh/platform-browse.ts'
import {writeCreativeDraft} from '../../src/host/dsh/creative-writer.ts'
import type {DiaryStream} from '../../src/host/dsh/diary-writer.ts'

function profileFixture(){
  const db=new DatabaseSync(':memory:')
  const calls:string[]=[]
  const data={uid:'12345',identity:'one',nickname:'原名',etag:'image',now:Date.now(),response:'ok'}
  const ep={async callAction(action:string,args?:Record<string,unknown>){
    if(action==='get_login_info'||action==='get_stranger_info')return {kind:'ok',data:{user_id:data.uid,nickname:data.nickname}}
    calls.push(action)
    if(action==='set_qq_profile')data.nickname=String(args?.nickname)
    if(action==='set_qq_avatar')assert.match(String(args?.file),/^base64:\/\//u)
    return {kind:data.response}
  }}
  const service=createProfileAutomation(db,{now:()=>data.now,identity:()=>data.identity,endpoint:()=>ep,
    compose:async()=> '今天的海风很温柔。',avatar:async()=>({etag:data.etag,bytes:new Uint8Array([8])}),log:()=>{}})
  const enable={action:'enable',platform:'QQ',names:['薄荷'],signature:false,avatar:true,confirm:true}
  return {db,calls,data,service,enable}
}
test('资料自动化默认关闭，试写不发布，换号不写入，按人设隔离',async t=>{
  const {db,calls,data,service,enable}=profileFixture()
  t.after(()=>db.close())
  await service.tick()
  assert.equal((await service.edit({...enable,platform:'微信'})).ok,false)
  assert.equal((await service.edit({...enable,confirm:false})).ok,false)
  assert.equal((await service.edit({action:'preview',platform:'知乎'})).ok,true)
  assert.equal(publicSignature('请加微信联系主人'),undefined)
  assert.equal((await service.edit(enable)).ok,true)
  data.identity='two'
  assert.equal(service.view().enabled,false)
  data.identity='one'
  data.uid='23456'
  await service.tick()
  assert.equal(service.view().paused,true)
  assert.deepEqual(calls,[])
})
test('头像限于本地人设，重复触发只写一次，隔日昵称回读，关闭后无写入',async t=>{
  const {db,calls,data,service,enable}=profileFixture()
  t.after(()=>db.close())
  await service.edit(enable)
  await Promise.all([service.tick(),service.tick()])
  assert.deepEqual(calls,['set_qq_avatar'])
  data.now+=86400001
  await service.tick()
  assert.equal(data.nickname,'薄荷')
  assert.match(service.view().last,/回读确认/u)
  await service.edit({action:'disable'})
  data.now+=8*86400000
  await service.tick()
  assert.equal(calls.length,2)
})
test('头像未得到回执不能重发',async t=>{
  const {db,calls,data,service,enable}=profileFixture()
  t.after(()=>db.close())
  data.response='uncertain'
  await service.edit(enable)
  await service.tick()
  data.now+=8*86400000
  await service.tick()
  assert.equal(service.view().paused,true)
  assert.equal(calls.length,1)
})
test('话题按已记录关联优先分类，孤立的同主题对话聚合，不创建新关联',()=>{
  const nodes=['海洋摄影','摄影器材','晨间散步','夜晚看电影'].map((label,i)=>({id:String(i),kind:'memory',label}))
  const topics=groupTopics(nodes,[{from:'2',to:'3'}])
  assert.equal(topics.length,2)
  assert.equal(topics.find(t=>t.basis==='记录关联')?.items.length,2)
  assert.equal(topics.find(t=>t.basis==='相同关键词')?.items.length,2)
})
test('时间或会话相邻不跨话题强行合并',()=>{
  const nodes=['海洋摄影','摄影器材','午饭吃火锅','晚饭吃火锅'].map((label,i)=>({id:String(i),kind:'memory',label}))
  const topics=groupTopics(nodes,[{from:'0',to:'1',relation:'same-session'},{from:'1',to:'2',relation:'same-day'},{from:'0',to:'3',relation:'same-session'}])
  assert.deepEqual(topics.map(t=>t.items.map(m=>m.id).sort().join('')).sort(),['01','23'])
})
test('贴吧没有通知时读取允许的公开栏目，正确传递通道认证，不重复收录',async()=>{
  const browse=createTiebaBrowse({token:'test',publicForum:()=> '摄影',fetch:async (url,opts)=>{
    assert.equal(new Headers(opts?.headers).get('x-channel-token'),'test')
    return Response.json({items:String(url).includes('/forum?')?[{tid:'1234567',title:'光影构图'}]:[]})
  }})
  const out=await browse({})
  assert.equal(out.length,1)
  assert.equal((await browse({seen:new Set(out.map(x=>x.url))})).length,0)
})
test('脚本校验失败后仅允许一次有预算的精简重写，修复稿仍走安全校验',async()=>{
  for(const valid of [true,false]){
    let count=0
    const stream:DiaryStream=async function*(options){
      count++
      if(count===2)assert.match(String(options.system),/重写/u)
      yield {type:'text-delta',index:0,text:valid&&count===2?'const result = [1,2].map(n=>n*2); console.log(result);':'const counter = 123; console.log(process.env);'}
      yield {type:'finish',reason:{kind:'stop'}}
    }
    const result=await writeCreativeDraft(stream,{provider:'fixture',model:'primary',fallbacks:[]},{
      system:'离线工具',user:'计算',signal:AbortSignal.timeout(4000),maxTokens:3000,
      artifactKind:'script',maxArtifactBytes:8000,attemptTokenBudget:24000})
    assert.equal(result.ok,valid)
    assert.equal(count,2)
  }
})

test('自主头像仅使用已确认的候选，保留间隔并可清空',async t=>{
  const {db,calls,data,service,enable}=profileFixture()
  t.after(()=>db.close())
  assert.equal((await service.edit({action:'addImage',etag:'stale'})).ok,false)
  for(const etag of ['image','second']){
    data.etag=etag
    assert.ok((await service.edit({action:'addImage',etag})).ok)
  }
  data.etag='other'
  assert.equal(service.view().portraits,2)
  await service.edit({...enable,names:[]})
  assert.equal((await service.edit({action:'clearImages'})).ok,false)
  await service.tick()
  data.now+=2*86400000
  await service.tick()
  assert.equal(calls.length,1)
  data.now+=6*86400000
  await service.tick()
  assert.deepEqual(calls,['set_qq_avatar','set_qq_avatar'])
  await service.edit({action:'disable'})
  await service.edit({action:'clearImages'})
  assert.equal(service.view().portraits,0)
})
