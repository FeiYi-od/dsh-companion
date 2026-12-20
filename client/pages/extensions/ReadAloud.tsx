import {useEffect,useMemo,useRef} from 'react'
import {GuideDetail} from '../../components/PageGuide.tsx'
import {Button,Progress,Segmented,Slider,Textarea} from '../../design-system/components/index.ts'
import {splitSentences,type useSystemSpeech} from './voice-speech.ts'

type Props={
  speech:ReturnType<typeof useSystemSpeech>
  text:string
  onChange:(text:string)=>void
  recording:boolean
  pausePlayers:()=>void
}

const modes=[
  {value:'order',label:'顺序播放'},
  {value:'one',label:'单句重复'},
  {value:'all',label:'全文循环'},
]

export function ReadAloud({speech,text,onChange,recording,pausePlayers}:Props){
  const lines=useMemo(()=>splitSentences(text),[text])
  const list=useRef<HTMLOListElement|null>(null)
  const {state,index,finished}=speech
  const playing=state!=='idle'
  const disabled=recording||!speech.voice||!lines.length

  // 只滚动分句列表，避免跟读时把整页或键盘焦点带走。
  useEffect(()=>{
    const host=list.current
    const row=host?.children[index]
    if(!host||!(row instanceof HTMLElement))return
    const top=row.offsetTop
    const bottom=top+row.offsetHeight
    if(top<host.scrollTop||bottom>host.scrollTop+host.clientHeight){
      host.scrollTop=top
    }
  },[index,lines])

  function start(at?:number){
    if(disabled)return
    pausePlayers()
    speech.play(lines,at,at!==undefined&&state==='paused')
  }

  return <>
    <div className="dshc-voice-columns">
      <div className="dshc-voice-fields">
        <label>试听文本
          <Textarea aria-label="试听文本" rows={5} value={text} placeholder="输入想听的文字"
            onChange={event=>{
              if(playing||finished)speech.stop()
              onChange(event.target.value)
            }}/>
        </label>
        <GuideDetail title="分句朗读">按句末标点或换行分句，长句会分段。点选字幕可从该句开始，暂停时跳句后点“继续”播放。修改文本会停止朗读，重新试听会从头开始。</GuideDetail>
      </div>
      <div className="dshc-voice-fields">
        <label>系统音色
          <select className="dshc-input" aria-label="系统音色" value={speech.voice?.voiceURI??''} disabled={!speech.voices.length}
            onChange={event=>speech.select(event.target.value)}>
            {!speech.voices.length?<option value="">暂无本机音色</option>:null}
            {speech.voices.map(voice=><option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} · {voice.lang}</option>)}
          </select>
        </label>
        <div className="dshc-voice-tuning">
          <Slider label="语速" value={speech.tone.rate} min={.5} max={2} step={.1} unit="×" onChange={n=>speech.adjust('rate',n)}/>
          <Slider label="音高" value={speech.tone.pitch} min={.5} max={2} step={.1} onChange={n=>speech.adjust('pitch',n)}/>
          <Slider label="音量" value={speech.tone.volume} min={0} max={100} unit="%" onChange={n=>speech.adjust('volume',n)}/>
        </div>
        <div className="dshc-voice-bar">
          <small>调整后重新试听生效</small>
          <Button size="sm" variant="ghost" onClick={speech.reset}>恢复默认</Button>
        </div>
      </div>
    </div>
    {speech.issue?<p role="status">{speech.issue}</p>:null}
    <div className="dshc-voice-bar dshc-read-controls">
      <div className="dshc-voice-row">
        <Button variant="primary" disabled={disabled} onClick={()=>start()}>{playing?'重新试听':'本机试听'}</Button>
        <Button disabled={disabled||index===0} onClick={()=>start(index-1)}>上一句</Button>
        <Button disabled={!playing||recording} onClick={speech.toggle}>{state==='paused'?'继续':'暂停'}</Button>
        <Button disabled={disabled||index>=lines.length-1} onClick={()=>start(index+1)}>下一句</Button>
        <Button variant="ghost" disabled={!playing} onClick={speech.stop}>停止</Button>
      </div>
      <Segmented as="radiogroup" size="sm" label="播放方式" options={modes} value={speech.mode} onChange={speech.changeMode}/>
    </div>
    {lines.length>0?<div className="dshc-read-stage">
      <div className="dshc-read-caption">
        <Progress label="朗读进度" value={playing||finished?index+1:0} max={lines.length} unit={' / '+lines.length+' 句'}/>
        <div role="group" aria-label="当前句字幕">{lines[index]}</div>
      </div>
      {lines.length>1?<ol ref={list} className="dshc-read-lines" aria-label="分句列表">
        {lines.map((line,i)=><li key={i}>
          <button type="button" disabled={disabled} aria-current={index===i?'step':undefined} onClick={()=>start(i)}>
            <span>{String(i+1).padStart(2,'0')}</span>
            <span>{line}</span>
          </button>
        </li>)}
      </ol>:null}
    </div>:null}
  </>
}
