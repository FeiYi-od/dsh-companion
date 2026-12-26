import {useLayoutEffect,useRef,useState} from 'react'
import type {LabCapabilities,LabCommand,VoiceLibrary} from '../../../src/contracts/voice-lab.ts'
import {Button,Slider} from '../../design-system/components/index.ts'
import {GuideDetail} from '../../components/PageGuide.tsx'
import {encode} from './media-encode.ts'
import type {useMediaEngine} from './MediaEngine.tsx'
import {helperNotice,VoiceDevice} from './VoiceDevice.tsx'
import {fishyId,localSpeakers} from './voice-speakers.ts'
import {PersonalVoice} from './PersonalVoice.tsx'
import {SingingMix} from './SingingMix.tsx'
import {LiveSinging} from './LiveSinging.tsx'

type Props={
  engine:ReturnType<typeof useMediaEngine>
  source?:Blob|undefined
  disabled:boolean
  onPlay:()=>void
  Player:(props:{blob:Blob;label:string;download?:boolean})=>ReturnType<typeof PersonalVoice>
}
type Panel='personal'|'song'
const binary=(text:string,type:string)=>new Blob([Uint8Array.from(atob(text),c=>c.charCodeAt(0))],{type})
const validLength=(wav:Blob)=>wav.size>=48044&&wav.size<=2400044
const failure=(e:unknown)=>e instanceof Error?e.message:'操作未完成，请重新读取。'

