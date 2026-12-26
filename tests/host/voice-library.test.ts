import {builtinScores,scoreSeconds} from '../../src/contracts/singing-score.ts'
const shortScores=builtinScores.map(s=>({title:s.title,builtin:true,seconds:Math.round(scoreSeconds(s)*10)/10}))
import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {emptyMediaProfile,type MediaReply} from '../../src/contracts/media.ts'
import type {VoiceLibrary} from '../../src/contracts/voice-lab.ts'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'
import {clipSeconds,createVoiceLibrary} from '../../src/host/dsh/voice-library.ts'

// 单声道 24 kHz、16 位 PCM。只写入指定数量的非静音采样点。
function wave(seconds:number,audible=240){
  const size=Math.round(seconds*24000)*2
  const data=Buffer.alloc(size+44)
  data.write('RIFF',0)
  data.writeUInt32LE(size+36,4)
  data.write('WAVEfmt ',8)
  data.writeUInt32LE(16,16)
  data.writeUInt16LE(1,20)
  data.writeUInt16LE(1,22)
  data.writeUInt32LE(24000,24)
  data.writeUInt32LE(48000,28)
  data.writeUInt16LE(2,32)
  data.writeUInt16LE(16,34)
  data.write('data',36)
  data.writeUInt32LE(size,40)
  for(let i=0;i<audible;i++)data.writeInt16LE(-33,44+i*2)
  return data
}
const encoded=(seconds:number)=>wave(seconds).toString('base64')
const song={title:'晚风',audio:encoded(1),consent:true}
const sample={transcript:'  一行\n二行  ',audio:encoded(3),consent:true}
const off={qq:false,wechat:false}
const qq={qq:true,wechat:false}
const both={qq:true,wechat:true}
const caps=(clone:boolean)=>Response.json({clone,convert:false,asr:false,voices:[]})
type Reply=MediaReply|{reason:string}
function rejected(reply:Reply,reason:RegExp){
  assert.ok('reason' in reply)
  assert.match(reply.reason,reason)
}

function setup(t:TestContext,inspect?:()=>Promise<Response>){
  const dir=mkdtempSync(join(tmpdir(),'m176-voice-library-'))
  const state={who:'角色甲/世界一',profile:emptyMediaProfile()}
  const identity=()=>state.who
  const fetch=t.mock.method(globalThis,'fetch',inspect??(async()=>assert.fail('不应访问声线服务')))
  const studio=createMediaStudio(dir,identity,async()=>assert.fail('曲库管理不应发起模型任务'))
  const library=createVoiceLibrary(dir,identity)
  t.after(()=>{
    studio.stop('voice')
    rmSync(dir,{recursive:true,force:true})
    if(!inspect)assert.equal(fetch.mock.callCount(),0)
  })
  function configure(voice='音色一'){
    const {version,local,api}=state.profile
    const result=studio.handle('voice',{action:'media-save',version,api,
      local:{...local,enabled:true,baseUrl:'http://127.0.0.1:8000/v1',model:'fixture',voice,key:'mock-only'}})
    assert.ok('status' in result&&result.status==='profile')
    state.profile=result.profile
  }
  const lab=(op:string,view?:VoiceLibrary,fields:object={})=>
    studio.lab({op,version:state.profile.version,library:view?.version,...fields})
  async function apply(op:string,previous?:VoiceLibrary,fields:object={}){
    const reply=await lab(op,previous,fields)
    assert.ok('status' in reply&&reply.status==='library','reason' in reply?reply.reason:op)
    if(previous)assert.notEqual(reply.version,previous.version)
    assert.deepEqual(reply,library.view(state.profile))
    return reply
  }
  const files=(suffix:string)=>readdirSync(dir,{recursive:true,encoding:'utf8'})
    .filter(name=>name.endsWith(suffix)).map(name=>join(dir,name))
  return {dir,state,studio,library,lab,apply,configure,files}
}

