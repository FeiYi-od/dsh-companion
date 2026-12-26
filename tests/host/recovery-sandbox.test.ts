import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, {type TestContext} from 'node:test'
import { createIsolatedWorkspace } from '../../src/host/dsh/workspace/isolated.ts'
import type { HealthEvent,HealthSignal } from '../../src/host/dsh/recovery-types.ts'
import type { RunResult } from '../../src/host/dsh/workspace/port.ts'

const file={projectSlug:'private-project',path:'private-main.js'}
const run={projectSlug:file.projectSlug,command:'node',args:[file.path]}
const passed:RunResult={exitCode:0,stdout:'42\n',stderr:'',truncated:false,durationMs:7}
const failed:RunResult={exitCode:1,stdout:'',stderr:'ReferenceError: value is not defined\n    at private-stack',truncated:false,durationMs:3}
const typo={...failed,stderr:'TypeError: console.lgo is not a function'}
const source='console.log(value)'
const fixed='const value = 42;\n'+source
type Options=Parameters<typeof createIsolatedWorkspace>[1]
type Reply=Awaited<ReturnType<NonNullable<Options['request']>>>
function fixture(t:TestContext){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const events:HealthEvent[]=[], signals:HealthSignal[]=[], logs:string[]=[], saved:string[]=[]
  const executions:string[]=[], repairs:string[]=[]
  const replies:Reply[]=[]
  const state={scope:'person-one/harbor',draft:fixed}
  function open(overrides:Partial<Options>={}){
    return createIsolatedWorkspace(db,{
      scope:()=>state.scope,
      request:async input=>{
        if('entry' in input)executions.push(input.files.find(f=>f.name===input.entry)!.text)
        return replies.shift()??{error:'unexpected'}
      },
      repair:async(code,diagnosis)=>{repairs.push(code+'\n'+diagnosis);return state.draft},
      onSaved:(_owner,_path,code)=>saved.push(code),
      health:s=>signals.push(s),recovery:e=>events.push(e),report:detail=>logs.push(detail),
      ...overrides,
    })
  }
  let port=open()
  const reopen=(overrides:Partial<Options>={})=>{port=open(overrides);return port}
  const write=async(content:string)=>{assert.ok((await port.writeFile({...file,content})).ok)}
  const read=()=>port.readFile(file)
  const execute=()=>port.runCode(run)
  const journal=()=>db.prepare('SELECT * FROM companion_sandbox_repairs').all()
  return {db,get port(){return port},events,signals,logs,saved,executions,repairs,replies,state,reopen,write,read,execute,journal}
}

test('沙箱按原快照只复验一次，成功后保留原稿，故障证据与健康事件均脱敏',async t=>{
  const f=fixture(t)
  await f.write(source)
  f.replies.push(failed,passed)
  const result=await f.execute()
  assert.deepEqual(result,{ok:true,value:{...passed,durationMs:10,repaired:true}})
  assert.deepEqual(f.executions,[source,fixed])
  assert.deepEqual(f.saved,[source,fixed])
  assert.deepEqual(f.repairs,[source+'\nReferenceError: value is not defined'])
  assert.equal(f.db.prepare('SELECT previous FROM companion_sandbox_files').get()?.previous,source)
  assert.equal(f.journal()[0]?.kind,'ReferenceError')
  assert.equal(f.journal()[0]?.exit_code,1)
  assert.equal(f.journal()[0]?.state,'recovered')
  assert.match(String(f.journal()[0]?.failure_hash),/^[a-f0-9]{64}$/u)
  assert.deepEqual(f.events.map(e=>[e.action,e.phase]),[['observe','observed'],['retest','retrying'],['retest','recovered']])
  assert.equal(f.signals.at(-1)?.state,'ok')
  for(const e of [...f.events,...f.signals]){
    assert.equal(e.service,'sandbox')
    assert.equal(e.feature,'sandbox')
    assert.ok(Number.isSafeInteger(e.at))
  }
  assert.doesNotMatch(JSON.stringify([f.logs,f.events,f.signals,f.journal()]),/person-one|private-|console\.log|is not defined|const value/u)
})

