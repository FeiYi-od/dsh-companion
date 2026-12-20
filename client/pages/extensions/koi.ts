// 统一 960 × 540 水面坐标。鱼群游弋在南侧桥以外，限定活动范围，避免越过岛岸。
type Palette=Record<'white'|'ink'|'red'|'sun'|'foam',string>
type Bay='neighborhood'|'desktop'
const shoals={
  neighborhood:{x:437,y:487,rx:42,ry:21,specks:[[423,489],[448,494],[402,508],[429,515]],water:[454,447]},
  desktop:{x:749,y:496,rx:49,ry:20,specks:[[737,481],[771,480],[753,493],[718,503],[740,512]],water:[708,517]},
} as const

const clamp=(x:number)=>Math.max(0,Math.min(1,x))
const ease=(x:number)=>{const v=clamp(x);return v*v*(3-2*v)}

// 在现有画布上覆盖一层邻近海水的柔边反射，让原画中的静止鱼群让位给游动的锦鲤。
// 仅初始化时取一次同源纹理，不读像素，不修改底图。关闭动效时直接显示原画。
function waterTile(canvas:HTMLCanvasElement,[u,v]:readonly [number,number]){
  const sea=canvas.parentElement?.querySelector<HTMLImageElement>('img.dshc-atlas-art')
  if(!sea?.naturalWidth)return
  const tile=document.createElement('canvas')
  tile.width=88;tile.height=52
  const c=tile.getContext('2d')
  if(!c)return
  const x=sea.naturalWidth/960,y=sea.naturalHeight/540
  c.drawImage(sea,(u-22)*x,(v-13)*y,44*x,26*y,0,0,88,52)
  c.translate(44,26);c.scale(44,26)
  const alpha=c.createRadialGradient(0,0,.64,0,0,1)
  alpha.addColorStop(0,'black');alpha.addColorStop(1,'transparent')
  c.globalCompositeOperation='destination-in';c.fillStyle=alpha;c.fillRect(-1,-1,2,2)
  return tile
}

export function koiAt(bay:Bay,i:number,time:number,age:number){
  const {x,y,rx,ry}=shoals[bay]
  const gather=ease((age-i*.14)/1.9)*(1-ease((age-5)/2.8))
  const t=time*(.34+i*.026)+i*2.37+.32*Math.sin(time*.46+i)+gather*.65
  const r=1-i*.085
  const dx=(rx*r*(1-gather)+gather*(10+i*1.8))*Math.cos(t)
  const dy=(ry*r*(1-gather)+gather*(6+i))*Math.sin(t)
  return {x:x+dx+2*Math.sin(t*3+i),y:y+dy-.22*dx+1.1*Math.cos(t*4)}
}

export function shoal(c:CanvasRenderingContext2D,bay:Bay,paint:Palette){
  const {x,y,specks,water}=shoals[bay]
  const texture=waterTile(c.canvas,water)
  let last=c.canvas.dataset.meal,fed=-100
  const dot=(x:number,y:number,r:number,s:number,color:string,alpha:number)=>{
    c.globalAlpha=alpha;c.fillStyle=color;c.beginPath();c.ellipse(x,y,r,s,0,0,2*Math.PI);c.fill()
  }
  return (t:number)=>{
    if(last!==c.canvas.dataset.meal){last=c.canvas.dataset.meal;fed=t}
    const age=t-fed
    c.save()
    c.globalAlpha=1
    if(texture)for(const [px,py] of specks)c.drawImage(texture,px-22,py-13,44,26)
    if(age<6){
      for(let j=0;j<3;j++){
        const d=age-j*.7
        if(d<0||d>2.4)continue
        c.strokeStyle=paint.foam;c.globalAlpha=.85*(1-d/2.4);c.lineWidth=1
        c.beginPath();c.ellipse(x,y,1+13*d,1+6*d,0,0,2*Math.PI);c.stroke()
      }
      for(let j=0;j<7;j++)dot(x+Math.cos(j*4)*6,y+Math.sin(j*4)*4,1.5,1.2,paint.sun,clamp(5+j*.15-age))
    }
    for(let i=0;i<specks.length;i++){
      const p=koiAt(bay,i,t,age),next=koiAt(bay,i,t+.1,age+.1)
      const angle=Math.atan2((next.y-p.y)/.72,next.x-p.x)
      const size=1.1-.08*i
      const beat=t*6.7+i*3.2,tail=3.3*Math.sin(beat),bend=1.3*Math.sin(beat-.88)
      c.save();c.translate(p.x,p.y);c.scale(size,size*.72);c.rotate(angle)
      dot(-1,2,11,3.5,paint.ink,.3)
      for(const side of [-1,1]){
        c.globalAlpha=.82;c.fillStyle=paint.foam
        c.beginPath();c.moveTo(4,side*2);c.quadraticCurveTo(2,side*6,-2,side*(6+Math.sin(beat)))
        c.lineTo(0,side*2);c.fill()
        c.beginPath();c.moveTo(-5,bend);c.quadraticCurveTo(-10,tail,-14,tail+side*4)
        c.lineTo(-12,tail);c.lineTo(-7,bend-side);c.fill()
      }
      c.fillStyle=paint.white;c.globalAlpha=.97;c.beginPath();c.moveTo(10,0)
      c.bezierCurveTo(8,-5,0,-5,-9,bend);c.bezierCurveTo(0,5,8,5,10,0);c.fill()
      dot(5,0,2.6,2.8,i===2?paint.sun:paint.red,1)
      dot(-1,-.6,2.9,2.4,paint.red,.95);dot(-5,bend*.6,1.3,1.1,paint.sun,.9)
      dot(8,-1.3,.7,.7,paint.ink,1);dot(8,1.3,.7,.7,paint.ink,1)
      dot(-1,-1.4,2.3,.54,paint.white,.63)
      c.restore()
    }
    c.restore()
  }
}
