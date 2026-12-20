import colors from '../../design-system/tokens/resident-effects.json' with {type:'json'}
import {chooseFrame,motions,type ResidentFrame,type ResidentSheet} from './resident-frames.ts'
import {drawFront} from './resident-portrait.ts'
import type {Action} from './home-activity.ts'

type PaintContext=CanvasRenderingContext2D
type Shot=ReturnType<typeof chooseFrame>
const tau=2*Math.PI

function disc(c:PaintContext,x:number,y:number,rx:number,ry:number,color:string){
  c.beginPath()
  c.ellipse(x,y,rx,ry,0,0,tau)
  c.fillStyle=color;c.fill()
}
function trace(c:PaintContext,path:Path2D,color:string,width:number){
  c.lineWidth=width;c.strokeStyle=color;c.stroke(path)
}

// 只在有画布时创建 Path2D，便于无浏览器环境的日程测试直接复用帧选择逻辑。
let heart:Path2D,star:Path2D,wisp:Path2D,snooze:Path2D
let shock:Path2D,swish:Path2D,temper:Path2D,tear:Path2D
// 坐标系与人物图层一致，朝向由外层统一翻转。图形在第一帧就完整显示。
function feedback(c:PaintContext,shot:Shot,f:ResidentFrame){
  const {reaction,impact,seated,pose}=shot
  const sleep=pose==='sleep'
  const still=f.compact||f.still
  const pulse=still?0:Math.sin(shot.t*6)
  c.lineCap='round'
  if(reaction==='comfort'){
    heart??=new Path2D('M0 12 C-25 -4 -7 -18 0 -8 C7 -18 25 -4 0 12 Z')
    c.save()
    c.translate(sleep?-77:73,(sleep?-155:-181)+pulse*2)
    c.rotate(sleep?-.2:.2)
    trace(c,heart,colors.white,5)
    c.fillStyle=colors.heart;c.fill(heart)
    disc(c,-6,-6,2.5,1.5,colors.white)
    disc(c,19,-12,4,4,colors.white)
    disc(c,25,-21,2,2,colors.star)
    c.restore()
    return
  }
  if(reaction==='annoyed'){
    temper??=new Path2D('M-18 -6 Q-6 -5 -7 -18 M6 -18 Q5 -6 18 -7 M18 6 Q6 5 7 18 M-6 18 Q-5 6 -18 7')
    c.save();c.translate(58,-175+pulse);c.rotate(.24)
    trace(c,temper,colors.white,10)
    trace(c,temper,colors.heart,5.5)
    c.restore()
  }
  if(impact==='tail'){
    swish??=new Path2D('M-28 -10 Q-8 -20 10 -9 M-15 -24 Q-1 -26 9 -20 M15 0 Q22 10 17 20')
    c.save()
    c.translate(sleep?92:86,(sleep?-101:seated?-80:-84)+pulse*3)
    trace(c,swish,colors.blue,7)
    trace(c,swish,colors.foam,4)
    disc(c,19,-15,4,6,colors.foam)
    disc(c,18,-17,1.6,2,colors.white)
    c.restore()
  }
  if(reaction==='stir'||impact==='knock'){
    shock??=new Path2D('M-1 -21 L0 -3 M-14 -13 L-12 -6 M13 -13 L12 -6')
    c.save()
    c.translate(sleep?-92:seated?-94:-70,(sleep?-153:seated?-171:-180)+pulse*2)
    c.rotate(-.35)
    trace(c,shock,colors.blue,10);trace(c,shock,colors.star,5.5)
    disc(c,0,9,6,6,colors.blue);disc(c,0,9,3.6,3.6,colors.star)
    c.restore()
  }
}