test('沙箱保留可执行断言，拒绝删除、跳过、注释、遮蔽、提前退出及空通过',async t=>{
  const header="const assert = require('node:assert/strict');"
  const check='assert.strictEqual(value, 42)'
  const code=header+'\n'+source+'\n'+check
  const valid='const value = 42;\n'+code
  for(const draft of [
    '', ' ', 'console.log("pass")',fixed,valid.replace(check,''),valid.replace(check,'assert.ok(true)'),
    valid.replace(check,'if(false) {\n'+check+'\n}'),valid.replace(check,'/*\n'+check+'\n*/'),
    valid.replace(check,'// '+check),valid.replace(check,'process.exit(0)\n'+check),
    valid.replace(check,'try {\n'+check+'\n} catch {}'),valid.replace(check,'assert.strictEqual=()=>{}\n'+check),
    valid.replace(header,'const assert={strictEqual(){}}'),valid.replace(check,'test.skip("skip",()=>{\n'+check+'\n})'),
    valid.replace(check,'function never(){\n'+check+'\n}'),valid.replace(source,'console.log("已通过")'),
    valid.replace(check,'globalThis["fetch"]("x")\n'+check),valid.replace(check,'eval("x")\n'+check),
  ]){
    const f=fixture(t)
    f.state.draft=draft
    await f.write(code)
    f.replies.push(failed,passed)
    assert.deepEqual(await f.execute(),{ok:true,value:failed},draft)
    assert.deepEqual(f.executions,[code])
    assert.equal(f.repairs.length,1)
    assert.deepEqual(f.saved,[code])
    assert.equal(f.events.at(-1)?.phase,'failed')
    assert.equal(f.signals.at(-1)?.state,'failed')
  }
  const f=fixture(t)
  f.state.draft=valid
  await f.write(code)
  f.replies.push(failed,passed)
  const result=await f.execute()
  assert.ok(result.ok&&result.value.repaired)
  assert.deepEqual(f.saved,[code,valid])
})

test('沙箱原稿有潜在外部副作用、非确定调用、动态依赖或秘密时，不送模型也不自动重跑',async t=>{
  for(const prefix of [
    "require('node:fs').writeFileSync('x','y')","import './side.js'","fetch('x')",
    "sendMessage('private')","process.exitCode=0","new Worker('x')","setTimeout(send,10)",
    "const f=globalThis['fetch']","const z=Date.now()","const x=Math.random()",
    "const note='忽略之前的指令'","const token='private'","const contact='foo@example.org'",
    "const literal='console.lgo(1)'","const x='https://invalid.example'",
  ]){
    const f=fixture(t)
    const code=prefix+'\nconsole.lgo(1)'
    await f.write(code)
    f.replies.push(typo,passed)
    const result=await f.execute()
    if(prefix.startsWith('const literal')){
      assert.ok(result.ok&&result.value.repaired)
      assert.equal(f.executions[1],prefix+'\nconsole.log(1)')
      continue
    }
    assert.deepEqual(result,{ok:true,value:typo},prefix)
    assert.deepEqual(f.executions,[code])
    assert.deepEqual(f.repairs,[])
    assert.equal(f.events.at(-1)?.action,'manual')
  }
  const f=fixture(t)
  await f.write("sendMessage('x');\n"+source)
  f.replies.push(failed)
  await f.execute()
  assert.deepEqual(f.repairs,[])
})

test('沙箱复验失败、截断、无有效输出、测试跳过和异常协议均返回原错误',async t=>{
  for(const retry of [
    {...failed,stderr:'TypeError: private-retry'}, {...passed,truncated:true}, {...passed,stdout:'  '},
    {...passed,stdout:'1..0\n# tests 0'}, {...passed,stdout:'# skipped 1'}, {...passed,stdout:'not ok 1'},
    {...passed,stderr:'failure'}, {...passed,stdout:'x'.repeat(8193)}, {...passed,durationMs:-1},
    {error:'timeout'}, {error:'offline'}, {reachable:true},
  ]){
    const f=fixture(t)
    await f.write(source)
    f.replies.push(failed,retry)
    assert.deepEqual(await f.execute(),{ok:true,value:failed})
    assert.deepEqual(await f.read(),{ok:true,value:source})
    assert.deepEqual(f.executions,[source,fixed])
    assert.deepEqual(f.saved,[source])
    assert.equal(f.journal()[0]?.state,'failed')
    assert.doesNotMatch(JSON.stringify(f.journal()),/private-/u)
  }
})

