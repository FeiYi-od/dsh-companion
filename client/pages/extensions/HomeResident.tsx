import {useId,useLayoutEffect,useRef,useState} from 'react'
import type {Room} from '../../../src/contracts/extensions.ts'
import {homes,type MapPoint} from '../../../src/contracts/map-packs.ts'
import {actions,anchor,homePack,responses,trip,type Action,type House,type Pose} from './home-activity.ts'
import {roomNames} from './map-geometry.ts'
import {measureWalk,redirect,walkClip,walkOpacity} from './resident-walk.ts'
import {createResidentPainter} from './resident-art.ts'
import {idleDelay,idleSequence,residentRate,type IdleFrame,type ResidentFrame} from './resident-frames.ts'
import {bindResidentInput,inputPose,residentHit,tailOnLeft,type PokeKind} from './resident-input.ts'
import {HelpBadge} from './HelpBadge.tsx'
import {petResponse} from './home-play.ts'

interface Scene {
  house:House
  room:Room
  action:Action
  motion:'auto'|'eco'|'off'
  preview:boolean
  reaction?:ResidentFrame['reaction']
}

// 只给当前房间的热点让位。靠墙时移向室内，已在人物旁边的只在窄屏微调。
function markerSide(house:House,room:Room){
  const pack=homes[house]
  const x=pack.points[pack.slots.indexOf(room)]![0]
  const dx=x-anchor(house,room)[0]
  if(x>=90&&dx>5)return
  if(dx>5)return 'clear'
  if(x>80||room==='desk')return 'left'
  if(x<=25||room==='bath')return 'right'
  return dx<0?'left':'right'
}

