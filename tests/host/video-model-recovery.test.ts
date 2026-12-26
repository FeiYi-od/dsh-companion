import test from 'node:test'
import assert from 'node:assert/strict'
import { createChatAttachments } from '../../src/host/dsh/chat-attachments.ts'
import { CUSTOM_PROVIDER } from '../../src/host/dsh/model-routing.ts'
import { describeClip } from '../../src/host/dsh/continuous-video.ts'
import { playbackStatus, retryVideoModel, videoModelOutcome } from '../../src/host/dsh/video-failure.ts'
import { createVideoUnderstanding, resolveWatchShare } from '../../src/host/dsh/video-understanding.ts'

const config={baseUrl:'https://model.invalid',model:'sample',maxTokens:600}
const clip={start:20,end:40,duration:80,source:'test',title:'测试片段',audio:false,data:'data:video/mp4;base64,AAAA'}
const note='画面从海面切到天空，远处有一只白色的鸟。'
const reply=(content:unknown,finish:unknown='stop',extra={})=>({choices:[{finish_reason:finish,message:{content,...extra}}]})
const signal=new AbortController().signal

test('视频响应只提取完整正文，空工具列表兼容，拒绝、截断、推理和异常结构单独分类',()=>{
  for(const tool_calls of [null,[],undefined]){
    const payload=reply([{type:'text',text:note}], 'stop',{tool_calls,reasoning_content:'私有推理'})
    assert.deepEqual(videoModelOutcome(payload),{ok:true,text:note})
  }
  for(const [payload,pattern,retry] of [
    [reply(note,'length'),/截断/u,true],
    [reply(note,null),/结束标记/u,true],
    [reply('', 'stop',{reasoning_content:'私有推理'}),/仅返回推理/u,true],
    [reply(' '),/正文为空/u,true],
    [{choices:[]},/choices/u,true],
    [reply(note,'content_filter'),/安全过滤/u,false],
    [reply(note,'stop',{refusal:'私有拒绝'}),/拒绝生成/u,false],
    [reply(note,'stop',{tool_calls:[{}]}),/工具调用/u,false],
    [reply([{type:'reasoning',text:'私有推理'}]),/不支持/u,false],
    [{error:{code:403,message:'私有错误'}},/403/u,false],
    [{error:{code:'invalid_api_key'}},/授权/u,false],
    [{error:{code:429}},/限流/u,false],
  ] as const){
    const result=videoModelOutcome(payload)
    assert.ok(!result.ok)
    assert.match(result.reason,pattern)
    assert.doesNotMatch(result.reason,/私有/u)
    assert.equal(retryVideoModel(result),retry)
  }
})

test('截断、空正文、坏 JSON 仅重发原片段一次，二次失败保留分类，不泄漏原文',async t=>{
  const requests:string[]=[]
  const responses:Response[]=[]
  t.mock.method(globalThis,'fetch',async (_url:unknown,init:RequestInit)=>{
    const body=JSON.parse(String(init.body))
    requests.push(body.messages.at(-1).content[0].video_url.url)
    return responses.shift()
  })
  const issues:string[]=[],retries:string[]=[]
  const run=()=>describeClip(config,clip,signal,r=>issues.push(r),r=>retries.push(r))
  responses.push(Response.json(reply('未完成草稿','length')),Response.json(reply(note,'stop',{tool_calls:null})))
  assert.equal(await run(),note)
  assert.deepEqual(issues,[])
  assert.match(retries[0]!,/截断/u)
  responses.push(new Response('{私有'),Response.json(reply(null,'stop',{reasoning_content:'私有推理'})))
  assert.equal(await run(),undefined)
  assert.match(retries[1]!,/JSON/u)
  assert.match(issues[0]!,/仅返回推理.*已重试一次/u)
  responses.push(Response.json(reply('')),Response.json(reply('','content_filter')))
  assert.equal(await run(),undefined)
  assert.match(issues[1]!,/安全过滤/u)
  for(const value of [reply('UNREADABLE'),reply('', 'stop',{refusal:'私有'}),{error:{code:403}}]){
    responses.push(Response.json(value))
    assert.equal(await run(),undefined)
  }
  assert.equal(requests.length,9)
  assert.ok(requests.every(data=>data===clip.data))
  assert.doesNotMatch([...issues,...retries].join(''),/私有|草稿/u)
})

test('视频抽帧复用图片一次，403 不再请求备用模型',async t=>{
  const pick=(model:string)=>({...config,model,provider:CUSTOM_PROVIDER})
  const service=createChatAttachments({route:()=>undefined,videoRoute:()=>({...pick('movie'),fallbacks:[pick('backup')]}),
    llm:()=>undefined,store:()=>undefined})
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XJ2sAAAAASUVORK5CYII=','base64')
  const responses=[Response.json(reply(null)),Response.json(reply(note)),new Response(null,{status:403})]
  const requests:string[]=[]
  t.mock.method(globalThis,'fetch',async (_url:unknown,init:RequestInit)=>{
    requests.push(String(init.body))
    return responses.shift()
  })
  const status=playbackStatus()
  const frame={bytes,prompt:'测试',onIncomplete:status.onIncomplete}
  assert.equal(await service.describeVideoFrame(frame),note)
  assert.equal(requests[0],requests[1])
  assert.equal(await service.describeVideoFrame(frame),undefined)
  assert.equal(requests.length,3)
  assert.ok(status.stopped())
  assert.match(status.explain('请稍后重试'),/403.*已终止/u)
  assert.doesNotMatch(status.explain('请稍后重试'),/重试/u)
})

