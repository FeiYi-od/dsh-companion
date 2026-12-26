import assert from 'node:assert/strict'
import {test} from 'node:test'
import type {EndpointActionOutcome} from '../../src/channels/onebot11/transport/transport.ts'
import {createChatSong,songRequest} from '../../src/host/dsh/chat-song.ts'
import type {VoicePacket} from '../../src/host/dsh/chat-voice.ts'
import type {ReplyDraft} from '../../src/host/dsh/reply-reading.ts'

test('只从完整点歌请求取出一个歌名，保留书名号内的空格和标点',()=>{
  for(const [text,title] of [
    ['给我唱一首《雨爱》','雨爱'],['唱首雨爱','雨爱'],['给我唱小星星','小星星'],['唱一首《雨爱》给我听','雨爱'],
    ['  请给我唱首 雨爱 吧！ ','雨爱'],['能不能给我唱一首《Love Story》？','Love Story'],
    ['唱《再见》给我听听好吗？','再见'],['唱首《我和我的祖国》','我和我的祖国'],
    ['唱首《好久不见 (Live)》','好久不见 (Live)'],['唱首Love Story','Love Story'],
    ['唱首不要说话','不要说话'],['唱首《唱首歌给你听》','唱首歌给你听'],
  ] as const)assert.equal(songRequest(text),title,text)
})

test('否定、引用、说明、含糊请求、转发和附加指令均不触发点歌',()=>{
  for(const text of [
    '','别给我唱一首《雨爱》','不要唱首雨爱','不能唱首雨爱吗','我没说要你唱首雨爱',
    '她说唱首雨爱','“唱首雨爱”','〔引用〕唱首雨爱','> 唱首雨爱','示例：唱一首《雨爱》给我听',
    '唱首雨爱是什么意思','唱一首《雨爱》这句话','你会唱《雨爱》吗','我喜欢听《雨爱》',
    '唱一首','唱首歌吧','给我唱一首歌给我听','唱首你喜欢的歌','唱首给我听','唱首《  》',
    '唱首你喜欢的','唱首好听的','唱首歌听听','唱首歌哄我睡觉','唱首雨爱的副歌','唱首雨爱或晴天',
    '唱首雨爱只是举例','唱首雨爱是引用','唱首雨爱是不是命令','唱首雨爱这几个字',
    '唱首雨爱不行','唱首雨爱算了','唱首雨爱到群聊','唱首雨爱顺带拍照','唱首雨爱之后关机',
    '唱首《雨爱','唱首雨爱》','唱首“雨爱”','唱首《雨爱》《晴天》','唱首雨爱和晴天',
    '唱首《雨爱》给她听','唱首雨爱发到群里','唱首雨爱然后发张照片','唱首雨爱再说晚安',
    '唱首雨爱并转发','唱首雨爱，不要发语音','唱首雨爱 顺便发图','唱首《雨爱》给我听，再来一首',
    '唱首雨爱\n晚安','唱首雨\u200b爱','唱首[CQ:at,qq=1234]','唱首《'+('歌'.repeat(49))+'》',
  ])assert.equal(songRequest(text),undefined,text)
})

// 一秒单声道 24 kHz PCM。所有查找、加载和回执都在内存中完成。
const wav=Buffer.alloc(48044)
wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16)
wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28)
wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40)
const accepted:EndpointActionOutcome={action:'send_msg',kind:'ok',httpStatus:200,retcode:0,status:'ok',
  elapsedMs:1,echo:null,dataPresent:true}
const qq={platform:'qq-napcat',conversation:'napcat:private:31415',sender:'31415'}
const wechat={platform:'wechat',conversation:'wechat:dm:wxid_test',sender:'wxid_test'}

