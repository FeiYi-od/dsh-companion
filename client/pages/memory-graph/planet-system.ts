import { createSphere, loadAtlases } from './planet-surface.ts'
import { MOON, SUN } from './planet-library.ts'

const TAU=2*Math.PI
const tilt=-0.16
// Opposite pairs share a track. Shorter orbital periods nearer the star.
export function orbitLayout(width:number,height:number,count:number,seconds:number,moons:boolean) {
  const narrow=width<420&&count<=4
  const a=width*(narrow?0.355:0.414), b=height*(narrow?0.39:0.405)
  const unit=Math.min(a,b)
  const tracks=narrow?[0.52,1]:[0.38,0.69,1]
  const lanes=narrow?[1,0,1,0]:[1,2,1,0,2,1,2,0]
  const phases=narrow?[-1.13,0.47,2.01,3.61]:[3.58,0.47,5.6,0.49,2.52,1.62,4.55,3.82]
  const center=Math.max(14,unit*(moons?(narrow?0.245:0.225):0.196))
  const bodies=Array.from({length:count},(_,i)=>{
    const lane=lanes[i]!
    const distance=tracks[lane]!
    const period=(moons?112:165)*distance**1.5
    const phase=phases[i]!+seconds*TAU/period
    const ex=a*distance*Math.cos(phase),ey=b*distance*Math.sin(phase)
    const dx=ex*Math.cos(tilt)-ey*Math.sin(tilt)
    const dy=ey*Math.cos(tilt)+ex*Math.sin(tilt)
    const depth=Math.sin(phase)
    const base=narrow?0.158:([0.085,0.126,0.143][lane]!)
    const radius=Math.max(moons?7:10,unit*base*(moons?0.67:1)*(1+depth*0.106)*(i>=tracks.length?0.88:1))
    const z=0.28-depth*0.68
    const f=Math.sqrt(1-z*z)/Math.hypot(dx,dy)
    return {x:width/2+dx,y:height/2+dy,radius,lx:-dx*f,ly:-dy*f,lz:z}
  })
  return {center,a,b,tracks,bodies}
}

type Paint=CanvasRenderingContext2D
type Colors=(key:string)=>string
const tracksFor=(ctx:Paint,width:number,height:number,moons:boolean,color:Colors)=>{
  const {a,b,tracks}=orbitLayout(width,height,0,0,moons)
  ctx.save()
  ctx.translate(width/2,height/2)
  ctx.rotate(tilt)
  const stroke=ctx.createLinearGradient(0,-b,0,b)
  stroke.addColorStop(0,color('99c8ff3b'))
  stroke.addColorStop(0.48,color('c3ddff22'))
  stroke.addColorStop(1,color('96caff'))
  ctx.strokeStyle=stroke
  ctx.lineWidth=1
  for(const d of tracks){
    ctx.globalAlpha=0.5
    ctx.beginPath()
    ctx.ellipse(0,0,a*d,b*d,0,0,TAU)
    ctx.stroke()
  }
  // The finer belt is decorative and has no hit area.
  let seed=42
  const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)
  if(!moons)for(let i=0;i<Math.min(2500,width*2);i++){
    const theta=TAU*rand(),d=(tracks.length===3?0.553:0.75)+0.048*(rand()+rand()-1)
    ctx.globalAlpha=0.08+rand()**4*0.66
    ctx.fillStyle=i%4===0?color('ffe4a0'):color('daeaff')
    const r=0.45+1.3*rand()**5
    ctx.fillRect(a*d*Math.cos(theta),b*d*Math.sin(theta),r,r)
  }
  ctx.restore()
}

