const invalid=()=>{throw new Error('invalid media input')}
export function bytes(value:unknown,limit:number){
  if(typeof value!=='string'||!value||value.length>Math.ceil(limit/3)*4||value.length%4!==0||/[^A-Za-z0-9+/=]/u.test(value))return invalid()
  const b=Buffer.from(value,'base64')
  if(!b.length||b.length>limit||b.toString('base64')!==value)return invalid()
  return b
}
export function referenceBytes(raw:unknown){
  if(!Array.isArray(raw)||raw.length>3)return invalid()
  const refs=raw.map(v=>bytes(v,360*1024))
  if(refs.reduce((n,b)=>n+b.length,0)>1024*1024||refs.some(b=>b.length<5||b.readUInt16BE(0)!==0xffd8||b.readUInt16BE(b.length-2)!==0xffd9))return invalid()
  return refs
}