export function VoiceLab({engine,source,disabled,onPlay,Player}:Props){
  const [panel,setPanel]=useState<Panel|undefined>(undefined)
  const [library,setLibrary]=useState<VoiceLibrary|undefined>(undefined)
  const [caps,setCaps]=useState<LabCapabilities|undefined>(undefined)
  const [voice,setVoice]=useState('')
  const [picked,setPicked]=useState<number|undefined>(undefined)
  const speakers=!engine.fishVoice&&caps?localSpeakers(caps,picked===undefined?engine.local.voice:String(picked)):undefined
  const speaker=speakers?.selected??0
  const [pitch,setPitch]=useState(0)
  const [permit,setPermit]=useState(false)
  const [converting,setConverting]=useState(false)
  const [mix,setMix]=useState<Blob|undefined>(undefined)
  const [title,setTitle]=useState('')
  const [allow,setAllow]=useState(false)
  const [track,setTrack]=useState<{audio:Blob;id:string}|undefined>(undefined)
  const [confirmId,setConfirmId]=useState('')
  const [notice,setNotice]=useState('')
  const [error,setError]=useState('')
  const [working,setWorking]=useState<LabCommand['op']|''>('')
  const [visited,setVisited]=useState(false)
  const player=useRef<HTMLDivElement|null>(null)
  const sequence=useRef(0)
  const pending=useRef(false)
  const lock=disabled||!!working||converting
  const canInspect=panel&&engine.local.enabled&&engine.local.hasKey
  async function perform(command:LabCommand,success=''){
    if(pending.current)throw Error('请等待上一次操作完成。')
    const turn=++sequence.current
    pending.current=true
    setWorking(command.op);setError('');setNotice('');setConfirmId('')
    try{
      if(command.op==='sing-preview')onPlay()
      const result=await engine.lab(command,library?.version)
      if(turn!==sequence.current)return
      if(command.op==='sing-preview'){
        if(result.status!=='clip'||!result.audio)throw Error('未收到试唱音频，请重新试唱。')
        return binary(result.audio,'audio/wav')
      }
      if(result.status==='library'){
        setLibrary(result)
        if(command.op==='save-song'){setAllow(false);setTitle('')}
        if(command.op==='remove-song'&&command.idSong===track?.id)setTrack(undefined)
        if(command.op==='view')setTrack(undefined)
      }else if(result.status==='capabilities'){
        setCaps(result);setVoice(result.voices[0]??'');setPermit(false)
      }else if(result.status==='clip'&&command.op==='play-song'){
        onPlay()
        setTrack({id:command.idSong,audio:binary(result.audio,'audio/wav')})
      }else if(result.status==='helper'&&result.zip.startsWith('UEs')){
        const link=document.createElement('a')
        link.href=URL.createObjectURL(binary(result.zip,'application/zip'))
        link.download='本地声线工坊.zip'
        link.click()
        window.setTimeout(()=>URL.revokeObjectURL(link.href),3000)
      }else throw Error('请更新插件并刷新。')
      setNotice(success)
      if(result.status==='library')return result
    }catch(e){
      if(turn===sequence.current)throw e
    }finally{
      if(turn===sequence.current){pending.current=false;setWorking('')}
    }
  }
  async function request(command:LabCommand,success='',propagate=false){
    try{await perform(command,success)}
    catch(e){
      if(command.op==='inspect'){setCaps(undefined);setPermit(false)}
      setError(failure(e))
      if(propagate)throw e
    }
  }
  useLayoutEffect(()=>{
    setCaps(undefined);setPicked(undefined);setPermit(false);setLibrary(undefined);setTrack(undefined)
    setError('');setNotice('');setAllow(false)
    if(visited)void request({op:'view'})
    return ()=>{sequence.current++;pending.current=false}
  },[engine.version,visited])
  function switchTo(next:Panel){
    onPlay()
    setVisited(true);setPanel(current=>current===next?undefined:next)
    setConfirmId('');setNotice('');setError('')
  }
  function changeMix(audio?:Blob){setMix(audio);setAllow(false);setNotice('')}
  async function convert(audio:Blob){
    if(!library||!permit||!voice||!validLength(audio))throw Error('请选择 1 至 50 秒的干声。')
    setConverting(true)
    try{return await engine.convert(audio,voice,pitch,library.version)}
    finally{setConverting(false);setPermit(false)}
  }
  return <div className="dshc-lab">
    <section className="dshc-voice-card" aria-label="声线与歌声">
      <div className="dshc-voice-bar">
        <div className="dshc-voice-row">
          <h2>声线与歌声</h2>
          {library?.sample?.enabled&&<span className="dshc-voice-status">个人声线已启用</span>}
        </div>
        <div className="dshc-voice-row">
          {(['personal','song'] as const).map(k=><Button key={k} disabled={lock} aria-expanded={panel===k}
            variant={panel===k?'primary':'secondary'} onClick={()=>switchTo(k)}>{k==='personal'?'个人声线':'歌声工坊'}</Button>)}
        </div>
      </div>
      {library&&<div hidden={panel!=='song'}>
        <LiveSinging library={library} disabled={lock} perform={perform} Player={Player}/>
      </div>}
      {!engine.fishVoice&&<VoiceDevice stamp={engine.deviceStamp} disabled={lock} ready={!!engine.local?.enabled&&engine.local.hasKey}
        choose={caps=>engine.chooseDevice(caps,picked)} request={async (op,fishy)=>{
          if(op==='helper'){await request({op:'helper'},helperNotice,true);return}
          const report=await engine.lab({op,...(op==='install'&&fishy===true?{fishy:true as const}:{})})
          if(report.status!=='device')throw Error('请更新本地工坊。')
          return report
        }}/>}
      {panel&&<>
        <div className="dshc-voice-bar">
          <div className="dshc-voice-row">
            <Button size="sm" disabled={lock||!canInspect} onClick={()=>void request({op:'inspect'})}>检测声线服务</Button>
            <Button size="sm" disabled={lock} onClick={()=>void request({op:'view'},'资料已刷新')}>刷新资料</Button>
          </div>
          {converting?<Button onClick={engine.cancel}>取消换声</Button>:caps?
            <span role="status">{[caps.vits&&'CPU 合成',caps.clone&&'音色克隆',caps.asr&&'语音识别',caps.convert&&'歌声转换'].filter(Boolean).join(' · ')||'服务未加载模型'}</span>:
            <small>{canInspect?'尚未检测本地服务':'使用克隆或换声需配置本地服务与密钥'}</small>}
        </div>
        {speakers?.fishy&&<small>首选鱼鱼酱（187），免训练，装好后可离线合成中文。仅限个人非商用。可改选自带音色，或在「配置模型」中填写自训模型和音色 ID。</small>}
        {caps&&speakers&&<div className="dshc-voice-row">
          {caps.vits&&(speakers.numbered>0||speakers.fishy)&&(!engine.local.model||engine.local.model==='sherpa-vits')?
            <label>本地音色 <select aria-label="本地音色编号" disabled={lock} value={speaker} onChange={e=>setPicked(Number(e.target.value))}>
              {speakers.fishy&&<optgroup label="首选 · 免训练">
                <option value={fishyId}>鱼鱼酱 · {fishyId}</option>
              </optgroup>}
              {Array.from({length:speakers.numbered},(_,n)=><option value={n} key={n}>VITS · {n}</option>)}
            </select></label>:null}
          {(((caps.clone||caps.vits)&&!engine.local.model)||(caps.asr&&!engine.local.asr)||(caps.vits&&engine.local.model==='sherpa-vits'&&String(speaker)!==engine.local.voice))&&
            <Button size="sm" disabled={lock} onClick={()=>engine.applyLab(caps,speaker)}>按检测结果补全模型设置</Button>}
        </div>}
        <GuideDetail title="安装本地工坊">解压本地声线工坊.zip，运行 python start.py。在「配置模型」启用「本机或局域网」，保存地址与访问密钥。模型和音色可先留空。检测后可补全设置并确认保存。ZIP 不含模型，未安装也可用浏览器混音。</GuideDetail>
      </>}
      {working&&working!=='sing-preview'&&<span role="status">正在读取或保存…</span>}
      {error&&<span role="alert">{error}</span>}
      {notice&&<span role="status">{notice}</span>}
    </section>
    {library&&<>
      <div hidden={panel!=='personal'}>
        <PersonalVoice library={library} source={source} disabled={lock} clone={!!caps?.clone}
          save={async(audio,transcript)=>request({op:'save-sample',audio:await encode(audio),transcript,consent:true},'声线已保存，启用后用于本地合成。',true)}
          toggle={enabled=>request({op:'sample-switch',enabled},enabled?'已启用个人声线':'已关闭个人声线',true)}
          remove={()=>request({op:'remove-sample'},'已移除声线',true)}/>
      </div>
      <div className="dshc-lab-stack" hidden={panel!=='song'}>
        <section className="dshc-voice-card" aria-label="已有录音">
          <h2>已有录音 · {library.songs.length} / 20</h2>
          {!library.songs.length&&<p>还没有录音。展开制作工具，混音后可保存片段。</p>}
          {library.songs.map(song=><div key={song.id} className="dshc-lab-song">
            <div className="dshc-voice-bar">
              <div><strong>{song.title}</strong> · {song.seconds} 秒</div>
              <div className="dshc-voice-row">
                <Button size="sm" disabled={lock} onClick={()=>void request({op:'play-song',idSong:song.id})}>打开试听</Button>
                {confirmId===song.id?<><Button size="sm" disabled={lock} onClick={()=>void request({op:'remove-song',idSong:song.id},'已移除录音')}>确认移除</Button>
                  <Button size="sm" disabled={lock} onClick={()=>setConfirmId('')}>取消</Button></>:
                  <Button size="sm" disabled={lock} onClick={()=>setConfirmId(song.id)}>移除</Button>}
              </div>
            </div>
            {track?.id===song.id&&<Player blob={track.audio} label={song.title} download/>}
          </div>)}
        </section>
        <details className="dshc-lab-tools" onToggle={e=>{
          if(!e.currentTarget.open)player.current?.querySelector('audio')?.pause()
        }}>
          <summary>制作工具 · 换声、混音与片段</summary>
          <div className="dshc-lab-stack">
            {caps?.convert&&<section className="dshc-voice-card" aria-label="歌声转换">
              <div className="dshc-lab-options">
                <label>歌声音色 <select value={voice} disabled={lock} onChange={e=>{setVoice(e.target.value);setPermit(false)}}>
                  {caps.voices.map(v=><option key={v}>{v}</option>)}</select></label>
                <Slider label="移调" min={-12} max={12} unit=" 半音" value={pitch} disabled={lock} onChange={setPitch}/>
              </div>
              <label><input type="checkbox" checked={permit} disabled={lock} onChange={e=>setPermit(e.target.checked)}/> 我有权使用该音色和干声，同意本次发送选段到本地工坊换声</label>
            </section>}
            <SingingMix disabled={lock} onEdit={()=>changeMix()} onRender={changeMix}
              {...(permit&&caps?.convert?{onVocal:convert}:{})} onPlay={()=>{
                onPlay()
                void player.current?.querySelector('audio')?.play().catch(()=>setError('请使用成品播放器试听。'))
              }}/>
            {mix&&<section ref={player} className="dshc-voice-card" aria-label="混音成品">
              <h2>混音成品</h2>
              <Player blob={mix} label="混音成品" download/>
              {validLength(mix)?<>
                <div className="dshc-voice-row">
                  <input type="text" aria-label="歌名" placeholder="输入歌名" disabled={lock} maxLength={48} value={title} onChange={e=>setTitle(e.target.value)}/>
                  <Button variant="primary" disabled={lock||!allow||!title.trim()||library.songs.length>=20}
                    onClick={async()=>{try{await request({op:'save-song',title:title.trim(),consent:true,audio:await encode(mix)},'已保存录音')}catch(e){setError(failure(e))}}}>保存录音</Button>
                </div>
                <label><input type="checkbox" disabled={lock} checked={allow} onChange={e=>setAllow(e.target.checked)}/> 我有权保存此成品</label>
              </>:<p>仅可保存 1 至 50 秒的录音片段，可直接下载较长的混音。</p>}
            </section>}
          </div>
        </details>
      </div>
    </>}
  </div>
}
