import test from 'node:test'
import assert from 'node:assert/strict'
import {Context} from '@deepseek-ai/cordis'
import {AgentRegistry} from '@deepseek-ai/dsh-agent'
import {ToolRuntime} from '@deepseek-ai/dsh-tools'
import {SystemPrompt} from '@deepseek-ai/dsh-system-prompt'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {composeCompanion} from '../../src/index.ts'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'
import {createModelRouteStore,CUSTOM_PROVIDER} from '../../src/host/dsh/model-routing.ts'
import {chooseSpeech,readChoice} from '../../src/host/dsh/voice-choice.ts'
import {arrangeTitle} from '../../src/host/dsh/live-singing.ts'
import {voicePacket} from '../../src/host/dsh/chat-voice.ts'
import {emptyMediaProfile} from '../../src/contracts/media.ts'
import {joinTextSegments} from '../../src/core/platform/segment-text.ts'

test('语音偏好、口头要求、敏感消息和问候选择',()=>{
  assert.deepEqual(readChoice(' [[voice]] 早上好'),{choice:'voice',text:'早上好'})
  assert.equal(chooseSpeech('好的','别发语音','voice'),false)
  assert.equal(chooseSpeech('好的','给我发条语音','text'),true)
  assert.equal(chooseSpeech('账号 1234567','发语音','voice'),false)
  assert.equal(chooseSpeech('早安呀','',undefined,false,true),true)
  assert.equal(chooseSpeech('早安呀','','text',false,true),false)
  assert.equal(chooseSpeech('https://example.org','想听你的声音','voice'),false)
})

test('按歌名试编必须校验曲名、音高、字数，拒绝无把握和无效返回',async()=>{
  const title='风筝'
  const data={title,bpm:80,lyrics:'蓝天之上纸鸢轻舞',notes:[60,62,64,65,67,65,64,62].map(n=>[n,1])}
  const run=(value:unknown)=>arrangeTitle(title,async(_,request)=>{
    assert.deepEqual(JSON.parse(request),{title})
    return JSON.stringify(value)
  })
  assert.equal((await run(data))?.notes[2]?.midi,64)
  for(const bad of [null,{...data,title:'错歌'},{...data,notes:[[50,1]]},{...data,lyrics:'文字过短'}])
    assert.equal(await run(bad),undefined)
})

test('主人主动问候经队列由模型选语音，落盘只留正常文本和回执',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'greeting-'))
  const now=Date.parse('2026-12-06T10:00:00+08:00')
  const outputs:string[]=[]
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}))
  const ctx=new Context()
  new SystemPrompt(ctx,{})
  new ToolRuntime(ctx,{mode:'native'})
  new AgentRegistry(ctx)
  const routes=createModelRouteStore(dataDir)
  routes.write({proactive:{provider:CUSTOM_PROVIDER,model:'greeting',baseUrl:'http://127.0.0.1:18080'}})
  const calls:string[]=[]
  t.mock.method(globalThis,'fetch',async(url:unknown,q?:RequestInit)=>{
    const body=String(q?.body)
    if(String(url).endsWith('/audio/speech')){
      calls.push(JSON.parse(body).input)
      const wav=Buffer.alloc(444)
      wav.write('RIFF');wav.writeUInt32LE(436,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16)
      wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28)
      wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(400,40)
      return new Response(new Uint8Array(wav))
    }
    if(!String(url).startsWith('http://127.0.0.1:18080/'))throw Error('禁止外部请求')
    calls.push(body.includes('[[voice]]')?'choose':'no-choice')
    const content='[[voice]]'+JSON.stringify({action:'send',text:'窗边落了一只小鸟呀'})
    return Response.json({choices:[{message:{content},finish_reason:'stop'}]})
  })
  const run=await composeCompanion(ctx,{
    dataDir,ownerUin:'111222',now:()=>now,nowIso:new Date(now).toISOString(),utcOffsetMinutes:480,
    enableLifeEngine:false,enableOutbound:true,enableProactive:true,syncBilibiliHistory:false,voiceAccount:()=> '221133',
    sendOutbound:async i=>{
      outputs.push((voicePacket in i?'voice/':'text/')+joinTextSegments(i.segments))
      return {action:'send_msg',kind:'ok',httpStatus:200,status:'ok',retcode:0,elapsedMs:0,echo:null,dataPresent:true}
    },
  })
  try{
    const db=new DatabaseSync(run.dbPath)
    db.exec("UPDATE companion_media_extensions_v1 SET voice='on'")
    db.prepare("INSERT INTO companion_owner_continuity(identity,channel,role,text,at_ms) VALUES (?,'qq','主人','我喜欢早上的阳光和窗户',?)")
      .run(JSON.stringify(run.identityIds()),now-3600000)
    db.close()
    const blank=emptyMediaProfile()
    const studio=createMediaStudio(dataDir,()=> 'fixture')
    const profile=studio.handle('voice',{action:'media-save',...blank,
      local:{...blank.local,enabled:true,baseUrl:'http://127.0.0.1:9988/v1',model:'test',voice:'fish'},chat:{qq:'speak'}})
    assert.ok('status' in profile)
    const result=run.proactiveTick({nowMs:now,candidates:[{
      intentKey:'share:owner:one',dedupeKey:'share:key',contactId:'p-owner',conversationId:'snowluma:private:111222',
      platform:'qq-snowluma',materialIds:['fixture'],materialText:'今天阳光不错，窗户边来了只小鸟',importance:1,relevance:1,createdAtMs:now,
    }]})
    assert.equal(result.deliveries.length,1,result.skippedReason)
    for(let i=0;i<80&&!outputs.length;i++)await delay(10)
    assert.deepEqual(calls,['choose','窗边落了一只小鸟呀'])
    assert.deepEqual(outputs,['voice/窗边落了一只小鸟呀'])
    const outbox=readFileSync(join(dataDir,'outbox.jsonl'),'utf8')
    assert.doesNotMatch(outbox,/RIFF|base64|\[\[voice\]\]/)
  }finally{run.dispose()}
})
