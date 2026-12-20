const types={
  webm:'audio/webm',mp3:'audio/mpeg',wav:'audio/wav',
  ogg:'audio/ogg',mp4:'audio/mp4',m4a:'audio/mp4',
}
const aliases:Record<string,string>={
  'audio/mp3':'audio/mpeg','audio/x-mp3':'audio/mpeg','audio/x-wav':'audio/wav',
  'audio/wave':'audio/wav','audio/vnd.wave':'audio/wav','application/ogg':'audio/ogg',
  'audio/x-m4a':'audio/mp4','audio/m4a':'audio/mp4','video/mp4':'audio/mp4','video/webm':'audio/webm',
}
const limit=8*1024*1024
const tooLarge='音频不能超过 8 MiB，请剪短后重试。'
const unsupported='请选择 WebM、MP3、WAV、OGG、MP4 或 M4A 音频。'
export const audioAccept=Object.keys(types).map(ext=>'.'+ext).join(',')

function mediaType(value:string){
  const type=value.split(';',1)[0]!.trim().toLowerCase()
  return aliases[type]??type
}

// 部分系统的文件选择器没有给出 MIME。录音和文件交给引擎时统一去掉 codecs 参数。
export function inputAudio(blob:Blob,name?:string):Blob{
  if(!blob.size)throw new Error('音频为空，请重新选择或录制。')
  if(blob.size>limit)throw new Error(tooLarge)
  const type=mediaType(blob.type)
  const ext=name?.match(/\.([^.]+)$/)?.[1]?.toLowerCase()
  const expected=ext&&Object.hasOwn(types,ext)?types[ext as keyof typeof types]:undefined
  if(name!==undefined&&(!expected||(type&&type!=='application/octet-stream'&&type!==expected))){
    throw new Error(unsupported)
  }
  const mime=expected??type
  if(!Object.values(types).includes(mime))throw new Error(unsupported)
  return blob.type===mime?blob:blob.slice(0,blob.size,mime)
}

export function audioExtension(blob:Blob){
  const mime=mediaType(blob.type)
  return Object.entries(types).find(([,type])=>type===mime)?.[0]??'mp3'
}

export function microphoneIssue(){
  if(typeof navigator==='undefined'||!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==='undefined'){
    return '录音需要支持麦克风的浏览器和安全页面，也可以直接选择文件。'
  }
  return ''
}

function microphoneFailure(error:unknown){
  switch(error instanceof Error?error.name:''){
    case 'NotAllowedError':case 'SecurityError':return '未获麦克风权限。请在浏览器中允许录音，或选择文件。'
    case 'NotFoundError':return '未找到麦克风，请检查设备连接。'
    case 'NotReadableError':return '麦克风可能被占用，请关闭其他录音应用后重试。'
    case 'NotSupportedError':return '浏览器无法录制支持的格式，请改用音频文件。'
    default:return '无法录音，请检查麦克风和浏览器权限。'
  }
}

// 仅在点击录音时调用。权限弹窗无法由页面关闭，取消后即使迟到的授权成功也立即释放音轨。
export function recordAudio(started:()=>void,complete:(audio:Blob)=>void,failed:(message:string)=>void){
  let stream:MediaStream|undefined
  let recorder:MediaRecorder|undefined
  let closed=false
  const parts:Blob[]=[]
  let bytes=0

  function release(){
    stream?.getTracks().forEach(track=>track.stop())
    stream=undefined
  }
  function stop(){
    try{
      if(recorder&&recorder.state!=='inactive')recorder.stop()
    }catch{
      recorder=undefined
      fail('录音中断，请重新录制。')
    }finally{release()}
  }
  function cancel(){
    if(closed)return
    closed=true
    if(recorder)recorder.ondataavailable=recorder.onstop=recorder.onerror=null
    parts.length=0
    stop()
  }
  function fail(message:string){
    if(closed)return
    cancel()
    failed(message)
  }
  async function open(){
    try{
      stream=await navigator.mediaDevices.getUserMedia({audio:true})
      if(closed){release();return}
      const mimeType=['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/webm','audio/mp4','audio/ogg']
        .find(type=>MediaRecorder.isTypeSupported?.(type))
      const capture=new MediaRecorder(stream,mimeType?{mimeType}:undefined)
      recorder=capture
      capture.onerror=()=>fail('录音中断，请检查麦克风后重新录制。')
      capture.ondataavailable=event=>{
        if(!event.data.size)return
        bytes+=event.data.size
        if(bytes>limit){fail(tooLarge);return}
        parts.push(event.data)
      }
      capture.onstop=()=>{
        const audio=new Blob(parts,{type:capture.mimeType||parts[0]?.type||mimeType})
        let result:Blob
        try{result=inputAudio(audio)}
        catch(error){fail(error instanceof Error?error.message:unsupported);return}
        cancel()
        complete(result)
      }
      capture.start(1000)
      started()
    }catch(error){fail(microphoneFailure(error))}
  }
  // 先让调用者持有取消句柄，兼容直接抛出权限错误的浏览器。
  queueMicrotask(()=>{if(!closed)void open()})
  return {stop,cancel}
}