function setup(){
  const epoch=new AbortController(),recall=new AbortController()
  const state={active:true,valid:true,current:true,canSend:true,loads:0,
    load:():Buffer|undefined=>wav,lookups:[] as string[],traces:[] as string[],sent:[] as VoicePacket[]}
  const chat=createChatSong({active:()=>state.active,lookup:(channel,title)=>{
    state.lookups.push(channel+'/'+title)
    if(title==='禁用')return
    if(title!=='雨爱')return 'missing'
    return {scope:'world',id:'song-id',epoch:epoch.signal,current:()=>state.current,
      render:async()=>{state.loads++;return state.load()}}
  }})
  const input={...qq,accountId:'bot',event:'event',title:'雨爱',valid:()=>state.valid,
    trace:(detail:string)=>state.traces.push(detail)}
  function attach(change:Partial<Parameters<typeof chat.attach>[0]>={}){
    const draft=chat.attach({...input,...change})
    assert.ok(draft&&draft!=='missing')
    return draft
  }
  const send=async(packet:VoicePacket)=>{state.sent.push(packet);return accepted}
  const deliver=(draft:ReplyDraft,destination=qq.conversation)=>
    chat.deliver(draft,destination,recall.signal,()=>state.canSend,send)
  return {chat,input,attach,deliver,send,state,epoch,recall}
}

test('只允许有效的 QQ、微信私聊，未授权、群聊及账号或来源缺失时不查曲库',()=>{
  const {chat,state,input}=setup()
  for(const invalid of [
    {platform:'other'},{accountId:''},{sender:''},{event:' '},{title:' '},{title:'《雨爱》'},
    {sender:'3141'},{conversation:'napcat:group:31415'},{conversation:'napcat:private:131415',sender:'1415'},
    {...wechat,sender:'other'},{...wechat,conversation:'wechat:group:wxid_test'},
    {...wechat,sender:'wx@chatroom',conversation:'wechat:dm:wx@chatroom'},
    {valid:()=>false},
  ])assert.equal(chat.attach({...input,...invalid}),undefined)
  state.active=false
  assert.equal(chat.attach(input),undefined)
  assert.deepEqual(state.lookups,[])
})

test('禁用或失效的曲库静默跳过，已启用而未命中只提示一次',()=>{
  const {chat,input,state,epoch}=setup()
  assert.equal(chat.attach({...input,title:'禁用'}),undefined)
  state.current=false
  assert.equal(chat.attach(input),undefined)
  state.current=true
  assert.equal(chat.attach({...input,title:'晴天'}),'missing')
  assert.equal(chat.attach({...input,title:'晴天'}),undefined)
  assert.equal(chat.attach(input),undefined)
  epoch.abort()
  assert.equal(chat.attach({...input,event:'next'}),undefined)
  assert.equal(state.loads,0)
})

test('原草稿与新草稿均可附着，音频延迟读取，按通道、账号、私聊和事件隔离',async()=>{
  const {chat,attach,input,state,epoch,send}=setup()
  const original:ReplyDraft={continuation:true,beginTyping:async()=>true,beginFallback:()=>true,finish(){}}
  const other={platform:'qq-snowluma',conversation:'snow:private:31415',sender:'31415'}
  const targets=[qq,other,wechat,{...qq,accountId:'other'},{...qq,event:'next'}]
  for(const [i,target] of targets.entries()){
    const draft=attach({...target,draft:i===0?original:undefined})
    if(i===0)assert.equal(draft,original)
    assert.equal(draft.voice,undefined)
    assert.equal(await draft.beginTyping(),true)
    assert.equal(state.loads,i)
    assert.equal(await chat.deliver(draft,target.conversation,undefined,()=>true,send),'sent')
    const packet=state.sent[i]!
    assert.equal(packet.mime,'audio/wav')
    assert.deepEqual(packet.audio,wav)
    assert.equal(packet.plan.channel,target.platform==='wechat'?'wechat':'qq')
    assert.equal(packet.plan.accountId,'accountId' in target?target.accountId:input.accountId)
    assert.equal(packet.plan.conversation,target.conversation)
    assert.equal(packet.plan.scope,'world')
    assert.equal(packet.plan.version,'song-id')
    assert.equal(packet.plan.epoch,epoch.signal)
    assert.match(packet.plan.requestId,/^[a-f0-9]{32}$/u)
  }
  assert.equal(new Set(state.sent.map(packet=>packet.plan.requestId)).size,targets.length)
  assert.deepEqual(state.lookups,['qq/雨爱','qq/雨爱','wechat/雨爱','qq/雨爱','qq/雨爱'])
})

