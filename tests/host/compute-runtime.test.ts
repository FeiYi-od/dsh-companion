import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createComputeRuntime,localInference} from '../../src/host/dsh/compute-runtime.ts'
import {createModelRouteStore} from '../../src/host/dsh/model-routing.ts'
import {createTokenUsageStore} from '../../src/host/dsh/token-usage.ts'
import {reportTokenUsage} from '../../src/host/dsh/token-pricing.ts'
import type {ComputeBudget} from '../../src/contracts/compute.ts'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'
import {emptyMediaProfile} from '../../src/contracts/media.ts'

function setup(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'compute-'))
  const db=new DatabaseSync(':memory:')
  const store=createModelRouteStore(dir)
  const budget:ComputeBudget={tier:'balanced',pressure:false,parallel:2,gpuSlots:1,cacheMiB:4,
    totalMiB:8192,availableMiB:4567,cpuPercent:28,cpuCores:4,gpuTotalMiB:null,gpuFreeMiB:null}
  const runtime=createComputeRuntime(db,store,{read:()=>budget,dispose(){}})
  t.after(()=>{runtime.dispose();db.close();rmSync(dir,{force:true,recursive:true})})
  return {db,dir,budget,runtime,store}
}

test('独立任务继承旧配置，明确指定后立即生效，未配置媒体不外发',t=>{
  const {store,runtime}=setup(t)
  const model=(name:string)=>({provider:'local',model:name})
  store.write({chat:model('talk'),life:model('legacy'),proactive:model('share')})
  assert.equal(runtime.select('review')?.model,'talk')
  assert.equal(runtime.select('repair')?.model,'legacy')
  assert.equal(runtime.select('schedule')?.model,'share')
  for(const task of ['asr','tts','vision','video','image','memory'] as const)assert.equal(runtime.select(task),undefined)
  store.write({chat:model('talk'),review:model('reason'),schedule:model('map'),repair:model('code')})
  const {routes}=runtime.snapshot({tts:'voice',image:'https://example.invalid/key',asr:'/private/path'})
  assert.deepEqual(routes.map(r=>r.model),['talk','talk','reason','map','code','voice'])
  assert.ok(localInference(runtime.select('repair')))
  assert.ok(!localInference({provider:'custom-openai',baseUrl:'https://api.example.org',model:'remote'}))
})

test('内存降档收缩数据库页缓存，保留内容和同一任务下的异步用量归因',async t=>{
  const {db,budget,runtime,dir}=setup(t)
  const usage=createTokenUsageStore(db)
  const cache=()=>db.prepare('PRAGMA main.cache_size').get()?.cache_size
  assert.equal(cache(),-4096)
  const first=runtime.run('review',async()=>{
    await new Promise<void>(resolve=>setImmediate(resolve))
    usage.record('fixture','shared',{inputTokens:12,outputTokens:4})
  })
  budget.pressure=true
  budget.cacheMiB=.5
  budget.parallel=1
  await Promise.all([first,runtime.run('chat',async()=>{
    usage.record('fixture','shared',{inputTokens:3,outputTokens:6})
  })])
  assert.equal(cache(),-512)
  const res=reportTokenUsage(usage,dir,1)
  assert.equal(res.models[0]?.calls,2)
  assert.deepEqual(res.features.map(x=>[x.task,x.calls,x.input]),[['chat',1,3],['review',1,12]])
  budget.pressure=false
  budget.cacheMiB=12
  runtime.snapshot({})
  assert.equal(cache(),-12288)
  assert.equal(db.prepare('pragma quick_check').get()?.quick_check,'ok')
})

test('过期会话的结束事件不能释放新一轮预留，关闭后停止接单',async t=>{
  const {runtime}=setup(t)
  runtime.turn('demo',1,true)
  runtime.turn('demo',2,true)
  runtime.turn('demo',1,false)
  assert.equal(runtime.snapshot({}).queue.running,1)
  runtime.turn('demo',2,false)
  assert.equal(runtime.snapshot({}).queue.running,0)
  runtime.dispose()
  await assert.rejects(runtime.run('image',async()=>1),{name:'AbortError'})
})

test('语音识别与合成分开统计，无用量的合成只计次数，未发送的请求不入账',async t=>{
  const {db,dir,runtime}=setup(t)
  const usage=createTokenUsageStore(db)
  const media=createMediaStudio(dir,()=> 'fixture',async(_target,job,_signal,measured)=>{
    if(job.kind==='transcribe')measured?.({inputTokens:100,outputTokens:8})
    return {ok:true,value:'OK'}
  },undefined,undefined,runtime.run,usage)
  const defaults=emptyMediaProfile()
  const view=media.handle('voice',{action:'media-view'})
  assert('profile' in view)
  const local={...defaults.local,enabled:true,asr:'speech',model:'speaker',voice:'default',baseUrl:'http://127.0.0.1:9001'}
  media.handle('voice',{...defaults,version:view.profile.version,local,action:'media-save',chat:{qq:'reply',wechat:'off'}})
  const voice=media.chat('qq')
  assert(voice)
  const stop=new AbortController()
  await voice.invoke({kind:'speak',text:'合成测试'},stop.signal)
  await voice.invoke({kind:'transcribe',audio:Buffer.alloc(1),mime:'audio/wav'},stop.signal)
  stop.abort()
  await voice.invoke({kind:'speak',text:'取消'},stop.signal)
  assert.deepEqual(reportTokenUsage(usage,dir,1).features.map(f=>[f.task,f.calls,f.input,f.costUsd]),
    [['asr',1,100,null],['tts',1,0,null]])
  media.stop('voice')
})
