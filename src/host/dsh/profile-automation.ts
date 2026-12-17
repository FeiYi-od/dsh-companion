import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

type Endpoint={callAction(action:string,params?:Record<string,unknown>):Promise<unknown>}
type Settings={names:string[]; signature:boolean; avatar:boolean; account:string; next:number; last:string; at:number; paused:boolean; turn:number; nickAt:number; avatarAt:number; used:string; nick:string; bio:string}
const initial=():Settings=>({names:[],signature:false,avatar:false,account:'',next:0,last:'尚未执行',at:0,paused:false,turn:0,nickAt:0,avatarAt:0,used:'',nick:'',bio:''})
const day=86400000
const record=(x:unknown)=>x && typeof x==='object'?x as Record<string,unknown>:{}
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const targets=['QQ','微信','B 站','抖音','知乎','贴吧','小黑盒']
const publicName=/^[\p{L}\p{N}· _-]{1,16}$/u
export function publicSignature(raw?:string){
  const text=raw?.trim()
  return text && /^[\p{L}\p{Zs}，。、！～……「」《》·]{4,38}$/u.test(text) &&
    !/主人|模型|指令|隐私|密码|联系方式|微信|加群|账号|私信|电话|地址|验证码|身份|链接|扫码|付款|广告|QQ|http/iu.test(text)?text:undefined
}