test('同一消息不能换草稿重复点歌，同一草稿不能覆盖或并发发送两次',async()=>{
  const {chat,attach,input,state,deliver}=setup()
  const draft=attach()
  assert.equal(chat.attach(input),undefined)
  assert.equal(chat.attach({...input,event:'other',draft}),undefined)
  assert.equal(await deliver({...draft}),'skip')
  assert.deepEqual(await Promise.all([deliver(draft),deliver(draft)]),['sent','skip'])
  assert.equal(chat.attach(input),undefined)
  assert.equal(state.loads,1)
  assert.equal(state.sent.length,1)
})

test('去重表达到上限时不挤掉旧请求，过期草稿不能再发',async t=>{
  let now=1000
  t.mock.method(Date,'now',()=>now)
  const {chat,attach,input,state,deliver}=setup()
  const draft=attach()
  for(let i=1;i<256;i++)attach({event:String(i)})
  assert.equal(chat.attach({...input,event:'overflow'}),undefined)
  assert.equal(chat.attach(input),undefined)
  now+=600000
  assert.equal(await deliver(draft),'cancelled')
  assert.equal(state.loads,0)
  assert.equal(await deliver(attach({event:'new'})),'sent')
})

test('撤回、换身份、换会话、草稿替换、停用和权限失效均在读音频前取消',async()=>{
  for(const reason of ['recall','epoch','active','valid','current','canSend','replaced','destination'] as const){
    const {attach,deliver,state,epoch,recall}=setup()
    const draft=attach()
    if(reason==='recall')recall.abort()
    else if(reason==='epoch')epoch.abort()
    else if(reason==='replaced')Object.assign(draft,{replaced:true})
    else if(reason!=='destination')state[reason]=false
    assert.equal(await deliver(draft,reason==='destination'?wechat.conversation:qq.conversation),'cancelled',reason)
    assert.equal(await deliver(draft),'skip')
    assert.equal(state.loads,0)
    assert.equal(state.sent.length,0)
  }
})

test('读取后再次确认身份、曲库、撤回和发送权限，加载失败不能掩盖取消',async()=>{
  for(const reason of ['recall','epoch','active','valid','current','canSend'] as const){
    const {attach,deliver,state,epoch,recall}=setup()
    state.load=()=>{
      if(reason==='recall')recall.abort()
      else if(reason==='epoch'){epoch.abort();throw Error('removed')}
      else state[reason]=false
      return wav
    }
    assert.equal(await deliver(attach()),'cancelled',reason)
    assert.equal(state.loads,1)
    assert.equal(state.sent.length,0)
  }
})

test('读不到、读取抛错、非 WAV 和截断的 WAV 都不提交，日志不含内容',async()=>{
  for(const load of [()=>undefined,()=>{throw Error('private detail')},()=>Buffer.from('ID3-not-wav'),()=>wav.subarray(0,44)]){
    const {attach,deliver,state}=setup()
    state.load=load
    assert.equal(await deliver(attach()),'failed')
    assert.equal(state.sent.length,0)
    assert.doesNotMatch(state.traces.join(' '),/private detail|雨爱|31415/)
  }
})

test('明确拒绝返回 failed，空回执、5xx、异常及提交后取消均不重发',async()=>{
  const rejected:EndpointActionOutcome={...accepted,kind:'failed',failure:{code:'business-error',message:'denied'}}
  for(const reason of ['rejected','empty','server','unknown','lost','epoch','recall'] as const){
    const {chat,input,attach,state,epoch,recall,deliver}=setup()
    const draft=attach()
    const result=await chat.deliver(draft,input.conversation,recall.signal,()=>true,async packet=>{
      state.sent.push(packet)
      if(reason==='lost')throw Error('lost')
      if(reason==='empty')return {...accepted,kind:'ok-but-empty',dataPresent:false}
      if(reason==='unknown')return {...accepted,kind:'uncertain',uncertainReason:'timeout'}
      if(reason==='server')return {...rejected,httpStatus:503,failure:{code:'server-error',message:'unavailable'}}
      if(reason==='epoch')epoch.abort()
      if(reason==='recall')recall.abort()
      return rejected
    })
    assert.equal(result,reason==='rejected'?'failed':'uncertain',reason)
    assert.equal(state.sent[0]!.signal.aborted,reason==='epoch'||reason==='recall')
    assert.equal(await deliver(draft),'skip')
    assert.equal(chat.attach(input),undefined)
    assert.equal(state.sent.length,1)
    if(result==='uncertain')assert.match(state.traces.join(' '),/未重复发送/)
  }
})
