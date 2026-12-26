import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,rmSync} from 'node:fs'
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
import {photoPacket} from '../../src/host/dsh/chat-photo.ts'

test('主人请求自拍到真实宿主回合，照片与普通文本分开发送，权限、撤回和普通会话隔离', async t=>{
  const root=mkdtempSync(join(tmpdir(),'photo-host-'))
  const submissions:string[]=[]
  const image=Buffer.from('89504e470d0a1a0a0000000d49484452','hex')
  const server=createServer(async(req,res)=>{
    const parts:Buffer[]=[]
    for await(const b of req)parts.push(b)
    submissions.push(req.url??'')
    res.end(JSON.stringify({data:[{b64_json:image.toString('base64')}]}))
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
  const runtime=await composeCompanion(ctx,{
    dataDir:root,now:()=>clock,nowIso:new Date(clock).toISOString(),timezoneOffset:'+08:00',
    ownerUin:'110088',trustedIngressToken:token,enableOutbound:false,enableProactive:false,syncBilibiliHistory:false,
    browseNews:async()=>[],browseStudy:async()=>[],browseBilibili:async()=>[],browseDouyin:async()=>[],
    browseZhihu:async()=>[],browseTieba:async()=>[],browseXiaoheihe:async()=>[],platformReplySleep:async()=>{},
    sendOutbound:async intent=>{
      const voice=photoPacket in intent
      outputs.push(voice?'photo':'text')
      return {action:'send_msg',kind:voice?mode:'ok',httpStatus:200,status:'ok',retcode:0,elapsedMs:0,
        echo:null,dataPresent:true,...(mode==='failed'?{failure:{code:'business-error',message:'fixture'}}:{})}
    },
  })
  const conversation='napcat:private:110088'
  const db=new DatabaseSync(runtime.dbPath)
  db.exec("UPDATE companion_media_extensions_v1 SET selfie='on'")
  const mapped=createPlatformSessionMap(db).ensure({conversation,platform:'qq-napcat',endpointId:'napcat',kind:'private'})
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
    const local={...empty.local,enabled:true,baseUrl:'http://127.0.0.1:'+address.port,model:'draw'}
    const studio=createMediaStudio(root,()=>JSON.stringify(runtime.identityIds()))
    assert.ok('status'in studio.handle('selfie',{...empty,local,action:'media-save'}))
    const album=studio.handle('selfie',{action:'media-album'})
    assert.ok('status'in album&&album.status==='album')
    const saved=studio.handle('selfie',{...album,action:'media-album-save',qq:true,refs:[Buffer.from([255,216,0,255,217]).toString('base64')]})
    assert.ok('status'in saved&&saved.status==='album'&&saved.qq)
    async function check(turn:number,text:string,expected:string[],verified=true,age=0,raw=text){
      const eventId=String(turn),at=clock-age
      const count=outputs.length
      const inbox=inputs.length
      const entered=await runtime.enterTurn({platform:'qq-napcat',endpointId:'napcat',senderId:'110088',senderName:'主人',
        conversation,kind:'private',receivedAt:at,text,eventId,verifiedPlatform:{token:verified?token:Symbol(),
        accountId:'bot',homeText:raw,samples:[{event:eventId,speaker:'110088',at,text}]}})
      if(!verified){
        assert.ok(entered.ok&&!entered.value.queued)
        assert.equal(inputs.length,inbox)
        assert.deepEqual(outputs.slice(count),expected)
        return
      }
      assert.ok(entered.ok&&entered.value.queued)
      const message=inputs.at(-1)!
      assert.equal(JSON.stringify(message.content).includes('单独尝试'),expected.includes('photo'))
      emitAgentEvent(ctx,agent,'agent/inbox/claimed',{turn,message} as never)
      ctx.emit('session/event',agent.session,{type:'assistant/message',data:{turn,message:{
        content:[{type:'reasoning',text:'不应传入语音'},{type:'text',text:'我在等你呀。'}],
      }}} as never)
      ctx.emit('session/event',agent.session,{type:'turn/end',data:{turn,reason:'idle'}} as never)
      for(let n=0;n<200&&outputs.length<count+expected.length;n++)await delay(10)
      await delay(15)
      assert.deepEqual(outputs.slice(count),expected)
    }
    await check(1,'发张自拍',['photo','text'])
    await check(2,'今天好吗',['text'])
    await check(3,'发张自拍',[],false)
    await check(4,'发张自拍',['text'],true,200000)
    await check(5,'发张自拍',['text'],true,0,'')
    mode='uncertain'
    await check(6,'看看今天的穿搭',['photo','text','text'])
    assert.deepEqual(submissions,['/v1/images/edits','/v1/images/edits'])
  }finally{detach();runtime.dispose()}
})
