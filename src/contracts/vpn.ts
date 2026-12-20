/** 网页生图浏览器专用网络模式。其他模块沿用原配置。 */
export type VpnMode='inherit'|'direct'|'custom'|'mihomo'
/** 内置的匿名测速目标。 */
export type VpnSite='chatgpt'|'gemini'|'x'|'youtube'|'bilibili'|'tiktok'|'scholar'|'arxiv'|'pubmed'
/** 固定站点的匿名探测结果。 */
export type VpnCheck={site:VpnSite;state:'ok'|'verify'|'denied'|'error';detail:string;ms:number}
/** 返回给主人面板的配置摘要，不包含代理地址、订阅链接和节点凭据。 */
export interface VpnView{
  version:string
  mode:VpnMode
  core:'missing'|'installed'|'unsupported'
  coreVersion:string
  phase:'idle'|'installing'|'starting'|'running'|'failed'
  message?:string
  custom:boolean
  inherited:boolean
  nodes:Array<{name:string;type:string;ms?:number}>
  auto?:boolean
  tun?:boolean
  system?:boolean
  tunReason?:string
  systemReason?:string
  measuring?:boolean
  selected:number
  subscription:boolean
  skipped:number
  checks?:VpnCheck[]
}
