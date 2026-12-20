import {useEffect,useState} from 'react'
import {call,type AnyTransport} from '../../api/transport.ts'
import {Button} from '../../design-system/components/index.ts'
import {ChannelShell,ChannelSection,ChannelStatus} from './ChannelPanelKit.tsx'
import {Toggle} from './BilibiliPanel.tsx'

const titles={qq:'QQ 空间',wechat:'微信朋友圈',bilibili:'B 站动态'}
const names={post:'发布文字动态',like:'点赞',comment:'评论动态',reply:'回复收到的评论'}
const scopes={self:'仅自己',selected:'指定好友',friends:'好友可见',public:'公开'}
const outcomes={pending:'待审核',skipped:'已跳过',sent:'平台已确认',rejected:'平台拒绝',uncertain:'需核对',sending:'提交中'}
type Scope=keyof typeof scopes
type Kind=keyof typeof names
type Policy={mode:'review'|'auto'|'off';actions:Kind[];scope:Scope;users:string[];audience:string[];includePictures?:boolean}
type FeedSummary={at:number;total:number;words:number;pictures:number;videos:number;other:number;eligible:number}
type View={policy:Policy;scopes:Scope[];paused:boolean;last:string;bound:string;revision:string;next:number
  history:{at:number;key:string;peer:string;kind:Kind;excerpt:string;text:string;scope:Scope;state:keyof typeof outcomes;receipt?:string}[]}
type Result={ok:true;data:View;message?:string;feed?:FeedSummary}|{ok:false;reason:string}
const list=(s:string)=>s.split(/[\s,，、;；]+/u).filter(Boolean)
const time=(ms:number)=>new Date(ms).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})

