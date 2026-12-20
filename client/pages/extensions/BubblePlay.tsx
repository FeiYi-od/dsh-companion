import {useEffect,useLayoutEffect,useRef,useState} from 'react'

// 每颗占一列，泡泡上下浮动时点击区域保持不动。
const spots=[
  [10,51,89],[30,16,77],[50,64,95],[70,39,81],[90,80,88],
] as const

function watchLayer(layer:HTMLDivElement){
  const world=layer.parentElement!
  let visible=typeof IntersectionObserver==='undefined'
  function arrange(){
    if(!visible||document.hidden)return
    const resident=world.querySelector<HTMLElement>('.dshc-home-resident')
    if(!resident||resident.dataset.pose==='walk')return
    const slots=Array.from(layer.querySelectorAll<HTMLElement>('.dshc-bubble-slot'))
    for(const slot of slots)delete slot.dataset.side
    const actor=resident.getBoundingClientRect()
    const area=layer.getBoundingClientRect()
    const side=actor.top+actor.bottom<area.top+area.bottom?'bottom':'top'
    const blocked=slots.filter(slot=>{
      const box=slot.getBoundingClientRect()
      return box.right>actor.left&&box.left<actor.right&&box.bottom>actor.top&&box.top<actor.bottom
    })
    for(const slot of blocked)slot.dataset.side=side
  }
  function sync(){
    layer.dataset.active=String(visible&&!document.hidden)
    arrange()
  }
  const observer=typeof IntersectionObserver==='undefined'?null:new IntersectionObserver(entries=>{
    visible=entries.at(-1)?.isIntersecting===true
    sync()
  })
  // 切换住宅时角色节点也会更换。只监听底图与姿态，不跟踪走路的逐帧坐标。
  const poses=new MutationObserver(arrange)
  poses.observe(world,{subtree:true,attributes:true,attributeFilter:['data-pose','data-art']})
  const sizes=typeof ResizeObserver==='undefined'?null:new ResizeObserver(arrange)
  sizes?.observe(layer)
  observer?.observe(layer)
  document.addEventListener('visibilitychange',sync)
  sync()
  return ()=>{
    observer?.disconnect()
    poses.disconnect()
    sizes?.disconnect()
    document.removeEventListener('visibilitychange',sync)
  }
}

export function BubblePlay({motion,onFinish}:{motion:'auto'|'eco'|'off';onFinish:()=>void}){
  const layer=useRef<HTMLDivElement|null>(null)
  const finished=useRef(false)
  const [popped,setPopped]=useState<number[]>([])
  useLayoutEffect(()=>watchLayer(layer.current!),[])
  useEffect(()=>{
    if(popped.length!==spots.length||finished.current)return
    finished.current=true
    onFinish()
  },[popped.length,onFinish])

  function pop(index:number,button:HTMLButtonElement){
    if(button.matches(':focus-visible')){
      const remaining=Array.from(layer.current!.querySelectorAll('button'))
      if(remaining.length>1)remaining[(remaining.indexOf(button)+1)%remaining.length]?.focus()
    }
    setPopped(previous=>previous.includes(index)?previous:[...previous,index])
  }

  return <div ref={layer} className="dshc-bubble-play" data-motion={motion} role="group" aria-label="戳泡泡">
    {spots.map(([x,y,size],i)=><div key={i} className="dshc-bubble-slot"
      style={{left:x+'%','--bubble-y':y+'%','--bubble-size':size+'%','--bubble-delay':-i*1.37+'s'}}>
      {popped.includes(i)?<span className="dshc-bubble-splash" aria-hidden="true"/>:
        <button type="button" className="dshc-bubble-target" aria-label={`戳破泡泡 ${i+1}`}
          onKeyDown={event=>{if(event.repeat&&event.key==='Enter')event.preventDefault()}}
          onClick={event=>pop(i,event.currentTarget)}>
          <span className="dshc-bubble-orb" aria-hidden="true"/>
        </button>}
    </div>)}
    <span className="dshc-bubble-progress" role="status" aria-atomic="true">
      <span className="dshc-sr-only">已戳破 {popped.length} 个泡泡，还剩 {spots.length-popped.length} 个</span>
      <span aria-hidden="true">{popped.length} / {spots.length}</span>
    </span>
  </div>
}
