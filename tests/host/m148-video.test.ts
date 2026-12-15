import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readTimeline, type Clip } from '../../src/host/dsh/continuous-video.ts'
import { createVideoUnderstanding } from '../../src/host/dsh/video-understanding.ts'
const request={path:'/',page:1,site:'douyin' as const}
const clip=(start:number,end:number):Clip=>({start,end,source:'stable',title:'测试影片',duration:112,audio:true,
  data:'data:video/mp4;base64,'+Buffer.from('0000ftypisom00000000').toString('base64')})
const signal=new AbortController().signal
test('连续播放覆盖首尾与中段，有重叠，所有片段均提交模型',async()=>{
  const ticks:number[]=[]
  const inputs:number[]=[]
  const movie=await readTimeline(request,async r=>clip(r.start,Math.min(r.start+25,112)),async c=>{
    inputs.push(c.start)
    return '一段剧情'
  },signal,end=>ticks.push(end))
  assert.deepEqual(inputs,[0,24.25,48.5,72.75,97])
  assert.deepEqual(ticks,[25,49.25,73.5,97.75,112])
  assert.equal(movie?.notes.length,5)
  assert.ok(movie?.audio)
})
test('中间缺口、切换视频、模型失败或取消时不能完播',async()=>{
  for(const mode of ['gap','changed','failed','aborted','early','empty']){
    const ctrl=new AbortController()
    const result=await readTimeline(request,async ({start})=>{
      if(!start)return clip(0,45)
      if(mode==='gap')return clip(51,96)
      if(mode==='changed')return {...clip(start,89),source:'other'}
      if(mode==='empty')return undefined
      if(mode==='early')return clip(start,60)
      return clip(start,89)
    },async c=>{
      if(c.start && mode==='aborted')ctrl.abort()
      return c.start && mode==='failed'?undefined:'剧情'
    },ctrl.signal,()=>{})
    assert.equal(result,undefined,mode)
  }
})
test('B 站完播按实际分 P，仅完整播放上报时长，时长不一致降级',async()=>{
  for(const duration of [112,30]){
    let posted=-1
    const reader=createVideoUnderstanding({bilibiliEndpoint:()=>({port:8000}),
      fetch:async(url,init)=>{
        if(String(url).includes('/history/record')){
          posted=JSON.parse(String(init?.body)).progressSec
          return Response.json({recorded:true})
        }
        return Response.json({data:{title:'一段小故事',pages:[{cid:88,duration:112}],durationSec:112,
          subtitleText:'这里是退回到字幕处理时的剧情。'.repeat(12),subtitleTruncated:true}})
      },
      summarizeText:async()=> '这段故事讲了一个小女孩翻越山坡，在森林中和伙伴汇合，回到家里的过程。结尾她在门口看到了等候她的姐姐。',
      play:async()=>({title:'一段小故事',duration,audio:true,notes:['[开头] 翻越山坡','[结尾] 回家']})})
    const v=await reader.understandBilibiliVideo('BV1xx411c7mD',{recordWatch:true,continuous:true})
    assert.equal(posted,duration===112?112:0)
    if(duration===112){
      assert.equal(v?.mode,'video-timeline')
      assert.match(v!.archiveEvidence!,/翻越山坡.*回家/su)
    }else assert.equal(v?.modeLabel,'部分字幕总结')
  }
})
