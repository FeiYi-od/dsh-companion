import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {emptyMediaProfile} from '../../src/contracts/media.ts'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'

function wave(){
  const raw=Buffer.alloc(44+48000*3)
  raw.write('RIFF');raw.writeUInt32LE(raw.length-8,4);raw.write('WAVEfmt ',8)
  raw.writeUInt32LE(16,16);raw.writeUInt16LE(1,20);raw.writeUInt16LE(1,22)
  raw.writeUInt32LE(24000,24);raw.writeUInt32LE(48000,28)
  raw.writeUInt16LE(2,32);raw.writeUInt16LE(16,34);raw.write('data',36);raw.writeUInt32LE(raw.length-44,40)
  for(let i=44;i<raw.length;i+=2)raw.writeInt16LE(Math.sin(i*.05)*800,i)
  return raw
}

async function setup(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'voice-inference-'))
  const key=randomUUID(),wav=wave(),audio=wav.toString('base64'),uri='data:audio/wav;base64,'+audio
  const state={action:'normal',scope:'roleA',rebound:false,capabilities:{} as Record<string,unknown>}
  const posts:Array<Record<string,unknown>>=[]
  const deviceRequests:Array<{path:string;method?:string;body?:unknown}>=[]
  const local=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer '+key){res.writeHead(401);res.end();return}
    if(req.url==='/v1/audio/setup'||req.url==='/v1/audio/install'||req.url==='/v1/audio/cancel'){
      const buffers:Buffer[]=[]
      for await(const data of req)buffers.push(data)
      const body=buffers.length?JSON.parse(Buffer.concat(buffers).toString()):undefined
      deviceRequests.push({path:req.url,method:req.method,body})
      if(req.method==='POST'&&body?.id!=='cpu-zh'){res.writeHead(400);res.end();return}
      res.end(JSON.stringify({cpu:'test',gpu:key,disk:900000000,cores:4,ram:100,free:44,vram:0,vfree:0,
        ready:false,canInstall:true,job:{id:'cpu-zh',state:'failed',bytes:0,total:100,reason:'error '+key}}));return
    }
    if(req.url==='/v1/audio/capabilities'){
      if(state.action==='redirect'){res.writeHead(307,{Location:'/drop'});res.end();return}
      res.end(JSON.stringify({asr:true,clone:true,convert:true,voices:['夏天','../temp',key,'夏天'],...state.capabilities}));return
    }
    if(req.url==='/drop'){state.rebound=true;res.end();return}
    const chunks:Buffer[]=[]
    for await(const part of req)chunks.push(part)
    posts.push(JSON.parse(Buffer.concat(chunks).toString()))
    if(req.url==='/v1/audio/convert'&&state.action==='invalid'){res.end('secret '+key);return}
    res.end(wav)
  })
  await new Promise<void>(r=>local.listen(0,'127.0.0.1',r))
  const address=local.address()
  assert.ok(address&&typeof address==='object')
  const studio=createMediaStudio(root,()=>state.scope)
  t.after(()=>{studio.stop('voice');local.closeAllConnections();local.close();rmSync(root,{recursive:true,force:true})})
  const initial=emptyMediaProfile()
  const route={...initial.local,baseUrl:'http://127.0.0.1:'+address.port,enabled:true,key}
  const standalone=studio.handle('voice',{action:'media-save',...initial,local:route})
  assert.ok('status'in standalone&&standalone.status==='profile')
  const model=studio.handle('voice',{action:'media-save',...standalone.profile,local:{...route,asr:'whisper',model:'qwen3-tts',voice:'personal'},chat:{qq:'reply',wechat:'off'}})
  assert.ok('status'in model&&model.status==='profile')
  const {version}=model.profile
  const lab=(op:string,data:object={})=>studio.lab({op,version,...data})
  return {state,studio,version,lab,deviceRequests,key,posts,audio,uri}
}

test('鱼鱼酱仅保留编号 187，旧工坊上报的第二个音色 188 不再暴露',async t=>{
  const {state,lab}=await setup(t)
  const base={status:'capabilities',clone:true,asr:true,convert:true,voices:['夏天'],vits:true}
  // speakers 是数量。基础包为 0–186，新旧工坊的个人音色都只开放到 187。
  for(const speakers of [187,188]){
    state.capabilities={vits:true,speakers}
    assert.deepEqual(await lab('inspect'),{...base,speakers},'普通 VITS 不能仅凭数量推断个人声线')
  }
  for(const remote of [{speakers:188,fishy:1},{speakers:189,fishy:2}]){
    state.capabilities={vits:true,...remote}
    const expected={...base,speakers:188,fishy:1}
    assert.deepEqual(await lab('inspect'),expected)
    const device=await lab('device')
    assert.ok('status'in device&&device.status==='device')
    assert.deepEqual(device.caps,expected)
  }
  for(const fishy of [2,true,'1']){
    state.capabilities={vits:true,speakers:188,fishy}
    assert.deepEqual(await lab('inspect'),{...base,speakers:188},'标记与数量不匹配时不声明鱼鱼酱')
  }
})

