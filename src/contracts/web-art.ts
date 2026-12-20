/** 主人页面单独托管的网页生图会话。不会接入 Agent 的浏览器工具。 */
export type WebSite='chatgpt'|'gemini'
/** 仅从受支持的官网地址启动。 */
export const webSites={chatgpt:'https://chatgpt.com/',gemini:'https://gemini.google.com/app'} as const
/** 仅在已聚焦的官网视口内解释输入，不提供任意浏览器命令。 */
export type WebInput={kind:'click';x:number;y:number}|{kind:'wheel';x:number;y:number;dy:number}|
  {kind:'key';key:string}|{kind:'text';text:string}
/** 登录与验证阶段分离，未知状态下不能填入素材。 */
export type WebPhase='closed'|'opening'|'login'|'ready'|'verify'|'unknown'|'failed'
/** 单个站点会话的瞬时展示状态。画面与下载结果按需返回。 */
export type WebArtView={
  status:'web-art'
  phase:WebPhase
  native:boolean
  site:WebSite
  available:boolean
  saved:boolean
  proxy:boolean
  origin?:string
  frame?:string
  unchanged?:boolean
  screen?:number
  tip?:string
  prepared?:boolean
  downloading?:boolean
  hasImage?:boolean
  image?:string
}
/** 内置浏览器响应或可公开给主人的错误说明。 */
export type WebArtReply=WebArtView|{reason:string}
/** 供独立电脑端和插件共用的受限请求接口。 */
export type WebArtRequest=(body:Record<string,unknown>)=>Promise<WebArtReply>