test('标准 PCM 严格检查头部、采样点、静音与实际时长，按十分之一秒显示',()=>{
  const frame=1/24000
  for(const [min,max] of [[1,50],[3,15]] as const){
    for(const seconds of [min,max])assert.equal(clipSeconds(wave(seconds),min,max),seconds)
    for(const seconds of [min-frame,max+frame])assert.throws(()=>clipSeconds(wave(seconds),min,max))
  }
  assert.equal(clipSeconds(wave(1.26)),1.3)
  const quiet=wave(1,239)
  quiet.writeInt16LE(32,44+239*2)
  for(const data of [quiet,wave(1,0),Buffer.alloc(0),wave(2).subarray(0,-1)])assert.throws(()=>clipSeconds(data))
  for(const offset of [0,4,8,12,16,20,22,24,28,32,34,36,40]){
    const data=wave(1)
    data[offset]=data[offset]!^1
    assert.throws(()=>clipSeconds(data),'不应接受头部被改写的音频，偏移 '+offset)
  }
})

test('模型版本和曲库版本分别校验，过期请求不能播放、覆盖或删除现有曲目',async t=>{
  const {studio,state,apply,lab,configure}=setup(t)
  const initial=await apply('view')
  assert.deepEqual(initial,{status:'library',version:initial.version,songs:[],channels:off,scores:shortScores,singing:off})
  rejected(await studio.lab({op:'view'}),/刷新语音模型/)
  rejected(await lab('save-song',undefined,song),/曲库已更新/)
  const saved=await apply('save-song',initial,song)
  const idSong=saved.songs[0]!.id
  for(const op of ['play-song','remove-song','save-song','channels']){
    rejected(await lab(op,initial,{...song,idSong,...both}),/曲库已更新/)
  }
  for(const op of ['play-song','remove-song'])rejected(await lab(op,saved,{idSong:'unknown'}),/曲目已不存在/)
  assert.deepEqual(await apply('view'),saved)
  const old=state.profile.version
  configure()
  rejected(await studio.lab({op:'view',version:old}),/刷新语音模型/)
  rejected(await lab('remove-song',saved,{idSong}),/曲库已更新/)
  const updated=await apply('view')
  assert.notEqual(updated.version,saved.version)
  assert.deepEqual(updated.songs,saved.songs)
  assert.deepEqual(await lab('play-song',updated,{idSong}),{status:'clip',audio:song.audio})
})

test('角色与世界独立保存同名歌，切换后旧授权、样本和待发送的片段不可跨用',async t=>{
  const {state,studio,library,configure,apply,lab}=setup(t,async()=>caps(true))
  configure()
  const who=state.who
  let a=await apply('save-song',await apply('view'),song)
  a=await apply('channels',a,both)
  a=await apply('save-sample',a,sample)
  a=await apply('sample-switch',a,{enabled:true})
  const current=studio.archive('qq',song.title)
  assert.ok(current&&current!=='missing'&&current.current())
  assert.ok(library.reference(state.profile))
  for(const next of ['角色乙/世界一','角色甲/世界二']){
    state.who=next
    assert.equal(current.current(),false)
    assert.equal(current.load(),undefined)
    assert.equal(studio.archive('qq',song.title),undefined)
    assert.equal(library.reference(state.profile),undefined)
    const other=await apply('view')
    assert.deepEqual(other,{status:'library',version:other.version,songs:[],channels:off,scores:shortScores,singing:off})
    rejected(await lab('play-song',a,{idSong:current.id}),/曲库已更新/)
    rejected(await lab('play-song',other,{idSong:current.id}),/曲目已不存在/)
    const b=await apply('save-song',other,{...song,audio:encoded(2)})
    assert.notEqual(b.songs[0]!.id,current.id)
  }
  state.who=who
  assert.deepEqual(await apply('view'),a)
  assert.deepEqual(current.load(),undefined)
  assert.equal(library.reference(state.profile)?.audio,sample.audio)
})

