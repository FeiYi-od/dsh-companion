import { paintDeepField } from './milky-way.ts'
import { useState,useEffect,useRef } from 'react'
import type { StarNode } from './star-canvas.ts'
import type { OrbitTopic } from './orbit-topics.ts'
const colors=['var(--lg-orbit-69def6)','var(--lg-orbit-ffad7c)','var(--lg-orbit-b1a0ff)','var(--lg-orbit-78e5bd)','var(--lg-orbit-fc9bc4)','var(--lg-orbit-e9ce86)']
export function OrbitMap({topics,topic,onTopic,onSelect,category,selected}:{
  topics:OrbitTopic[]; topic?:OrbitTopic;category:string;selected?:string
  onTopic:(id?:string)=>void;onSelect:(id?:string)=>void
}) {
  const field=useRef<HTMLCanvasElement|null>(null)
  useEffect(()=>{if(field.current)paintDeepField(field.current)},[])
  const [page,setPage]=useState(0)
  const [satellitePage,setSatellitePage]=useState(0)
  const size=8
  const units=topic?topic.items:topics
  const pages=Math.ceil(units.length/size)
  const current=Math.max(0,Math.min(pages-1,topic?satellitePage:page))
  const items=units.slice(current*size,current*size+size)
  const pick=(item:OrbitTopic|StarNode)=>{
    if('items' in item){setSatellitePage(0);onTopic(item.id);onSelect(undefined)}
    else onSelect(item.id)
  }
  const name=(item:OrbitTopic|StarNode,i:number)=>('items' in item?'话题行星 ':'记忆卫星 ')+(current*size+i+1)
  return <section className="dshc-orbit" aria-label="记忆星系">
    <header><strong>{topic?(topic.basis==='话题归类'?topic.label+' · 行星':'话题行星'):'恒星系 · '+category}</strong>
      <span>{units.length} {topic?'颗记忆卫星':'个话题'}{topic?' · '+topic.basis:''}</span></header>
    <div className="dshc-orbit__space">
      <canvas ref={field} aria-hidden="true"/>
      <svg viewBox="0 0 600 400" preserveAspectRatio="none" aria-hidden="true">
        {[1,0.68,0.42].map(k=><ellipse key={k} cx="300" cy="200" rx={216*k} ry={147*k} fill="none" stroke="var(--lg-orbit-a7cdff)" strokeOpacity=".25" strokeDasharray={k===1?'none':'4 6'}/>)}
      </svg>
      <div className={'dshc-orbit__sun'+(topic?' is-planet':'')}><b/></div>
      {items.map((item,i)=>{
        const angle=(i/items.length)*Math.PI*2-Math.PI/2+0.14
        const orbit=([1,0.68,1,0.42,1,0.68,1,0.68] as const)[i]??1
        return <button type="button" key={item.id} className="dshc-orbit__body" onClick={()=>pick(item)}
          title={name(item,i)} aria-pressed={selected===item.id} aria-label={name(item,i)}
          style={{left:50+orbit*36*Math.cos(angle)+'%',top:50+orbit*36.75*Math.sin(angle)+'%',color:colors[i%colors.length]}}>
          <b style={{width:topic?17:Math.min(52,24+Math.sqrt((item as OrbitTopic).items.length)*4)+'px'}}/>
          <small>{'items' in item?item.items.length+' 条':'点击查看'}</small>
        </button>
      })}
    </div>
    <footer>
      {topic?<button type="button" onClick={()=>{onTopic();onSelect()}}>← 返回恒星系</button>:<span>点行星进入话题，点卫星查看记忆</span>}
      {pages>1?<div><button type="button" disabled={current===0} onClick={()=> (topic?setSatellitePage:setPage)(current-1)}>上一组</button>
        <span>{current+1} / {pages}</span>
        <button type="button" disabled={current+1>=pages} onClick={()=> (topic?setSatellitePage:setPage)(current+1)}>下一组</button></div>:null}
    </footer>
  </section>
}
