import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'
import {createChatVoice,hasChatVoice,heardDraft,dispatchVoice} from '../../src/host/dsh/chat-voice.ts'
import {emptyMediaProfile} from '../../src/contracts/media.ts'
import {createReplyReading,type ReadBatch} from '../../src/host/dsh/reply-reading.ts'
import {createChannelJournal} from '../../src/host/dsh/channel-journal.ts'
import {createDialogueContext} from '../../src/host/dsh/dialogue-context.ts'
import {toWechatInbound} from '../../src/channels/wechat/channel-client.ts'
import type {InboundMessage} from '../../src/channels/onebot11/inbound.ts'
import type {EndpointActionOutcome} from '../../src/channels/onebot11/transport/transport.ts'
import {setTimeout as pause} from 'node:timers/promises'

const src:InboundMessage={eventId:'first',platform:'qq-napcat',endpointId:'napcat',conversation:'napcat:private:31415',
  senderId:'31415',senderName:'test',text:'[语音]',atMe:false,botUin:'22222',receivedAt:new Date().toISOString(),
  media:[{kind:'audio',fileId:'one'}],raw:{},ownerActionText:''}
const wechat=toWechatInbound({msgId:'one',conversationId:'wechat:dm:example',senderWxid:'example',media:{kind:'voice'}},'demo')
const wav=Buffer.alloc(844)
wav.write('RIFF');wav.writeUInt32LE(836,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16)
wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28)
wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(800,40)
const trace=()=>{}
function setup(t:TestContext,isOwner?:Parameters<typeof createChatVoice>[0]['isOwner']){
  const data=mkdtempSync(join(tmpdir(),'dsh-voice-'))
  const s={active:true,who:'first',requests:[] as string[],failing:false,waiting:false,
    factor:undefined as number|undefined,rate:undefined as number|undefined}
  const studio=createMediaStudio(data,()=>s.who,async(target,job,signal)=>{
    s.requests.push(target.baseUrl+'/'+job.kind)
    s.rate=target.speed
    if(s.waiting)await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))
    if(s.failing)return {ok:false,reason:'failed',fallback:true}
    return {ok:true,value:job.kind==='transcribe'?'今天吃什么？':'data:audio/wav;base64,'+wav.toString('base64')}
  },undefined,()=>s.factor)
  const voice=createChatVoice({studio,isOwner,active:()=>s.active,scope:()=>s.who})
  const defaults=emptyMediaProfile()
  const local={...defaults.local,enabled:true,asr:'asr',model:'tts',voice:'default',baseUrl:'http://127.0.0.1:9001'}
  const api={...local,baseUrl:'https://example.com/v1',key:'not-a-real-key'}
  const save=(chat:object={qq:'reply',wechat:'listen'},config:object=local)=>{
    const view=studio.handle('voice',{action:'media-view'})
    assert.ok('status'in view&&view.status==='profile')
    return studio.handle('voice',{action:'media-save',version:view.profile.version,local:config,api,chat})
  }
  t.after(()=>{studio.stop('voice');rmSync(data,{recursive:true,force:true})})
  return {s,studio,voice,save,local}
}
test('对话语速反馈作用于当前配置，撤销后恢复原速，不叠加也不改写音色配置',async t=>{
  const {save,s,studio,local}=setup(t)
  save({qq:'reply'},{...local,speed:1.2})
  const channel=studio.chat('qq')!
  for(const [factor,rate] of [[1.1,1.32],[1.1,1.32],[.9,1.08],[undefined,1.2],[3,1.2]] as const){
    s.factor=factor
    await channel.invoke({kind:'speak',text:'早上好'},new AbortController().signal)
    assert.equal(s.rate,rate)
  }
})
test('聊天语音必须按平台开启，群聊、异账号和跨联系人的混合输入均不下载',async t=>{
  const {s,voice,save,local}=setup(t)
  const load=async()=>{throw Error('unexpected fetch')}
  assert.equal(await voice.hear([src],load,trace),undefined)
  assert.ok('reason'in save({qq:'listen'},{...local,enabled:false}))
  assert.ok('reason'in save({qq:'reply'},{...local,model:'',voice:''}))
  assert.ok('reason'in save({wechat:'api'}))
  assert.ok('status'in save())
  assert.equal(hasChatVoice({...src,conversation:'napcat:group:31415'}),false)
  for(const input of [[src,wechat],[src,{...src,botUin:'333'}],[{...wechat,conversation:'wechat:group:g'}],
    [{...src,senderId:'wrong'}]])assert.equal(await voice.hear(input,load,trace),undefined)
  s.active=false
  assert.equal(await voice.hear([src],load,trace),undefined)
  assert.equal(s.requests.length,0)
})
test('主人身份和私聊范围必须同时满足，整批通过 isOwner 前不取配置、不下载',async t=>{
  const {s,studio,voice,save}=setup(t,m=>m.platform==='wechat'?m.senderAlias==='voice_owner':m.senderId===src.senderId)
  assert.ok('status'in save({qq:'reply',wechat:'reply'}))
  const profile=t.mock.method(studio,'chat')
  const load=t.mock.fn(async()=>wav)
  const qqGuest={...src,senderId:'31416',conversation:'napcat:private:31416'}
  const wxOwner={...wechat,senderAlias:'voice_owner'}
  const wxGuest={...wechat,eventId:'other',senderAlias:'visitor'}
  assert.ok(hasChatVoice(qqGuest)&&hasChatVoice(wxGuest))
  for(const sources of [
    [qqGuest],[wxGuest],
    [{...src,conversation:'napcat:group:31415'}],
    [{...wxOwner,conversation:'wechat:dm:example@chatroom'}],
    [wxOwner,{...wxGuest,text:'文字',media:[]},{...wxOwner,eventId:'last'}],
  ])assert.equal(await voice.hear(sources,load,trace),undefined)
  assert.equal(profile.mock.callCount(),0)
  assert.equal(load.mock.callCount(),0)
  assert.deepEqual(s.requests,[])
  assert.equal((await voice.hear([src],load,trace))?.reply?.channel,'qq')
  assert.equal((await voice.hear([wxOwner],load,trace))?.reply?.channel,'wechat')
  assert.equal(load.mock.callCount(),2)
})
test('收听中撤销主人身份时丢弃本轮，已完成的收听和缓存也必须复核 isOwner',async t=>{
  let owner=true
  const {voice,save}=setup(t,()=>owner)
  assert.ok('status'in save())
  const load=t.mock.fn(async()=>wav)
  const dropped=await voice.hear([src],async()=>{
    owner=false
    return wav
  },trace)
  assert.equal(dropped,undefined)
  owner=true
  const heard=await voice.hear([src],load,trace)
  assert.ok(heard?.reply&&heard.current())
  assert.equal(load.mock.callCount(),1,'权限失效的转写不能写入缓存')
  owner=false
  assert.equal(heard.current(),false)
  assert.equal(await voice.hear([src],load,trace),undefined)
  assert.equal(load.mock.callCount(),1)
})
test('只听模式、语音回发和文字收尾相互独立，听不清和合成失败均不使用外部模型',async t=>{
  const {s,save,voice}=setup(t)
  save()
  const load=async()=>wav
  const a=await voice.hear([wechat],load,trace)
  assert.match(a!.sources[0]!.text,/今天吃什么/)
  assert.equal(a?.reply,undefined)
  const b=await voice.hear([src],load,trace)
  assert.ok(b?.reply)
  const c=await voice.hear([src,{...src,eventId:'other',media:[],text:'顺便看看时间'}],load,trace)
  assert.equal(c?.reply,undefined)
  assert.equal(s.requests.length,2)
  assert.equal(src.text,'[语音]')
  assert.equal(src.ownerActionText,'')
  s.failing=true
  assert.equal(await voice.speak(b.reply,'今天吃面'),undefined)
  const failed=await voice.hear([{...src,eventId:'next'}],load,trace)
  assert.equal(failed?.reply,undefined)
  assert.match(failed!.sources[0]!.text,/没有听清/)
  assert.equal(s.requests.length,4)
  assert.ok(s.requests.every(r=>r.startsWith('http://127.0.0.1:9001/v1/')))
})
test('回发绑定到本轮账号，重复合成被拒绝，失联、异步回执、5xx 均不补发',async t=>{
  const {s,voice,save}=setup(t)
  save({wechat:'reply'})
  const result=await voice.hear([wechat],async()=>wav,trace)
  assert.ok(result?.reply)
  const packet=await voice.speak(result.reply,'你好')
  assert.equal(packet?.plan.accountId,'demo')
  assert.equal(packet?.mime,'audio/wav')
  assert.deepEqual(packet?.audio,wav)
  assert.equal(await voice.speak(result.reply,'你好'),undefined)
  for(const [kind,code,expected] of [['ok','','sent'],['uncertain','','uncertain'],['failed','server-error','uncertain'],
    ['ok-but-empty','','uncertain'],['failed','business-error','fallback']]){
    assert.equal(await dispatchVoice(packet!,async()=>({kind,failure:{code}} as EndpointActionOutcome)),expected)
  }
  assert.equal(await dispatchVoice(packet!,async()=>{throw Error('lost')}),'uncertain')
  const next=await voice.hear([wechat],async()=>wav,trace)
  s.who='B'
  assert.equal(await voice.speak(next!.reply!,'未发送'),undefined)
  assert.equal(s.requests.length,2)
})
test('合并时保留前条转写，打字前追加只替换草稿，撤回不会重新加入',async t=>{
  const {s,save,voice}=setup(t)
  save()
  const batches:ReadBatch[]=[]
  const reading=createReplyReading({deliver:async b=>{batches.push(b);return true},error:()=>assert.fail('delivery')})
  t.after(()=>reading.dispose())
  const first=new AbortController()
  reading.receive({message:src,signal:first.signal,done:()=>{}},'A',0,0)
  await pause(15)
  const draft=batches[0]!.draft
  const initial=await voice.hear(draft.unanswered!,async()=>wav,trace)
  const old=heardDraft(initial!,draft,undefined)
  reading.receive({message:{...src,eventId:'second',media:[],text:'还想听个笑话'},signal:new AbortController().signal,done:()=>{}},'A',0,0)
  assert.equal(await old.beginTyping(),false)
  const latest=batches[1]!.draft
  const combined=await voice.hear(latest.unanswered!,async()=>wav,trace)
  const current=heardDraft(combined!,latest,'test')
  const context=await createDialogueContext(async()=>undefined).compose(current.unanswered!,trace)
  assert.match(context!,/今天吃什么[\s\S]*还想听个笑话/)
  assert.equal(s.requests.length,1)
  first.abort()
  assert.deepEqual(current.unanswered?.map(m=>m.text),['还想听个笑话'])
  assert.ok(await current.beginTyping())
})
test('变更设置、停用或撤回打断识别',async t=>{
  for(const action of ['change','disable','recall']){
    const {s,voice,studio,save}=setup(t)
    save();s.waiting=true
    const recall=new AbortController()
    const job=voice.hear([src],async()=>wav,trace,recall.signal)
    await pause(10)
    assert.equal(s.requests.length,1)
    if(action==='change')save({qq:'off'})
    else if(action==='disable')studio.stop('voice')
    else recall.abort()
    assert.equal(await job,undefined)
  }
})
test('转写内容经过原有日志脱敏，密钥和验证码不进详情',()=>{
  const journal=createChannelJournal()
  journal.event('wechat','wechat:dm:example','transcribe','测试','验证码 123456')
  assert.equal(journal.recent({}).items[0]?.body,undefined)
  const log=JSON.stringify(journal.recent({details:true}))
  assert.doesNotMatch(log,/123456/)
  assert.match(log,/敏感内容已隐藏/)
})
