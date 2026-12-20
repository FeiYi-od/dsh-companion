import type {PlatformId,PlatformStatus} from '../../core/platform/registry.ts'

type Profile={nickname?:string;avatarUrl?:string}
type Site='wechat'|'zhihu'|'xiaoheihe'|'douyin'
type Channel={port:number;uid?:string}
const text=(v:unknown)=>typeof v==='string'?v.trim().slice(0,80)||undefined:undefined

// 冷启动时 B 站 /state 可能只有 UID。独立通道会按会话合并并缓存 /profile 请求。
type BiliState={loggedIn:boolean;channelOnline:boolean;uid?:string;uname?:string;avatarUrl?:string}
export async function completeBiliProfile<T extends BiliState>(
  current:()=>T,fetchProfile:()=>Promise<(Profile&{accountId:string})|undefined>,needAvatar:boolean,
){
  const first=current()
  if(!first.channelOnline||!first.loggedIn||!first.uid||(first.uname?.trim()&&(!needAvatar||first.avatarUrl)))return first
  let timer:ReturnType<typeof setTimeout>|undefined
  try{
    const extra=await Promise.race([fetchProfile(),new Promise<undefined>(resolve=>{
      timer=setTimeout(()=>resolve(undefined),1800)
    })])
    const latest=current()
    if(!latest.loggedIn||!latest.channelOnline||latest.uid!==first.uid||extra?.accountId!==latest.uid)return latest
    return {...latest,uname:latest.uname?.trim()||text(extra.nickname),avatarUrl:latest.avatarUrl||extra.avatarUrl}
  }catch{return current()}finally{clearTimeout(timer)}
}

// 仅向插件自身的本机端口读取当前登录者，不按联系人昵称反查，也不在换号后沿用旧头像。
export async function readChannelProfile(site:Site,channel:Channel|undefined,request=fetch):Promise<Profile|undefined>{
  if(!channel?.uid||!Number.isInteger(channel.port)||channel.port<1||channel.port>65535)return
  const token=process.env[{wechat:'DSH_WECHAT_CHANNEL_TOKEN',zhihu:'DSH_ZHIHU_TOKEN',xiaoheihe:'DSH_XIAOHEIHE_TOKEN',douyin:'DSH_DOUYIN_TOKEN'}[site]]?.trim()
  const headers:Record<string,string>={}
  if(token)headers[site==='zhihu'||site==='douyin'?'x-'+site+'-token':'x-channel-token']=token
  try{
    const response=await request('http://127.0.0.1:'+channel.port+'/profile',{headers,redirect:'error',signal:AbortSignal.timeout(site==='douyin'?3700:1800)})
    if(!response.ok)return
    const body=await response.json() as {ok?:boolean;data?:Record<string,unknown>}
    const data=body.data
    if(!body.ok||!data||data.loggedIn===false)return
    const uid=site==='wechat'?data.wxid:site==='xiaoheihe'?data.heyboxId??data.uid:data.uid
    if(String(uid??'')!==channel.uid)return
    const image=data.avatarUrl??data.avatar
    if(site==='douyin')return {nickname:text(data.nickname),...(typeof image==='string'&&image.length<=131100&&
      /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)?{avatarUrl:image}:{})}
    return {
      nickname:text(data.nickname)??text(data.uname),
      ...(typeof image==='string'&&(image.length<=2048||(site==='wechat'&&image.length<=131100&&
        /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)))?{avatarUrl:image}:{}),
    }
  }catch{return}
}

export function accountCards(items:readonly PlatformStatus[],details:Partial<Record<PlatformId,Profile|undefined>>){
  return items.map(item=>{
    const platform=item.id
    if(item.kind!=='connected')return {platform,status:item.kind==='not-implemented'?'未接入':'未连接'}
    const profile=details[platform]
    const nickname=text(profile?.nickname)
    const avatarUrl=profile?.avatarUrl
    const status=nickname&&avatarUrl?'已同步':nickname?'已连接 · 暂无头像':'已连接 · 暂无昵称'
    return {platform,status,...(nickname?{nickname}:{}),...(avatarUrl?{avatarUrl}:{})}
  })
}