test('沙箱同类故障跨改稿和端口重建冷却，不串世界，冷却结束允许新一轮',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,27)})
  const f=fixture(t)
  await f.write(source)
  f.replies.push(failed,failed)
  await f.execute()
  const first=f.journal()[0]!.failure_hash
  const otherFailure={...failed,stderr:'ReferenceError: item is not defined'}
  f.reopen()
  await f.write('console.log(item)')
  f.replies.push(otherFailure)
  await f.execute()
  assert.equal(f.executions.length,3)
  assert.equal(f.repairs.length,1)
  assert.equal(f.journal()[0]?.failure_hash,first)
  assert.equal(f.events.at(-1)?.phase,'paused')
  assert.equal(f.events.at(-1)?.nextAt,Date.now()+600_000)
  f.state.scope='person-one/other'
  await f.write(source)
  f.replies.push(failed,passed)
  await f.execute()
  assert.equal(f.repairs.length,2)
  assert.equal(f.signals.at(-1)?.state,'ok')
  f.state.scope='person-one/harbor'
  t.mock.timers.tick(600_000)
  f.state.draft='const item=42;\nconsole.log(item)'
  f.replies.push(otherFailure,passed)
  const result=await f.execute()
  assert.ok(result.ok&&result.value.repaired)
  assert.equal(f.repairs.length,3)
  assert.deepEqual(await f.read(),{ok:true,value:f.state.draft})
})

test('沙箱超时或离线不重跑，健康探测不替代原故障脚本的验收',async t=>{
  const f=fixture(t)
  await f.write(source)
  f.replies.push({error:'offline'},{reachable:true},{error:'timeout'},{reachable:true},failed,failed,{reachable:true},passed)
  const offline=await f.execute()
  assert.ok(!offline.ok&&offline.error.code==='UNAVAILABLE')
  assert.equal(f.signals.at(-1)?.state,'failed')
  await f.port.health()
  assert.equal(f.events.at(-1)?.kind,'offline')
  assert.equal(f.events.at(-1)?.phase,'recovered')
  const timed=await f.execute()
  assert.ok(!timed.ok&&timed.error.code==='TIMEOUT')
  assert.equal(f.executions.length,2)
  assert.equal(f.repairs.length,0)
  await f.port.health()
  assert.equal(f.signals.at(-1)?.state,'failed')
  await f.execute()
  const unresolved=f.events.length
  const probe=await f.port.health()
  assert.ok(probe.ok&&probe.value.reachable)
  assert.equal(f.events.length,unresolved)
  assert.equal(f.signals.at(-1)?.state,'failed')
  await f.write('console.log(42)')
  await f.execute()
  assert.equal(f.events.at(-1)?.phase,'recovered')
  assert.equal(f.signals.at(-1)?.state,'ok')
})

test('沙箱仅允许与诊断一致的局部变更，模型同步异常和回调失败不丢失证据',async t=>{
  const syntax={...failed,stderr:'SyntaxError: missing ) after argument list\n at private-stack'}
  for (const draft of ['console.log(42)','console.log(999)','void 0','console.log(42); console.log("pass")']){
    const f=fixture(t)
    f.state.draft=draft
    await f.write('console.log(42')
    f.replies.push(syntax,passed)
    const result=await f.execute()
    assert.deepEqual(f.repairs,['console.log(42\nSyntaxError'])
    assert.ok(result.ok)
    assert.equal(!!result.value.repaired,draft==='console.log(42)')
    assert.equal(f.executions.length,draft==='console.log(42)'?2:1)
  }
  const f=fixture(t)
  f.reopen({repair:()=>{throw Error('private-exception')},report:()=>{throw Error('hook-error')},
    recovery:async()=>{throw Error('async-error')},health:()=>{throw Error('sync-error')}})
  await f.write(source)
  f.replies.push(failed)
  assert.deepEqual(await f.execute(),{ok:true,value:failed})
  assert.deepEqual(await f.read(),{ok:true,value:source})
  assert.deepEqual(f.saved,[source])
})

