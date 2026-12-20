import {effects,type Artwork} from './map-motion-data.ts'
import {shoal} from './koi.ts'

type Point=readonly [number,number]
type Context=CanvasRenderingContext2D
type Profile='auto'|'eco'|'off'
const tau=2*Math.PI
const unit=(n:number)=>n-Math.floor(n)
const limit=(n:number)=>Math.min(1,Math.max(0,n))
const colors=['ink','white','foam','sun','petal','bloom','leaf','moss','pine','red','azure','silver','oak','cane','wool','sage'] as const
type Paint=Record<(typeof colors)[number],string>

const isHome=(key:Artwork)=>key==='nook'||key==='house'||key==='courtyard'||key==='cottage'

// 住宅的效果有固定活动范围。以原画坐标一次算出整个周期的包围盒，包含旋转、摆幅和抗锯齿余量。
function homeRegions(key:Artwork){
  const scene=effects[key]
  const boxes:[number,number,number,number][]=[]
  const add=(x:number,y:number,w:number,h:number)=>boxes.push([x-6,y-6,w+12,h+12])
  scene.trees?.forEach(([x,y,r])=>add(x-r,y-r,2*r,1.4*r))
  scene.blossom?.forEach(([x,y,r])=>add(x-.6*r-6,y-.32*r-4,2.14*r+12,1.46*r+8))
  scene.steam?.forEach(([x,y])=>add(x-8,y-31,24,35))
  scene.lights?.forEach(([x,y,r])=>add(x-r,y-r,r*2,r*2))
  return boxes
}

// 预先计算每段长度。按路径上的距离放置车辆及前后轮，不以顶点数决定速度。
function track(points:readonly Point[]){
  let length=0
  const lines=points.slice(1).map(([x,y],i)=>{
    const [a,b]=points[i]!
    const size=Math.hypot(x-a,y-b)
    length+=size
    return {a,b,dx:(x-a)/size,dy:(y-b)/size,angle:Math.atan2(y-b,x-a),start:length-size,end:length}
  })
  const at=(d:number)=>{
    const seg=lines.find(s=>d<s.end)??lines.at(-1)!
    return {x:seg.a+(d-seg.start)*seg.dx,y:seg.b+(d-seg.start)*seg.dy,angle:seg.angle}
  }
  return {at,length}
}

