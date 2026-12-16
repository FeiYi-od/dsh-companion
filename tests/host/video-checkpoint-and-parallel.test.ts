import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readTimeline, type Clip, type ClipReader, type ClipRequest } from '../../src/host/dsh/continuous-video.ts'
import {
  VIDEO_CHECKPOINT_TTL_MS, createSeriesAutoContinueTracker, createVideoCheckpointStore, localDay,
  type SavedVideoSegment, type VideoCheckpointKey,
} from '../../src/host/dsh/video-checkpoint-store.ts'

const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms))
const SPAN=20
const OVERLAP=0.75
const SOURCE='source-hash-1'
const REQUEST={path:'/video/BV1checkpoint',page:1,site:'bilibili' as const}
// Only the container sniffing bytes matter: the timeline verifies an ISO-BMFF 'ftyp' box.
const CLIP_DATA='data:video/mp4;base64,'+Buffer.concat([
  Buffer.from([0,0,0,0x18]),Buffer.from('ftypisom','ascii'),Buffer.alloc(8),
]).toString('base64')

// Mirrors the capture loop's addressing: next clip starts one overlap before the
// end of the previous one, and the last clip stops at the video duration.
function plan(duration:number){
  const steps:{index:number;start:number;end:number}[]=[]
  let captureEnd=0
  for(let n=0;n<400;n++){
    const start=Math.max(0,captureEnd-OVERLAP)
    const end=Math.min(duration,start+SPAN)
    steps.push({index:steps.length,start,end})
    captureEnd=end
    if(captureEnd>=duration-0.15)break
  }
  return steps
}
const noteFor=(index:number)=>`第${index+1}段：画面与对白记录，保留转折与结尾的细节。`
function indexOf(steps:{start:number}[],start:number){
  return steps.findIndex(step=>Math.abs(step.start-start)<0.05)
}
function makeCapture(duration:number){
  const steps=plan(duration)
  const calls:number[]=[]
  const capture=async (request:ClipRequest):Promise<Clip|undefined>=>{
    calls.push(request.start)
    await sleep(1)
    const index=indexOf(steps,request.start)
    const step=steps[index]
    if(index<0 || !step)return undefined
    return {title:'测试视频标题',start:step.start,end:step.end,duration,audio:true,source:SOURCE,data:CLIP_DATA}
  }
  return {capture,calls,steps}
}
const NOTES_PREFIX=/^\[[^\]]+\]\s*/u

test('并行分析明显提速，且乱序返回的片段仍严格按段序组装',async()=>{
  const duration=100
  // Earlier clips are deliberately slower, so answers arrive out of order.
  const delays=[120,30,45,15,35,60]
  const run=async(concurrency:number)=>{
    const {capture,calls,steps}=makeCapture(duration)
    let describes=0
    const describe:ClipReader=async clip=>{
      const index=indexOf(steps,clip.start)
      describes++
      await sleep(delays[index] ?? 0)
      return noteFor(index)
    }
    const progress:[number,number][]=[]
    const started=Date.now()
    const timeline=await readTimeline(REQUEST,capture,describe,new AbortController().signal,
      (end,total)=>progress.push([end,total]),{concurrency})
    return {timeline,describes,calls,progress,elapsed:Date.now()-started,steps}
  }

  const serial=await run(1)
  const parallel=await run(3)
  assert.ok(serial.timeline,'串行运行应得到完整时间轴')
  assert.ok(parallel.timeline,'并行运行应得到完整时间轴')
  assert.equal(serial.timeline.notes.length,6)
  assert.equal(parallel.timeline.notes.length,6)
  assert.equal(serial.describes,6)
  assert.equal(parallel.describes,6)
  assert.deepEqual(parallel.calls,parallel.steps.map(step=>step.start))
  // Strict ordering: out-of-order model answers are committed in clip order.
  assert.deepEqual(parallel.timeline.notes.map(note=>note.replace(NOTES_PREFIX,'')),
    [0,1,2,3,4,5].map(noteFor))
  assert.deepEqual(parallel.timeline.notes,serial.timeline.notes)
  assert.equal(parallel.timeline.duration,duration)
  assert.equal(parallel.timeline.audio,true)
  // Progress is reported only along the contiguous committed prefix.
  const ends=parallel.progress.map(([end])=>end)
  assert.deepEqual(ends,[...ends].sort((a,b)=>a-b))
  assert.equal(parallel.progress.length,6)
  assert.deepEqual(parallel.progress.at(-1),[duration,duration])
  // Bounded pool of 3 must be far faster than one-at-a-time analysis.
  assert.ok(parallel.elapsed*1.5<serial.elapsed,
    `并行耗时 ${parallel.elapsed}ms 应明显低于串行 ${serial.elapsed}ms`)
})