test('曲目和样本须明确授权，错误参数、非法音频和时长越界不写入曲库',async t=>{
  const {apply,lab,files}=setup(t)
  const initial=await apply('view')
  for(const [op,entry] of [['save-song',song],['save-sample',sample]] as const){
    for(const consent of [false,undefined,1,'true'])rejected(await lab(op,initial,{...entry,consent}),/授权/)
    const audioCases=op==='save-song'?[encoded(.99),encoded(50.01)]:[encoded(2.99),encoded(15.01)]
    for(const audio of [...audioCases,'not-base64',wave(3,0).toString('base64')]){
      rejected(await lab(op,initial,{...entry,audio}),/操作未完成/)
    }
  }
  for(const title of [' ','曲'.repeat(49),'《晚风》','a\u200bb','a\nb']){
    rejected(await lab('save-song',initial,{...song,title}),/操作未完成/)
  }
  for(const transcript of ['  ','词'.repeat(501),'词\u0000尾']){
    rejected(await lab('save-sample',initial,{...sample,transcript}),/参考文本/)
  }
  rejected(await lab('channels',initial,qq),/请先保存/)
  rejected(await lab('channels',initial,{qq:'true',wechat:false}),/核对操作/)
  rejected(await lab('remove-sample',initial),/核对操作/)
  rejected(await lab('unknown',initial),/核对操作/)
  assert.deepEqual(await apply('view'),initial)
  assert.deepEqual(files('.wav'),[])
})

test('曲名去空白、全半角及大小写归一后不得重复，20 首满额后删曲可再添加',async t=>{
  const {lab,apply,files}=setup(t)
  let v=await apply('save-song',await apply('view'),{...song,title:'  Ａ b  '})
  assert.equal(v.songs[0]!.title,'Ａ b')
  rejected(await lab('save-song',v,{...song,title:'aB'}),/同名/)
  for(let i=1;i<20;i++)v=await apply('save-song',v,{...song,title:'歌'+i})
  rejected(await lab('save-song',v,song),/曲库已满/)
  assert.equal(files('.wav').length,20)
  v=await apply('remove-song',v,{idSong:v.songs[0]!.id})
  v=await apply('save-song',v,{...song,title:'歌'.repeat(48),audio:encoded(50)})
  assert.equal(v.songs.length,20)
  assert.equal(v.songs.at(-1)?.seconds,50)
  assert.equal(files('.wav').length,20)
})

test('旧录音按渠道隔离，试听不撤销旧授权，删曲释放文件并在清空后关闭两端',async t=>{
  const {studio,state,library,lab,apply,files}=setup(t)
  let v=await apply('save-song',await apply('view'),{...song,title:'歌 Ａ'})
  v=await apply('save-song',v,song)
  const idSong=v.songs[0]!.id
  assert.equal(studio.archive('qq','歌a'),undefined)
  v=await apply('channels',v,qq)
  assert.equal(studio.archive('wechat','歌a'),undefined)
  assert.equal(studio.archive('qq','未知'),'missing')
  const active=studio.archive('qq','歌a')
  assert.ok(active&&active!=='missing')
  assert.equal(active.id,idSong)
  assert.deepEqual(active.load(),wave(1))
  assert.deepEqual(await lab('play-song',v,{idSong}),{status:'clip',audio:song.audio})
  rejected(await lab('save-song',v,song),/同名/)
  assert.ok(active.current())
  v=await apply('channels',v,{qq:false,wechat:true})
  assert.ok(active.epoch.aborted)
  assert.equal(active.load(),undefined)
  assert.equal(studio.archive('qq','歌a'),undefined)
  const wx=studio.archive('wechat','歌a')
  assert.ok(wx&&wx!=='missing'&&wx.current())
  v=await apply('channels',v,both)
  const separate=library.lookup('qq','歌a',state.profile,new AbortController().signal)
  assert.ok(separate&&separate!=='missing')
  v=await apply('remove-song',v,{idSong})
  assert.equal(separate.current(),false)
  assert.equal(separate.load(),undefined)
  assert.equal(studio.archive('qq','歌a'),'missing')
  assert.deepEqual(v.channels,both)
  assert.equal(files('.wav').length,1)
  assert.equal(files(idSong+'.wav').length,0)
  v=await apply('remove-song',v,{idSong:v.songs[0]!.id})
  assert.deepEqual(v.channels,off)
  assert.deepEqual(v.songs,[])
  assert.deepEqual(files('.wav'),[])
  assert.equal(studio.archive('wechat',song.title),undefined)
})

