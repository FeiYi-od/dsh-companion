import {useEffect,useRef,useState} from 'react'

type PlayState='idle'|'playing'|'paused'
type Tone={rate:number;pitch:number;volume:number}
type Mode='order'|'one'|'all'
type Reading={
  lines:readonly string[]
  index:number
  voice:SpeechSynthesisVoice
  tone:Tone
  mode:Mode
  paused:boolean
  item?:SpeechSynthesisUtterance
  timer?:number
}
const defaults:Tone={rate:1,pitch:1,volume:100}
const idle={state:'idle' as PlayState,index:0,finished:false}

// 保留连续标点和后引号。没有断句符的长段优先在逗号或空白处分段，避免切开代理对。
export function splitSentences(text:string){
  const lines:string[]=[]
  function append(part:string){
    const limit=180
    const sentence=part.trim()
    if(!sentence)return
    if(sentence.length<=limit){lines.push(sentence);return}
    const chars=Array.from(sentence)
    for(let start=0;start<chars.length;){
      let end=Math.min(start+limit,chars.length)
      if(end<chars.length){
        for(let i=end;i>start+limit/2;i--){
          if(/[\s，、,：:]/u.test(chars[i-1]!)){end=i;break}
        }
      }
      const line=chars.slice(start,end).join('').trim()
      if(line)lines.push(line)
      start=end
    }
  }
  const ends=/[\r\n]+|(?:[。？！!?；;…]|\.(?![a-z0-9]))[。？！!?；;….]*[”’」』）】》»'")\]]*/giu
  let start=0
  for(const match of text.matchAll(ends)){
    const end=match.index+match[0].length
    append(text.slice(start,end))
    start=end
  }
  append(text.slice(start))
  return lines
}

function preference(voice:SpeechSynthesisVoice){
  const chinese=/^zh(?:[-_]|$)/i.test(voice.lang)
  return (chinese?0:2)+(voice.default?0:1)
}

function speechFailure(code:string){
  switch(code){
    case 'NotAllowedError':case 'SecurityError':
    case 'not-allowed':return '浏览器禁止朗读，请检查本站的声音权限。'
    case 'voice-unavailable':case 'language-unavailable':return '所选音色暂不可用，请切换音色。'
    case 'canceled':case 'interrupted':return '系统朗读已中断，请重新试听。'
    case 'synthesis-unavailable':return '系统语音服务不可用，请检查系统语音设置。'
    case 'text-too-long':return '系统无法一次读完这段文字，请缩短后再试。'
    case 'audio-busy':case 'audio-hardware':return '播放设备不可用，请检查音频输出。'
    default:return '本机朗读失败，请换一个音色或检查系统语音设置。'
  }
}

function systemSpeech(){
  try{
    return typeof window!=='undefined'&&typeof SpeechSynthesisUtterance!=='undefined'
      ?window.speechSynthesis:undefined
  }catch{return null}
}

export function useSystemSpeech(){
  const [synth]=useState(systemSpeech)
  const [voices,setVoices]=useState<SpeechSynthesisVoice[]>([])
  const [selected,setSelected]=useState('')
  const [tone,setTone]=useState(defaults)
  const [mode,setMode]=useState<Mode>('order')
  const [playback,setPlayback]=useState(idle)
  const [error,setError]=useState('')
  const [voiceError,setVoiceError]=useState('')
  const active=useRef<Reading|null>(null)
  const voice=voices.find(v=>v.voiceURI===selected)??voices[0]

  // 先摘掉回调再取消。窗口共用系统队列，句间没有自己的语音时绝不 cancel。
  function release(){
    const run=active.current
    active.current=null
    if(!run||!synth)return
    window.clearTimeout(run.timer)
    const item=run.item
    if(!item)return
    item.onend=item.onerror=item.onpause=item.onresume=null
    try{
      synth.cancel()
      if(synth.paused)synth.resume()
    }catch{return '系统语音未能停止，请检查浏览器的声音权限。'}
  }
  function stop(){
    const issue=release()
    setPlayback(idle)
    if(issue)setError(issue)
  }
  useEffect(()=>{
    if(!synth)return
    const refresh=()=>{
      try{
        const local=synth.getVoices().filter(item=>item.localService)
        setVoices(local.sort((a,b)=>preference(a)-preference(b)))
        setVoiceError('')
        const run=active.current
        if(run&&!local.some(item=>item.voiceURI===run.voice.voiceURI)){
          stop()
          setError(speechFailure('voice-unavailable'))
        }
      }catch(error){
        stop()
        setVoices([])
        setVoiceError(speechFailure(error instanceof Error?error.name:''))
      }
    }
    refresh()
    synth.addEventListener?.('voiceschanged',refresh)
    return ()=>{
      synth.removeEventListener?.('voiceschanged',refresh)
      release()
    }
  },[synth])

  function show(run:Reading){
    setPlayback({state:run.paused?'paused':'playing',index:run.index,finished:false})
  }
  function fail(run:Reading,code:string){
    if(active.current!==run)return
    stop()
    setError(speechFailure(code))
  }
  function speak(run:Reading){
    if(!synth||active.current!==run||run.item||run.paused)return
    try{
      if(synth.speaking||synth.pending||synth.paused){
        stop()
        setError('系统语音正在使用中，请稍后再试。')
        return
      }
      const item=new SpeechSynthesisUtterance(run.lines[run.index]!)
      item.voice=run.voice
      item.lang=run.voice.lang
      item.rate=run.tone.rate
      item.pitch=run.tone.pitch
      item.volume=run.tone.volume/100
      const current=()=>active.current===run&&run.item===item
      item.onpause=()=>{
        if(current()&&synth.paused){run.paused=true;show(run)}
      }
      item.onresume=()=>{
        if(current()&&!synth.paused){run.paused=false;show(run)}
      }
      const finish=(code?:string)=>{
        if(!current())return
        run.item=undefined
        // 暂停可能晚于系统发出句末事件。释放空队列的暂停标志，保留本次朗读的暂停状态。
        try{
          if(run.paused&&synth.paused&&!synth.pending)synth.resume()
        }catch(error){fail(run,error instanceof Error?error.name:'');return}
        if(code){fail(run,code);return}
        if(run.mode!=='one')run.index++
        if(run.index===run.lines.length){
          if(run.mode!=='all'){
            active.current=null
            setPlayback({state:'idle',index:run.index-1,finished:true})
            return
          }
          run.index=0
        }
        show(run)
        // 等系统从上一句的结束事件退出。暂停、跳转、录音及卸载均可在此处截断续播。
        run.timer=window.setTimeout(()=>speak(run),0)
      }
      item.onerror=event=>finish(event.error||'unknown')
      item.onend=()=>finish()
      run.item=item
      synth.speak(item)
    }catch(error){
      run.item=undefined
      fail(run,error instanceof Error?error.name:'')
    }
  }
  function play(text:string|readonly string[],index=0,paused=false){
    const lines=typeof text==='string'?splitSentences(text):text
    if(!synth||!voice||!lines[index])return
    const issue=release()
    if(issue){setPlayback(idle);setError(issue);return}
    setError('')
    const run={lines,index,voice,tone,mode,paused}
    active.current=run
    show(run)
    speak(run)
  }
  function toggle(){
    const run=active.current
    if(!synth||!run)return
    run.paused=!run.paused
    show(run)
    try{
      if(!run.item)speak(run)
      else if(run.paused)synth.pause()
      else synth.resume()
    }catch(error){fail(run,error instanceof Error?error.name:'')}
  }
  function changeMode(value:string){
    if(value!=='one'&&value!=='all'&&value!=='order')return
    if(active.current)active.current.mode=value
    setMode(value)
  }
  const issue=synth===null?speechFailure('not-allowed'):
    !synth?'当前浏览器不支持系统朗读，可使用下方的模型合成。':
    voiceError||(!voice?'暂未检测到离线音色，请在系统语音设置中安装语音包，或使用模型合成。':error)
  return {voices,voice,tone,...playback,mode,changeMode,issue,play,toggle,stop,
    select:(uri:string)=>{setSelected(uri);setError('')},
    adjust:(key:keyof Tone,value:number)=>setTone(previous=>({...previous,[key]:value})),
    reset:()=>{setTone(defaults);setSelected('');setError('')},
  }
}
