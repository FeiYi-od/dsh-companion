import { randomInt,randomUUID } from 'node:crypto'
import { isQwenEditor, isMossNative, isMossHF } from '../../contracts/media.ts'
import { cleanPng } from './png-privacy.ts'
import { isIPv4 } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import type { MediaJob } from './media-http.ts'

type Target = { baseUrl: string; model: string; key?: string }
type ImageJob = Extract<MediaJob, { kind: 'image' }>
type Result = { ok: true; value: string } | { ok: false; reason: string; fallback: boolean }
const imageLimit = 10 * 1024 ** 2
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const outputNode = '9'
const unreachable = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'])
class Oversize extends Error {}

function fail(reason: string, fallback = false): Result {
  return { ok: false, reason, fallback }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

// 与模型设置的本地路线一致。保留反向代理前缀，只移除末尾的兼容接口版本段。
function localBase(raw: string) {
  if (raw.length > 500 || /[\u0000-\u0020\\?#]|(?:^|\/)\.{1,2}(?:\/|$)/u.test(raw)) return
  const url = URL.parse(raw)
  if (!url || !/^https?:$/u.test(url.protocol) || url.username || url.password ||
    !/^[/a-zA-Z0-9_.~-]*$/u.test(url.pathname) || url.pathname.includes('//')) return
  const host = url.hostname
  if (host !== 'localhost' && host !== '[::1]' &&
    !(isIPv4(host) && /^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./u.test(host))) return
  return url.origin + url.pathname.replace(/\/+$/u, '').replace(/\/v1$/iu, '')
}

function relativeName(name: string) {
  return !/[\u0000-\u001f\u007f:?*|"<>]/u.test(name) &&
    name.split(/[\\/]/u).every(part => !!part.trim() && !/^[. ]+$/u.test(part))
}

// 原生 API 工作流只用 ComfyUI 内置节点。提示词是文本输入，不解析为工作流。
export function mossDirectory(path:string){
  return path.length>2&&path.length<=150&&/^(?:[a-zA-Z]:[\\/]|\/(?!\/))/u.test(path)&&
    !/[\u0000-\u001f?#<>|*"]/u.test(path)&&!path.split(/[\\/]/u).includes('..')
}

// HF 目录插件与原生分件版使用不同的 timestep multiplier，后者沿用原生默认 shift。
function mossWorkflow(id:string,prompt:string,width:number,height:number){
  const graph:Record<string,{class_type:string;inputs:Record<string,unknown>}>={}
  const node=(key:string,type:string,inputs:Record<string,unknown>)=>{
    graph[key]={class_type:type,inputs}
    return [key,0]
  }
  let model,clip,vae
  if(isMossHF(id)){
    const loader=node('1','MOSSImageHFLoader',{model_path:id.slice(8),weight_dtype:'bf16',text_device:'cpu'})
    model=node('15','ModelSamplingSD3',{model:loader,shift:5})
    clip=['1',1]
    vae=['1',2]
  }else{
    const quant=id==='moss-bf16'?'bf16':'int8_convrot'
    model=node('1','UNETLoader',{unet_name:'moss_image_sft_'+quant+'.safetensors',weight_dtype:'default'})
    clip=node('2','CLIPLoader',{clip_name:'qwen3.5_9b_'+quant+'.safetensors',type:'moss_image',device:'cpu'})
    vae=node('3','VAELoader',{vae_name:'flux2-vae_small.safetensors'})
  }
  model=node('13','SkipLayerGuidanceDiTSimple',{model,double_layers:'',single_layers:'22',start_percent:0,end_percent:1})
  const positive=node('4','CLIPTextEncode',{clip,text:prompt})
  const negative=node('5','CLIPTextEncode',{clip,text:''})
  const latent_image=node('6','EmptyFlux2LatentImage',{width,height,batch_size:1})
  const samples=node('7','KSampler',{model,positive,negative,latent_image,seed:randomInt(2**32),steps:30,
    cfg:3,sampler_name:'euler',scheduler:'sgm_uniform',denoise:1})
  const images=node('8','VAEDecode',{samples,vae})
  node(outputNode,'SaveImage',{images,filename_prefix:'dsh-companion'})
  return graph
}
function workflow(model: string, job: ImageJob) {
  const [width, height] = job.size.split('x').map(Number)
  if(isMossNative(model)||isMossHF(model))return mossWorkflow(model,job.prompt,width!,height!)
  const scale=model.toLowerCase().includes('v1-5-pruned-emaonly')?.5:1
  return {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: model } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width:width!*scale, height:height!*scale, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { clip: ['4', 1], text: job.prompt } },
    '7': { class_type: 'CLIPTextEncode', inputs: { clip: ['4', 1], text: '' } },
    '3': { class_type: 'KSampler', inputs: {
      model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0],
      seed: randomInt(2 ** 32), steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
    } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    [outputNode]: { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'dsh-companion' } },
  }
}

// 仅提交阶段、所有连接尝试都明确失败时才允许改走另一条已授权的路线。
function neverConnected(error: unknown, depth = 0): boolean {
  const detail = object(error)
  if (!detail || depth > 4 || detail.name === 'AbortError' || detail.name === 'TimeoutError') return false
  if (detail.code !== undefined && !unreachable.has(String(detail.code))) return false
  if (error instanceof AggregateError) {
    return !!error.errors.length && error.errors.every(cause => neverConnected(cause, depth + 1))
  }
  return detail.cause === undefined ? detail.code !== undefined : neverConnected(detail.cause, depth + 1)
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {})
}

// 不信任 Content-Length。限制解压后的实际字节并在取消时唤醒阻塞的 reader。
async function read(response: Response, limit: number, signal: AbortSignal) {
  if (!response.body) throw new Error()
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    if (Number(response.headers.get('content-length')) > limit) throw new Oversize()
    let total = 0
    let buffer = Buffer.alloc(0)
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return buffer.subarray(0, total)
      const end = total + value.byteLength
      if (end > limit) throw new Oversize()
      if (end > buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(8192, end, buffer.length * 2)))
        buffer.copy(next, 0, 0, total)
        buffer = next
      }
      buffer.set(value, total)
      total = end
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