test('声线样本默认关闭，只对已授权的本地配置生效，替换与移除会清理旧音频',async t=>{
  let clone=false
  const {library,state,lab,apply,files,configure}=setup(t,async()=>caps(clone))
  const reference=()=>library.reference(state.profile)
  let v=await apply('save-sample',await apply('view'),sample)
  assert.deepEqual(v,{status:'library',version:v.version,channels:off,songs:[],scores:shortScores,singing:off,sample:{seconds:3,enabled:false}})
  assert.equal(reference(),undefined)
  rejected(await lab('sample-switch',v,{enabled:true}),/启用本地声线服务/)
  rejected(library.manage({op:'sample-switch',library:v.version,enabled:true},state.profile),/本地合成模型和音色/)
  configure()
  v=await apply('view')
  rejected(await lab('sample-switch',v,{enabled:true}),/未启用授权音色合成/)
  assert.equal(reference(),undefined)
  clone=true
  v=await apply('sample-switch',v,{enabled:true})
  assert.deepEqual(v.sample,{seconds:3,enabled:true})
  assert.deepEqual(reference(),{audio:sample.audio,transcript:sample.transcript.trim()})
  const p=state.profile
  for(const change of [{baseUrl:'http://127.0.0.1:8100/v1'},{model:'other'},{voice:'other'},{enabled:false}]){
    assert.equal(library.reference({...p,local:{...p.local,...change}}),undefined)
  }
  configure()
  assert.equal(reference(),undefined)
  const fresh=await apply('view')
  assert.deepEqual(fresh.sample,{seconds:3,enabled:false})
  v=await apply('sample-switch',fresh,{enabled:true})
  v=await apply('sample-switch',v,{enabled:false})
  assert.equal(reference(),undefined)
  v=await apply('sample-switch',v,{enabled:true})
  const old=files('.wav')
  const replacement={...sample,transcript:'换'.repeat(500),audio:encoded(15)}
  v=await apply('save-sample',v,replacement)
  assert.deepEqual(v.sample,{seconds:15,enabled:false})
  assert.equal(reference(),undefined)
  assert.equal(files('.wav').length,1)
  assert.notDeepEqual(files('.wav'),old)
  v=await apply('sample-switch',v,{enabled:true})
  assert.equal(reference()?.transcript,replacement.transcript)
  v=await apply('remove-sample',v)
  assert.ok(!('sample' in v))
  assert.equal(reference(),undefined)
  assert.deepEqual(files('.wav'),[])
  rejected(await lab('sample-switch',v,{enabled:false}),/核对操作/)
})

