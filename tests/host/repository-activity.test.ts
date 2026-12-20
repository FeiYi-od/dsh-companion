import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createGithubReader} from '../../src/host/dsh/github-discovery.ts'
import {createRepositoryActivity,repositoryTask} from '../../src/host/dsh/repository-activity.ts'
import {createDailyStudy} from '../../src/host/dsh/daily-study.ts'
import {createKnowledgeStore} from '../../src/host/dsh/knowledge-store.ts'
import {createInMemoryMaterialSource} from '../../src/core/life/study/material-source.ts'

const ext={ok:true,source:'external-github-content',untrusted:true,note:'external'} as const
const task={id:'study-4',day:'2026-12-20',started:500,kind:'study',title:'查阅 GitHub 语音项目',description:'日程内私有文字'}
const page='Public documentation for a real speech dataset with varied voices. '.repeat(4)
const options={now:()=>2000,identity:()=>'one',enabled:()=>true,
  discover:async()=>[{url:'https://github.com/demo/project'}],archive:async()=>'saved' as const}

test('实际仓库活动独立于当日课程进度，重启后去重，足迹不泄露资料正文和日程',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'github-journey-'))
  const db=new DatabaseSync(':memory:')
  try{
    const store=createKnowledgeStore({dataDir:dir})
    const study=createDailyStudy(db,store,async()=>{},async()=>[{title:'First study',text:page,url:'https://example.org/course'}])
    const daily=await study.run({identity:'one',dateKey:task.day,atIso:'2026-12-20T00:00:00Z',
      source:createInMemoryMaterialSource({}),topics:[],observations:['course']})
    assert.equal(daily.state,'learned')
    let requests=0,enabled=false
    const opts={...options,archive:study.archiveRepository,enabled:()=>enabled,discover:async(q:string)=>{
      assert.equal(q,'site:github.com speech recognition whisper')
      return [{url:'https://github.com.invalid/a/b'},{url:'https://github.com/demo/project/tree/main'}]
    },read:createGithubReader({config:()=>({enabled:true}),proxy:async()=>'',
      browse:async input=>{
        requests++
        assert.deepEqual(input,{action:'readme',repo:'demo/project'})
        return {...ext,action:'readme',repo:input.repo!,path:'README.md',text:page,truncated:false}
      }})}
    const log=createRepositoryActivity(db,opts)
    await log.run(task)
    enabled=true
    for(const title of ['在家写代码','和朋友聊 GitHub','上传代码到 GitHub']){
      assert.equal(repositoryTask({...task,title}),false)
    }
    await log.run({...task,started:9000})
    assert.deepEqual(log.recent('one'),[])
    await Promise.all([log.run(task),log.run(task)])
    const again=createRepositoryActivity(db,opts)
    await again.run(task)
    assert.equal(requests,1)
    const events=again.recent('one')
    assert.deepEqual(events.map(e=>[e.action,e.status]),[['note','ok'],['readme','ok'],['search','ok']])
    assert.doesNotMatch(JSON.stringify(events),/日程内私有|Public documentation/)
    assert.deepEqual(again.recent('other'),[])
    assert.equal((await store.listDocs()).filter(doc=>doc.source==='https://github.com/demo/project').length,1)
    assert.equal(study.recent('one')[0]?.title,'First study')
    again.close();log.close()
  }finally{db.close();await rm(dir,{recursive:true,force:true})}
})

test('对话搜索限流时用已配置渠道发现并核验，失败与读取分别记录',async()=>{
  const db=new DatabaseSync(':memory:')
  try{
    const reader=createGithubReader({config:()=>({enabled:true}),proxy:async()=>'',
      browse:async input=>input.action==='repo'?{...ext,action:'repo',repository:{repo:input.repo!,
        url:'https://github.com/demo/project',description:'demo',language:'',topics:[],archived:false,license:null,
        stars:0,forks:0,defaultBranch:'main',updatedAt:''}}:{ok:false,code:'FORBIDDEN',error:'denied'}})
    const log=createRepositoryActivity(db,{...options,read:reader})
    const r=await log.chat({action:'search',query:'desktop pet'})
    assert.ok(r.ok&&r.action==='search'&&r.items[0]?.repo==='demo/project')
    assert.deepEqual(log.recent('one').map(e=>[e.actor,e.action,e.status]),[['chat','repo','ok'],['chat','search','error']])
    log.close()
  }finally{db.close()}
})

test('仓库读取失败或切换角色后不入库，只有真实回执能生成足迹',async()=>{
  const db=new DatabaseSync(':memory:')
  try{
    let owner='one',saved=false
    const reader=createGithubReader({config:()=>({enabled:true}),proxy:async()=>'',
      browse:async()=>({ok:false,code:'RATE_LIMITED',error:'denied',retryAfterSeconds:5})})
    const log=createRepositoryActivity(db,{...options,identity:()=>owner,read:reader,archive:async()=>{saved=true;return 'saved'}})
    await log.run(task)
    assert.equal(log.recent('one')[0]?.status,'error')
    const late=log.run({...task,id:'next'})
    owner='two'
    await late
    assert.deepEqual(log.recent(owner),[])
    assert.equal(saved,false)
    log.close()
  }finally{db.close()}
})
