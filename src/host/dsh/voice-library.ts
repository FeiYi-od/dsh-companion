import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync,renameSync,unlinkSync,mkdirSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {builtinScores,scoreSeconds,scoreTitle,validateScore,type SingingScore} from '../../contracts/singing-score.ts'
import type {VoiceLibrary,LabReply,SongChannel} from '../../contracts/voice-lab.ts'
import type {MediaProfile} from '../../contracts/media.ts'
import {bytes} from './media-bytes.ts'

type Song = VoiceLibrary['songs'][number]
type Clip = {id:string;seconds:number;transcript:string;service?:string}
type State = Pick<VoiceLibrary,'channels'|'songs'|'singing'>&{revision:string;sample?:Clip;scores?:SingingScore[]}
type Result = LabReply | {reason:string}
const maxIndexBytes=65536,maxScores=20
const hash=(text:string)=>createHash('sha256').update(text).digest('hex')
const service=(p:MediaProfile)=>hash(JSON.stringify([p.local.baseUrl,p.local.model,p.local.voice,p.version]))
const key=(title:string)=>title.normalize('NFKC').replace(/\s/gu,'').toLowerCase()
const builtinNames=new Set(builtinScores.map(s=>key(s.title)))
const canSynthesize=({local}:MediaProfile)=>local.enabled&&!!local.baseUrl.trim()&&!!local.model.trim()&&!!local.voice.trim()
function canSpeak(p:MediaProfile,channel:SongChannel){
  const mode=p.chat?.[channel]
  return mode==='reply'||mode==='speak'
}
function fixedSettings({version,chat,local:{speed,...local},...rest}:MediaProfile){
  return {...rest,local}
}
const invalid=()=>{throw Error('Invalid library data')}
const pathId=(v:unknown)=>typeof v==='string'&&/^[a-f0-9-]{36}$/u.test(v)?v:invalid()
const titleOf=(v:unknown)=>{
  const name=typeof v==='string'?v.trim():''
  return name&&name.length<=48&&!/[\p{Cc}\p{Cf}《》<>[\]{}]/u.test(name)?name:invalid()
}

// 只收前端重编码后的标准 PCM，避免把上传文件的标签、路径或隐含数据带给对方。
export function clipSeconds(data:Buffer,min=1,max=50){
  const seconds=(data.length-44)/48000
  if(seconds<min||seconds>max||data.length%2||data.toString('latin1',0,4)!=='RIFF'||
    data.readUInt32LE(4)!==data.length-8||data.toString('latin1',8,16)!=='WAVEfmt '||
    data.readUInt32LE(16)!==16||data.readUInt16LE(20)!==1||data.readUInt16LE(22)!==1||
    data.readUInt32LE(24)!==24000||data.readUInt32LE(28)!==48000||data.readUInt16LE(32)!==2||
    data.readUInt16LE(34)!==16||data.toString('latin1',36,40)!=='data'||data.readUInt32LE(40)!==data.length-44)return invalid()
  let audible=0
  for(let i=44;i<data.length;i+=2)if(Math.abs(data.readInt16LE(i))>32&&++audible>=240)break
  if(audible<240)return invalid()
  return Math.round(seconds*10)/10
}

function load(file:string):State{
  let raw:State
  try{
    const st=lstatSync(file)
    if(!st.isFile()||st.size>maxIndexBytes)return invalid()
    raw=JSON.parse(readFileSync(file,'utf8'))
  }catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT')return {revision:'empty',songs:[],channels:{qq:false,wechat:false}}
    throw e
  }
  if(!Array.isArray(raw.songs)||raw.songs.length>20||typeof raw.channels?.qq!=='boolean'||typeof raw.channels.wechat!=='boolean')return invalid()
  pathId(raw.revision)
  for(const song of raw.songs){pathId(song.id);titleOf(song.title)}
  if(raw.sample)pathId(raw.sample.id)
  if(raw.singing!==undefined&&(typeof raw.singing?.qq!=='boolean'||typeof raw.singing.wechat!=='boolean'))return invalid()
  if(raw.scores!==undefined){
    if(!Array.isArray(raw.scores)||raw.scores.length>maxScores)return invalid()
    const names=new Set(builtinNames)
    raw.scores=raw.scores.map(entry=>{
      const score=validateScore(entry),name=key(score.title)
      if(names.has(name))return invalid()
      names.add(name)
      return score
    })
  }
  return raw
}