test('检测失败可重试，启用前复核音频，删除样本不影响已授权歌曲',async t=>{
  let online=false
  const {configure,lab,apply,files,studio}=setup(t,async()=>{
    if(!online)throw Error('模拟服务内部错误')
    return caps(true)
  })
  configure()
  const v=await apply('save-sample',await apply('view'),sample)
  const enable=()=>lab('sample-switch',v,{enabled:true})
  const failed=await enable()
  rejected(failed,/声线服务未连接/)
  assert.doesNotMatch(JSON.stringify(failed),/模拟服务内部错误/)
  assert.deepEqual(await apply('view'),v)
  online=true
  assert.deepEqual(await lab('inspect'),{status:'capabilities',clone:true,asr:false,convert:false,voices:[]})
  const file=files('.wav')[0]!
  writeFileSync(file,wave(2))
  rejected(await enable(),/操作未完成/)
  assert.deepEqual(await apply('view'),v)
  writeFileSync(file,wave(3))
  const enabled=await apply('sample-switch',v,{enabled:true})
  const saved=await apply('save-song',enabled,song)
  const shared=await apply('channels',saved,qq)
  const removed=await apply('remove-sample',shared)
  assert.deepEqual(removed.channels,qq)
  assert.deepEqual(removed.songs,saved.songs)
  const result=studio.archive('qq',song.title)
  assert.ok(result&&result!=='missing')
  assert.deepEqual(result.load(),wave(1))
  studio.stop('voice')
  assert.equal(result.load(),undefined)
})

test('检测声线时可查看、试听但不可并发写入，角色切换后迟到的检测不能开启样本',async t=>{
  let release!:()=>void
  const wait=new Promise<void>(resolve=>{release=resolve})
  const {state,lab,apply,configure}=setup(t,async()=>{await wait;return caps(true)})
  configure()
  const who=state.who
  const songs=await apply('save-song',await apply('view'),song)
  const v=await apply('save-sample',songs,sample)
  const pending=lab('sample-switch',v,{enabled:true})
  rejected(await lab('remove-sample',v),/服务忙/)
  rejected(await lab('channels',v,both),/服务忙/)
  assert.deepEqual(await apply('view'),v)
  assert.deepEqual(await lab('play-song',v,{idSong:v.songs[0]!.id}),{status:'clip',audio:song.audio})
  state.who='角色乙/世界一'
  release()
  rejected(await pending,/角色或配置已变化/)
  state.who=who
  assert.deepEqual(await apply('view'),v)
  await apply('remove-sample',v)
})

test('写入前再次检查身份和磁盘版本，不覆盖中途发生的变更',async t=>{
  const {dir,state,library,apply}=setup(t)
  const empty=await apply('view')
  const request={op:'save-song',...song,library:empty.version}
  let calls=0
  const changed=createVoiceLibrary(dir,()=>++calls===1?state.who:'其他角色')
  assert.throws(()=>changed.manage(request,state.profile))
  assert.deepEqual(await apply('view'),empty)
  calls=0
  const competing=createVoiceLibrary(dir,()=>{
    if(++calls===2)library.manage({...request,title:'另一窗口'},state.profile)
    return state.who
  })
  assert.throws(()=>competing.manage(request,state.profile))
  assert.deepEqual((await apply('view')).songs.map(s=>s.title),['另一窗口'])
})

test('损坏的音频不能试听，异常索引不会被覆盖或向面板泄露路径及原文',async t=>{
  const {studio,lab,apply,files}=setup(t)
  let v=await apply('save-song',await apply('view'),song)
  v=await apply('channels',v,both)
  const idSong=v.songs[0]!.id
  writeFileSync(files('.wav')[0]!,wave(1,0))
  rejected(await lab('play-song',v,{idSong}),/操作未完成/)
  const index=files('index.json')[0]!
  for(const malformed of ['{"private":"不应回显"',JSON.stringify({...v,revision:idSong,songs:[{id:'../bad',title:'晚风'}]}),'x'.repeat(65537)]){
    writeFileSync(index,malformed)
    for(const reply of [await lab('view'),await lab('remove-song',v,{idSong})]){
      rejected(reply,/操作未完成/)
      assert.doesNotMatch(JSON.stringify(reply),/不应回显|m176-voice-library|index\.json|Invalid library/)
    }
    assert.equal(studio.archive('qq',song.title),undefined)
    assert.equal(files('.wav').length,1)
    assert.equal(readFileSync(index,'utf8'),malformed)
  }
})