function details(c:PaintContext,shot:Shot,f:ResidentFrame){
  const {pose,t,tap}=shot
  if(pose==='sleep'&&!tap){
    snooze??=new Path2D('M-6 -6 H6 L-6 6 H6')
    for(let i=0;i<(f.compact?1:2);i++){
      const k=(t*.35+i*.5)%1
      c.save();c.translate(-72+18*k,-126-66*k)
      c.scale(.8+k,.8+k);c.globalAlpha=Math.sin(k*Math.PI)
      trace(c,snooze,colors.white,6);trace(c,snooze,colors.blue,3)
      c.restore()
    }
  }
  if(pose==='cook'){
    wisp??=new Path2D('M0 0 C-11 -9 11 -15 0 -24')
    for(let i=0;i<2;i++){
      const k=(t*.72+.5*i)%1
      c.save();c.translate(5+i*14,-69-18*k)
      c.globalAlpha=Math.sin(k*Math.PI)*.85
      trace(c,wisp,colors.steam,3.5);c.restore()
    }
  }
  if(pose==='wash'||pose==='brush'){
    for(let i=0;i<(f.compact?2:4);i++){
      const k=(t*.66+.32*i)%1
      const x=(pose==='brush'?-46:55)+Math.sin(k*4+i)*11
      const y=(pose==='brush'?-110:-54)-k*43
      c.save();c.globalAlpha=Math.sin(k*Math.PI)
      disc(c,x,y,5,5,colors.bubble);disc(c,x-1,y-1,1.7,1.7,colors.white)
      c.restore()
    }
  }
  if(shot.sheet==='desk'&&!tap){
    // 键盘在背坐姿的双手前方。交替闪动的短笔画标出敲击。
    const x=t%1<.5?-55:55
    c.save()
    c.globalAlpha=.85*Math.abs(Math.sin(t*tau))
    c.beginPath()
    c.moveTo(x,-135);c.lineTo(x,-144)
    c.moveTo(x*1.08,-133);c.lineTo(x*1.16,-139)
    c.lineWidth=3;c.strokeStyle=colors.white;c.stroke()
    c.restore()
  }else if(pose==='code'&&!tap){
    // 笔记本前沿的指示灯与按键声的视觉提示。
    const k=t*3%1
    disc(c,-10,-43,2.3,1.4,k>.5?colors.foam:colors.blue)
    if(t%3.7<2.6){
      c.save();c.globalAlpha=Math.sin(k*Math.PI)
      c.beginPath()
      c.moveTo(20,-72);c.lineTo(23,-78)
      c.moveTo(25,-69);c.lineTo(30,-73)
      c.lineWidth=2.5;c.strokeStyle=colors.white;c.stroke()
      c.restore()
    }
  }
  if(!tap)return
  const k=f.tapAge/2.05
  const size=Math.min(1,k*8,(1-k)*5)
  heart??=new Path2D('M0 12 C-25 -4 -7 -18 0 -8 C7 -18 25 -4 0 12 Z')
  star??=new Path2D('M0 -10 Q1 -1 8 0 Q1 1 0 10 Q-1 1 -8 0 Q-1 -1 0 -10Z')
  c.save()
  c.translate((f.taps%2?1:-1)*(91+4*Math.sin(t*4)),(pose==='sleep'?-130:-164)-39*k)
  c.scale(size,size);c.rotate(.13*Math.sin(k*tau))
  trace(c,heart,colors.white,4)
  c.fillStyle=colors.heart;c.fill(heart)
  disc(c,-6,-6,2.6,1.6,colors.white)
  c.restore()
  if(f.gesture&&pose!=='sleep'){
    const count=f.gesture==='pet'?2:3
    for(let i=0;i<count;i++){
      const u=k-.12*i
      if(u<=0||u>.82)continue
      c.save()
      c.globalAlpha=Math.sin(u/.82*Math.PI)
      c.translate((i%2?1:-1)*(49+26*u),-166-52*u)
      c.scale(.68,.68)
      const badge=f.gesture==='pet'?heart:star
      trace(c,badge,colors.white,4)
      c.fillStyle=f.gesture==='pet'?colors.heart:colors.star
      c.fill(badge)
      c.restore()
    }
  }
  if(f.compact||pose==='sleep')return
  c.save();c.translate(f.taps%2?-93:93,-151+6*Math.sin(k*tau))
  c.scale(size,size)
  trace(c,star,colors.white,2)
  c.fillStyle=colors.star;c.fill(star);c.restore()
}