export function createVoiceLibrary(directory:string,identity:()=>string){
  function open(p:MediaProfile){
    const scope=identity()
    const folder=join(directory,'voice-library-'+hash(scope))
    try{if(!lstatSync(folder).isDirectory())return invalid()}
    catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
    const file=join(folder,'index.json')
    const raw=load(file)
    const enabled=!!raw.sample&&raw.sample.service===service(p)&&p.local.enabled&&!!p.local.model
    const version=hash(JSON.stringify([scope,raw.revision,p.version]))
    const scores=[...builtinScores,...(raw.scores??[])]
    // 旧录音的 channels 不参与现场演唱授权。只有未设置时才跟随私聊模式。
    const singing=raw.singing??{qq:canSpeak(p,'qq'),wechat:canSpeak(p,'wechat')}
    const view:VoiceLibrary={status:'library',version,songs:raw.songs.map(({id,title,seconds})=>({id,title,seconds})),
      channels:{qq:raw.channels.qq,wechat:raw.channels.wechat},
      singing:{qq:singing.qq,wechat:singing.wechat},
      scores:scores.map((s,i)=>({title:s.title,builtin:i<builtinScores.length,seconds:Math.round(scoreSeconds(s)*10)/10})),
      ...(raw.sample?{sample:{seconds:raw.sample.seconds,enabled}}:{})}
    const clip=(id:string)=>join(folder,pathId(id)+'.wav')
    const get=(id:string,sample=false)=>{
      const path=clip(id)
      const st=lstatSync(path)
      if(!st.isFile()||st.size>2400044)return invalid()
      const data=readFileSync(path)
      if(sample)clipSeconds(data,3,15)
      else clipSeconds(data)
      return data
    }
    function commit(add?:{id:string;audio:Buffer},remove?:string){
      if(!scope||scope!==identity()||load(file).revision!==raw.revision)return invalid()
      raw.revision=randomUUID()
      const json=JSON.stringify(raw)
      if(Buffer.byteLength(json)>maxIndexBytes)return invalid()
      mkdirSync(folder,{recursive:true,mode:0o700})
      const tmp=join(folder,raw.revision+'.tmp')
      if(add)writeFileSync(clip(add.id),add.audio,{mode:0o600,flag:'wx'})
      try{
        writeFileSync(tmp,json,{mode:0o600,flag:'wx'})
        renameSync(tmp,file)
      }catch(e){
        try{unlinkSync(tmp)}catch{}
        if(add)try{unlinkSync(clip(add.id))}catch{}
        throw e
      }
      if(remove)unlinkSync(clip(remove))
    }
    function current(epoch:AbortSignal){
      try{return !epoch.aborted&&identity()===scope&&open(p).view.version===version}catch{return false}
    }
    return {scope,view,raw,get,commit,scores,singing,current}
  }
  function manage(q:Record<string,unknown>,p:MediaProfile):Result{
    const {view,raw,get,commit,scores}=open(p)
    if(q.op==='view')return view
    if(q.library!==view.version)return {reason:'声线或曲库已更新，请刷新后再试。'}
    if(q.op==='save-score'&&q.consent===true){
      if((raw.scores?.length??0)>=maxScores)return {reason:'自备乐谱已满，请先移除不再使用的乐谱。'}
      let entry:SingingScore
      try{
        entry=validateScore(q.score)
        if(Buffer.byteLength(JSON.stringify(q.score))>8192)return {reason:'单首乐谱不能超过 8 KiB。'}
      }catch{return {reason:'请检查乐谱的曲名、汉字与音符对应关系、音高、节拍和时长。'}}
      if(scores.some(s=>key(s.title)===key(entry.title)))return {reason:'已有同名乐谱，请更换曲名或先移除自备乐谱。'}
      raw.scores=[...(raw.scores??[]),entry]
      commit()
    }else if(q.op==='remove-score'){
      let name:string
      try{name=key(scoreTitle(q.title))}catch{return {reason:'请检查乐谱曲名。'}}
      if(builtinNames.has(name))return {reason:'内置乐谱不能移除。'}
      if(!raw.scores?.some(s=>key(s.title)===name))return {reason:'乐谱已不存在。'}
      raw.scores=raw.scores.filter(s=>key(s.title)!==name)
      commit()
    }else if(q.op==='singing'&&typeof q.qq==='boolean'&&typeof q.wechat==='boolean'){
      if((q.qq||q.wechat)&&!canSynthesize(p))return {reason:'请先启用并保存本地合成模型和音色。'}
      raw.singing={qq:q.qq,wechat:q.wechat}
      commit()
    }else if(q.op==='play-song'||q.op==='remove-song'){
      const song=raw.songs.find(s=>s.id===q.idSong)
      if(!song)return {reason:'曲目已不存在。'}
      if(q.op==='play-song')return {status:'clip',audio:get(song.id).toString('base64')}
      raw.songs=raw.songs.filter(s=>s.id!==song.id)
      if(!raw.songs.length)raw.channels={qq:false,wechat:false}
      commit(undefined,song.id)
    }else if(q.op==='save-song'&&q.consent===true){
      const title=titleOf(q.title)
      if(raw.songs.length>=20)return {reason:'曲库已满，请先移除不再使用的片段。'}
      if(raw.songs.some(s=>key(s.title)===key(title)))return {reason:'已有同名曲目，请更换名称或先移除原曲。'}
      const audio=bytes(q.audio,2400044),seconds=clipSeconds(audio)
      const song:Song={id:randomUUID(),title,seconds}
      raw.songs.push(song)
      commit({id:song.id,audio})
    }else if(q.op==='channels'&&typeof q.qq==='boolean'&&typeof q.wechat==='boolean'){
      if(!raw.songs.length&&(q.qq||q.wechat))return {reason:'请先保存一段已获授权的歌声。'}
      raw.channels={qq:q.qq,wechat:q.wechat}
      commit()
    }else if(q.op==='save-sample'&&q.consent===true){
      const transcript=typeof q.transcript==='string'?q.transcript.trim():''
      if(!transcript||transcript.length>500||/\p{Cc}/u.test(transcript.replace(/[\r\n\t]/gu,'')))return {reason:'参考文本需填写 1 到 500 个字符。'}
      const audio=bytes(q.audio,720044),seconds=clipSeconds(audio,3,15)
      const previous=raw.sample?.id
      raw.sample={id:randomUUID(),seconds,transcript}
      commit({id:raw.sample.id,audio},previous)
    }else if(q.op==='sample-switch'&&raw.sample&&typeof q.enabled==='boolean'){
      if(q.enabled){
        if(!p.local.enabled||!p.local.model||!p.local.voice)return {reason:'请先保存本地合成模型和音色。'}
        get(raw.sample.id,true)
        raw.sample.service=service(p)
      }else delete raw.sample.service
      commit()
    }else if(q.op==='remove-sample'&&raw.sample){
      const previous=raw.sample.id
      delete raw.sample
      commit(undefined,previous)
    }else return {reason:'请核对操作、音频和素材授权。'}
    return open(p).view
  }
  function reference(p:MediaProfile){
    const {view,raw,get}=open(p)
    if(view.sample?.enabled&&raw.sample)return {audio:get(raw.sample.id,true).toString('base64'),transcript:raw.sample.transcript}
  }
  /** 仅从服务端完整配置续授权。脱敏后的 hasKey 无法证明密钥没有更换。 */
  function keepSample(before:MediaProfile,after:MediaProfile){
    if(!after.version||before.version===after.version||!canSynthesize(before)||!canSynthesize(after))return
    if(before.local.hasKey&&(!('key' in before.local)||!before.local.key))return
    if((before.local.speed??1)===(after.local.speed??1)&&isDeepStrictEqual(before.chat,after.chat))return
    if(!isDeepStrictEqual(fixedSettings(before),fixedSettings(after)))return
    const {view,raw,commit}=open(before)
    if(!view.sample?.enabled||!raw.sample)return
    raw.sample.service=service(after)
    commit()
  }
  /** 每次只交付独立乐谱，面板试听也必须使用本地合成。 */
  function score(channel:SongChannel|undefined,title:string,p:MediaProfile,epoch:AbortSignal){
    if(epoch.aborted||!canSynthesize(p)||channel!==undefined&&!canSpeak(p,channel))return
    const {scope,view,scores,singing,current}=open(p)
    if(!scope||channel!==undefined&&!singing[channel])return
    let name:string
    try{name=key(scoreTitle(title))}catch{return}
    const match=scores.find(s=>key(s.title)===name)
    if(!match)return 'missing' as const
    return {scope,id:hash(JSON.stringify([view.version,name])),epoch,current:()=>current(epoch),score:validateScore(match)}
  }
  function lookup(channel:SongChannel,title:string,p:MediaProfile,epoch:AbortSignal){
    const {scope,view,get,current}=open(p)
    if(!view.channels[channel]||!scope)return
    const match=view.songs.find(s=>key(s.title)===key(title))
    if(!match)return 'missing' as const
    return {scope,id:match.id,epoch,current:()=>current(epoch),load:()=>current(epoch)?get(match.id):undefined}
  }
  return {manage,reference,keepSample,score,lookup,view:(p:MediaProfile)=>open(p).view}
}
