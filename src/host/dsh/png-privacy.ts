/** ComfyUI 把提示词与工作流放入 PNG 文本块。保留像素数据及色彩配置，去除文本和 EXIF。 */
export function cleanPng(input:Buffer){
  if(input.length<33||input.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||input.toString('latin1',12,16)!=='IHDR')return input
  let offset=8,start=0
  const keep:Buffer[]=[]
  while(offset+12<=input.length){
    const next=offset+12+input.readUInt32BE(offset)
    if(next>input.length)break
    const type=input.toString('latin1',offset+4,offset+8)
    if(['tEXt','zTXt','iTXt','eXIf'].includes(type)){
      if(offset>start)keep.push(input.subarray(start,offset))
      start=next
    }
    if(type==='IEND'){
      if(!keep.length)return input.subarray(0,next)
      keep.push(input.subarray(start,next))
      return Buffer.concat(keep)
    }
    offset=next
  }
  throw new Error('Invalid PNG')
}