test('分段故障和 HTTP 状态码分开处理，时间戳不触发访问限制',()=>{
  const status=playbackStatus()
  status.onIncomplete('视频模型输出截断（length），本段已重试一次（403.0–423.0 秒）')
  assert.ok(status.segmentFailed())
  assert.equal(status.stopped(),false)
  status.onIncomplete('官网要求登录')
  assert.ok(status.stopped())
  assert.doesNotMatch(status.explain('请重试'),/截断|重试/u)
})

test('B 站本地接口、公开接口和播放器拒绝后均不再回退或上报',async()=>{
  for(const scenario of ['local','public','login','risk','player','throw']){
    const status=playbackStatus()
    let calls=0,played=0,summaries=0
    const reader=createVideoUnderstanding({
      bilibiliEndpoint:scenario==='public'?undefined:()=>({port:8123}),
      fetch:async()=>{
        calls++
        if(scenario==='player'||scenario==='throw')return Response.json({data:{title:'合成测试片',durationSec:80,subtitleText:note.repeat(12)}})
        if(scenario==='risk')return Response.json({code:-412})
        if(scenario==='login')return Response.json({ok:false,error:{message:'请先登录'}})
        return new Response(null,{status:403})
      },
      play:async(_url,_signal,report)=>{
        played++
        if(scenario==='throw')throw Error('HTTP 403 私有错误')
        report?.('播放页拒绝访问（HTTP 403）')
        return undefined
      },
      summarizeText:async()=>{summaries++;return note.repeat(4)},
    })
    const result=await reader.understandBilibiliVideo('BV1xx411c7mD',{continuous:true,recordWatch:true,onIncomplete:status.onIncomplete})
    assert.equal(result,undefined)
    assert.equal(calls,1)
    assert.equal(played,scenario==='player'||scenario==='throw'?1:0)
    assert.doesNotMatch(status.explain('不可用'),/私有错误/u)
    assert.equal(summaries,0)
    assert.ok(status.stopped())
  }
})

test('B 站分享短链核对分 P，403 保留原因，公开分镜按选中分 P 读取',async t=>{
  const id='BV1xx411c7mD'
  const short='https://b23.tv/fixture'
  const data={bvid:id,title:'合成片',pages:[{cid:123,duration:25},{cid:234,duration:50}]}
  const calls:string[]=[]
  let denied=false
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    calls.push(url)
    if(denied)return new Response(null,{status:403})
    if(url===short)return new Response(null,{status:302,headers:{location:'https://www.bilibili.com/video/'+id+'/?p=2'}})
    return Response.json({code:0,data})
  })
  assert.equal((await resolveWatchShare(short,signal))?.page,2)
  await createVideoUnderstanding({fetch:globalThis.fetch}).understandBilibiliVideo(id,{page:2})
  assert.match(calls.at(-1)!,/videoshot.*index=2/u)
  denied=true
  const status=playbackStatus()
  assert.equal(await resolveWatchShare(short,signal,status.onIncomplete),undefined)
  assert.ok(status.stopped())
})

test('连续画面可由同一 P 的字幕辅助，音轨缺失、字幕截断如实标注',async()=>{
  let prompt=''
  const reader=createVideoUnderstanding({
    bilibiliEndpoint:()=>({port:8123}),
    fetch:async()=>Response.json({data:{title:'实验视频',page:2,cid:22,durationSec:20,subtitleText:'只听到这里',subtitleTruncated:true}}),
    play:async()=>({title:'实验视频',audio:false,duration:20,notes:['[0–20 秒] '+note]}),
    summarizeText:async input=>{prompt=input.prompt;return note.repeat(4)},
  })
  const result=await reader.understandBilibiliVideo('BV1xx411c7mD',{page:2,continuous:true})
  assert.match(prompt,/音轨不完整.*[\s\S]*部分字幕[\s\S]*只听到这里/u)
  assert.equal(result?.subtitleUsed,true)
  assert.match(result!.modeLabel,/音轨不完整.*部分字幕辅助/u)
  assert.equal(result?.recordedToHistory,false)
})

test('最后汇总返回 403 时不清断点、不算完成，成功汇总后才清理',async()=>{
  let clears=0,blocked=true
  const reader=createVideoUnderstanding({
    play:async()=>({title:'实验视频',audio:true,duration:40,notes:[note,note],clearCheckpoint:()=>{clears++}}),
    summarizeText:async input=>{
      if(!blocked)return note.repeat(4)
      input.onIncomplete?.('视频模型拒绝访问（HTTP 403）')
      return undefined
    },
  })
  const status=playbackStatus()
  const run=()=>reader.playDouyin('https://www.douyin.com/video/123456789',signal,status.onIncomplete)
  assert.equal(await run(),undefined)
  assert.equal(status.stopped(),true)
  assert.equal(clears,0)
  blocked=false
  assert.equal((await run())?.mode,'video-timeline')
  assert.equal(clears,1)
})
