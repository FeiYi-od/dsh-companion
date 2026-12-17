// A local random seed keeps a system recognizable across visits. Neither the
// seed nor the texture IDs carry memory content or leave the browser.
export const PLANET_COUNT=12
export const MOON=PLANET_COUNT
export const SUN=24
const key='dshc-orbit-seed-v1'
let volatileSeed:number|undefined

export function librarySeed(renew=false):number {
  try{
    if(!renew){
      const saved=localStorage.getItem(key)
      if(saved && /^\d{1,10}$/.test(saved))return Number(saved)>>>0
    }
  }catch{ /* storage may be disabled */ }
  if(renew||volatileSeed===undefined){
    const next=globalThis.crypto?.getRandomValues(new Uint32Array(1))[0]??Math.floor(Math.random()*4294967296)
    volatileSeed=next
    try{localStorage.setItem(key,String(next))}catch{ /* in-memory fallback */ }
  }
  return volatileSeed
}

export function drawMaterials(seed:number,system:string,count:number,moons=false):number[] {
  let state=seed>>>0
  for(let i=0;i<system.length;i++)state=Math.imul(state^system.charCodeAt(i),16777619)>>>0
  const rand=()=>{
    state=(state+0x6D2B79F5)>>>0
    let x=Math.imul(state^(state>>>15),1|state)
    x^=x+Math.imul(x^(x>>>7),61|x)
    return ((x^(x>>>14))>>>0)/4294967296
  }
  const out:number[]=[]
  const length=moons?SUN-MOON:PLANET_COUNT
  while(out.length<count){
    const pool=Array.from({length},(_,i)=>moons?MOON+i:i)
    const take=8
    for(let i=0;i<take;i++){
      const j=i+Math.floor(rand()*(length-i))
      ;[pool[i],pool[j]]=[pool[j]!,pool[i]!]
    }
    // Reserve one of the outer tracks for a ringed giant. Its texture is
    // picked at random from the gas giants, with no duplicate in this batch.
    if(!moons){
      const ring=[0,2,4,5,7,9][Math.floor(rand()*6)]!
      const j=pool.indexOf(ring)
      ;[pool[1],pool[j]]=[pool[j]!,pool[1]!]
    }
    if(pool[0]===out.at(-1)) [pool[0],pool[2]]=[pool[2]!,pool[0]!]
    out.push(...pool.slice(0,take))
  }
  return out.slice(0,count)
}