test('仅本次 install 显式传 fishy:true 才向工坊申请安装个人声线',async t=>{
  const {lab,deviceRequests}=await setup(t)
  const cpu={id:'cpu-zh'}
  for(const data of [{},{fishy:false},{fishy:'true'},{fishy:1},{consent:true},{fishy:true},{}]){
    const report=await lab('install',data)
    assert.ok('status'in report&&report.status==='device')
    const body=data.fishy===true?{...cpu,fishy:true}:cpu
    assert.deepEqual(deviceRequests.splice(0),[{path:'/v1/audio/install',method:'POST',body}])
  }
  await lab('device',{fishy:true})
  await lab('cancel',{fishy:true})
  assert.deepEqual(deviceRequests,[
    {path:'/v1/audio/setup',method:'GET',body:undefined},
    {path:'/v1/audio/cancel',method:'POST',body:cpu},
  ])
})

test('本地服务回环，授权音色、私聊合成、RVC 换声、失效和异常响应',async t=>{
  const {state,studio,version,lab,key,posts,audio,uri}=await setup(t)
  for(const op of ['device','install','cancel']){
    const report=await lab(op)
    assert.ok('status'in report&&report.status==='device'&&report.canInstall)
    assert.equal(report.cpu,'test')
    assert.equal(report.job?.state,'failed')
    assert.ok(!JSON.stringify(report).includes(key))
  }
  const inspect=await lab('inspect')
  assert.deepEqual(inspect,{status:'capabilities',clone:true,asr:true,convert:true,voices:['夏天']})
  const view=await lab('view')
  assert.ok('status'in view&&view.status==='library')
  const sample=await lab('save-sample',{library:view.version,audio,transcript:'早上好',consent:true})
  assert.ok('status'in sample&&sample.status==='library'&&!sample.sample?.enabled)
  const switched=await lab('sample-switch',{library:sample.version,enabled:true})
  assert.ok('status'in switched&&switched.status==='library'&&switched.sample?.enabled)
  const library=switched.version
  async function job(q:object){
    const token=randomUUID().replaceAll('-','')
    let reply=studio.handle('voice',{action:'media-start',version,token,external:true,library,...q})
    for(let i=0;i<200&&'status'in reply&&reply.status==='running';i++){
      await delay(10);reply=studio.handle('voice',{action:'media-poll',token})
    }
    return reply
  }
  const spoken=await job({kind:'speak',text:'你好'})
  assert.ok('status'in spoken&&spoken.status==='done'&&spoken.route==='local')
  assert.equal(posts[0]?.reference_audio===uri,true)
  assert.equal(posts[0]?.reference_text,'早上好')
  const chat=studio.chat('qq')
  assert.ok(chat)
  await chat.invoke({kind:'speak',text:'回应'},new AbortController().signal)
  assert.equal(posts[1]?.reference_audio===uri,true)
  const song={kind:'convert',voice:'夏天',audio,pitch:-5,consent:true}
  for(const bad of [{consent:false},{voice:'其他'},{pitch:14},{library:sample.version},{audio:'AAAA'}])
    assert.ok('reason'in await job({...song,...bad}))
  assert.equal(posts.length,2)
  const output=await job(song)
  assert.ok('status'in output&&output.status==='done'&&output.value===uri)
  assert.equal(posts[2]?.pitch,-5)
  assert.equal(posts[2]?.audio===uri,true)
  assert.equal(posts[2]?.reference_audio,undefined)
  state.action='invalid'
  const invalid=await job(song)
  assert.ok('reason'in invalid&&!invalid.reason.includes(key))
  state.action='redirect'
  assert.ok('reason'in await lab('inspect'))
  assert.equal(state.rebound,false)
  state.scope='roleB'
  assert.equal(chat.current(),false)
  await job({kind:'speak',text:'新角色'})
  assert.equal(posts.at(-1)?.reference_audio,undefined)
  assert.ok('reason'in await job(song))
})