function drawScene(ctx:Context,key:Artwork,paint:Paint){
  const scene=effects[key],c=ctx
  const koi=key==='desktop'||key==='neighborhood'?shoal(c,key,paint):undefined
  const regions=isHome(key)?homeRegions(key):undefined
  let first=true
  const rail=scene.rail&&track(scene.rail)
  const lanes=scene.traffic?.map(track)
  const stream=scene.sail&&track(scene.sail)
  const sailSeconds=scene.sailSeconds??(key==='gufeng'?24:21)
  const currents=scene.currents?.map(track)
  const windows=new Path2D()
  for(const region of scene.waterWindows??[]){
    region.forEach(([x,y],i)=>i===0?windows.moveTo(x,y):windows.lineTo(x,y))
    windows.closePath()
  }
  const {ink,white,foam,sun,petal,bloom,leaf,moss,pine,red,azure,silver,oak,cane,wool,sage}=paint
  const cars=[white,azure,white,silver,sun,red,silver]
  const glow=c.createRadialGradient(0,0,0,0,0,1)
  glow.addColorStop(0,sun);glow.addColorStop(.38,sun);glow.addColorStop(1,'transparent')
  const oval=(x:number,y:number,w:number,h:number,color:string,opacity=1,angle=0)=>{
    if(opacity<=0)return
    c.globalAlpha=opacity;c.fillStyle=color;c.beginPath();c.ellipse(x,y,w,h,angle,0,tau);c.fill()
  }
  const rect=(x:number,y:number,w:number,h:number,color:string)=>{
    c.fillStyle=color;c.fillRect(x,y,w,h)
  }
  const line=(x:number,y:number,u:number,v:number,color:string,width:number,alpha=1)=>{
    c.globalAlpha=alpha;c.strokeStyle=color;c.lineWidth=width;c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.stroke()
  }
  const hull=new Path2D('M-17 -5 Q9 -9 20 0 Q10 9 -17 5 Z')
  const boat=(d:number,t:number)=>{
    if(!stream)return
    const {x,y}=stream.at(d)
    const a=stream.at(d-6),b=stream.at(d+6)
    const wooden=key==='gufeng'||key==='western'
    const scale=key==='metro'? .27+Math.min(1,y/250):key==='western'? .49:wooden? .75+y/750:.58+y/1100
    const alpha=limit(Math.min(d,stream.length-d)/16)
    if(!alpha)return
    c.save();c.translate(x,y+Math.sin(t*2.8)*.55);c.scale(scale,scale*.78)
    c.rotate(Math.atan2((b.y-a.y)/.78,b.x-a.x))
    oval(-1,1,19,7,ink,.36*alpha)
    for(const side of [-1,1]){
      for(let i=0;i<8;i++){
        const u=unit(t*.47+i/8)
        line(-8-u*31,side*(4+u*8),-12-u*31,side*(5+u*8),foam,1.4,alpha*(1-u)*.86)
      }
    }
    c.globalAlpha=alpha
    c.fillStyle=wooden?oak:ink;c.fill(hull)
    c.translate(0,-1)
    c.scale(.95,.85);c.fillStyle=wooden?cane:white;c.fill(hull)
    rect(-13,-4,23,8,wooden?oak:azure)
    if(wooden){
      oval(10,0,2.2,2,oak,alpha)
      rect(-9,-6,16,9,cane)
      rect(-9,-5,16,2,wool)
      for(let i=-9;i<=7;i+=4)rect(i,-6,.85,9,oak)
      line(-13,-1,-23,4+3*Math.sin(t*2),oak,1,alpha)
    }else{
      rect(-11,-3,18,6,white);rect(-7,-2,8,4,silver);rect(2,-3,2,6,red)
      rect(11,-2,3,4,ink)
    }
    c.restore()
  }
  function transport(t:number){
    if(rail){
      c.save()
      if(key==='metro'){
        c.beginPath();c.moveTo(102,221);c.lineTo(124,205);c.lineTo(298,312)
        c.lineTo(288,334);c.lineTo(267,347);c.closePath();c.clip()
      }
      const spacing=key==='metro'?36:29
      const count=key==='metro'?4:5
      const head=unit(t/(key==='metro'?12:17)+.46)*(rail.length+count*spacing+55)-12
      for(let i=0;i<count;i++){
        const mid=head-i*spacing
        if(mid<0||mid>rail.length)continue
        const a=rail.at(mid-spacing*.47),b=rail.at(mid+spacing*.47)
        const alpha=limit(Math.min(mid,rail.length-mid)/22)
        c.save();c.translate((a.x+b.x)/2,(a.y+b.y)/2-3)
        const angle=Math.atan2(b.y-a.y,b.x-a.x)
        c.rotate(angle)
        c.scale(1,Math.cos(angle)<0?-1:1)
        const left=-spacing*.49
        c.globalAlpha=alpha*.55;rect(left,-2,spacing,11,ink)
        c.globalAlpha=alpha
        rect(left,-5,spacing-1,10,foam);rect(left,1,spacing-1,3,silver)
        rect(left,3,spacing-1,1.4,key==='metro'?azure:pine)
        for(let j=3;j<spacing-4;j+=4)rect(left+j,0,3,2.5,ink)
        rect(-6,-4,11,2.8,silver)
        if(!i){
          oval(-left-1,0,5,5,white,alpha)
          oval(-left,0,2.7,3.5,ink,alpha)
          oval(-left+2.2,2,1.5,1.1,sun,alpha)
        }
        c.restore()
      }
      c.restore()
    }
    lanes?.forEach(({at,length},index)=>{
      const count=Math.max(2,Math.round(length/75))
      for(let i=0;i<count;i++){
        const d=unit(t*40/length+(i+.19*Math.sin(i*15))/count+.25*index)*length
        const {x,y,angle}=at(d)
        const size=key==='metro'?.52+y*.0011:.73+y*.00064
        c.save();c.translate(x,y);c.rotate(angle);c.scale(size,size)
        c.globalAlpha=limit(Math.min(d,length-d)/11)
        rect(-6,-3,12,7,ink)
        rect(-6,-3,12,5.7,cars[(index*2+i)%cars.length]!)
        rect(-3,-2.5,6,4.8,ink);rect(-2,-2.5,3.7,5,white)
        rect(5,-2,1,1.3,foam);rect(5,1,1,1.3,foam);rect(-6,-2.5,1,1.3,red)
        c.restore()
      }
    })
  }

  function flock(t:number){
    scene.sheep?.forEach(([cx,cy,r],i)=>{
      const phase=t*.23+i*1.63
      const pace=Math.cos(phase)
      const x=cx+r*Math.sin(phase),y=cy+3*Math.sin(phase*2+i)
      const stride=Math.sin(t*6+i)*Math.abs(pace)
      const graze=limit(1.6-2.8*Math.abs(pace))
      const facing=pace<0?-1:1
      c.save()
      c.translate(x,y)
      oval(0,3,7.4,2.3,ink,.33)
      c.scale(facing,1)
      for(const leg of [-4,3]){
        line(leg,0,leg+stride,3,oak,1.2)
        line(leg+1,-1,leg+1-stride,2,ink,.95)
      }
      c.translate(0,Math.abs(stride)*.55)
      oval(0,-1,5.8,3.4,sage);oval(-.5,-2.2,5.4,3,wool)
      oval(-4,-2.4,2.5,2.1,white);oval(0,-3.3,3.2,2.1,white)
      oval(5.2,-3.1+graze*4,2.2,2.6,oak)
      oval(5,-5+graze*4,2.5,1.6,wool)
      oval(6,-3+graze*4,.52,.52,ink)
      oval(3,-3.6+graze*4,1.4,.62,sage)
      c.restore()
    })
  }

  function wind(t:number,compact:boolean){
    scene.trees?.forEach(([x,y,size],n)=>{
      const willow=key==='gufeng'
      const sway=Math.sin(t*1.65-x*.011)*.7+Math.sin(t*2.7+n)*.35
      const length=size*(willow?1.1:.55)
      for(let i=-2;i<=2;i++){
        const root=x+i*size*.19
        const end=root+i*length*.13+sway*length*.25
        const bottom=y+length*(1-.09*Math.abs(i))*(willow?1:-1)
        line(root,y,end,bottom,pine,.8,.6)
        for(let j=1;j<=(compact?2:4);j++){
          const u=j/(compact?2:4)
          oval(root+(end-root)*u,y+(bottom-y)*u,length*(willow?.054:.29),length*(willow?.23:.45),
            (i+j)%2?leaf:moss,.74,(willow?-.24:.5)*sway-i*.1)
        }
      }
    })
    scene.blossom?.forEach(([x,y,r],n)=>{
      for(let i=0;i<(compact?4:8);i++){
        const u=unit(t*(.16+(i%3)*.024)+i*.38197+n*.2)
        const phase=t*2+n*1.7+i*11
        const left=x+Math.sin(i*13+n)*r*.6+u*r*.94+Math.sin(phase)*3
        const top=y+r*(u*1.46-.32)+1.2*Math.cos(phase)
        oval(left,top,2.4,.62+Math.abs(Math.sin(phase))*.75,i%2?petal:bloom,Math.sin(u*Math.PI),phase)
      }
    })
  }
  function surface(t:number,compact:boolean){
    // 沿水道匀速漂移，波纹的横向起伏只占水道中心线两侧几像素。
    currents?.forEach(({length,at},i)=>{
      const count=Math.ceil(length/(compact?15:8))
      const travel=t*(10+i%4*1.6)
      for(let j=0;j<count;j++){
        const d=unit(travel/length+j/count+i*.37)*length
        // 在折点前后取切向，避免侧边的水纹过弯时突然跳位。
        const {x,y}=at(d),a=at(d-4),b=at(d+4)
        const dx=(b.x-a.x)/8,dy=(b.y-a.y)/8
        const phase=t*2+j*3.7+i
        const side=4.5*Math.sin(j*11+i)+1.2*Math.sin(phase)
        const px=x-dy*side,py=y+dx*side
        const alpha=limit(Math.min(d,length-d)/7)*(.48+.22*Math.sin(phase))
        const tail=3+j%4
        c.beginPath();c.moveTo(px-dx*tail-dy*2,py-dy*tail+dx*2)
        c.quadraticCurveTo(px-dx*2-dy,py-dy*2+dx,px,py)
        c.strokeStyle=foam;c.lineWidth=.95;c.globalAlpha=alpha;c.stroke()
        oval(px,py,1.4+j%3*.55,.66,white,alpha,.14*Math.sin(phase))
      }
    })
    // 桥墩和岸边的倒影随波横向错开，远离光源后逐渐破碎、变暗。
    scene.reflections?.forEach(([x,y,len],i)=>{
      const count=Math.ceil(len/(compact?4:2.2))
      for(let j=0;j<count;j++){
        const u=(j+.5)/count
        const phase=t*3.2+i*4-j*1.7
        const glint=.5+.5*Math.cos(phase)
        const px=x+Math.sin(phase*.67+j*5)*(1+u*len*.21)
        const py=y+u*len+.65*Math.sin(phase)
        const w=1+len*(.05+.13*glint)
        oval(px,py,w,.7,j%3?foam:sun,(1-u)*(.28+.64*glint),.06*Math.sin(phase))
      }
    })
  }

  function cascade(x:number,y:number,len:number,width:number,drift:number,t:number,compact:boolean){
    const count=Math.max(2,Math.ceil(width/(compact?2.4:1.35)))
    // 水线离开崖口后加速、拉长，落点随瀑布的侧向偏移移动。
    for(let j=0;j<count;j++){
      const u=unit(t*(1.32+j%3*.09)+j*.618)
      const v=Math.max(0,u-.21)
      const left=x+((j+.5)/count-.5)*width
      const a=left+drift*v,b=y+len*v*(.3+.7*v)
      const end=left+drift*u,bottom=y+len*u*(.3+.7*u)
      const alpha=Math.sin(Math.PI*u)
      line(a-.65,b,end-.65,bottom,azure,1.9,.46*alpha)
      line(a,b,end,bottom,foam,1.35,.96*alpha)
      oval(left+drift,y+len-2.4*Math.sin(u*Math.PI),1.2+u,1.3,white,(1-u)*.75)
    }
    for(let j=0;j<2;j++){
      const u=unit(t*.92+j*.5)
      c.beginPath();c.ellipse(x+drift,y+len,width*.46+7*u,1+3*u,0,.05*tau,.45*tau)
      c.strokeStyle=foam;c.globalAlpha=(1-u)*.8;c.lineWidth=1.15;c.stroke()
    }
  }

  function water(t:number,compact:boolean){
    surface(t,compact)
    scene.water?.forEach(([x,y,r],i)=>{
      for(let j=0;j<(compact?6:12);j++){
        const u=unit(t*.25+j*.618+i*.37)
        const px=x+r*(Math.sin(j*19+i)*.67+.63*(u-.5))
        const py=y+r*(Math.cos(j*7-i)*.4+.2*(u-.5))
        const width=r*(.07+.13*u)
        line(px-width,py,px+width,py+.6*Math.cos(j),j%3?foam:silver,.75+j%3*.35,Math.sin(u*Math.PI)*.8)
      }
    })
    scene.falls?.forEach(([x,y,len,width,drift=0],i)=>{
      if(width!==undefined){
        cascade(x,y,len,width,drift,t+i*.37,compact)
        return
      }
      for(let j=0;j<7;j++){
        const u=unit(t*1.04+j*.71+i*.4)
        const offset=key==='western'&&i!==3?-len*.31:0
        const px=x+(j-3)*2.1+offset*u*u
        line(px,y+len*u*u,px+.18*offset,y+len*Math.min(1,u*u+.25),foam,1.6,Math.sin(Math.PI*u)*.77)
        oval(x+offset+(j-3)*2,y+len-4*u,1+u*4,1+u*2,foam,(1-u)*.63)
      }
    })
    if(stream){
      c.save();c.clip(windows)
      const progress=unit(t/sailSeconds+.52)
      boat(stream.length*progress,t)
      if(key==='metro')boat(stream.length*unit(progress+.51),t+1)
      c.restore()
    }
  }
  function indoors(t:number){
    scene.steam?.forEach(([x,y],n)=>{
      for(let i=0;i<6;i++){
        const u=unit(t*.32+i/6+n*.21)
        oval(x+Math.sin(t*2-u*4+n)*u*6+u*4,y-24*u,2+u*4,4+u*3,white,.29*Math.sin(Math.PI*u))
      }
    })
    scene.lights?.forEach(([x,y,r],i)=>{
      const strength=.24+.07*Math.sin(t*5+i*3)+.06*Math.sin(t*8.2+i)
      c.save();c.translate(x,y);c.scale(r,r)
      c.globalAlpha=strength;c.fillStyle=glow;c.fillRect(-1,-1,2,2)
      c.restore()
    })
  }
  return (t:number,compact:boolean)=>{
    // 预览可能复用其他底图的画布。先统一清空，再画所有效果，避免相邻区域互相擦掉。
    if(first||!regions||c.canvas.width<160)c.clearRect(0,0,960,540)
    else for(const [x,y,w,h] of regions)c.clearRect(x,y,w,h)
    first=false
    koi?.(t)
    water(t,compact);transport(t);wind(t,compact);flock(t);indoors(t)
    if(key==='desktop'){
      c.save()
      c.translate(95,247);c.scale(1,.67)
      for(let i=0;i<7;i++){
        const a=t*.68+i*tau/7
        c.beginPath();c.arc(0,0,28+i*2.65,a,a+.62)
        c.strokeStyle=foam;c.globalAlpha=.3;c.lineWidth=1.25;c.stroke()
      }
      c.restore()
      c.save();c.translate(389,72);c.scale(1,.54);c.rotate(t*1.75)
      for(let i=0;i<8;i++){
        c.rotate(tau/8);c.beginPath();c.moveTo(11,2);c.quadraticCurveTo(34,-12,48,1)
        c.strokeStyle=white;c.lineWidth=3;c.globalAlpha=.34;c.stroke()
      }
      c.restore()
      for(let i=0;i<9;i++){
        const u=unit(t*.18+i*.37)
        oval(546+Math.sin(i*8+u*3)*15,302-61*u,1.8,2,white,.74*Math.sin(u*Math.PI))
      }
    }
  }
}