test('中途失败保留已落库前缀，续看跳过已完成段并拼出完整的 6 段时间轴',async()=>{
  const duration=100
  const db=new DatabaseSync(':memory:')
  const store=createVideoCheckpointStore(db)
  const key:VideoCheckpointKey={identity:'identity-1',sourceKey:SOURCE,page:1,modelKey:'model-a'}
  const checkpoint={
    load:()=>store.loadPrefix(key,{duration}),
    saveSegment:(segment:SavedVideoSegment)=>store.saveSegment(key,segment),
    clear:()=>store.clearVideo(key),
  }

  // First pass: the third clip is unreadable.
  const first=makeCapture(duration)
  let firstDescribes=0
  const failing:ClipReader=async clip=>{
    const index=indexOf(first.steps,clip.start)
    firstDescribes++
    await sleep(10*(index+1))
    return index===2 ? undefined : noteFor(index)
  }
  const failed=await readTimeline(REQUEST,first.capture,failing,new AbortController().signal,()=>{},
    {concurrency:3,checkpoint})
  assert.equal(failed,undefined,'任一段失败时不得返回时间轴')
  assert.ok(firstDescribes>=3)

  const saved=store.loadPrefix(key,{duration})
  assert.ok(saved,'已完成的段落必须保留在断点存储里')
  assert.equal(saved.segments.length,2)
  assert.equal(saved.end,39.25)
  assert.deepEqual(saved.segments.map(segment=>segment.segmentIndex),[0,1])

  // Second pass: only the missing tail is captured and analysed.
  const second=makeCapture(duration)
  let secondDescribes=0
  const describeOk:ClipReader=async clip=>{
    const index=indexOf(second.steps,clip.start)
    secondDescribes++
    await sleep(2)
    return noteFor(index)
  }
  const progress:[number,number][]=[]
  const timeline=await readTimeline(REQUEST,second.capture,describeOk,new AbortController().signal,
    (end,total)=>progress.push([end,total]),{concurrency:3,checkpoint})
  assert.ok(timeline,'续看后应得到完整时间轴')
  assert.equal(timeline.title,'测试视频标题')
  assert.equal(timeline.duration,duration)
  assert.equal(timeline.audio,true)
  assert.equal(timeline.notes.length,6)
  assert.deepEqual(timeline.notes.map(note=>note.replace(NOTES_PREFIX,'')),[0,1,2,3,4,5].map(noteFor))
  // Clips 0 and 1 were never replayed or re-analysed.
  assert.deepEqual(second.calls,second.steps.slice(2).map(step=>step.start))
  assert.ok(second.calls.every(start=>start>=38.5-1e-9),'已完成的片段不得重新采集')
  assert.equal(secondDescribes,4)
  assert.deepEqual(progress.map(([end])=>end),[58.5,77.75,97,duration])
  assert.deepEqual(store.loadPrefix(key,{duration})?.segments.length,6)
})