// drawFront 已经把局部原点放回三视图左上角。保留原画睁开的双眼和高光，
// 只用嘴上方的肤色盖住原本的笑口，在刘海下补眉、嘴角和眼泪。
let worried:Path2D,angry:Path2D,quilt:Path2D,shoulders:Path2D
function expression(c:PaintContext,image:HTMLImageElement,sad:boolean){
  c.drawImage(image,231,254,38,21,231,279,39,27)
  c.lineCap='round'
  const brow=sad
    ? worried??=new Path2D('M173 224 Q199 224 211 209 M270 204 Q286 217 310 212 M238 297 Q250 282 264 296')
    : angry??=new Path2D('M173 211 Q193 217 213 230 M275 220 Q297 204 314 200 M239 292 Q245 287 251 292 L262 289')
  trace(c,brow,colors.blue,7)
  if(!sad)return
  tear??=new Path2D('M0 0 C-4 12 -19 26 -15 38 C-11 54 14 51 15 36 Q16 26 0 0 Z')
  for(const side of [-1,1]){
    c.save()
    c.translate(side<0?187:312,side<0?275:266)
    c.rotate(-side*.28)
    trace(c,tear,colors.blue,5)
    c.fillStyle=colors.foam;c.fill(tear)
    disc(c,-5,33,4,7,colors.white)
    c.restore()
  }
}

// 保留 C 图集左下格枕边的发卷、双手、被子和整条尾鳍，沿枕沿和袖口绕开原来的睡脸。
function blanket(c:PaintContext,image:HTMLImageElement,size:number){
  const s=size/256*.48
  c.setTransform(s,0,0,s,size/2-304*s,230*size/256-561*s)
  quilt??=new Path2D(`
    M30 423 Q67 415 100 418 Q144 451 194 448 L201 442 Q214 424 233 435
    L262 423 Q276 403 295 417 Q312 374 337 375 Q362 374 386 388
    Q381 364 356 350 Q367 345 363 330 L392 311 L394 295 L594 251 V580 H30 Z`)
  c.save()
  c.clip(quilt)
  c.drawImage(image,0,627,627,627,0,0,627,627)
  c.restore()
  // 用同一只枕头的上沿遮住站姿伸出的手，保留搭在被上的两只手。
  c.save()
  c.beginPath()
  c.moveTo(93,420)
  c.quadraticCurveTo(132,404,153,432)
  c.quadraticCurveTo(166,450,187,450)
  c.lineWidth=2
  c.strokeStyle=colors.blue
  c.stroke()
  c.quadraticCurveTo(144,476,93,420)
  c.clip()
  c.drawImage(image,85,627+451,81,36,91,411,98,55)
  c.restore()
}

// 同一格只在首次出现或缩放后做一次高质量采样。其后直接复用小画布。
function sprite(image:HTMLImageElement,shot:Shot,size:number,bedding?:HTMLImageElement){
  const tile=document.createElement('canvas')
  tile.width=tile.height=size
  const ctx=tile.getContext('2d')
  if(!ctx)return
  const {cel:[index,x,y,units],sheet}=shot
  const scale=211/units*size/256
  ctx.setTransform(scale,0,0,scale,(bedding?104:128)*size/256,(bedding?239:230)*size/256)
  ctx.imageSmoothingQuality='high'
  if(sheet==='source'){
    ctx.save()
    if(bedding){
      shoulders??=new Path2D(`
        M-260 -620 H290 V-220 Q208 -133 121 -174 L85 -110 H-161
        L-141 -178 Q-162 -207 -189 -199 Q-216 -183 -260 -186 Z`)
      ctx.clip(shoulders)
    }
    drawFront(ctx,image)
    if(shot.reaction==='awake'||shot.reaction==='annoyed')expression(ctx,image,shot.reaction==='awake')
    ctx.restore()
    if(bedding)blanket(ctx,bedding,size)
  }else{
    const side=sheet==='seat'||sheet==='desk'?image.naturalHeight:image.naturalHeight/2
    const columns=sheet==='a'||sheet==='b'?3:2
    ctx.drawImage(image,index%columns*side,Math.floor(index/columns)*side,side,side,-x,-y,side,side)
  }
  return tile
}

