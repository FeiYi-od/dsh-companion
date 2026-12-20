import {existsSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {homedir} from 'node:os'
import {isMossHF,qwenEditor,type GpuChoice,type GpuMedia} from '../../contracts/media.ts'
import type {GpuReport} from '../../contracts/gpu.ts'
import {mossDirectory} from './comfy-local.ts'
import {probeGpu,controlGpu} from './gpu-probe.ts'

const catalog='https://huggingface.co/Comfy-Org/MOSS-Image'
const supported=['moss-bf16','moss-int8','animagine','sd15']
type Server={baseUrl:string;key?:string;model:string}
const sample=(paths:string[],match:RegExp)=>paths.find(path=>path.length<=160&&match.test(path.split(/[\\/]/u).at(-1)!))

/** 远程引擎的文件路径必须由该引擎报告。仅对同机地址核对已知目录，不遍历磁盘。 */
export function localMoss(server:Server){
  const host=new URL(server.baseUrl).hostname
  if(!['localhost','127.0.0.1','[::1]'].includes(host))return
  const roots=[process.env.DSH_MOSS_DIR,isMossHF(server.model)?server.model.slice(8):'',
    join(homedir(),'MOSS-Image','SFT'),join(homedir(),'ComfyUI','models','MOSS-Image-SFT'),
    join(homedir(),'Downloads','MOSS-Image-SFT'),join(homedir(),'AI','MOSS-Image','SFT')]
  for(const path of roots){
    if(!path||!mossDirectory(path))continue
    if(['model_index.json','text_encoder/model.safetensors.index.json','tokenizer/tokenizer.json',
        'transformer/diffusion_pytorch_model.safetensors.index.json','vae/diffusion_pytorch_model.safetensors'].every(f=>existsSync(join(path,f)))){
      try{
        const complete=['text_encoder/model.safetensors.index.json','transformer/diffusion_pytorch_model.safetensors.index.json'].every(f=>{
          const raw=JSON.parse(readFileSync(join(path,f),'utf8'))
          const files=new Set(Object.values(raw.weight_map))
          return files.size&&files.size<128&&[...files].every(v=>typeof v==='string'&&/^[\w.-]+\.safetensors$/u.test(v)&&existsSync(resolve(path,f,'..',v)))
        })
        if(complete)return path
      }catch{/* 目录不完整，不标为可用。 */}
    }
  }
}
export function gpuChoices(g:GpuReport):GpuMedia{
  const {name,total,free,helper,job}=g
  const gib=total/2**30
  const cpu=/^cpu\b|\bcpu only\b/i.test(name)||!total
  const models:GpuChoice[]=[]
  // 显存分档是本插件的保守建议。按单卡标称容量取整，不把当前可用显存当作硬件上限。
  const vram=cpu?0:Math.round(gib)
  function add(id:string,label:string,model:string,installed:boolean,available:boolean,bytes:number,url:string,reason:string){
    models.push({id,label,model,installed,available,reason,bytes,url,recommended:false})
  }
  if(g.mossLoader&&g.mossPath&&mossDirectory(g.mossPath)){
    add('moss-hf','MOSS-Image SFT · 已有目录','moss-hf:'+g.mossPath,true,true,0,
      'https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT','可复用完整目录，文本编码器在 CPU 上运行。')
  }
  for(const high of [false,true]){
    const id=high?'moss-bf16':'moss-int8'
    const type=high?'bf16':'int8_convrot'
    const missing=[
      !g.unets.includes('moss_image_sft_'+type+'.safetensors')?'主模型':'',
      !g.clips.includes('qwen3.5_9b_'+type+'.safetensors')?'文本编码器':'',
      !g.vaes.includes('flux2-vae_small.safetensors')?'VAE':'',
    ].filter(Boolean)
    const present=g.installed.includes(id)||!missing.length
    const spec=high?'建议 24 GB 及以上。':'建议 12 GB 及以上，优先节省显存。'
    const reason=!g.mossNative?'需要支持 moss_image 的 ComfyUI。'+(g.mossLoader?'已有整包可填写 moss-hf: 加模型绝对目录。':''):
      spec+(present?'组件齐全。':'缺少'+missing.join('、')+'。')
    add(id,'MOSS-Image SFT · '+(high?'BF16':'INT8'),id,present,g.mossNative,high?29720489476:15411341830,catalog,reason)
  }
  const anime=sample(g.checkpoints,/^animagine[-_]?xl[-_]?4.*\.safetensors$/iu)
  add('animagine','Animagine XL 4.0',anime??'animagine-xl-4.0-opt.safetensors',!!anime||g.installed.includes('animagine'),
    true,6938350040,'https://huggingface.co/cagliostrolab/animagine-xl-4.0','建议 8 GB 及以上，适合动漫插画。')
  const sd=sample(g.checkpoints,/^v1-5-pruned-emaonly\.safetensors$/iu)
  add('sd15','Stable Diffusion 1.5',sd??'v1-5-pruned-emaonly.safetensors',!!sd||g.installed.includes('sd15'),
    true,4265146304,'https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5','建议 4 GB 及以上，自动使用半尺寸画幅。')
  if(g.qwen&&g.unets.includes(qwenEditor)&&g.clips.includes('qwen3vl_8b_int8_convrot.safetensors')&&
    g.vaes.includes('qwen_image_2.1_vae_bf16.safetensors')){
    add('qwen-edit','Qwen 2.1 · 多图编辑',qwenEditor,true,true,0,'','需要 1 至 3 张参考图。')
  }
  const order=vram>=24?['moss-hf','moss-bf16','moss-int8','animagine','sd15']:
    vram>=12?['moss-hf','moss-int8','animagine','sd15']:vram>=8?['animagine','sd15']:vram>=4?['sd15']:[]
  const ranked=order.map(id=>models.find(m=>m.id===id&&m.available))
  const selected=ranked.find(m=>m?.installed)??ranked.find(Boolean)
  if(selected)selected.recommended=true
  models.sort((a,b)=>Number(b.recommended)-Number(a.recommended)||Number(b.available&&b.installed)-Number(a.available&&a.installed))
  return {status:'gpu',name,total,free,helper,models,...(job?{job}:{})}
}
export async function gpuControl(server:Server,action:string,modelId:unknown,signal:AbortSignal){
  const report=await probeGpu(server,signal)
  if(report.mossLoader&&!report.mossPath){
    const path=localMoss(server)
    if(path)report.mossPath=path
  }
  const media=gpuChoices(report)
  // 正常的远程 HF 加载器不公开磁盘目录。能识别已保存的路径，但不声称已核验分片。
  if(report.mossLoader&&!report.mossPath&&isMossHF(server.model)&&mossDirectory(server.model.slice(8))){
    for(const choice of media.models)choice.recommended=false
    media.models.unshift({id:'moss-hf',label:'MOSS-Image SFT · 已有目录',model:server.model,configured:true,
      installed:false,available:true,recommended:true,bytes:0,url:'https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT',
      reason:'已检测到目录加载器。使用现有路径，远程文件完整性可通过试生成确认。'})
  }
  if(action==='media-gpu')return media
  const choice=media.models.find(m=>m.id===modelId)
  if(!choice||!supported.includes(choice.id)||!report.helper)return {reason:'请先检测显卡并连接算力机上的模型助手。'}
  if(action==='media-install'){
    if(!choice.available)return {reason:choice.reason}
    if(choice.installed||report.job?.state==='downloading')return media
  }else if(action!=='media-cancel-install'||media.job?.id!==choice.id)return {reason:'没有相符的下载任务。'}
  media.job=await controlGpu(server,action==='media-install'?'install':'cancel',choice.id,signal)
  return media
}