test('时长漂移、过期与模型变更都会让旧断点失效并从 0 秒安全重录',async()=>{
  const db=new DatabaseSync(':memory:')
  const store=createVideoCheckpointStore(db)
  const base=1_700_000_000_000
  const key:VideoCheckpointKey={identity:'identity-2',sourceKey:SOURCE,page:1,modelKey:'model-a'}
  const save=(duration:number,count:number,modelKey=key.modelKey,at=base)=>{
    for(const step of plan(duration).slice(0,count)){
      store.saveSegment({...key,modelKey},{segmentIndex:step.index,start:step.start,end:step.end,
        duration,audio:true,title:'测试视频标题',note:noteFor(step.index)},at)
    }
  }
  save(100,3)

  const fresh=store.loadPrefix(key,{now:base})
  assert.equal(fresh?.segments.length,3)
  assert.equal(fresh?.end,58.5)
  // Duration drift beyond 1.5s invalidates, small rounding does not.
  assert.equal(store.loadPrefix(key,{now:base,duration:102}),undefined)
  assert.equal(store.loadPrefix(key,{now:base,duration:98.4}),undefined)
  assert.equal(store.loadPrefix(key,{now:base,duration:100.5})?.segments.length,3)
  // Expiry: default TTL is 7 days.
  assert.equal(VIDEO_CHECKPOINT_TTL_MS,7*24*60*60*1000)
  assert.equal(store.loadPrefix(key,{now:base+VIDEO_CHECKPOINT_TTL_MS-1})?.segments.length,3)
  assert.equal(store.loadPrefix(key,{now:base+VIDEO_CHECKPOINT_TTL_MS+1}),undefined)
  // A different model cannot reuse another model's notes.
  assert.equal(store.loadPrefix({...key,modelKey:'model-b'},{now:base,duration:100}),undefined)
  assert.equal(store.loadPrefix({...key,page:2},{now:base,duration:100}),undefined)
  assert.equal(store.pruneExpired(base+VIDEO_CHECKPOINT_TTL_MS+1),3)
  assert.equal(store.loadPrefix(key,{now:base}),undefined)

  // The video is now 104s long while the stored prefix still describes a 100s video.
  save(100,3)
  const drift=makeCapture(104)
  let clears=0
  const describeOk:ClipReader=async clip=>{
    await sleep(2)
    return noteFor(indexOf(drift.steps,clip.start))
  }
  const timeline=await readTimeline(REQUEST,drift.capture,describeOk,new AbortController().signal,()=>{},
    {concurrency:2,checkpoint:{
      load:()=>store.loadPrefix(key,{now:base}),
      saveSegment:segment=>store.saveSegment(key,segment,base),
      clear:()=>{clears++;store.clearVideo(key)},
    }})
  assert.equal(clears,1,'失效前缀必须被清除')
  assert.ok(timeline)
  assert.equal(timeline.duration,104)
  assert.equal(timeline.notes.length,6)
  assert.deepEqual(timeline.notes.map(note=>note.replace(NOTES_PREFIX,'')),[0,1,2,3,4,5].map(noteFor))
  // One aborted resumed attempt, then a clean restart from the beginning.
  assert.equal(drift.calls.length,7)
  assert.equal(drift.calls[0],57.75)
  assert.deepEqual(drift.calls.slice(1),drift.steps.map(step=>step.start))
  assert.equal(drift.calls[1],0)
  assert.equal(store.loadPrefix(key,{now:base,duration:104})?.segments.length,6)

  // An expired prefix behaves like no prefix at all: full re-record from 0.
  const expired=makeCapture(104)
  const expiredDescribe:ClipReader=async clip=>{
    await sleep(2)
    return noteFor(indexOf(expired.steps,clip.start))
  }
  const redo=await readTimeline(REQUEST,expired.capture,expiredDescribe,new AbortController().signal,()=>{},
    {concurrency:2,checkpoint:{
      load:()=>store.loadPrefix(key,{now:base+VIDEO_CHECKPOINT_TTL_MS+1}),
      saveSegment:segment=>store.saveSegment(key,segment,base+VIDEO_CHECKPOINT_TTL_MS+1),
      clear:()=>store.clearVideo(key),
    }})
  assert.ok(redo)
  assert.equal(redo.notes.length,6)
  assert.deepEqual(expired.calls,expired.steps.map(step=>step.start))
})

test('合集自动续播每日上限 3 集，跨日后计数重置',()=>{
  const db=new DatabaseSync(':memory:')
  const tracker=createSeriesAutoContinueTracker(db)
  const day='2025-03-01'
  const identity='identity-3'

  assert.equal(tracker.countForDay(identity,day),0)
  assert.equal(tracker.canEnqueue(identity,day),true)
  assert.equal(tracker.recordEnqueued(identity,day),1)
  assert.equal(tracker.recordEnqueued(identity,day),2)
  assert.equal(tracker.canEnqueue(identity,day),true)
  assert.equal(tracker.recordEnqueued(identity,day),3)
  assert.equal(tracker.countForDay(identity,day),3)
  assert.equal(tracker.canEnqueue(identity,day),false,'第 4 集不得自动续播')

  // Next local day: budget resets, yesterday's count is untouched.
  const nextDay='2025-03-02'
  assert.equal(tracker.countForDay(identity,nextDay),0)
  assert.equal(tracker.canEnqueue(identity,nextDay),true)
  assert.equal(tracker.recordEnqueued(identity,nextDay),1)
  assert.equal(tracker.countForDay(identity,nextDay),1)
  assert.equal(tracker.countForDay(identity,day),3)
  assert.equal(tracker.canEnqueue(identity,day),false)

  // Identities do not share a budget.
  assert.equal(tracker.canEnqueue('identity-4',day),true)
  assert.equal(tracker.recordEnqueued('identity-4',day),1)

  // The default day argument follows the local calendar day.
  assert.equal(tracker.countForDay('identity-5'),0)
  assert.equal(tracker.canEnqueue('identity-5'),true)
  assert.equal(tracker.recordEnqueued('identity-5'),1)
  assert.equal(tracker.countForDay('identity-5',localDay()),1)

  // Custom cap and durability across tracker instances on the same database.
  const strict=createSeriesAutoContinueTracker(db,1)
  assert.equal(strict.recordEnqueued('identity-6',day),1)
  assert.equal(strict.canEnqueue('identity-6',day),false)
  const reopened=createSeriesAutoContinueTracker(db)
  assert.equal(reopened.countForDay(identity,day),3)
  assert.equal(reopened.canEnqueue(identity,day),false)
  assert.equal(reopened.countForDay(identity,nextDay),1)
})