// C 图集第一格的闭眼表情。按双眼间距和倾角对齐正面，只取刘海下的眼睛和困倦时的嘴角。
let lids:Path2D,mouth:Path2D
function closedFace(c:PaintContext,image:HTMLImageElement,doze:boolean){
  lids??=new Path2D('M165 252 Q176 220 211 233 L228 253 L222 281 Q174 293 165 252 Z M265 248 L276 219 Q309 207 332 243 Q324 278 277 274 Z')
  mouth??=new Path2D('M232 282 Q250 275 268 281 L270 302 Q250 311 232 303 Z')
  c.save()
  c.scale(211/600,211/600)
  c.translate(-254,-611)
  function patch(mask:Path2D,y:number){
    c.save()
    c.clip(mask)
    c.translate(247,y)
    c.rotate(.38)
    c.scale(1.11,1.11)
    c.drawImage(image,0,0,627,627,-222,-390,627,627)
    c.restore()
  }
  patch(lids,255)
  if(doze)patch(mouth,263)
  c.restore()
}

// 正面尾鳍与长发相邻，沿鳍根裁开，只转动已有的鳍。活动图集用弧线标出甩动方向。
let fin:Path2D,body:Path2D
function flick(c:PaintContext,tile:HTMLCanvasElement,age:number){
  if(!fin){
    fin=new Path2D('M64 -75 Q57 -49 70 -44 L84 -39 L108 -40 L108 -80 Z')
    body=new Path2D(fin)
    body.rect(-128,-230,256,256)
  }
  c.save()
  c.clip(body,'evenodd')
  c.drawImage(tile,-128,-230,256,256)
  c.restore()
  c.save()
  c.translate(78,-42)
  c.rotate(.32*Math.cos(age*15)*Math.max(0,1-age/1.2))
  c.translate(-78,42)
  c.clip(fin)
  c.drawImage(tile,-128,-230,256,256)
  c.restore()
}

function paint(c:PaintContext,tile:HTMLCanvasElement,shot:Shot,f:ResidentFrame,face?:HTMLImageElement){
  const {pose,mirror,t}=shot
  const walk=pose==='walk',nap=pose==='sleep'
  const stride=Math.sin(f.distance*tau/96)
  const lift=f.still?0:walk?Math.abs(stride)*6:0
  const tilt=f.still||nap||pose==='idle'?0:walk ? .018*stride:pose==='wave'
    ? shot.tap ? .032*Math.sin(f.tapAge*10) : shot.idle==='waveOut' ? -.022 : .012
    : .009*Math.sin(t*2.1)
  c.save()
  c.setTransform(c.canvas.width/256,0,0,c.canvas.height/256,0,0)
  c.clearRect(0,0,256,256)
  c.imageSmoothingEnabled=true
  c.imageSmoothingQuality='low'
  c.lineJoin='round';c.lineCap='round'
  c.translate(128,230)
  if(shot.sheet==='seat'){
    disc(c,0,-36,91,12,colors.shadow)
    disc(c,0,-32,66,8,colors.shadow)
  }else if(shot.sheet==='desk'||pose==='eat'||pose==='read'||pose==='code'){
    disc(c,0,-27,72,10,colors.shadow)
  }else disc(c,0,-3,nap||shot.seated?89:walk?41-lift:57,7,colors.shadow)
  if(mirror)c.scale(-1,1)
  c.save()
  c.translate(0,-lift)
  c.rotate(tilt)
  if(shot.impact==='tail'&&pose==='idle'&&shot.sheet!=='seat'&&!shot.seated&&!f.still&&f.tapAge<1.2)flick(c,tile,f.tapAge)
  else c.drawImage(tile,-128,-230,256,256)
  if(face&&(shot.idle==='blink'||shot.idle==='doze'||(shot.reaction==='comfort'&&pose==='idle'))){
    closedFace(c,face,shot.idle==='doze')
  }
  c.restore()
  if(shot.reaction||shot.impact)feedback(c,shot,f)
  else if(!f.still)details(c,shot,f)
  c.restore()
}

