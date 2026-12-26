/** 媒体扩展的配置互相独立。 */
export type StudioId='selfie'|'voice'
/** 本机或私有网络优先，外部渠道须按次授权。 */
export type MediaRoute='local'|'api'
/** 此预设使用 Qwen 2.1 专用的多参考图编码器，不能用普通 checkpoint 加载。 */
export const qwenEditor='qwen_image_2.1_int8_convrot.safetensors'
/** 判断选用的模型是否需要 Qwen 多图编辑工作流。 */
export const isQwenEditor=(model:string)=>model.trim().split(/[\\/]/u).at(-1)===qwenEditor
/** 私聊听与说相互独立。保留旧值 reply 代表两项都启用。 */
export type ChatVoiceMode='off'|'listen'|'speak'|'reply'
/** QQ 与微信分别授权本地语音能力，缺少配置时按关闭处理。 */
export type ChatVoiceSettings=Record<'qq'|'wechat',ChatVoiceMode>
/** 服务端返回的模型资料绝不包含密钥。 */
export interface MediaTarget {
  comfy?:boolean
  speed?:number
  enabled:boolean
  baseUrl:string
  model:string
  asr:string
  voice:string
  hasKey:boolean
}
/** 主人保存时需要最近一次读取的配置版本。 */
export interface MediaProfile {
  voices?:Array<{name:string;route:MediaRoute;model:string;voice:string;speed:number}>
  chat?:ChatVoiceSettings
  version:string
  local:MediaTarget
  api:MediaTarget
}
/** 只在相应能力已启用时交付一次短期结果。 */
export type MediaReply =
  | import('./voice-lab.ts').LabReply
  | import('./web-art.ts').WebArtView
  | {status:'helper';zip:string}
  | GpuMedia
  | {status:'album';version:string;refs:string[];qq:boolean;wechat:boolean}
  | {status:'profile';profile:MediaProfile}
  | {status:'inspiration';text:string}
  | {status:'running'|'cancelled';route:MediaRoute}
  | {status:'done';route:MediaRoute;value:string}
/** 初始不启用任一模型。端点需由主人指定。 */
export function emptyMediaProfile():MediaProfile {
  const target=():MediaTarget=>({enabled:false,baseUrl:'',model:'',asr:'',voice:'',hasKey:false})
  return {version:'0',local:target(),api:target()}
}
/** 本地算力机的受限模型安装任务。 */
export type GpuJob=import('./gpu.ts').GpuJob
/** 可套用的本地模型及安装、显存适配信息。 */
export type GpuChoice={id:string;label:string;model:string;installed:boolean;recommended:boolean;available:boolean;reason:string;bytes:number;url:string;configured?:boolean}
/** 仅向管理面板返回硬件摘要、选项和当前下载进度。 */
export type GpuMedia={status:'gpu';name:string;total:number;free:number;helper:boolean;models:GpuChoice[];job?:GpuJob}
/** 完整 Diffusers 目录由算力机上的 MOSS 插件读取。 */
export const isMossHF=(model:string)=>model.trim().startsWith('moss-hf:')
/** 原生 MOSS 采用三个独立权重文件。 */
export const isMossNative=(model:string)=>model==='moss-bf16'||model==='moss-int8'
