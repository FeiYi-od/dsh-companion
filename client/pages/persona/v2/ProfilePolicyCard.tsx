import {useState} from 'react'
import type {PersonaApi, ProfileAutomation} from '../../../api/persona.ts'
import {Button,Notice} from '../../../design-system/components/index.ts'

export function ProfilePolicyCard({initial,update,hasImage,etag}:{
  initial:ProfileAutomation;update:NonNullable<PersonaApi['updateProfilePolicy']>;hasImage:boolean;etag?:string
}){
  const [saved,setSaved]=useState(initial)
  const [signature,setSignature]=useState(initial.signature)
  const [avatar,setAvatar]=useState(initial.avatar)
  const [aliases,setAliases]=useState(initial.names.join('、'))
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  const [draft,setDraft]=useState('')
  const [platform,setPlatform]=useState('QQ')
  const [confirm,setConfirm]=useState(false)
  const send=async(action:'enable'|'disable'|'preview'|'addImage'|'clearImages')=>{
    if(busy)return
    setBusy(true);setMessage('')
    try{
      const names=aliases.split(/[、,，]/u).map(x=>x.trim()).filter(Boolean)
      const value=await update({action,platform,names,signature,avatar,confirm,etag})
      if(!value.ok){setMessage(value.reason??'未能保存，请刷新核对');return}
      if(value.preview)setDraft(value.preview)
      if(value.settings){
        setSaved(value.settings)
        if(action==='addImage'||action==='clearImages'){setConfirm(false);return}
        setSignature(value.settings.signature);setAvatar(value.settings.avatar)
        setAliases(value.settings.names.join('、'));setConfirm(false)
      }
    }catch{setMessage('暂未收到结果，请刷新后核对。')}
    finally{setBusy(false)}
  }
  return <details className="dshc-profile-policy">
    <summary>自主更新平台资料 · QQ {saved.paused?'待核对':saved.enabled?'已启用':'已关闭'}</summary>
    <p role="status">{saved.last}{saved.at?' · '+new Date(saved.at).toLocaleString('zh-CN'):''}</p>
    <label>平台
      <select className="dshc-input" value={platform} disabled={busy}
        onChange={e=>{setPlatform(e.currentTarget.value);setDraft('');setConfirm(false)}}>
        {['QQ','微信','B 站','抖音','知乎','贴吧','小黑盒'].map(name=><option key={name}>{name}</option>)}
      </select>
    </label>
    <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void send('preview')}>试写公开签名</Button>
    {draft?<p className="dshc-profile-draft">草稿 · {draft}</p>:null}
    {platform!=='QQ'?<p>当前通道不支持写入资料。可以复制签名，在平台客户端更换。</p>:<>
      <label>可用昵称（最多 5 个，用顿号隔开）
        <input className="dshc-input" value={aliases} disabled={busy} placeholder="留空不修改昵称" onChange={e=>{setAliases(e.currentTarget.value);setConfirm(false)}}/>
      </label>
      <label><input type="checkbox" checked={signature} disabled={busy} onChange={e=>{setSignature(e.currentTarget.checked);setConfirm(false)}}/> 自主拟写并更新个性签名</label>
      <label><input type="checkbox" checked={avatar} disabled={busy} onChange={e=>{setAvatar(e.currentTarget.checked);setConfirm(false)}}/> {saved.portraits?'在已选头像中自主轮换':'跟随已保存的人设头像'}</label>
      <p>候选头像 {saved.portraits} / 4 · 可在每次保存人设头像后加入候选。图片保留在本机，清空后跟随当前人设。</p>
      <div className="dshc-pv2-profile__avatar-actions">
        <Button size="sm" variant="ghost" disabled={busy||!hasImage||!etag||saved.avatar||saved.portraits>=4} onClick={()=>void send('addImage')}>加入当前头像</Button>
        {saved.portraits>0?<Button size="sm" variant="ghost" disabled={busy||saved.avatar} onClick={()=>void send('clearImages')}>清空候选</Button>:null}
      </div>
      {avatar&&!hasImage&&!saved.portraits?<p>尚未保存人设头像，保存后才会同步。</p>:null}
      <p>每 15 分钟检查一次，24 小时内最多改一项。昵称与头像各间隔至少 7 天，没有候选时仅同步变化的人设头像。结果不明会暂停。</p>
      <label><input type="checkbox" checked={confirm} disabled={busy} onChange={e=>setConfirm(e.currentTarget.checked)}/> 允许 Agent 按以上设置修改当前 QQ 账号的公开资料</label>
      <div className="dshc-pv2-profile__avatar-actions">
        <Button size="sm" disabled={busy||!confirm} onClick={()=>void send('enable')}>{saved.paused?'重新授权':'保存授权'}</Button>
        {saved.enabled?<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void send('disable')}>关闭自主更新</Button>:null}
      </div>
    </>}
    {message?<Notice kind="danger">{message}</Notice>:null}
  </details>
}