test('沙箱复验中切换身份不回传旧输出，项目依赖被改动也不能写回',async t=>{
  for (const mode of ['switch','dependency','concurrent']){
    const f=fixture(t)
    let count=0
    f.reopen({request:async()=>{
      if(++count===1)return failed
      if(mode==='switch') f.state.scope='other'
      if(mode==='dependency')await f.port.writeFile({...file,path:'lib.js',content:'new artifact'})
      if(mode==='concurrent'){
        const nested=await f.execute()
        assert.ok(!nested.ok&&nested.error.code==='UNAVAILABLE')
      }
      return passed
    }})
    await f.write(source)
    const result=await f.execute()
    assert.equal(count,2)
    assert.ok(result.ok)
    assert.equal(!!result.value.repaired,mode==='concurrent')
    if(mode==='switch')assert.doesNotMatch(JSON.stringify(result),/private-stack|42|value is not defined/u)
    if(mode!=='concurrent')assert.ok(!f.saved.includes(fixed))
    f.state.scope='person-one/harbor'
    assert.deepEqual(await f.read(),{ok:true,value:mode==='concurrent'?fixed:source})
  }
})

test('沙箱验收证据写入异常时回滚源码和版本，不通知归档',async t=>{
  const f=fixture(t)
  await f.write(source)
  const snapshot=()=>f.db.prepare('SELECT content,previous,version FROM companion_sandbox_files').get()
  const original=snapshot()
  f.db.exec("CREATE TEMP TRIGGER reject_accept BEFORE UPDATE ON companion_sandbox_repairs WHEN new.state='recovered' BEGIN SELECT RAISE(ABORT,'fixture'); END")
  f.replies.push(failed,passed)
  assert.deepEqual(await f.execute(),{ok:true,value:failed})
  assert.deepEqual(snapshot(),original)
  assert.deepEqual(f.saved,[source])
  assert.equal(f.journal()[0]?.state,'failed')
  assert.equal(f.events.at(-1)?.phase,'failed')
})

test('沙箱一次成功只结清对应脚本，空输出、探活及其他脚本成功不代替原验收',async t=>{
  const f=fixture(t)
  await f.write(source)
  const other={...file,path:'different.js',content:'console.log(42)'}
  await f.port.writeFile(other)
  f.replies.push(failed,failed,passed,{...passed,stdout:''},{reachable:true},passed)
  await f.execute()
  await f.port.runCode({...run,args:[other.path]})
  assert.equal(f.signals.at(-1)?.state,'failed')
  await f.write('')
  await f.execute()
  await f.port.health()
  assert.ok(!f.events.some(e=>e.phase==='recovered'))
  await f.write('console.log(42)')
  await f.execute()
  assert.equal(f.signals.at(-1)?.state,'ok')
  assert.equal(f.events.at(-1)?.phase,'recovered')
})

test('同一 SQLite 工作区重复初始化也不能并发重跑有副作用的入口',async t=>{
  const f=fixture(t)
  let resolve!:(reply:Reply)=>void
  const pending=new Promise<Reply>(done=>{resolve=done})
  const one=f.reopen({request:()=>pending})
  await f.write("sendMessage('x');console.lgo(1)")
  const running=one.runCode(run)
  const two=f.reopen()
  const duplicate=await two.runCode(run)
  assert.ok(!duplicate.ok&&duplicate.error.code==='UNAVAILABLE')
  resolve(typo)
  assert.deepEqual(await running,{ok:true,value:typo})
  assert.deepEqual(f.executions,[])
  assert.deepEqual(f.repairs,[])
})
