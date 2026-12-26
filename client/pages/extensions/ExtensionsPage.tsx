import {GuideDetail} from '../../components/PageGuide.tsx'
import {useState} from 'react'
import {Button,Icon} from '../../design-system/components/index.ts'
import type {ExtensionId,ExtensionState} from '../../../src/contracts/extensions.ts'

const entries=[
  {id:'creative',title:'自主创作',icon:'projects',description:'按日程写作、做工具和小游戏。可单独调整每次创作的用量，查看草稿和任务记录。'},
  {id:'map',title:'生活地图',icon:'worldview',description:'按人设和日程自动匹配地图，查看位置、回放路线或陪她互动。'},
  {id:'selfie',title:'自拍与穿搭',icon:'camera',description:'选择主参考图和补充细节，生成自拍、每日穿搭或动态配图。作品可以下载到自己的设备。'},
  {id:'voice',title:'语音工作室',icon:'voice',description:'听懂语音、主动用角色声线说话，或在 QQ 和微信私聊里现场唱歌。'},
] as const
export function ExtensionsPage({state,notice,busy,send,open}:{
  state:ExtensionState|undefined;notice:string;busy:boolean
  send:(action:string,id?:ExtensionId)=>void;open:(key:string)=>void
}){
  const [confirm,setConfirm]=useState<ExtensionId|undefined>(undefined)
  return <div className="dshc-addons">
    <div className="dshc-atlas-card dshc-atlas-bar">
      <div><strong>扩展商店</strong><GuideDetail title="扩展入口">从本版本内置的组件安装。启用后入口出现在「连接」和「设置」之间。</GuideDetail></div>
      <Button variant="ghost" size="sm" disabled={busy} onClick={()=>send('view')}>刷新</Button>
    </div>
    {notice||!state?<p role="status">{notice||'读取扩展状态中…'}</p>:null}
    <div className="dshc-addon-grid">{entries.map(item=>{
      const {id,title,description,icon}=item
      const value=state?.[id],enabled=value==='on'
      const submit=(action:string)=>{setConfirm(undefined);send(action,id)}
      return <section key={id} className="dshc-atlas-card dshc-addon" aria-label={title}>
        <div className="dshc-atlas-bar"><div className="dshc-atlas-line">
          <span className="dshc-addon-icon"><Icon name={icon} size={24}/></span>
          <h2>{title}</h2></div>
          <span className="dshc-atlas-tag" data-enabled={enabled}>{!value?'读取中':enabled?'已启用':value==='off'?'已停用':'未安装'}</span>
        </div>
        <p>{description}</p>
        {id==='voice'?<div className="dshc-atlas-line">
          <span className="dshc-atlas-tag">本地合成建议 8 GB 以上独显</span>
          <small>多模型同时运行建议 12 GB 以上。仅做语音识别或使用局域网服务时，插件主机无需独显。</small>
        </div>:null}
        <div className="dshc-atlas-line">
          {value==='absent'?<Button disabled={busy} onClick={()=>submit('install')}>安装</Button>:null}
          {value==='off'?<>
            <Button disabled={busy} onClick={()=>submit('enable')}>启用</Button>
            <Button variant="ghost" disabled={busy} onClick={()=>confirm===id?submit('uninstall'):setConfirm(id)}>{confirm===id?'确认卸载':'卸载'}</Button>
          </>:null}
          {enabled?<>
            <Button disabled={busy} onClick={()=>open('life-'+id)}>打开{title}</Button>
            <Button variant="ghost" disabled={busy} onClick={()=>submit('disable')}>停用</Button>
          </>:null}
        </div>
        {value&&value!=='absent'?<small>{confirm===id?'卸载后可重新安装。':enabled&&id==='creative'?'停用将中止正在生成的任务。':''}停用或卸载会保留{id==='creative'?'作品和历史记录':id==='map'?'已有布局':'已保存的模型配置'}。</small>:null}
      </section>
    })}</div>
  </div>
}
