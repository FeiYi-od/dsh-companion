import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {GenerateOptions, StreamChunk} from '@deepseek-ai/dsh-llm'
import {isolatedAnswer} from '../../src/host/dsh/background-model.ts'
import {bindPlayerLogin} from '../../src/channels/bilibili/player-login.ts'
import {createVideoUnderstanding} from '../../src/host/dsh/video-understanding.ts'
import {describeClip} from '../../src/host/dsh/continuous-video.ts'
import {mkdtemp,writeFile,rm,chmod} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const options={provider:'test',model:'test',system:'system',user:'question',signal:new AbortController().signal,maxTokens:12}
test('每次独立核对都提供不同会话号，只发送当前任务，关闭工具',async()=>{
  const ids=new Set<unknown>()
  async function* generate(o:GenerateOptions) {
    assert.match(String(o.sessionId),/^companion-coverage-[\da-f-]{36}$/u)
    ids.add(o.sessionId)
    assert.deepEqual(o.tools,[])
    assert.deepEqual(o.messages,[{role:'user',content:[{type:'text',text:options.user}]}])
    yield {type:'text-delta',text:'第一段'} as StreamChunk
    yield {type:'text-delta',text:'第二段'} as StreamChunk
    yield {type:'finish',reason:{kind:'stop'}} as StreamChunk
  }
  for(let i=0;i<2;i++)assert.equal(await isolatedAnswer(generate,'coverage',options,assert.fail),'第一段第二段')
  assert.equal(ids.size,2)
})
test('未完成的独立任务不会放出草稿或异常原文',async()=>{
  for(const [state,expected] of Object.entries({'max-tokens':'输出截断',aborted:'超时或取消','tool-calls':'返回了工具调用',error:'服务拒绝',eof:'没有有效正文'})){
    const issues:string[]=[]
    async function* generate(){
      yield {type:'text-delta',text:'草稿'} as StreamChunk
      if(state==='error')throw Error('私有异常')
      if(state!=='eof')yield {type:'finish',reason:{kind:state}} as StreamChunk
    }
    assert.equal(await isolatedAnswer(generate,'proactive',options,r=>issues.push(r)),undefined)
    assert.deepEqual(issues,[expected])
  }
})
test('抖音片段超时只影响本次播放，未完成时不会冒充已看完',async()=>{
  const engine=createVideoUnderstanding({play:async(_url,_signal,report)=>{report?.('视频模型请求超时');return undefined}} as Parameters<typeof createVideoUnderstanding>[0])
  const reasons:string[]=[]
  assert.equal(await engine.playDouyin('https://www.douyin.com/video/123456789',options.signal,r=>reasons.push(r)),undefined)
  assert.deepEqual(reasons,['视频模型请求超时'])
})
test('B 站账号已退出时不进行登录绑定',async()=>{
  assert.equal(await bindPlayerLogin({addCookies:async()=>assert.fail()},()=>({loggedIn:false})),undefined)
})
test('视频服务临时错误仅原段重试一次，拒绝授权或限流都不重发',async t=>{
  const bodies:unknown[]=[]
  let status=503
  t.mock.method(globalThis,'fetch',async (_:string,init:RequestInit)=>{
    bodies.push(init.body)
    if(status!==200)return new Response(null,{status})
    return Response.json({choices:[{message:{content:'人物从左走到右边，然后坐下。'},finish_reason:'stop'}]})
  })
  const calls:string[]=[]
  const clip={start:0,end:20,duration:20,source:'sample',title:'样片',data:'data:video/mp4;base64,AAAA',audio:true}
  const run=()=>describeClip({baseUrl:'https://example.com',model:'test',onUsage:()=>{if(status===503)status=200}},clip,options.signal,r=>calls.push(r))
  assert.equal(await run(),'人物从左走到右边，然后坐下。')
  assert.equal(bodies.length,2)
  assert.equal(bodies[0],bodies[1])
  for(status of [401,403,429])assert.equal(await run(),undefined)
  assert.equal(bodies.length,5)
  assert.deepEqual(calls,['视频模型要求登录或授权（HTTP 401）','视频模型拒绝访问（HTTP 403）','视频模型限流（HTTP 429）'])
})
test('B 站播放器只接受权限正确、账号匹配的本地登录，退出后失效',{skip:process.platform!=='linux'||!process.getuid?.()},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'test-player-'))
  try{
    const file=join(dir,'test.json')
    let uid='1'
    const entries:string[]=[]
    const bind=()=>bindPlayerLogin({addCookies:async rows=>{
      for(const r of rows){
        assert.ok(r.httpOnly&&r.secure)
        assert.match(r.url,/^https:\/\/(www|api)\.bilibili\.com\/$/u)
        entries.push(r.name)
      }
    }},()=>({loggedIn:true,uid}),file)
    await writeFile(file,JSON.stringify({uid:'2',cookie:'DedeUserID=2; SESSDATA=fake-test-only; other=ignore'}),{mode:0o600})
    assert.equal(await bind(),undefined)
    uid='2'
    await chmod(file,0o644)
    assert.equal(await bind(),undefined)
    await chmod(file,0o600)
    const active=await bind()
    assert.deepEqual(entries,['DedeUserID','SESSDATA','DedeUserID','SESSDATA'])
    assert.equal(active?.(),true)
    uid='3'
    assert.equal(active?.(),false)
  }finally{await rm(dir,{recursive:true,force:true})}
})