// 只在当前底图可见时启动。定时器限频，实际绘制与浏览器帧同步，React 不参与逐帧更新。
export function startMotion(canvas:HTMLCanvasElement,key:Artwork,profile:Profile){
  if(profile==='off'||key==='custom')return
  const context=canvas.getContext('2d')
  if(!context)return
  const ctx=context
  const style=getComputedStyle(canvas)
  const paint=Object.fromEntries(colors.map(name=>[name,style.getPropertyValue('--atlas-'+name).trim()])) as Paint
  const draw=drawScene(ctx,key,paint)
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)')
  const connection=(navigator as Navigator&{connection?:{saveData?:boolean}}).connection
  const home=isHome(key)
  let compact=profile==='eco'||(navigator.hardwareConcurrency||8)<=4||connection?.saveData===true
  let visible=typeof IntersectionObserver==='undefined'
  let raf:number|undefined,timer:number|undefined,previous:number|undefined
  let time=0,deadline=0,slow=0,disposed=false,painted=false,needsResize=true
  const target=()=>home?(compact?4:8):compact?10:key==='metro'||key==='river-town'?22:16
  function resize(){
    const cap=compact?640:1088
    const width=Math.min(cap,Math.max(1,Math.round(canvas.clientWidth*Math.min(window.devicePixelRatio||1,1.5))))
    const height=Math.max(1,Math.round(width*9/16))
    if(canvas.width!==width)canvas.width=width
    if(canvas.height!==height)canvas.height=height
    ctx.setTransform(width/960,0,0,height/540,0,0)
    needsResize=false
  }
  function active(){return !disposed&&visible&&!document.hidden&&!reduced.matches}
  function pause(){
    if(raf!==undefined)window.cancelAnimationFrame(raf)
    if(timer!==undefined)window.clearTimeout(timer)
    raf=timer=previous=undefined
    if(!painted)return
    painted=false
    ctx.save();ctx.resetTransform()
    ctx.clearRect(0,0,canvas.width,canvas.height)
    ctx.restore()
  }
  function requestFrame(){
    timer=undefined
    if(!active()){pause();return}
    raf=window.requestAnimationFrame(frame)
  }
  function frame(now:number){
    raf=undefined
    // 媒体偏好可能在两次绘制之间先于 change 事件生效，停帧时也要清掉残影。
    if(!active()){pause();return}
    // 合并连续尺寸变化，在下一帧绘制前调整缓冲区，避免低帧率时出现空白。
    if(needsResize)resize()
    const start=performance.now()
    if(previous===undefined)deadline=now
    else time+=Math.min(home?500:160,now-previous)*.001
    previous=now
    draw(time,compact)
    painted=true
    const elapsed=performance.now()-start
    if(!compact){
      slow=elapsed>5?slow+1:Math.max(0,slow-1)
      if(slow>=5){compact=true;needsResize=true}
    }
    // 以目标时刻为准抵消刷新周期的取整误差。卡顿后跳过错过的帧，不密集补画。
    const interval=1000/target()
    deadline+=interval
    if(deadline<now+interval/2)deadline=now+interval
    timer=window.setTimeout(requestFrame,Math.max(0,deadline-performance.now()-7))
  }
  function sync(){
    if(!active()){pause();return}
    if(raf!==undefined||timer!==undefined)return
    needsResize=true
    requestFrame()
  }
  const observer=typeof IntersectionObserver==='undefined'?null:new IntersectionObserver(entries=>{
    const entry=entries.at(-1)
    visible=entry?.isIntersecting===true&&entry.intersectionRatio!==0
    sync()
  },{threshold:[0,.000001]})
  const sizes=typeof ResizeObserver==='undefined'?null:new ResizeObserver(()=>{needsResize=true})
  observer?.observe(canvas);sizes?.observe(canvas)
  document.addEventListener('visibilitychange',sync)
  reduced.addEventListener('change',sync)
  sync()
  return ()=>{
    disposed=true
    pause();observer?.disconnect();sizes?.disconnect()
    document.removeEventListener('visibilitychange',sync)
    reduced.removeEventListener('change',sync)
  }
}