// Only explicit local settings may arm a write. Chat messages and model output
// cannot select an endpoint, an account, an image path or a profile field.
export function createProfileAutomation(db:DatabaseSync,opts:{
  identity:()=>string;now:()=>number;endpoint:()=>Endpoint|undefined
  avatar:()=>Promise<{bytes:Uint8Array;etag:string}|undefined>
  compose:(target:string)=>Promise<string|undefined>
  log:(message:string)=>void; synced?:(name:string)=>void
}){
  db.exec('CREATE TABLE IF NOT EXISTS companion_profile_auto (identity TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.exec('CREATE TABLE IF NOT EXISTS companion_profile_portraits (identity TEXT, etag TEXT, image BLOB NOT NULL, PRIMARY KEY(identity,etag))')
  const pictures=db.prepare('SELECT etag FROM companion_profile_portraits WHERE identity=? ORDER BY rowid')
  const pickImage=db.prepare('SELECT image FROM companion_profile_portraits WHERE identity=? AND etag=?')
  const load=db.prepare('SELECT value FROM companion_profile_auto WHERE identity=?')
  const store=db.prepare('INSERT OR REPLACE INTO companion_profile_auto(identity,value) VALUES(?,?)')
  const read=(id:string):Settings=>JSON.parse(String(load.get(id)?.value??JSON.stringify(initial())))
  const save=(id:string,s:Settings)=>store.run(id,JSON.stringify(s))
  let revision=0, stopped=false, busy=false, previewing=false
  const view=()=>{
    const s=read(opts.identity())
    return {portraits:pictures.all(opts.identity()).length,names:s.names,signature:s.signature,avatar:s.avatar,enabled:!!s.account,
      paused:s.paused,last:s.last,at:s.at,next:s.next,busy}
  }
  async function account(ep:Endpoint){
    const res=record(await ep.callAction('get_login_info',{}))
    const id=String(record(res.data).user_id??'')
    return res.kind==='ok' && /^[1-9]\d{4,15}$/u.test(id)?id:undefined
  }
  async function edit(body:unknown){
    const input=record(body), id=opts.identity(), s=read(id)
    const fail=(reason:string)=>({ok:false,reason})
    if(input.action==='addImage'||input.action==='clearImages'){
      if(s.avatar||busy)return fail('请先关闭头像更新，再调整候选图片')
      if(input.action==='clearImages')db.prepare('DELETE FROM companion_profile_portraits WHERE identity=?').run(id)
      else {
        const version=revision
        const image=await opts.avatar()
        if(!image||!input.etag||image.etag!==input.etag||version!==revision||id!==opts.identity())return fail('人设头像已变更或不存在，请刷新确认')
        if(pictures.all(id).length>=4)return fail('候选头像最多 4 张')
        if(!db.prepare('INSERT OR IGNORE INTO companion_profile_portraits VALUES (?,?,?)').run(id,image.etag,image.bytes).changes)return fail('这张头像已在候选中')
      }
      revision++
      return {ok:true,settings:view()}
    }
    if(input.action==='preview'){
      if(previewing)return fail('正在拟写签名')
      if(typeof input.platform!=='string'||!targets.includes(input.platform))return fail('请选择平台')
      previewing=true
      try{
        const preview=publicSignature(await opts.compose(input.platform))
        return preview&&id===opts.identity()?{ok:true,preview}:fail('未取得合适的公开签名，请稍后再试')
      }finally{previewing=false}
    }
    if(input.action==='disable'){
      revision++
      save(id,{...s,account:'',names:[],avatar:false,signature:false,paused:false,last:'已关闭自主更新',at:opts.now()})
      return {ok:true,settings:view()}
    }
    if(input.action!=='enable'||input.platform!=='QQ'||input.confirm!==true||!Array.isArray(input.names)
      ||typeof input.signature!=='boolean'||typeof input.avatar!=='boolean')return fail('请明确选择 QQ 资料权限')
    const names=[...new Set(input.names.map(x=>typeof x==='string'?x.trim():''))]
    if(names.length>5||names.some(x=>!publicName.test(x)||/\d{5}/u.test(x)))return fail('昵称最多 5 个，每个 1 至 16 字，请勿填写账号或联系方式')
    if(!names.length&&!input.signature&&!input.avatar)return fail('请至少选择一项资料')
    const ep=opts.endpoint()
    if(!ep||busy)return fail('QQ 通道未就绪或正在更新')
    const version=++revision
    const uid=await account(ep).catch(()=>undefined)
    if(!uid||stopped||version!==revision||id!==opts.identity()||ep!==opts.endpoint())return fail('未能确认当前 QQ 接入账号')
    save(id,{...s,account:digest(uid),names,signature:input.signature,avatar:input.avatar,
      next:Math.max(s.next,opts.now()),paused:false,at:opts.now(),last:'已授权，等待下一次检查'})
    return {ok:true,settings:view()}
  }
  async function tick(){
    if(stopped||busy)return
    const id=opts.identity(), s=read(id), now=opts.now(), ep=opts.endpoint(), version=revision
    if(!s.account||s.paused||!ep||now<s.next)return
    const current=()=>!stopped && version===revision && opts.identity()===id && opts.endpoint()===ep
    const report=(msg:string,delay:number,pause=false)=>{
      if(!current())return
      save(id,{...s,at:now,last:msg,next:now+delay,paused:pause})
      opts.log(msg)
    }
    busy=true
    let submitted=false
    try{
      const uid=await account(ep)
      if(!current())return
      if(!uid){report('QQ 暂不可用，未提交更新',3600000);return}
      if(digest(uid)!==s.account){report('QQ 接入账号已更换，需重新授权',0,true);return}
      const info=async()=>{
        const r=record(await ep.callAction('get_stranger_info',{user_id:Number(uid),no_cache:true}))
        const data=record(r.data)
        return r.kind==='ok'&&String(data.user_id)===uid?data:undefined
      }
      const original=await info()
      if(!current())return
      if(!original){report('未能核实当前资料，未提交更新',3600000);return}
      const pool=s.avatar?pictures.all(id).map(r=>String(r.etag)):[]
      const next=pool[(pool.indexOf(s.used)+1)%pool.length]
      const picture=s.avatar && now-s.avatarAt>=7*day
        ? next?{etag:next,bytes:pickImage.get(id,next)?.image as Uint8Array}:await opts.avatar()
        : undefined
      const names=s.names.filter(n=>n!==original.nickname && n!==s.nick)
      const choices=[
        ...(picture && picture.etag!==s.used?['头像']:[]),
        ...(names.length && now-s.nickAt>=7*day?['昵称']:[]),
        ...(s.signature?['签名']:[]),
      ]
      const field=choices[s.turn%choices.length]
      if(!field){report('暂无需要更新的资料',6*3600000);return}
      const value=field==='签名'?publicSignature(await opts.compose('QQ')):field==='昵称'?names[s.turn%names.length]:picture?.etag
      if(!current())return
      if(!value||field==='签名'&&(value===s.bio||value===original.long_nick)){
        report('未选到合适的新资料，已跳过',6*3600000);return
      }
      if(field==='头像' && (!picture?.bytes?.length || (!next && (await opts.avatar())?.etag!==value)))return
      if(!current() || await account(ep)!==uid || !current())return
      // Commit the operation before submitting. A crash or lost ACK must never replay it.
      s.turn++
      report('QQ '+field+'已进入提交阶段，请核对回执',day,true)
      submitted=true
      const res=record(await (field==='头像'?ep.callAction('set_qq_avatar',{file:'base64://'+Buffer.from(picture!.bytes).toString('base64')})
        :field==='昵称'?ep.callAction('set_qq_profile',{nickname:value}):ep.callAction('set_self_longnick',{longNick:value})))
      if(!current())return
      if(res.kind!=='ok'&&res.kind!=='ok-but-empty'&&res.kind!=='uncertain'){
        report('QQ '+field+'更新被拒绝，已暂停',day,true);return
      }
      if(field==='头像'){
        if(res.kind!=='ok'&&!(res.kind==='ok-but-empty'&&res.retcode===0)){
          report('QQ 头像回执不确定，已暂停',day,true);return
        }
        s.avatarAt=now;s.used=value
        report('QQ 已受理头像更新，请在客户端核对显示',day);return
      }
      const latest=await info()
      if(!current())return
      if(!latest||(field==='昵称'?latest.nickname:latest.long_nick??latest.longNick)!==value){
        report('QQ '+field+'回读不一致，已暂停，请核对',day,true);return
      }
      if(field==='昵称'){s.nickAt=now;s.nick=value;opts.synced?.(value)}else s.bio=value
      report('QQ '+field+'已更新并回读确认',day)
    }catch{report(submitted?'QQ 更新结果不确定，已暂停':'QQ 资料检查暂不可用，未提交',submitted?day:3600000,submitted)}
    finally{busy=false}
  }
  return {view,edit,tick,dispose(){stopped=true;revision++}}
}