function startResident(button:HTMLButtonElement,canvas:HTMLCanvasElement,setPose:(pose:Pose)=>void,onArrive:(room:Room)=>void){
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)')
  const connection=(navigator as Navigator&{connection?:EventTarget&{saveData?:boolean}}).connection
  const compact=()=>scene.motion==='eco'||(navigator.hardwareConcurrency||8)<=4||connection?.saveData===true
  const still=()=>scene.motion==='off'||reduced.matches
  let visible=typeof IntersectionObserver==='undefined',disposed=false
  const active=()=>!disposed&&visible&&!document.hidden
  let scene:Scene,point:MapPoint
  let walk:{route:ReturnType<typeof measureWalk>;start:number;seconds:number;base:number;waiting:boolean;prepared?:Action}|undefined
  let time=0,travelled=0,left=false,taps=0,tapped=-Infinity
  let raf=0,timer=0,previous=0,impactTimer=0
  let gesture:ResidentFrame['gesture']
  let idle:IdleFrame|undefined,pressed=false
  const pose=():Pose=>walk?'walk':scene.action
  const painter=createResidentPainter(canvas,()=>walk?.waiting?sync():paint())

  function place(p:MapPoint){
    point=p
    button.style.setProperty('--resident-x',p[0]+'%')
    button.style.setProperty('--resident-y',p[1]+'%')
    const alpha=walk?walkOpacity(scene.house,p):1
    const opacity=alpha===1?'':String(alpha)
    if(button.style.opacity!==opacity)button.style.opacity=opacity
    const clip=walk?walkClip(scene.house,p):''
    if(clip||canvas.style.clipPath)canvas.style.clipPath=clip
  }
  function arrive(){
    walk=undefined
    const foot=anchor(scene.house,scene.room)
    left=scene.house==='nook'&&scene.room==='table'?false:foot[0]>50
    place(foot)
    setPose(scene.action)
    onArrive(scene.room)
  }
  function advance(){
    if(!walk)return
    const elapsed=time-walk.start
    const step=walk.route.at(elapsed,walk.seconds)
    travelled=walk.base+step.distance
    if(elapsed>=walk.seconds){arrive();return}
    left=step.left
    place(step.point)
  }
  // 精灵就绪时只重画当前帧，不重置走路进度，也不再启动一条帧循环。
  function paint(){
    if(!scene||!active())return
    const current=pose()
    const atLaptop=scene.house==='nook'&&scene.room==='desk'
    const tail=tailOnLeft(inputPose(current,scene.reaction),left)?'left':'right'
    if(button.dataset.tail!==tail)button.dataset.tail=tail
    painter.draw({pose:current,atLaptop,onSofa:scene.room==='lounge',time,distance:travelled,left,tapAge:time-tapped,taps,gesture,idle,reaction:scene.reaction,compact:compact(),still:still()})
  }
  function resize(){
    if(!scene||!active())return
    const ratio=Math.min(Math.max(compact()?1.5:2,window.devicePixelRatio||1),compact()?2:3)
    const size=Math.min(512,Math.max(1,Math.round(canvas.clientWidth*ratio)))
    if(canvas.width===size&&canvas.height===size)return false
    canvas.width=canvas.height=size
    return true
  }
  function onResize(){
    if(resize())paint()
  }
  // 和正常帧循环共用一个计时器。待机不推进互动时钟，不生成点击或日程事件。
  const canIdle=()=>observer!==null&&active()&&!still()&&!compact()&&!scene.preview&&!scene.reaction&&
    pose()==='idle'&&!pressed&&time-tapped>=2.05
  function waitForIdle(){
    if(!canIdle())return
    timer=window.setTimeout(()=>{
      if(!canIdle())return
      painter.prepareIdle(ok=>{
        if(!ok){waitForIdle();return}
        const steps=idleSequence(Math.random())
        let i=0
        function next(){
          const step=canIdle()?steps[i++]:undefined
          idle=step?.[0]
          paint()
          if(step)timer=window.setTimeout(next,step[1])
          else waitForIdle()
        }
        next()
      })
    },idleDelay(Math.random()))
  }
  function schedule(){
    const fps=residentRate(pose(),time-tapped<2.05,compact())
    if(fps===0){waitForIdle();return}
    timer=window.setTimeout(()=>{raf=window.requestAnimationFrame(frame)},1000/fps-8)
  }
  function frame(now:number){
    if(!active())return
    if(still()){sync();return}
    // 睡觉时可能每秒只画三次，低帧率下仍按实际秒数推进。
    time+=Math.max(0,Math.min(walk?160:500,now-previous))*.001
    previous=now
    advance()
    paint()
    schedule()
  }
  function pause(){
    window.cancelAnimationFrame(raf)
    window.clearTimeout(timer)
    painter.cancelIdle()
    idle=undefined
    previous=0
  }
  function press(value:boolean){
    if(pressed===value)return
    pressed=value
    if(pose()!=='idle'||time-tapped<2.05)return
    if(pressed){
      const restore=!!idle
      pause()
      if(restore)paint()
    }else waitForIdle()
  }
  function sync(){
    pause()
    button.dataset.moving=String(!disposed&&active()&&!still()&&!compact())
    if(disposed)return
    if(still()){
      time=0
      tapped=-Infinity
      if(!impactTimer)gesture=undefined
      arrive()
    }
    if(!active())return
    resize()
    if(walk&&walk.prepared!==scene.action){
      walk.prepared=scene.action
      painter.prepare(scene.action,scene.room==='lounge',scene.house==='nook'&&scene.room==='desk')
    }
    if(walk?.waiting){
      // 首次解码走路帧时留在原地，避免把睡姿、书桌或餐盘一起挪走。
      const ready=painter.walkReady()
      if(ready===undefined){
        // 资源卡住也要回到正确落点，不能占满一站回放。
        timer=window.setTimeout(()=>{if(walk?.waiting){arrive();sync()}},scene.preview?650:1200)
        return
      }
      if(ready)walk.waiting=false
      else arrive()
    }
    paint()
    if(!still()){
      previous=performance.now()
      schedule()
    }
  }
  function update(next:Scene){
    const old=scene
    scene=next
    if(old?.house!==scene.house||old.room!==scene.room||old.action!==scene.action){
      tapped=-Infinity
      gesture=undefined
      window.clearTimeout(impactTimer)
      impactTimer=0
    }
    if(still()){sync();return}
    if(!old||old.house!==scene.house){
      arrive()
    }else if(old.room!==scene.room||walk&&old.preview!==scene.preview){
      const path=walk?redirect(homePack(scene.house),point,scene.room):trip(scene.house,old.room,scene.room)
      if(path.length>1){
        const route=measureWalk(path,left)
        walk={route,start:time,seconds:route.seconds(scene.preview),base:travelled,waiting:true}
        setPose('walk')
        advance()
      }else arrive()
    }else if(!walk)setPose(scene.action)
    sync()
  }
  function tap(kind?:ResidentFrame['gesture']){
    const lines=responses[pose()]
    const knock={
      code:'键盘声停了一拍，她从屏幕后探出脑袋。',read:'她用指尖压住书页，抬头看了你一眼。',
      eat:'她鼓着腮帮，含糊地应了一声。',cook:'她举起汤勺，示意你先等一下。',
      wash:'手上全是泡沫，她甩了一颗小泡泡过来。',brush:'她顶着小毛巾，眨了眨眼。',
      idle:'呆毛弹了弹，谁在敲门呀？',walk:'她边走边朝你摆摆手。',sleep:'呆毛动了一下，她还在睡。',
    }
    const answer=kind==='pet'?petResponse(pose()):kind==='knock'?knock[pose()]:
      kind==='tail'?'尾鳍轻轻一摆，躲开了你的指尖。':lines[taps%lines.length]!
    const restore=!!impactTimer
    window.clearTimeout(impactTimer)
    impactTimer=0
    gesture=kind
    taps++
    if(still()){
      // 关闭动画时只展示一张敲击或摆尾提示帧，随后恢复，不启动动画时钟。
      if(kind==='knock'||kind==='tail'){
        impactTimer=window.setTimeout(()=>{
          impactTimer=0
          gesture=undefined
          paint()
        },650)
      }
      if(restore||impactTimer)paint()
    }else{
      tapped=time
      if(walk)paint()
      else sync()
    }
    return answer
  }
  const observer=typeof IntersectionObserver==='undefined'?null:new IntersectionObserver(entries=>{
    visible=entries.at(-1)?.isIntersecting===true
    sync()
  })
  const sizes=typeof ResizeObserver==='undefined'?null:new ResizeObserver(onResize)
  observer?.observe(canvas)
  sizes?.observe(canvas)
  window.addEventListener('resize',onResize)
  document.addEventListener('visibilitychange',sync)
  reduced.addEventListener('change',sync)
  connection?.addEventListener?.('change',sync)
  const hit=(x:number,y:number)=>residentHit(inputPose(pose(),scene.reaction),left,x,y)
  return {update,tap,press,hit,dispose(){
    disposed=true
    pause()
    window.clearTimeout(impactTimer)
    observer?.disconnect()
    sizes?.disconnect()
    window.removeEventListener('resize',onResize)
    document.removeEventListener('visibilitychange',sync)
    reduced.removeEventListener('change',sync)
    connection?.removeEventListener?.('change',sync)
    painter.dispose()
  }}
}

