import {useEffect,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {WebArtPanel} from './WebArtPanel.tsx'
import {prepareReferences} from './selfie-images.ts'
import type {WebArtRequest} from '../../../src/contracts/web-art.ts'

const bearer=location.hash.slice(1)
history.replaceState(null,'',location.pathname)
const request:WebArtRequest=async body=>{
  const r=await fetch('/action',{method:'POST',headers:{
    'Content-Type':'application/json','Authorization':'Bearer '+bearer
  },body:JSON.stringify(body),cache:'no-store',credentials:'omit',redirect:'error'})
  if(!r.ok)return {reason:'本地会话已失效，请重新启动电脑端网页生图。'}
  return r.json()
}
function Thumb({image,download}:{image:Blob;download?:boolean}){
  const [url,setUrl]=useState('')
  useEffect(()=>{
    const src=URL.createObjectURL(image);setUrl(src)
    return ()=>URL.revokeObjectURL(src)
  },[image])
  return download?<a href={url} download={'网页成图.'+image.type.split('/')[1]}><img alt="已导入成图" src={url}/> 保存成图</a>:<img alt="已选择的参考图" src={url}/>
}
function App(){
  const [prompt,setPrompt]=useState('')
  const [refs,setRefs]=useState<Blob[]>([])
  const [result,show]=useState<Blob|undefined>(undefined)
  const [busy,lock]=useState(false)
  const [error,warn]=useState('')
  async function add(files:File[]){
    if(busy||!files.length)return
    lock(true);warn('')
    try{
      const one=files[0]!
      if(files.length===1&&one.name.toLowerCase().endsWith('.json')){
        if(one.size>1600000)throw Error()
        const task=JSON.parse(await one.text())
        if(task.format!=='dsh-art-1'||typeof task.prompt!=='string'||task.prompt.length>3000||
          !Array.isArray(task.refs)||task.refs.length>3)throw Error()
        const raw=task.refs.map((x:unknown)=>{
          if(typeof x!=='string'||x.length>500000)throw Error()
          return new Blob([Uint8Array.from(atob(x),c=>c.charCodeAt(0))])
        })
        setRefs(await prepareReferences(raw,[],new AbortController().signal))
        setPrompt(task.prompt)
      }else{
        const next=await prepareReferences(files,refs,new AbortController().signal)
        setRefs([...refs,...next])
      }
    }catch{warn('请检查任务文件或图片。一次最多 3 张，支持 JPEG、PNG 和 WebP。')}
    finally{lock(false)}
  }
  return <main className="dshc-root wa-standalone">
    <header><span>陪伴空间　/　电脑端</span><h1>网页生图</h1></header>
    <section className="dshc-webart">
      <strong>准备画面</strong>
      <p>可导入自拍页导出的任务文件，或直接填写提示词并选择参考图。首张为主参考。</p>
      <textarea value={prompt} disabled={busy} {...{maxLength:3000,rows:4}} aria-label="提示词" placeholder="描述你想生成的画面…" onChange={e=>setPrompt(e.currentTarget.value)}/>
      <div className="wa-row"><input type="file" multiple disabled={busy} accept=".json,image/png,image/jpeg,image/webp" aria-label="导入任务或参考图"
        onChange={e=>{void add(Array.from(e.currentTarget.files??[]));e.currentTarget.value=''}}/>
        {refs.length>0&&<button type="button" disabled={busy} onClick={()=>setRefs([])}>移除参考图</button>}</div>
      <div className="wa-row">{refs.map((b,i)=><Thumb image={b} key={i}/>)}</div>
      {error&&<p role="alert">{error}</p>}
    </section>
    <WebArtPanel request={request} prompt={prompt} refs={refs} onImage={show} disabled={busy} standalone/>
    {result&&<section className="dshc-webart wa-result"><strong>预览与下载</strong><Thumb image={result} download/></section>}
    <p>此页面仅在本机运行。退出前保存需要的图片。关闭启动程序可结束服务。</p>
  </main>
}
createRoot(document.getElementById('root')!).render(<App/>)
