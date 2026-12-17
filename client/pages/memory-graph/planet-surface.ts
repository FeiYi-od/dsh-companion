import {planetAtlases} from './planet-atlases.ts'
import {MOON, SUN} from './planet-library.ts'

// Geometry stays spherical. Only longitude advances when the body spins.
// Each material has one seamless, repeating albedo map shared across all pages.
const size = 256
const tau = 2 * Math.PI
const blend = (a:number,b:number,f:number) => a+(b-a)*f
const maps = new Map<number,Uint8ClampedArray>()
let loading:Promise<void>|undefined
export function loadAtlases(doc:Document):Promise<void> {
  if(loading)return loading
  loading=Promise.all(planetAtlases.map(async (src,index)=>{
    const img=doc.createElement('img')
    img.src=src
    await img.decode()
    const canvas=doc.createElement('canvas')
    canvas.width=size
    canvas.height=size/2
    const ctx=canvas.getContext('2d',{willReadFrequently:true})!
    const w=img.naturalWidth/2,h=img.naturalHeight/4
    for(let cell=0;cell<8;cell++){
      const kind=index*8+cell
      // Leave a gutter around each tile so mip filtering never sees a neighbour.
      ctx.drawImage(img,(cell%2)*w+3,Math.floor(cell/2)*h+3,w-6,h-6,0,0,size,size/2)
      const pixels=ctx.getImageData(0,0,size,size/2).data
      const ocean=kind===1||kind===8||kind===11
      for(let y=0;y<size/2;y++){
        // Blend the longitude seam, retaining the source texture everywhere else.
        for(let x=0;x<12;x++){
          const a=(y*size+x)*4,b=(y*size+size-1-x)*4
          const f=(1-x/12)**2
          for(let k=0;k<3;k++){
            const mid=(pixels[a+k]!+pixels[b+k]!)/2
            pixels[a+k]=blend(pixels[a+k]!,mid,f)
            pixels[b+k]=blend(pixels[b+k]!,mid,f)
          }
        }
        for(let x=0;x<size;x++){
          const p=(y*size+x)*4
          pixels[p+3]=ocean&&pixels[p+2]!>pixels[p]!+38?186:0
        }
      }
      maps.set(kind,pixels)
    }
  }).map(job=>job.catch(()=>undefined))).then(()=>undefined)
  return loading
}

// The sun is emissive. Other bodies can use a procedural surface if decoding
// is unavailable, so the view and its memory controls remain usable offline.
function material(kind:number){
  const cached=maps.get(kind)
  if(cached)return cached
  let seed=6215+kind*7161
  const random=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
  const out=new Uint8ClampedArray(size*size*2)
  for(let y=0;y<size/2;y++)for(let x=0;x<size;x++){
    const u=x*tau/size,v=y*tau/size
    const p=(y*size+x)*4
    const wave=Math.sin(9*u+Math.sin(14*v))+Math.cos(22*u+Math.cos(31*v))
    if(kind===SUN){
      const heat=0.57+wave*0.072+(random()-0.5)*0.49
      out[p]=255;out[p+1]=128+heat*147;out[p+2]=16+heat*133
    }else{
      const light=0.78+0.1*Math.sin(53*v+wave*0.4)+random()*0.14
      out[p]=(kind%2?225:129)*light;out[p+1]=172*light;out[p+2]=(kind%2?135:220)*light
    }
  }
  maps.set(kind,out)
  return out
}

export function createSphere(doc:Document,kind:number,diameter:number) {
  const texture=material(kind)
  const canvas=doc.createElement('canvas')
  const n=canvas.width=canvas.height=Math.min(208,Math.max(36,Math.ceil(diameter)))
  const ctx=canvas.getContext('2d')!
  const frame=ctx.createImageData(n,n)
  const data=frame.data
  const normals=new Float32Array(n*n*5)
  const tilt=[0.12,0.38,-0.24,0.23,-0.19,0.32,-0.24,0.03][kind%8]??0
  const sin=Math.sin(tilt),cos=Math.cos(tilt)
  for(let i=0;i<n*n;i++){
    const x=((i%n)+0.5)*2/n-1,y=(Math.floor(i/n)+0.5)*2/n-1
    const q=1-x*x-y*y
    if(q<=0)continue
    const z=Math.sqrt(q),j=i*5
    normals[j]=x;normals[j+1]=y;normals[j+2]=z
    normals[j+3]=size*(0.5+Math.atan2(x*cos+y*sin,z)/tau)
    normals[j+4]=size*Math.min(127,Math.floor(size*(0.25+Math.asin(y*cos-x*sin)/tau)))
    data[i*4+3]=Math.min(255,255*q*n*0.34)
  }
  const hot=kind===SUN
  const air=kind===1||kind===8||kind===11?1:kind>=MOON?0.08:0.42
  return (seconds:number,lx:number,ly:number,lz:number)=>{
    const offset=seconds*size/(kind>=MOON?41:18+kind)+kind*17
    const mirror=Math.sqrt(2+2*lz)
    for(let i=0;i<n*n;i++){
      const k=i*4
      if(!data[k+3])continue
      const j=i*5,x=normals[j]!,y=normals[j+1]!,z=normals[j+2]!
      const longitude=normals[j+3]!+offset,u=Math.floor(longitude),f=longitude-u
      const p=(normals[j+4]!+(u&255))*4
      const t=(normals[j+4]!+((u+1)&255))*4
      const dot=x*lx+y*ly+z*lz
      const daylight=Math.max(0,dot)
      const rim=(1-z)**3
      const lit=Math.min(1,Math.max(0,(dot+0.085)/0.17))
      const light=hot?0.8+0.36*z:0.116+0.99*Math.sqrt(Math.max(0,dot+0.025))*lit
      const lava=kind===6?Math.max(0,texture[p]!-texture[p+2]!-95)*(1-daylight):0
      const halo=hot?0:air*rim*(0.28+daylight)*1.85
      const shine=texture[p+3]?texture[p+3]!*Math.max(0,(dot+z)/mirror)**52:0
      data[k]=blend(texture[p]!,texture[t]!,f)*light+shine+halo*82+lava*1.5
      data[k+1]=blend(texture[p+1]!,texture[t+1]!,f)*light+shine+halo*181+lava*0.35+(hot?0:4)
      data[k+2]=blend(texture[p+2]!,texture[t+2]!,f)*light+shine+halo*255+(hot?0:12)
    }
    ctx.putImageData(frame,0,0)
    return canvas
  }
}
