import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {Context} from '@deepseek-ai/cordis'
import {AgentRegistry,emitAgentEvent,type Agent} from '@deepseek-ai/dsh-agent'
import {createScope} from '@deepseek-ai/dsh-scope'
import {SessionId} from '@deepseek-ai/dsh-session'
import {SystemPrompt} from '@deepseek-ai/dsh-system-prompt'
import {ToolRuntime} from '@deepseek-ai/dsh-tools'
import type {OutboundIntent} from '../../src/contracts/events.ts'
import {joinTextSegments} from '../../src/core/platform/segment-text.ts'
import {createPlatformSessionMap} from '../../src/core/turn/platform-session-map.ts'
import {voicePacket,type VoicePacket} from '../../src/host/dsh/chat-voice.ts'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'
import {composeCompanion} from '../../src/index.ts'

// 一秒 24 kHz 单声道 PCM 测试音，经曲库正常校验和保存。
function testTone(){
  const wav=Buffer.alloc(48044)
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16)
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28)
  wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40)
  for(let i=0;i<24000;i++)wav.writeInt16LE(Math.round(4096*Math.sin(i*2*Math.PI*440/24000)),44+i*2)
  return wav
}

test('QQ 私聊点歌经过真实宿主回合、现场人声与乐谱及通道开关，未决回执不重复投递',async t=>{
  const root=mkdtempSync(join(tmpdir(),'song-host-'))
  const fetch=t.mock.method(globalThis,'fetch',async(url:unknown,options?:RequestInit)=>{
    assert.equal(String(url),'http://127.0.0.1:8000/v1/audio/speech')
    assert.equal(JSON.parse(String(options?.body)).input,'一闪一闪亮晶晶满天都是小星星')
    return new Response(new Uint8Array(testTone()),{headers:{'Content-Type':'audio/wav'}})
  })
  const ctx=new Context()
  new SystemPrompt(ctx,{})
  new ToolRuntime(ctx,{mode:'native'})
  new AgentRegistry(ctx)
  const clock=Date.parse('2026-12-06T20:00:00+08:00')
  const token=Symbol(),owner='110088',accountId='220099'
  const outputs:(OutboundIntent&{[voicePacket]?:VoicePacket})[]=[]
  let receipt:'ok'|'uncertain'|'failed'='ok'
  const runtime=await composeCompanion(ctx,{
    dataDir:root,now:()=>clock,nowIso:new Date(clock).toISOString(),utcOffsetMinutes:480,
    ownerUin:owner,trustedIngressToken:token,enableOutbound:false,enableProactive:false,syncBilibiliHistory:false,
    browseNews:async()=>[],browseStudy:async()=>[],browseBilibili:async()=>[],browseDouyin:async()=>[],
    browseZhihu:async()=>[],browseTieba:async()=>[],browseXiaoheihe:async()=>[],platformReplySleep:async()=>{},
    sendOutbound:async intent=>{
      outputs.push(intent)
      const kind=voicePacket in intent?receipt:'ok'
      return {action:'send_msg',kind,httpStatus:kind==='uncertain'?0:200,status:kind==='ok'?'ok':null,
        retcode:kind==='ok'?0:null,elapsedMs:1,echo:null,dataPresent:kind==='ok',
        ...(kind==='uncertain'?{uncertainReason:'timeout' as const}:{}),
        ...(kind==='failed'?{failure:{code:'business-error' as const,message:'fixture'}}:{})}
    },
  })
  const db=new DatabaseSync(runtime.dbPath)
  const detach:(()=>void)[]=[]
  t.after(()=>{
    for(const leave of detach)leave()
    db.close()
    runtime.dispose()
    rmSync(root,{recursive:true,force:true})
  })
  const sessions=createPlatformSessionMap(db)
  async function peer(senderId:string){
    const conversation='napcat:private:'+senderId
    const mapped=sessions.ensure({conversation,platform:'qq-napcat',endpointId:'napcat',kind:'private'})
    assert.ok(mapped.ok)
    const sid=SessionId(mapped.value.dshSessionId)
    const inputs:Record<string,unknown>[]=[]
    const agent={id:sid,session:{id:sid},options:{},status:'idle',
      followup:(m:Record<string,unknown>)=>inputs.push(m)} as unknown as Agent
    Object.assign(agent,{ctx:createScope(ctx,agent).ctx})
    detach.push(ctx.agents.enter(agent,undefined))
    await ctx.agents.announce(agent,'startup')
    return {senderId,conversation,agent,inputs}
  }
  const master=await peer(owner),visitor=await peer('330077')
  const voice=db.prepare('UPDATE companion_media_extensions_v1 SET voice=? WHERE id=1')
  voice.run('on')
  const studio=createMediaStudio(root,()=>JSON.stringify(runtime.identityIds()))
  const profile=studio.handle('voice',{action:'media-view'})
  assert.ok('status'in profile&&profile.status==='profile')
  const {local,api}=profile.profile
  const v=studio.handle('voice',{action:'media-save',version:profile.profile.version,api,
    local:{...local,baseUrl:'http://127.0.0.1:8000/v1',enabled:true,model:'fixture',voice:'v'},chat:{qq:'speak'}})
  assert.ok('status' in v&&v.status==='profile')
  const version=v.profile.version
  async function library(command:Record<string,unknown>){
    const result=await studio.lab({...command,version})
    assert.ok('status'in result&&result.status==='library','reason'in result?result.reason:'未返回曲库')
    return result
  }
  const wav=testTone()
  const initial=await library({op:'view'})
  let saved=await library({op:'save-song',library:initial.version,title:'雨爱',audio:wav.toString('base64'),consent:true})
  assert.equal(saved.songs.length,1)
  assert.equal(saved.channels.qq,false)
  async function toggle(qq:boolean){
    saved=await library({op:'singing',library:saved.version,qq,wechat:false})
    assert.equal(saved.singing?.qq,qq)
  }
  await toggle(false)
  let turn=0
  const hints={hit:/现场演唱/,missing:/没有这首歌的乐谱/,off:/本轮无法投递歌声/}
  const ids=new Set<string>()
  async function check(text:string,expected:'hit'|'missing'|'off'|'plain',options:{
    peer?:typeof master;verified?:boolean;age?:number;raw?:string;mode?:typeof receipt
  }={}){
    const {senderId,conversation,inputs,agent}=options.peer??master
    const eventId=String(++turn),at=clock-(options.age??0)
    const before=runtime.turnStats().assistantReplies,start=outputs.length,count=inputs.length
    receipt=options.mode??'ok'
    const entered=await runtime.enterTurn({platform:'qq-napcat',endpointId:'napcat',senderId,senderName:'测试',
      conversation,kind:'private',receivedAt:at,text,eventId,verifiedPlatform:{token:options.verified===false?Symbol():token,
        accountId,homeText:options.raw??text,samples:[{event:eventId,speaker:senderId,at,text}]}})
    if(options.verified===false){
      assert.ok(entered.ok&&!entered.value.queued,text)
      assert.equal(inputs.length,count)
      assert.equal(outputs.length,start)
      assert.equal(runtime.turnStats().assistantReplies,before)
      return
    }
    assert.ok(entered.ok&&entered.value.queued,text)
    assert.equal(inputs.length,count+1,text)
    const message=inputs.at(-1)!
    const prompt=JSON.stringify(message.content)
    if(expected==='plain')assert.doesNotMatch(prompt,/本轮点歌提示|本轮无法投递歌声/,text)
    else assert.match(prompt,hints[expected],text)
    emitAgentEvent(ctx,agent,'agent/inbox/claimed',{turn,message} as never)
    ctx.emit('session/event',agent.session,{type:'assistant/message',data:{turn,message:{
      content:[{type:'reasoning',text:'不应发送的推理'},{type:'text',text:'我在听呢'}],
    }}} as never)
    ctx.emit('session/event',agent.session,{type:'turn/end',data:{turn,reason:'idle'}} as never)
    // 等待宿主记完整轮回发，避免首条消息到达就提前断言而漏掉补发。
    for(let n=0;n<200&&runtime.turnStats().assistantReplies===before;n++)await delay(5)
    assert.equal(runtime.turnStats().assistantReplies,before+1,text)
    const sent=outputs.slice(start)
    const expectedTexts=expected==='hit'?['[歌声片段]','我在听呢']:['我在听呢']
    if(receipt==='uncertain')expectedTexts.push('这段歌还没收到发送确认，我先不重复发啦。')
    if(receipt==='failed')expectedTexts.push('这段歌没发出来，等会儿再试试吧。')
    assert.deepEqual(sent.map(intent=>joinTextSegments(intent.segments)),expectedTexts,text)
    assert.ok(sent.every(intent=>intent.conversationId===conversation&&intent.platform==='qq-napcat'))
    assert.equal(sent.filter(intent=>voicePacket in intent).length,expected==='hit'?1:0,text)
    if(expected==='hit'){
      const packet=sent[0]![voicePacket]
      assert.ok(packet)
      assert.equal(packet.mime,'audio/wav')
      assert.equal(wav.equals(packet.audio),false)
      assert.equal(packet.audio.length,44+9.6*48000)
      assert.equal(packet.plan.channel,'qq')
      assert.equal(packet.plan.accountId,accountId)
      assert.equal(packet.plan.conversation,master.conversation)
      assert.notEqual(packet.plan.version,saved.songs[0]!.id)
      assert.equal(packet.plan.scope,JSON.stringify(runtime.identityIds()))
      assert.equal(sent[0]!.intentKey,'song:'+packet.plan.requestId)
      assert.ok(!ids.has(packet.plan.requestId))
      ids.add(packet.plan.requestId)
    }
  }

  const request='给我唱一首《小星星》'
  await check(request,'off')
  await toggle(true)
  await check(request,'hit')
  await check('唱首晴天','missing')
  await check('唱首雨爱','missing') // 即使旧曲库中有同名成品也不能代唱。
  await check('今天吃什么呀','plain')
  await check('别唱首雨爱','plain')
  await check(request,'plain',{verified:false})
  await check(request,'plain',{peer:visitor})
  await check(request,'plain',{raw:''})
  await check(request,'plain',{age:120000})
  await toggle(false)
  await check(request,'off')
  await toggle(true)
  voice.run('off')
  await check(request,'off')
  voice.run('on')
  await check('唱首小星星','hit',{mode:'uncertain'})
  await check('唱一首《小星星》给我听','hit',{mode:'failed'})
  assert.equal(fetch.mock.callCount(),3)
})
