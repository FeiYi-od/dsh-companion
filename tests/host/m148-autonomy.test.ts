import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {rotatingPlatforms} from '../../src/core/life/rotating-schedule.ts'
import {EXTENDED_LEISURE_DEFAULTS,parseLifeScheduleSettings} from '../../src/core/life/generation-settings.ts'
import {createIsolatedWorkspace} from '../../src/host/dsh/workspace/isolated.ts'
import {naturalShare} from '../../src/host/dsh/proactive-share-composer.ts'
import {createScheduledBrowseRuns} from '../../src/host/dsh/scheduled-browse-runs.ts'
import {publicPost,readPublicLeisure} from '../../src/host/dsh/public-leisure.ts'

test('按自然日轮换，跨周重建一致，权重 0 不参与',()=>{
  const days=['2026-12-20','2026-12-21','2026-12-22']
  const rotated=days.map(day=>rotatingPlatforms(day,3,EXTENDED_LEISURE_DEFAULTS))
  assert.equal(new Set(rotated.flat()).size,5)
  assert.deepEqual(rotatingPlatforms(days[1]!,3,EXTENDED_LEISURE_DEFAULTS),rotated[1])
  assert.equal(rotated.every(keys=>keys.length===2&&keys[0]!==keys[1]),true)
  assert.ok(days.every(day=>!rotatingPlatforms(day,3,{...EXTENDED_LEISURE_DEFAULTS,zhihu:0}).includes('zhihu')))
  assert.equal(rotatingPlatforms(days[0]!,2,EXTENDED_LEISURE_DEFAULTS).length,1)
  const settings={rhythm:'balanced',sensoryDetails:true,enableStudy:false,enableWorldEvents:true,rotateBrowsePlatforms:false,allowPublicBrowsing:true}
  assert.deepEqual(parseLifeScheduleSettings(settings),settings)
})

test('栏目地址限定，未加载内容和挑战页面不入历史，释放会话',async()=>{
  assert.equal(publicPost('zhihu','https://daily.zhihu.com/story/123?src=hello'),'https://daily.zhihu.com/story/123')
  assert.equal(publicPost('zhihu','https://daily.zhihu.com.example.org/story/123'),undefined)
  assert.equal(publicPost('tieba','https://tieba.baidu.com/p/123456'),'https://tieba.baidu.com/p/123456')
  const link={url:'https://daily.zhihu.com/story/1001',text:'如何记录海水温度',ref:'link-1'}
  let closed=0
  for(const text of ['安全验证'+link.text.repeat(30),'下载应用'.repeat(60),link.text+'海水'.repeat(60)]){
    let opens=0
    const mock={closeSession:async()=>{closed++},execute:async()=>({ok:true,page:++opens===1?
      {url:'https://daily.zhihu.com/',text:'栏目',links:[link]}:{url:link.url,text,links:[]}})}
    const result=await readPublicLeisure(mock as never,'zhihu',new AbortController().signal,[],new Set())
    assert.equal(result.length,text.startsWith(link.text)?1:0)
  }
  assert.equal(closed,3)
})

test('日程读取故障重试一次，重启后不重复认领，空结果不充当成功',async()=>{
  const db=new DatabaseSync(':memory:')
  const run=()=>createScheduledBrowseRuns(db,'zhihu',async()=>{throw Error('synthetic')})
  const task=run()
  let recovered=0
  const input={blockId:'one',dateKey:'2026-12-15',nowMs:Date.now(),identity:'test',topics:[],exhausted:async()=>{recovered++}}
  assert.equal(await task.run(input),0)
  assert.equal(await task.run(input),undefined)
  task.dispose()
  const next=run()
  assert.equal(await next.run({...input,nowMs:input.nowMs+120001}),0)
  assert.equal(recovered,1)
  assert.equal(await next.run({...input,nowMs:input.nowMs+300000}),undefined)
  assert.equal(next.forDateRange('test',input.dateKey,input.dateKey)[0]?.items.length,0)
  db.close()
})

test('内部分享素材、截断稿、播报体及过长原文不能进入发件箱',()=>{
  const material='刚看完你之前发我的《海边》。潮水退去以后滩涂留下了数不清的洞穴和纹路。细节：潮声'
  for(const draft of [undefined,'',material,'刚看完你之前发我的《海边》','细节：潮声','未逐秒观看','原来潮水退去以后滩涂留下了数不清的洞穴和纹路啊','好'.repeat(73)]){
    assert.equal(naturalShare(draft,material),undefined)
  }
  assert.equal(naturalShare('那些小洞里会不会都藏着螃蟹呀？',material),'那些小洞里会不会都藏着螃蟹呀？')
})

test('沙箱修复只在干净副本验证成功后提交，超时不重试，角色相互隔离',async()=>{
  const db=new DatabaseSync(':memory:')
  let scope='a',calls=0
  const port=createIsolatedWorkspace(db,{scope:()=>scope,request:async input=>{
    assert('files'in input)
    calls++
    const wrong=input.files[0]?.text.includes('lgo')
    if(input.files[0]?.text==='timeout')return {error:'timeout'}
    return {exitCode:wrong?1:0,stderr:wrong?'TypeError: console.lgo is not a function':'',stdout:'',truncated:false,durationMs:5}
  }})
  const path={projectSlug:'test',path:'a.js'}
  const run=()=>port.runCode({...path,command:'node',args:[path.path]})
  assert(!(await port.writeFile({...path,path:'../a',content:''})).ok)
  assert(!(await port.runCode({...path,command:'bash',args:[]})).ok)
  await port.writeFile({...path,content:'console.lgo(123)'})
  const reply=await run()
  assert(reply.ok&&reply.value.repaired)
  assert.equal(calls,2)
  assert.deepEqual(await port.readFile(path),{ok:true,value:'console.log(123)'})
  scope='b'
  assert(!(await port.readFile(path)).ok)
  await port.writeFile({...path,content:'timeout'})
  assert(!(await run()).ok)
  assert.equal(calls,3)
  db.close()
})

test('沙箱复验失败或修复期间出现新版本时，保留最新用户文件',async()=>{
  for(const changed of [false,true]){
    const db=new DatabaseSync(':memory:')
    const path={projectSlug:'demo',path:'a.js'}
    let count=0
    const port=createIsolatedWorkspace(db,{scope:()=> 'demo',repair:async()=>{
      if(changed)await port.writeFile({...path,content:'user-edit'})
      return 'console.log(42)'
    },request:async()=>{count++;return {exitCode:1,stderr:'ReferenceError: value is not defined',stdout:'',truncated:false,durationMs:1}}})
    await port.writeFile({...path,content:'console.log(value)'})
    const result=await port.runCode({...path,command:'node',args:['a.js']})
    assert(result.ok&&!result.value.repaired)
    assert.equal(count,changed?1:2)
    assert.deepEqual(await port.readFile(path),{ok:true,value:changed?'user-edit':'console.log(value)'})
    db.close()
  }
})