async function json(response: Response, limit: number, signal: AbortSignal) {
  const bytes = await read(response, limit, signal)
  return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}

function succeeded(value: unknown) {
  if (value === undefined) return true // 旧版历史仅包含 prompt 和 outputs
  const status = object(value)
  if (!status || (status.completed !== undefined && status.completed !== true)) return false
  return status.status_str === undefined ? status.completed === true : status.status_str === 'success'
}

function outputQuery(entry: Record<string, unknown>) {
  const images = object(object(entry.outputs)?.[outputNode])?.images
  if (!Array.isArray(images) || images.length !== 1) return
  const image = object(images[0])
  if (image?.type !== 'output') return
  const { filename, subfolder = '' } = image
  if (typeof filename !== 'string' || filename.length > 255 || !relativeName(filename) ||
      /[%/\\]/u.test(filename) || !/\.(?:png|jpe?g|webp)$/iu.test(filename) ||
      typeof subfolder !== 'string' || subfolder.length > 512 || subfolder.includes('%') ||
      (subfolder && !relativeName(subfolder))) return
  return new URLSearchParams({ filename, subfolder, type: 'output' })
}

function imageURL(bytes: Buffer, filename: string) {
  let mime: string | undefined
  if (/\.png$/iu.test(filename) && bytes.subarray(0, png.length).equals(png)) mime = 'image/png'
  if (/\.jpe?g$/iu.test(filename) && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = 'image/jpeg'
  if (/\.webp$/iu.test(filename) && bytes.toString('latin1', 0, 4) === 'RIFF' &&
      bytes.toString('latin1', 8, 12) === 'WEBP') mime = 'image/webp'
  return mime && 'data:' + mime + ';base64,' + cleanPng(bytes).toString('base64')
}

// 只上传本轮已经压缩过的 JPEG，不接收来自模型或用户的输入路径。
async function qwenWorkflow(base:string,options:RequestInit,signal:AbortSignal,model:string,job:ImageJob){
  const graph:Record<string,{class_type:string;inputs:Record<string,unknown>}>={}
  const node=(id:string,type:string,inputs:Record<string,unknown>)=>{
    graph[id]={class_type:type,inputs}
    return [id,0]
  }
  const sources:Record<string,unknown>={}
  for(const [i,ref] of job.refs.entries()){
    signal.throwIfAborted()
    const name='dsh-'+randomUUID()+'.jpg'
    const form=new FormData()
    form.set('image',new Blob([new Uint8Array(ref)],{type:'image/jpeg'}),name)
    form.set('type','temp')
    const response=await fetch(base+'/upload/image',{...options,method:'POST',body:form})
    if(response.status!==200||response.redirected){discard(response);throw new Error()}
    const file=await json(response,4096,signal)
    if(file?.type!=='temp'||file.name!==name||file.subfolder)throw new Error()
    sources['images.image_'+(i+1)]=node(String(10+i),'LoadImage',{image:name+' [temp]'})
  }
  const unet=node('1','UNETLoader',{unet_name:model,weight_dtype:'default'})
  const clip=node('2','CLIPLoader',{clip_name:'qwen3vl_8b_int8_convrot.safetensors',type:'qwen_image',device:'default'})
  const vae=node('3','VAELoader',{vae_name:'qwen_image_2.1_vae_bf16.safetensors'})
  const positive=node('4','TextEncodeQwenImage21',{clip,vae,resolution:1024,
    prompt:'以图一为主要参考，其他图仅供辅助。'+job.prompt,negative_prompt:'',...sources})
  const samples=node('7','KSampler',{model:unet,positive,negative:['4',1],latent_image:['4',2],
    seed:randomInt(2**32),steps:20,cfg:2.5,sampler_name:'er_sde',scheduler:'beta',denoise:1})
  const images=node('8','VAEDecode',{samples,vae})
  node(outputNode,'SaveImage',{images,filename_prefix:'dsh-companion'})
  return graph
}

export async function requestComfy(target: Target, job: ImageJob, signal: AbortSignal): Promise<Result> {
  const stopped = () => fail('已取消或超时。已提交的 ComfyUI 任务可能继续运行，请先核对队列。')
  if (signal.aborted) return stopped()
  const edit=isQwenEditor(target.model)
  if (job.refs.length && !edit) return fail('ComfyUI 原生文生图不支持参考图。请改用 Qwen 2.1 编辑预设或兼容接口。')
  if(edit&&(!job.refs.length||job.refs.length>3||job.refs.some(b=>b.length<5||b.length>360*1024||
    b.readUInt16BE(0)!==0xffd8||b.readUInt16BE(b.length-2)!==0xffd9)))return fail('Qwen 2.1 编辑需要一至三张 JPEG 参考图。')
  const base = localBase(target.baseUrl)
  if (!base) return fail('请填写本机或局域网的 ComfyUI 服务地址。')
  if(isMossHF(target.model)){
    if(!mossDirectory(target.model.slice(8)))return fail('请填写算力机本地的 MOSS 模型绝对目录。')
  }else if(!relativeName(target.model))return fail('请填写 ComfyUI 中完整的 checkpoint 名称，包含子文件夹和扩展名。')
  if (!job.prompt.trim() || job.prompt.length > 3000 || !['1024x1024', '1024x1536', '1536x1024'].includes(job.size)) {
    return fail('请检查提示词和画幅。')
  }
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  let submitted = false
  try {
    const headers = new Headers()
    if (target.key) headers.set('Authorization', 'Bearer ' + target.key)
    const options: RequestInit = { headers, signal: stop, redirect: 'error', credentials: 'omit', cache: 'no-store' }
    const post = new Headers(headers)
    post.set('Content-Type', 'application/json')
    let response: Response
    let prompt
    if(edit){
      try{prompt=await qwenWorkflow(base,options,stop,target.model,job)}
      catch{return stop.aborted?stopped():fail('ComfyUI 暂存参考图失败，请检查上传权限和服务连接。')}
    }else prompt=workflow(target.model,job)
    try {
      response = await fetch(base + '/prompt', {
        ...options, method: 'POST', headers: post, body: JSON.stringify({ prompt }),
      })
    } catch (error) {
      if (stop.aborted) return stopped()
      return neverConnected(error) ? fail('无法连接本地 ComfyUI 服务。', true) :
        fail('无法确认 ComfyUI 是否收到任务，请核对队列。')
    }
    if (stop.aborted || response.redirected || !response.ok) {
      discard(response)
      if (stop.aborted) return stopped()
      if (response.redirected) return fail('ComfyUI 不能使用重定向，请填写服务的直接地址。')
      if(response.status===400&&(isMossHF(target.model)||isMossNative(target.model)))
        return fail('请检查 MOSS 加载方式、主模型、文本编码器和 VAE，或重新检测模型。')
      if (response.status === 400) return fail(edit?'请检查 Qwen 2.1 模型、编码器、VAE 及 TextEncodeQwenImage21 节点是否齐全。':'ComfyUI 拒绝工作流，请检查 checkpoint 全名、子目录和模型类型。')
      return fail('ComfyUI 提交返回 HTTP ' + response.status + '。', [404, 405, 429, 501, 503].includes(response.status))
    }
    submitted = true
    const queued = await json(response, 64 * 1024, stop)
    const id = queued?.prompt_id
    if (queued?.error || Object.keys(object(queued?.node_errors) ?? {}).length ||
        typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) {
      return fail('ComfyUI 未返回有效的任务编号，请检查模型设置并核对队列。')
    }
    const get = async (path: string) => {
      stop.throwIfAborted()
      const result = await fetch(base + path, { ...options, method: 'GET' })
      if (stop.aborted || result.redirected || result.status !== 200) {
        discard(result)
        throw new Error()
      }
      return result
    }
    // 不调用全局 history、queue 或 interrupt，避免读到或中断其他用户的任务。
    for (let delay = 250; ; delay = Math.min(2000, delay * 2)) {
      const history = await json(await get('/history/' + id), 512 * 1024, stop)
      if (!history || history.error) return fail('无法读取 ComfyUI 任务记录，请在服务端核对结果。')
      if (!Object.hasOwn(history, id)) {
        await wait(delay, undefined, { signal: stop })
        continue
      }
      const entry = object(history[id])
      if (!entry || (entry.prompt_id !== undefined && entry.prompt_id !== id) ||
          (entry.prompt !== undefined && (!Array.isArray(entry.prompt) || entry.prompt[1] !== id))) {
        return fail('ComfyUI 返回的任务记录不匹配。')
      }
      if (entry.error || !succeeded(entry.status)) {
        return fail('ComfyUI 执行未成功，请检查 checkpoint、显存和服务端任务记录。')
      }
      const query = outputQuery(entry)
      if (!query) return fail('ComfyUI 未返回本次任务的有效输出图片。')
      const bytes = await read(await get('/view?' + query), imageLimit, stop)
      if (stop.aborted) return stopped()
      const value = imageURL(bytes, query.get('filename')!)
      return value ? { ok: true, value } : fail('ComfyUI 返回的图片格式无效。')
    }
  } catch (error) {
    if (stop.aborted) return stopped()
    if (error instanceof Oversize) return fail('ComfyUI 响应超过大小限制，单张图片上限为 10 MiB。')
    return fail(submitted ? '无法读取 ComfyUI 任务结果，请在服务端核对，避免重复提交。' : '请检查 ComfyUI 连接设置。')
  }
}
