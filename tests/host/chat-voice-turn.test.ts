import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createServer} from 'node:http'
import {setTimeout as delay} from 'node:timers/promises'
import {Context} from '@deepseek-ai/cordis'
import {AgentRegistry,emitAgentEvent,type Agent} from '@deepseek-ai/dsh-agent'
import {createScope} from '@deepseek-ai/dsh-scope'
import {SessionId} from '@deepseek-ai/dsh-session'
import {SystemPrompt} from '@deepseek-ai/dsh-system-prompt'
import {ToolRuntime} from '@deepseek-ai/dsh-tools'
import {createPlatformSessionMap} from '../../src/core/turn/platform-session-map.ts'
import {composeCompanion} from '../../src/index.ts'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'
import {emptyMediaProfile} from '../../src/contracts/media.ts'
import {heardDraft,voicePacket} from '../../src/host/dsh/chat-voice.ts'
import {toWechatInbound} from '../../src/channels/wechat/channel-client.ts'

test('原生会话认领、按回合合成与发送，拒绝后文字回退一次，未决不补发，正常文字仍然只发文字',async t=>{
  const root=mkdtempSync(join(tmpdir(),'voice-host-'))
  const wav=Buffer.alloc(444)
  wav.write('RIFF');wav.writeUInt32LE(436,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16)
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24)
  wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34)
  wav.write('data',36);wav.writeUInt32LE(400,40)
  const utterances:string[]=[]
  const server=createServer(async(req,res)=>{
    const parts:Buffer[]=[]
    for await(const b of req)parts.push(b)
    if(req.url==='/v1/audio/transcriptions')res.end(JSON.stringify({text:'这句话是什么意思'}))
    else if(req.url==='/v1/audio/speech'){
      utterances.push(JSON.parse(Buffer.concat(parts).toString()).input)
      res.end(wav)
    }else{res.writeHead(400);res.end()}
  })
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
  t.after(()=>{server.closeAllConnections();server.close();rmSync(root,{recursive:true,force:true})})
  const ctx=new Context()
  new SystemPrompt(ctx,{})
  new ToolRuntime(ctx,{mode:'native'})
  new AgentRegistry(ctx)
  const clock=Date.parse('2026-12-06T20:00:00+08:00')
  const token=Symbol()
  const outputs:string[]=[]
  let mode:'ok'|'failed'|'uncertain'='ok'
  const peer='wxid_voice_peer'
  const conversation='wechat:dm:'+peer
  writeFileSync(join(root,'owner-bindings.json'),JSON.stringify({
    bindings:[{platform:'wechat',accountId:'voice_owner',peerId:peer}],removed:[],
  }))
  const runtime=await composeCompanion(ctx,{
    dataDir:root,now:()=>clock,nowIso:new Date(clock).toISOString(),
    trustedIngressToken:token,enableOutbound:false,enableProactive:false,syncBilibiliHistory:false,
    browseNews:async()=>[],browseStudy:async()=>[],browseBilibili:async()=>[],browseDouyin:async()=>[],
    browseZhihu:async()=>[],browseTieba:async()=>[],browseXiaoheihe:async()=>[],platformReplySleep:async()=>{},
    sendOutbound:async intent=>{
      const voice=voicePacket in intent
      outputs.push(voice?'voice':'text')
      return {action:'send_msg',kind:voice?mode:'ok',httpStatus:200,status:'ok',retcode:0,elapsedMs:0,
        echo:null,dataPresent:true,...(mode==='failed'?{failure:{code:'business-error',message:'fixture'}}:{})}
    },
  })
  const db=new DatabaseSync(runtime.dbPath)
  db.exec("UPDATE companion_media_extensions_v1 SET voice='on'")
  const mapped=createPlatformSessionMap(db).ensure({conversation,platform:'wechat',endpointId:'wechat-bot',kind:'private'})
  db.close()
  assert.ok(mapped.ok)
  const sid=SessionId(mapped.value.dshSessionId)
  const inputs:Record<string,unknown>[]=[]
  const agent={id:sid,session:{id:sid},options:{},status:'idle',followup:(m:Record<string,unknown>)=>inputs.push(m)} as unknown as Agent
  Object.assign(agent,{ctx:createScope(ctx,agent).ctx})
  const detach=ctx.agents.enter(agent,undefined)
  try{
    await ctx.agents.announce(agent,'startup')
    const empty=emptyMediaProfile()
    const address=server.address()
    assert.ok(address&&typeof address==='object')
    const local={...empty.local,enabled:true,baseUrl:'http://127.0.0.1:'+address.port,asr:'asr',model:'tts',voice:'v'}
    const settings=createMediaStudio(root,()=> 'test').handle('voice',{...empty,local,chat:{wechat:'reply'},action:'media-save'})
    assert.ok('status'in settings)
    const guest=toWechatInbound({msgId:'guest',senderWxid:'wxid_guest',conversationId:'wechat:dm:wxid_guest',
      media:{kind:'voice'}},'bot')
    const loadGuest=t.mock.fn(async()=>wav)
    assert.equal(await runtime.hearChatVoice([guest],loadGuest,()=>{}),undefined)
    assert.equal(loadGuest.mock.callCount(),0)
    async function check(turn:number,voice:boolean,expected:string[]){
      const source=toWechatInbound({msgId:String(turn),senderWxid:peer,conversationId:conversation,
        ...(voice?{media:{kind:'voice'}}:{text:'文字'})},'bot')
      const heard=await runtime.hearChatVoice([source],async()=>wav,()=>{})
      assert.equal(!!heard,voice)
      const count=outputs.length
      const entered=await runtime.enterTurn({...source,kind:'private',receivedAt:clock+turn,verifiedPlatform:{token,
        ...(heard?{draft:heardDraft(heard,undefined,undefined),chatText:heard.sources[0]!.text}:{})}})
      assert.ok(entered.ok&&entered.value.queued)
      const message=inputs.at(-1)!
      if(voice)assert.match(JSON.stringify(message.content),/这句话是什么意思/)
      emitAgentEvent(ctx,agent,'agent/inbox/claimed',{turn,message} as never)
      ctx.emit('session/event',agent.session,{type:'assistant/message',data:{turn,message:{
        content:[{type:'reasoning',text:'不应传入语音'},{type:'text',text:'我在等你呀。'}],
      }}} as never)
      ctx.emit('session/event',agent.session,{type:'turn/end',data:{turn,reason:'idle'}} as never)
      for(let n=0;n<200&&outputs.length<count+expected.length;n++)await delay(10)
      await delay(15)
      assert.deepEqual(outputs.slice(count),expected)
    }
    await check(1,true,['voice'])
    mode='failed';await check(2,true,['voice','text'])
    mode='uncertain';await check(3,true,['voice'])
    await check(4,false,['text'])
    // 与真实私聊相同，先按社交表达设置处理句尾，再提交合成。
    assert.deepEqual(utterances,Array(3).fill('我在等你呀'))
  }finally{detach();runtime.dispose()}
})
