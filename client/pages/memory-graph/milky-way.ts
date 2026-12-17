// Density map in the disk plane. One cached texture per document, unrelated to
// the number of memories. Only the separately projected nodes are interactive.
const disks = new WeakMap<Document,HTMLCanvasElement>()
export const armPhase = (radius:number) => 4.15*Math.log(radius+0.14)+0.32

export function stellarDisk(doc:Document) {
  const cached=disks.get(doc)
  if(cached)return cached
  const disk=doc.createElement('canvas')
  const n=1080
  disk.width=n;disk.height=n
  const ctx=disk.getContext('2d')!
  const frame=ctx.createImageData(n,n)
  let seed=88973
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
  const field=Float32Array.from({length:65536},()=>rand()-0.5)
  const cell=(x:number,y:number)=>field[((y&255)<<8)|(x&255)]!
  const noise=(x:number,y:number)=>{
    const a=Math.floor(x),b=Math.floor(y)
    const u=x-a,v=y-b
    const s=u*u*(3-2*u),t=v*v*(3-2*v)
    return ((1-s)*cell(a,b)+s*cell(a+1,b))*(1-t)+((1-s)*cell(a,b+1)+s*cell(a+1,b+1))*t
  }
  const bell=(v:number)=>Math.exp(-v*v)
  for(let j=0;j<n;j++)for(let i=0;i<n;i++){
    const x=(i/n-0.5)*2.4,z=(j/n-0.5)*2.4
    const r=Math.sqrt(x*x+z*z)
    if(r>1.19)continue
    const grain=rand()
    const a=noise(x*5,z*5),b=noise(x*15,z*15),c=noise(x*44,z*44)
    const cloud=0.65*a+0.74*b+0.62*c+0.49*noise(x*109,z*109)+0.39*noise(x*268,z*268)
    const phi=Math.atan2(z,x)-armPhase(r)+0.23*a+0.14*b+0.06*c
    const lane=Math.sin(phi)
    const primary=bell(lane*2.75)
    const spurs=bell(Math.cos(phi+0.37+0.48*a)*3.9)
    const ridge=0.8*primary+0.38*spurs
    const shade=1-0.84*bell(Math.sin(phi-0.36+0.13*c)*7.5)*Math.min(1,r*6)
    const taper=Math.min(1,(1.19-r)*4.5)**2
    const glow=Math.exp(-2.25*r)*taper
    const gas=glow*(29+195*ridge)*Math.max(0.04,1+1.5*cloud)*(0.55+0.87*grain)*shade
    const bulge=(255*bell(r/0.092)+95*bell(r/0.24)+46*bell(Math.sqrt(x*x+5*z*z)/0.34))*(0.76+0.44*grain)*shade
    const hot=360*ridge*glow*Math.max(0,cloud-0.35)
    const star=grain>0.978?Math.pow(rand(),3)*taper*(32+165*ridge):0
    const idx=4*(i+j*n)
    frame.data[idx]=bulge+gas*0.67+hot+star
    frame.data[idx+1]=bulge*0.83+gas*0.88+hot*0.29+star
    frame.data[idx+2]=bulge*0.58+gas*1.52+hot*0.62+star*1.2
    frame.data[idx+3]=255
  }
  ctx.putImageData(frame,0,0)
  disks.set(doc,disk)
  return disk
}

// A distant plane of field stars behind the planetary systems.
export function paintDeepField(canvas:HTMLCanvasElement){
  const ctx=canvas.getContext('2d')
  if(!ctx)return
  const width=canvas.width=1400,height=canvas.height=860
  ctx.globalCompositeOperation='lighter'
  ctx.save()
  ctx.translate(width*-0.12,height*1.16)
  ctx.rotate(-0.53)
  ctx.scale(1,0.34)
  ctx.globalAlpha=0.65
  ctx.drawImage(stellarDisk(canvas.ownerDocument),-1720,-1720,3440,3440)
  ctx.restore()
  let seed=177
  const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)
  ctx.fillStyle='white'
  for(let i=0;i<4200;i++){
    const x=random()*width,y=random()*height,r=0.42+random()**8*1.6
    ctx.globalAlpha=0.2+random()*0.65
    ctx.fillRect(x,y,r,r)
    if(i%131===0){
      ctx.globalAlpha=0.65
      ctx.fillRect(x-4,y,9,0.7)
      ctx.fillRect(x,y-5,0.7,11)
    }
  }
}
