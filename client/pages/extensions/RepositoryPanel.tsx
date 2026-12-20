import type {RepositoryEvent} from '../../../src/contracts/extensions.ts'
import {clock} from './journey.ts'

const actors={chat:'对话',study:'自主学习'}
const actions={search:'搜索项目',readme:'阅读 README',read:'阅读文件',list:'浏览目录',repo:'查看仓库',note:'记录笔记'}
const states={running:'进行中',ok:'已完成',error:'失败'}

type Props={events?:readonly RepositoryEvent[];offset?:number}

export function RepositoryPanel({events=[],offset=0}:Props){
  const recent=[...events].sort((a,b)=>b.at-a.at)
  return <section className="dshc-repository" aria-label="GitHub 仓库足迹">
    <strong>仓库足迹</strong>
    {recent.length?<ol>
      {recent.map(({at,actor,action,status,repo,info},index)=>
        <li className="dshc-repository-event" key={at+'/'+index} data-status={status}>
          <time>{Number.isFinite(new Date(at+offset*60000).getTime())?clock(at,offset):'—'}</time>
          <div>
            <div className="dshc-repository-activity">
              <span>{actors[actor]} · {actions[action]}</span>
              <span className="dshc-repository-state">{states[status]}</span>
            </div>
            {repo?<bdi>{repo}</bdi>:null}
            {info?<p>{info}</p>:null}
          </div>
        </li>)}
    </ol>:<p>暂无仓库访问记录。</p>}
  </section>
}