function rings(ctx:Paint,r:number,color:Colors,front:boolean,lx:number){
  ctx.save()
  ctx.rotate(-0.36)
  const start=front?0:Math.PI
  const gradient=ctx.createLinearGradient(-r*1.9,0,r*1.9,0)
  gradient.addColorStop(0,color(lx>0?'bcd0f4':'fff2cc'))
  gradient.addColorStop(0.5,color('e9ce86'))
  gradient.addColorStop(1,color(lx>0?'fff2cc':'bcd0f4'))
  ctx.strokeStyle=gradient
  for(let i=0;i<32;i++){
    if(i===19||i===20||i===29)continue
    const a=r*(1.17+i*0.023)
    ctx.globalAlpha=(i<4?0.28:i<=18?0.86:0.58)*(0.8+0.2*Math.cos(12*i*i))
    ctx.beginPath()
    ctx.lineWidth=Math.max(0.5,r*0.015)
    ctx.ellipse(0,0,a,a*0.268,0,start,start+Math.PI)
    ctx.stroke()
  }
  ctx.restore()
}

function corona(ctx:Paint,r:number,color:Colors,seconds:number){
  ctx.save()
  ctx.globalCompositeOperation='lighter'
  const glow=ctx.createRadialGradient(0,0,r*0.86,0,0,r*4.7)
  glow.addColorStop(0,color('fff2cc'))
  glow.addColorStop(0.06,color('ffd282c4'))
  glow.addColorStop(0.23,color('ffb3536b'))
  glow.addColorStop(1,'transparent')
  ctx.globalAlpha=0.84+0.06*Math.sin(seconds*1.3)
  ctx.fillStyle=glow
  ctx.fillRect(-5*r,-5*r,r*10,r*10)
  ctx.strokeStyle=color('ffad7c')
  for(let i=0;i<360;i++){
    const t=i*TAU/360, drift=seconds*0.6
    const h=1.04+0.2*Math.sin(t*7+drift)**6*Math.cos(t*23+drift)**2+0.05*Math.sin(t*149)
    ctx.globalAlpha=0.09+0.28*Math.cos(t*41+drift)**4
    ctx.lineWidth=Math.max(0.7,r*0.035)
    ctx.beginPath()
    ctx.moveTo(0.97*r*Math.cos(t),0.97*r*Math.sin(t))
    ctx.quadraticCurveTo(h*r*Math.cos(t+0.04),h*r*Math.sin(t+0.04),r*Math.cos(t+0.075),r*Math.sin(t+0.075))
    ctx.stroke()
  }
  ctx.restore()
}

