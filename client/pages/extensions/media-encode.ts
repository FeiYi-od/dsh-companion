export function encode(blob:Blob){
  return new Promise<string>((resolve,reject)=>{
    const file=new FileReader()
    file.onerror=()=>reject(new Error('无法读取文件，请重选。'))
    file.onload=()=>resolve(String(file.result).split(',')[1]??'')
    file.readAsDataURL(blob)
  })
}
