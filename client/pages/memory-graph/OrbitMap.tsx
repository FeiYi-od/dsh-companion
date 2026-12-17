import { paintDeepField } from './milky-way.ts'
import { useState,useEffect,useRef,useMemo } from 'react'
import type { StarNode } from './star-canvas.ts'
import type { OrbitTopic } from './orbit-topics.ts'
import { mountSystem } from './planet-system.ts'
import { drawMaterials, librarySeed, SUN } from './planet-library.ts'

export function OrbitMap({topics,topic,onTopic,onSelect,category,selected,motion,reducedMotion,onMotion}:{
  motion:boolean; reducedMotion:boolean; onMotion:()=>void
  topics:OrbitTopic[]; topic?:OrbitTopic;category:string;selected?:string
  onTopic:(id?:string)=>void;onSelect:(id?:string)=>void
}) {
  const field=useRef<HTMLCanvasElement|null>(null)
  useEffect(()=>{if(field.current)paintDeepField(field.current)},[])
  const [page,setPage]=useState(0)
  const [satellitePage,setSatellitePage]=useState(0)
  const space=useRef<HTMLDivElement|null>(null)
  const time=useRef(0)
  const [size,setSize]=useState(8)
  useEffect(()=>{
    const el=space.current
    if(!el)return
    const observer=new ResizeObserver(()=>{
      const next=el.clientWidth<420?4:8
      if(next===size)return
      setPage(p=>Math.floor(p*size/next))
      setSatellitePage(p=>Math.floor(p*size/next))
      setSize(next)
    })
    observer.observe(el)
    return ()=>observer.disconnect()
  },[size])
  const units=topic?topic.items:topics
  const pages=Math.ceil(units.length/size)
  const current=Math.max(0,Math.min(pages-1,topic?satellitePage:page))
  const items=units.slice(current*size,current*size+size)
  const [seed,setSeed]=useState(()=>librarySeed())
  const planetIndex=topic?topics.indexOf(topic):-1
  const systemKey=category+'|'+(topics[0]?.items[0]?.id??'')
  const planets=useMemo(()=>drawMaterials(seed,systemKey,topics.length),[seed,systemKey,topics.length])
  const center=planets[planetIndex]??SUN
  const animate=motion&&!reducedMotion&&!selected
  const count=items.length
  useEffect(()=>{
    if(!space.current)return
    const start=current*size
    const pool=topic?drawMaterials(seed,systemKey+'|'+topic.id,start+count,true):planets
    const ringIndex=topic?(planetIndex%8===1?0:-1):(start%8===0?2:-1)
    return mountSystem(space.current,center,pool.slice(start,start+count),ringIndex,time,animate)
  },[center,topic,current,size,count,animate,topics,seed,systemKey,planetIndex,planets])
  const pick=(item:OrbitTopic|StarNode)=>{
    if('items' in item){setSatellitePage(0);onTopic(item.id);onSelect(undefined)}
    else onSelect(item.id)
  }
  const name=(item:OrbitTopic|StarNode,i:number)=>('items' in item?'话题行星 ':'记忆卫星 ')+(current*size+i+1)
  return <section className="dshc-orbit" aria-label="记忆星系">
    <header><strong>{topic?(topic.basis==='话题归类'?topic.label+' · 行星':'话题行星'):'恒星系 · '+category}</strong>
      <span>{units.length} {topic?'颗记忆卫星':'个话题'}{topic?' · '+topic.basis:''}</span></header>
    <div className="dshc-orbit__space" ref={space}>
      <canvas className="dshc-orbit__sky" ref={field} aria-hidden="true"/>
      <canvas className="dshc-orbit__tracks" aria-hidden="true"/>
      <canvas className="dshc-orbit__planets" aria-hidden="true"/>
      {items.map((item,i)=>(
        <button type="button" key={item.id} className="dshc-orbit__body" onClick={()=>pick(item)}
          aria-pressed={selected===item.id} aria-label={name(item,i)}>
          <small>{'items' in item?item.items.length+' 条':'点击查看'}</small>
        </button>
      ))}
    </div>
    <footer>
      <div className="dshc-orbit__actions">
      {!topic&&<button type="button" onClick={()=>setSeed(librarySeed(true))}>换一批贴图</button>}
      {reducedMotion?<span>已按系统偏好暂停</span>:<button type="button" onClick={onMotion}>{motion?'暂停运动':'恢复运动'}</button>}
      </div>
      {topic?<button type="button" onClick={()=>{onTopic();onSelect()}}>← 返回恒星系</button>:<span>点行星看话题，点卫星读记忆</span>}
      {pages>1?<div><button type="button" disabled={current===0} onClick={()=> (topic?setSatellitePage:setPage)(current-1)}>上一组</button>
        <span>{current+1} / {pages}</span>
        <button type="button" disabled={current+1>=pages} onClick={()=> (topic?setSatellitePage:setPage)(current+1)}>下一组</button></div>:null}
    </footer>
  </section>
}