export function mountSystem(space:HTMLElement,central:number,materials:number[],ringIndex:number,time:{current:number},animate:boolean){
  const layer=space.querySelector<HTMLCanvasElement>('.dshc-orbit__planets')!
  const paths=space.querySelector<HTMLCanvasElement>('.dshc-orbit__tracks')!
  const ctx=layer.getContext('2d'),track=paths.getContext('2d')
  if(!ctx||!track)return
  const doc=space.ownerDocument
  const controls=[...space.querySelectorAll<HTMLButtonElement>('.dshc-orbit__body')]
  const style=getComputedStyle(space)
  const palette=new Map<string,string>()
  const color=(name:string)=>{
    if(!palette.has(name))palette.set(name,style.getPropertyValue('--lg-orbit-'+name).trim()||'white')
    return palette.get(name)!
  }
  const moons=central!==SUN
  let width=0,height=0,previous=0,frame=0,visible=true,aiming=false,keyboard=false
  let spheres:ReturnType<typeof createSphere>[]=[]
  const draw=()=>{
    const {center,bodies}=orbitLayout(width,height,materials.length,time.current,moons)
    ctx.clearRect(0,0,width,height)
    const body=(index:number,kind:number,x:number,y:number,r:number,lx:number,ly:number,lz:number)=>{
      ctx.save()
      ctx.translate(x,y)
      if(kind===SUN)corona(ctx,r,color,time.current)
      else{
        const aura=ctx.createRadialGradient(0,0,r*0.92,0,0,r*1.5)
        aura.addColorStop(0,color(kind===0||kind===1||kind===3?'ffd282c4':'65b3ff99'))
        aura.addColorStop(1,'transparent')
        ctx.globalAlpha=kind>=MOON?0.22:0.46
        ctx.fillStyle=aura
        ctx.fillRect(-r*1.6,-r*1.6,3.2*r,3.2*r)
        ctx.globalAlpha=1
      }
      if(index===ringIndex)rings(ctx,r,color,false,lx)
      const disk=spheres[index]!(time.current,lx,ly,lz)
      ctx.drawImage(disk,-r,-r,r*2,r*2)
      if(index===ringIndex)rings(ctx,r,color,true,lx)
      ctx.restore()
    }
    body(0,central,width/2,height/2,center,-0.65,-0.41,0.64)
    bodies.forEach(({x,y,radius,lx,ly,lz},i)=>{
      const button=controls[i]!
      const diameter=Math.max(40,Math.round(radius*2+6))
      button.style.setProperty('--body-size',diameter+'px')
      button.style.setProperty('--body-x',x+'px')
      button.style.setProperty('--body-y',y+'px')
      const kind=materials[i]!
      if(moons)body(i+1,kind,x,y,radius,-0.65,-0.41,0.64)
      else body(i+1,kind,x,y,radius,lx,ly,lz)
    })
  }
  const resize=()=>{
    width=space.clientWidth;height=space.clientHeight
    if(!width||!height)return
    const ratio=Math.min(window.devicePixelRatio||1,2,2400/width)
    for(const context of [ctx,track]){
      context.canvas.width=Math.round(width*ratio)
      context.canvas.height=Math.round(height*ratio)
      context.setTransform(ratio,0,0,ratio,0,0)
    }
    tracksFor(track,width,height,moons,color)
    const layout=orbitLayout(width,height,materials.length,0,moons)
    spheres=[central,...materials].map((kind,i)=>{
      const r=i===0?layout.center:layout.bodies[i-1]!.radius
      return createSphere(doc,kind,r*2*Math.max(1.6,ratio))
    })
    draw()
  }
  function tick(stamp:number){
    if(previous===0)previous=stamp
    if(stamp-previous>=1000/60-0.75){
      time.current+=Math.min(0.08,(stamp-previous)/1000)
      previous=stamp
      if(width&&height&&spheres.length)draw()
    }
    frame=requestAnimationFrame(tick)
  }
  function refresh(){
    cancelAnimationFrame(frame)
    previous=0
    if(animate&&visible&&!doc.hidden&&!aiming&&!keyboard)frame=requestAnimationFrame(tick)
  }
  const enter=()=>{aiming=true;refresh()}
  const leave=()=>{aiming=false;refresh()}
  const focus=(e:FocusEvent)=>{keyboard=(e.target as HTMLElement).matches(':focus-visible');refresh()}
  const blur=()=>{keyboard=false;refresh()}
  for(const button of controls){
    button.addEventListener('pointerenter',enter)
    button.addEventListener('pointerleave',leave)
    button.addEventListener('focus',focus)
    button.addEventListener('blur',blur)
  }
  let ready=false
  const observer=new ResizeObserver(()=>{
    if(ready&&(space.clientWidth!==width||space.clientHeight!==height))resize()
  })
  const visibility=new IntersectionObserver(([entry])=>{visible=!!entry?.isIntersecting;refresh()})
  observer.observe(space)
  visibility.observe(space)
  doc.addEventListener('visibilitychange',refresh)
  let alive=true
  void loadAtlases(doc).then(()=>{if(alive){ready=true;resize()}})
  refresh()
  return ()=>{
    alive=false
    observer.disconnect()
    visibility.disconnect()
    cancelAnimationFrame(frame)
    doc.removeEventListener('visibilitychange',refresh)
    for(const button of controls){
      button.removeEventListener('pointerenter',enter)
      button.removeEventListener('pointerleave',leave)
      button.removeEventListener('focus',focus)
      button.removeEventListener('blur',blur)
    }
  }
}