/** 一个住宅只保留当前及预读的两张图集。首帧仅请求当前活动，过道中预读目的地。 */
export function createResidentPainter(canvas:HTMLCanvasElement,refresh:()=>void){
  const ctx=canvas.getContext('2d')
  const loaded=new Map<ResidentSheet,HTMLImageElement>()
  const pending=new Map<ResidentSheet,HTMLImageElement>()
  const retryAt=new Map<ResidentSheet,number>()
  const cells=new Map<number,HTMLCanvasElement>()
  let idleReady:((ok:boolean)=>void)|undefined
  let lastVariant=''
  let lastSize=0
  function render(image:HTMLImageElement,shot:Shot,f:ResidentFrame){
    if(!ctx)return
    const bedding=shot.seated?loaded.get('c'):undefined
    const variant=shot.sheet+'/'+shot.pose+'/'+(shot.reaction??'')+(bedding?'/bed':'')
    if(lastVariant!==variant||lastSize!==canvas.width){
      cells.clear()
      lastVariant=variant;lastSize=canvas.width
    }
    const cell=shot.cel[0]
    let tile=cells.get(cell)
    if(!tile){
      tile=sprite(image,shot,lastSize,bedding)
      if(!tile)return
      cells.set(cell,tile)
    }
    paint(ctx,tile,shot,f,loaded.get('c'))
    if(shot.idle)canvas.dataset.idle=shot.idle
    else if(canvas.dataset.idle)delete canvas.dataset.idle
    if(canvas.dataset.sheet!==shot.sheet)canvas.dataset.sheet=shot.sheet
  }
  let disposed=false
  function load(key:ResidentSheet){
    if(disposed||!ctx)return
    const cached=loaded.get(key)
    if(cached){
      if(loaded.size>1&&loaded.keys().next().value===key){
        loaded.delete(key);loaded.set(key,cached)
      }
      return cached
    }
    if(pending.has(key)||(retryAt.get(key)??0)>Date.now())return
    const image=new Image()
    pending.set(key,image)
    image.decoding='async'
    const complete=(ok:boolean)=>{
      if(disposed||pending.get(key)!==image)return
      pending.delete(key)
      image.onload=image.onerror=null
      if(ok){
        loaded.set(key,image)
        if(loaded.size>2)loaded.delete(loaded.keys().next().value!)
        retryAt.delete(key)
      }else retryAt.set(key,Date.now()+60000)
      if(key==='c'&&idleReady){
        const ready=idleReady
        idleReady=undefined
        ready(ok)
        return
      }
      refresh()
    }
    image.onload=()=>complete(image.naturalWidth>0&&image.naturalHeight>0)
    image.onerror=()=>complete(false)
    image.src='/dsh-companion/extensions/art?name=resident-'+key
  }
  function draw(f:ResidentFrame){
    if(!ctx||disposed)return
    const shot=chooseFrame(f)
    if(shot.seated||(shot.reaction==='comfort'&&shot.pose==='idle'))load('c')
    const current=load(shot.sheet)
    if(current){
      render(current,shot,f)
      return
    }
    // 单组资源加载失败时回到原图。其余动作仍能继续按日程加载。
    if((shot.sheet==='seat'||shot.sheet==='desk')&&retryAt.has(shot.sheet)){
      const reading=load('a')
      if(reading){
        const fallback={...f,pose:shot.sheet==='desk'?'code' as const:'read' as const,atLaptop:false,tapAge:Infinity,reaction:undefined}
        render(reading,chooseFrame(fallback),fallback)
        return
      }
    }else if(retryAt.has(shot.sheet)&&shot.sheet!=='source'){
      const source=load('source')
      if(source){
        const fallback={...f,pose:'idle' as const,tapAge:Infinity,idle:undefined}
        render(source,chooseFrame(fallback),fallback)
        return
      }
    }
    if(!canvas.dataset.sheet||retryAt.has(shot.sheet)||canvas.dataset.sheet==='d'&&shot.sheet!=='d'){
      ctx.clearRect(0,0,canvas.width,canvas.height)
      disc(ctx,canvas.width*.5,canvas.height*.8,canvas.width*.07,canvas.height*.07,colors.blue)
    }
  }
  return {
    draw,prepare(action:Action,sofa=false,desk=false){
      load(sofa&&action==='idle'?'seat':desk&&action==='code'?'desk':motions[action][0])
    },
    walkReady(){
      if(load('d'))return true
      return pending.has('d')?undefined:false
    },
    prepareIdle(ready:(ok:boolean)=>void){
      if(load('c'))ready(true)
      else if(pending.has('c'))idleReady=ready
      else ready(false)
    },
    cancelIdle(){idleReady=undefined},
    dispose(){
      disposed=true
      idleReady=undefined
      for(const image of pending.values())image.onload=image.onerror=null
      pending.clear();loaded.clear();retryAt.clear();cells.clear()
    },
  }
}
