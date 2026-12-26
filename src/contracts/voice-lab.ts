import type {SingingScore} from './singing-score.ts'

/** 角色与世界私有的短歌、授权声线。查询元数据不返回音频或原文。 */
export type SongChannel='qq'|'wechat'
/** 当前工作区的音色状态和私聊曲库目录，不含录音正文。 */
export interface VoiceLibrary {
  status:'library'
  version:string
  songs:{id:string;title:string;seconds:number}[]
  channels:Record<SongChannel,boolean>
  /** 现场演唱独立于旧录音和 channels 授权。 */
  scores?:Array<{title:string;builtin:boolean;seconds:number}>
  singing?:Record<SongChannel,boolean>
  sample?:{seconds:number;enabled:boolean}
}
/** 由安装在本机或局域网的服务报告，音色列表只包含可选标识。 */
export interface LabCapabilities {status:'capabilities';clone:boolean;asr:boolean;convert:boolean;voices:string[];vits?:boolean;speakers?:number;fishy?:1;paraformer?:boolean}
/** 远端工坊的公开硬件摘要与固定安装任务，不返回路径或密钥。 */
export interface VoiceDeviceReport {
  status:'device';caps:LabCapabilities
  cpu:string;cores:number;ram:number;free:number;gpu:string;vram:number;vfree:number;disk:number
  canInstall:boolean;ready:boolean
  job?:{id:'cpu-zh';state:'downloading'|'done'|'failed'|'cancelled';bytes:number;total:number;reason?:string}
}
/** 读取或更新声线工坊的响应，试听时才返回音频。 */
export type LabReply = VoiceLibrary | LabCapabilities | VoiceDeviceReport | {status:'clip'; audio:string}
/** 工坊操作参数，修改时须同时提供当前模型版本与曲库版本。 */
export type LabCommand =
  | {op:'view'|'inspect'|'helper'|'device'|'cancel'}
  | {op:'install';fishy?:true}
  | {op:'save-song';title:string;audio:string;consent:true}
  | {op:'remove-song'|'play-song';idSong:string}
  | {op:'channels';qq:boolean;wechat:boolean}
  | {op:'save-score';score:SingingScore;consent:true}
  | {op:'remove-score';title:string}
  | {op:'singing';qq:boolean;wechat:boolean}
  | {op:'sing-preview';title:string}
  | {op:'save-sample';audio:string;transcript:string;consent:true}
  | {op:'sample-switch';enabled:boolean}
  | {op:'remove-sample'}