export function SocialPanel({site,transport}:{site:keyof typeof titles;transport:AnyTransport}){
  const [view,setView]=useState<View|undefined>(undefined)
  const [edit,setEdit]=useState<Policy|undefined>(undefined)
  const [users,setUsers]=useState('')
  const [audience,setAudience]=useState('')
  const [notice,setNotice]=useState('')
  const [feed,setFeed]=useState<FeedSummary|undefined>(undefined)
  const [busy,setBusy]=useState(false)
  const [confirm,setConfirm]=useState('')
  const [scope,setScope]=useState<Scope|undefined>(undefined)
  function accept(v:View){
    setView(v);setEdit({...v.policy,mode:v.policy.mode==='auto'?'auto':'review'})
    setUsers(v.policy.users.join('，'));setAudience(v.policy.audience.join('，'))
    setScope(v.history.find(x=>x.state==='pending')?.scope)
  }
  async function send(action:string,more:Record<string,unknown>={}){
    setBusy(true);setConfirm('');setNotice('');setFeed(undefined)
    try{
      const r=await call<Result>(transport,'social',{site,action,revision:view?.revision,...more})
      if(!r.ok){setNotice(r.reason);return}
      if(action!=='probe')accept(r.data)
      else if(site==='bilibili')setFeed(r.feed)
      setNotice(r.message??r.data.last)
    }catch{setNotice('请求未确认，请刷新核对结果。需要已验证的主人会话。')}
    finally{setBusy(false)}
  }
  useEffect(()=>{void send('view')},[site,transport])
  const enabled=view?.policy.mode!==undefined&&view.policy.mode!=='off'
  const pending=view?.history.find(t=>t.state==='pending')
  const interactive=edit?.actions.some(k=>k!=='post')
  const changed=edit&&{...edit,users:list(users),audience:edit.scope==='selected'?list(audience):[],
    includePictures:site==='bilibili'&&interactive&&edit.includePictures?true:undefined}
  const dirty=JSON.stringify(changed)!==JSON.stringify(view?.policy)
  const idName=site==='qq'?'QQ 号':site==='wechat'?'微信内部 ID（wxid）':'B 站 UID'
  return <ChannelShell><ChannelSection title={titles[site]+' · 自主动态'} hint="每天最多 1 条动态和 4 次互动。按角色本地时间 9 时至 22 时检查，手动拟稿始终需要审核。"
    actions={<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void send('view')}>刷新</Button>}>
    <div className="dshc-social">
      <div className="dshc-social-row">
        <ChannelStatus tone={view?.paused?'warn':enabled?'ok':'idle'} text={!view?'尚未读取':view.paused?'等待核对':!enabled?'已关闭':view.policy.mode==='auto'?'自主执行':'逐条审核'}/>
        {view?.bound?<span>已绑定 · {view.bound}</span>:null}
        <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void send('probe')}>检测连接</Button>
        {enabled?<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void send('disable')}>立即停用</Button>:null}
      </div>
      <div role="status" aria-live="polite">{busy?'处理中…':notice||view?.last}</div>
      {site==='bilibili'&&feed?<div className="dshc-social-feed" aria-live="polite">
        <div className="dshc-social-row"><strong>最近一页 · {feed.total} 条</strong><span>{time(feed.at)} 读取</span></div>
        <div className="dshc-social-row">
          <span>纯文字 {feed.words}</span><span>图文 {feed.pictures}</span><span>视频 {feed.videos}</span><span>其他 {feed.other}</span>
        </div>
        <small>按已保存的类型筛选，符合条件 {feed.eligible} 条。检测不读取评论，也不会开启互动。</small>
      </div>:null}
      {view?.paused?<Button size="sm" disabled={busy} onClick={()=>void send('ack',{confirm:true})}>已核对平台记录，不重发</Button>:null}
      {pending&&view?<div className="dshc-social-review">
        <strong>待审核 · {names[pending.kind]} {pending.peer?' · '+pending.peer:''}</strong>
        {pending.excerpt?<p>原文 · {pending.excerpt}</p>:null}
        <p>{pending.text}</p>
        {pending.kind==='post'?<label>本次可见范围<select value={scope} onChange={e=>{setConfirm('');setScope(e.target.value as Scope)}}>
          {view.scopes.slice(0,view.scopes.indexOf(pending.scope)+1).filter(k=>k!=='selected'||view.policy.audience.length>0).map(k=><option key={k} value={k}>{scopes[k]}</option>)}
        </select></label>:<p>互动对原动态的可见用户展示。</p>}
        <div className="dshc-social-row">
          <Button size="sm" disabled={busy||view.paused||dirty} onClick={()=>confirm===pending.key?void send('approve',{key:pending.key,scope,confirm:true}):setConfirm(pending.key)}>
            {confirm===pending.key?'确认提交至'+titles[site]:'通过审核'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void send('skip',{key:pending.key})}>丢弃</Button>
        </div>
      </div>:null}
      {edit&&view?<details open={enabled||undefined}>
        <summary>权限与名单</summary>
        <div className="dshc-social-grid">
          <label>执行方式<select value={edit.mode} onChange={e=>{setConfirm('');setEdit({...edit,mode:e.target.value as Policy['mode']})}}>
            <option value="review">逐条审核</option><option value="auto">自主执行</option>
          </select></label>
          <label>发布可见上限<select disabled={!edit.actions.includes('post')} value={edit.scope} onChange={e=>{setConfirm('');setEdit({...edit,scope:e.target.value as Scope})}}>
            {view.scopes.map(k=><option key={k} value={k}>{scopes[k]}</option>)}
          </select></label>
        </div>
        <div className="dshc-social-grid">
          {(Object.keys(names) as Kind[]).map(k=><Toggle key={k} label={names[k]} checked={edit.actions.includes(k)}
            onChange={on=>{setConfirm('');setEdit({...edit,actions:on?[...edit.actions,k]:edit.actions.filter(x=>x!==k)})}}/>)}
        </div>
        {edit.scope==='selected'?<label>可见好友 · {idName}<input value={audience} onChange={e=>{setConfirm('');setAudience(e.target.value)}}/></label>:null}
        {interactive?<label>只与以下账号互动 · {idName}，用逗号分隔<input value={users} onChange={e=>{setConfirm('');setUsers(e.target.value)}}/></label>:null}
        {interactive?<p>点赞和评论遵循原动态的可见范围。拟稿会将所选动态或评论的文字片段交给配置的模型处理。</p>:null}
        {site==='bilibili'&&interactive?<Toggle label="互动包含带文字的原创图文动态" checked={!!edit.includePictures}
          onChange={on=>{setConfirm('');setEdit({...edit,includePictures:on})}}/>:null}
        {site==='bilibili'?<p>B 站仅支持公开发布文字动态。默认只与原创文字动态互动，视频和转发仅计数。</p>:null}
        {confirm==='save'?<p>将绑定当前登录账号，{edit.mode==='auto'?'允许 Agent 按上述权限直接操作真实账号':'每次操作均需你审核'}。保存会清除原待审任务。</p>:null}
        <div className="dshc-social-row">
          <Button size="sm" disabled={busy||view.paused||!edit.actions.length||!dirty} onClick={()=>confirm==='save'?void send('save',{policy:changed,confirm:true}):setConfirm('save')}>
            {confirm==='save'?'确认授权':enabled?'保存权限':'启用自主动态'}</Button>
          {confirm==='save'?<Button size="sm" variant="ghost" onClick={()=>setConfirm('')}>取消</Button>:null}
          {enabled&&!pending&&!view.paused?view.policy.actions.map(k=><Button key={k} size="sm" variant="ghost" disabled={busy||dirty}
            onClick={()=>void send('draft',{kind:k})}>{k==='post'?'拟一条动态':'预览'+names[k]}</Button>):null}
        </div>
      </details>:null}
      {view?.history.length?<details><summary>近期记录 · {view.history.length}</summary>
        {view.history.map(x=><div key={x.key} className="dshc-social-review">
          <strong>{time(x.at)} · {names[x.kind]} · {outcomes[x.state]}</strong>
          <p>{x.text}</p><small>{x.kind==='post'?scopes[x.scope]:'互动对象 '+x.peer}{x.receipt?' · 回执 '+x.receipt:''}</small>
        </div>)}
      </details>:null}
    </div>
  </ChannelSection></ChannelShell>
}