export function HomeResident({house,room,action,motion,preview,onTap,onCare,onPoke,onHelp,helping,signal,reaction,onArrive}:Scene&{
  onTap:(response:string)=>void
  onCare?:(()=>void)|undefined
  onArrive?:((room:Room)=>void)|undefined
  onHelp?:(()=>void)|undefined
  helping?:boolean|undefined
  onPoke?:((kind:PokeKind)=>void)|undefined
  signal?:{kind:'pet'|'cheer'}|undefined
}){
  const description=useId()
  const button=useRef<HTMLButtonElement|null>(null)
  const canvas=useRef<HTMLCanvasElement|null>(null)
  const actor=useRef<ReturnType<typeof startResident>|null>(null)
  const [pose,setPose]=useState<Pose>(action)
  useLayoutEffect(()=>{
    const el=button.current!
    function key(e:KeyboardEvent){
      if(!onHelp||e.key.toLowerCase()!=='f'||e.isComposing||e.altKey||e.ctrlKey||e.metaKey)return
      e.preventDefault()
      if(!e.repeat&&pose!=='walk')onHelp()
    }
    el.addEventListener('keydown',key)
    return ()=>el.removeEventListener('keydown',key)
  },[onHelp,pose])
  const previous=useRef(signal)
  const callbacks=useRef({onTap,onCare,onPoke,onArrive})
  useLayoutEffect(()=>{callbacks.current={onTap,onCare,onPoke,onArrive}},[onTap,onCare,onPoke,onArrive])
  useLayoutEffect(()=>{
    actor.current=startResident(button.current!,canvas.current!,setPose,room=>callbacks.current.onArrive?.(room))
    return ()=>{actor.current?.dispose();actor.current=null}
  },[])
  useLayoutEffect(()=>{
    actor.current?.update({house,room,action,motion,preview,reaction})
  },[house,room,action,motion,preview,reaction])

  useLayoutEffect(()=>{
    if(previous.current===signal)return
    previous.current=signal
    if(!signal||!actor.current)return
    const message=actor.current.tap(signal.kind)
    if(signal.kind==='pet')onTap(message)
  },[signal,onTap])
  useLayoutEffect(()=>bindResidentInput(button.current!,{
    hit:(x,y)=>actor.current!.hit(x,y),
    press:value=>actor.current?.press(value),
    send(input){
      const {onTap,onCare,onPoke}=callbacks.current
      if(!actor.current)return
      // 未接入分区互动的调用方保留原来的打招呼和摸头反馈。
      const kind=input==='pet'||onPoke?input:'tap'
      onTap(actor.current.tap(kind==='tap'?undefined:kind))
      if(button.current?.dataset.pose==='walk')return
      if(kind==='pet')onCare?.()
      else onPoke?.(kind)
    },
  }),[])
  const activity=reaction==='awake'?'刚被吵醒':reaction==='annoyed'?'想安静一会儿':pose==='walk'?`正走向${roomNames[room]}`:`正在${roomNames[room]}${pose==='idle'?'休息':actions[pose][0]}`
  const hint=onPoke?'轻点打招呼，点头或尾巴互动。来回划过头顶、轻拖或长按摸头。H 摸头，K 敲头，F 帮忙。':'点一下打招呼，长按摸摸头。'
  return <button ref={button} type="button" className="dshc-home-resident" aria-label="和角色打招呼" aria-describedby={description}
    aria-keyshortcuts={onPoke?'H K F Enter Space':'H Enter Space'} data-pose={pose} data-seated={inputPose(pose,reaction)==='seated'}
    data-room={room} data-marker={markerSide(house,room)}>
    <canvas ref={canvas} aria-hidden="true"/>
    {helping&&pose!=='walk'?<HelpBadge action={action}/>:null}
    <span id={description} hidden>大肥鱼{activity}。{hint}</span>
  </button>
}
