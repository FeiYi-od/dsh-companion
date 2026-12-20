import {useEffect,useMemo,useRef,useState} from 'react'
import {call,type AnyTransport} from '../../api/transport.ts'
import {Button,Icon} from '../../design-system/components/index.ts'
import type {ExtensionReply,LifeMap,Room,Stop} from '../../../src/contracts/extensions.ts'
import {cities} from '../../../src/contracts/map-packs.ts'
import {nextMapRead} from './map-refresh.ts'
import {MapLens} from './MapLens.tsx'
import {MapDock,useIslandTour} from './MapDock.tsx'
import {useIslandPlay} from './IslandPlay.tsx'
import {RepositoryPanel} from './RepositoryPanel.tsx'
import {GITHUB_SITE_ID} from '../../../src/contracts/visit-routes.ts'
import {islandView,VisitMap,VisitPicker} from './VisitMap.tsx'
import {visitPlan} from './map-visits.ts'
import {VisitChat} from './visit-chat.tsx'
import {actionFor,actions,poses,type Action} from './home-activity.ts'
import {HomePlayBar,useHomePlay} from './HomePlayBar.tsx'
import {furniture,invitations,prompts} from './home-play.ts'
import {HomeJournal,useHomeSync} from './HomeJournal.tsx'
import {Atlas} from './Atlas.tsx'
import {assignPlaces,landmarkName} from '../../../src/contracts/map-sites.ts'
import {roomNames} from './map-geometry.ts'
import {weatherLabel} from './map-weather.ts'
import {JourneyPanel,MapIcon,StopTimeline} from './JourneyPanel.tsx'
import {clock,journeyFor,journeyScope,journeyTarget,liveAtHome,mapForToday,stepReplay,type Replay} from './journey.ts'

export function LifeMapPage({transport,revision,open}:{transport:AnyTransport;revision:number;open:(key:string)=>void}){
  const [scene,setScene]=useState<LifeMap|undefined>(undefined)
  const [inside,setInside]=useState(false)
  const [friend,setFriend]=useState('')
  const [showNames,setShowNames]=useState(()=>{
    try{return localStorage.getItem('dshc.map.names')!=='off'}catch{return true}
  })
  const toggleNames=()=>{
    setShowNames(!showNames)
    try{localStorage.setItem('dshc.map.names',showNames?'off':'on')}catch{/* 本页仍然有效。 */}
  }
  const [showPaths,setShowPaths]=useState(true)
  const [motion,setMotion]=useState<'auto'|'eco'|'off'>(()=>{
    try{
      const value=localStorage.getItem('dshc.map.motion')
      if(value==='eco'||value==='off')return value
    }catch{/* 浏览器禁用本地存储时只保留本页偏好。 */}
    return 'auto'
  })
  const [focus,setFocus]=useState('')
  const [located,setLocated]=useState<string|undefined>(undefined)
  const [notice,setNotice]=useState('')
  const [busy,setBusy]=useState(false)
  const [retryVersion,setRetryVersion]=useState('')
  const [hello,setHello]=useState('')
  const [demo,setDemo]=useState<Action|undefined>(undefined)
  const [play,setPlay]=useState<Replay|undefined>(undefined)
  const mapArea=useRef<HTMLDivElement|null>(null)
  const scope=useRef('')
  const plan=useMemo(()=>scene&&visitPlan(scene),[scene])
  const cruise=useIslandTour(plan)
  const resetView=(key='',stopId?:string)=>{cruise.stop();setFocus(key);setLocated(stopId);setPlay(undefined);setHello('');setDemo(undefined)}
  const loading=useRef<symbol|undefined>(undefined)
  const version=useRef('')
  const visiting=useRef<string|undefined>(undefined)
  const checked=useRef<number|undefined>(undefined)
  const load=async(mode:'read'|'sync'|'retry'='read')=>{
    if(loading.current)return
    const retry=mode==='retry'
    if(retry&&(!scene?.selectionIssue||scene.selection==='pending'||retryVersion!==scene.version))return
    const request=Symbol()
    loading.current=request
    if(mode!=='sync'){setRetryVersion('');setBusy(true)}
    try{
      const r=await call<ExtensionReply>(transport,'extensions',retry
        ?{action:'design',version:scene?.version,revision,confirm:true}
        :{action:'scene',revision})
      if(loading.current!==request)return
      if(!r.ok||!r.scene){
        if(!retry){resetView();setScene(undefined)}
        setNotice(r.ok?'暂无世界数据':r.reason)
        return
      }
      const key=r.scene.version+'/'+r.scene.day
      const nextScope=journeyScope(r.scene)
      if(nextScope!==scope.current){
        resetView()
        scope.current=nextScope
        checked.current=undefined
      }
      if(!r.scene.selectionIssue||r.scene.selection==='pending'||key!==version.current)setRetryVersion('')
      const liveId=visitPlan(r.scene)?.live?.id
      if(liveId!==visiting.current||!version.current||scene?.day!==r.scene.day){
        setFriend('')
        if(liveId){setInside(false);resetView()}
        visiting.current=liveId
      }
      if(key!==version.current){
        // 后台匹配完成后版本会变化，保留等待期间用户选定的城市或住宅视图。
        const matched=version.current&&scene?.selection==='pending'&&scene.day===r.scene.day&&scene.home===r.scene.home
        if(!retry&&!matched&&!liveId)setInside(r.scene.location===r.scene.home)
        version.current=key
      }
      setScene(r.scene);setNotice('')
    }catch{
      if(loading.current!==request)return
      setNotice(retry?'自动匹配失败，已保留当前地图。':'地图读取失败，请刷新。')
      if(!retry){resetView();setScene(undefined)}
    }finally{
      if(loading.current===request){loading.current=undefined;setBusy(false)}
    }
  }
  useEffect(()=>{
    resetView()
    setScene(undefined)
    version.current=''
    void load()
    return ()=>{loading.current=undefined}
  },[transport,revision])
  useEffect(()=>{
    // 前台只保留一个定时器，回到页面立即同步。失败时仍按正常周期重试。
    let timer=0,disposed=false
    const plan=()=>{
      if(disposed||document.hidden)return
      window.clearTimeout(timer)
      const {delay,edge}=nextMapRead(scene,checked.current)
      timer=window.setTimeout(()=>{
        if(!loading.current&&edge!==undefined)checked.current=edge
        refresh()
      },delay)
    }
    const refresh=()=>{
      window.clearTimeout(timer)
      if(!disposed&&!document.hidden)void load('sync').finally(plan)
    }
    plan()
    document.addEventListener('visibilitychange',refresh)
    return ()=>{
      disposed=true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange',refresh)
    }
  },[scene,transport,revision])
  const map=useMemo(()=>scene&&mapForToday(scene),[scene])
  const liveHome=!plan?.live&&liveAtHome(scene,inside,!!demo,play)
  const sync=useHomeSync(transport,revision,scene,liveHome,setScene,()=>load('sync'))
  const interaction=useHomePlay(scene,liveHome,setHello,sync.send)
  const journey=useMemo(()=>scene&&journeyFor(scene,inside),[scene,inside])
  const length=journey?.recorded.length??0
  useEffect(()=>{
    if(!play||play.paused)return
    let timer=0
    const schedule=()=>{
      window.clearTimeout(timer)
      if(!document.hidden)timer=window.setTimeout(()=>{
        setPlay(old=>old===play?stepReplay(play,length,'tick'):old)
      },inside?5000:2200)
    }
    schedule()
    document.addEventListener('visibilitychange',schedule)
    return ()=>{window.clearTimeout(timer);document.removeEventListener('visibilitychange',schedule)}
  },[play,length,inside])
  useEffect(()=>{
    if(!hello)return
    const timer=window.setTimeout(()=>setHello(''),3500)
    return ()=>window.clearTimeout(timer)
  },[hello])
  const replay=play&&journey?.recorded[play.index]
  const destination=!inside&&plan?(replay?plan.find(plan.forStop(replay)):
    cruise.tour?plan.find(cruise.tour.to):friend?plan.find(friend):plan.live):undefined
  const islands=useIslandPlay(!!destination&&!play&&!cruise.tour,motion)
  if(!scene||!journey||!map)return <div className="dshc-atlas-card" role="status">{notice||'正在读取生活日程…'}
    {notice?<Button size="sm" onClick={()=>void load()}>刷新</Button>:null}</div>
  const weather=weatherLabel(scene.weather)
  const confirming=retryVersion===scene.version
  const invite=interaction.id?invitations[interaction.id]:undefined
  const temporary=invite?.action??demo
  const homeRoom=temporary?actions[temporary][1]:replay?.room??scene.room
  const live=journey.current
  const action=temporary??actionFor(homeRoom,replay?.title??scene.activity,(replay??live)?.activityKind)
  const marker=inside?(demo||replay||liveHome?homeRoom:''):replay?.place??scene.location
  const selected=inside?(map.rooms.includes(focus as Room)?focus:marker||map.rooms[0]||''):
    map.places.find(p=>p.id===(focus||marker))?.id??map.places[0]?.id??''
  const place=map.places.find(p=>p.id===selected)
  const name=(key:string)=>scene.places.find(p=>p.id===key)?.name??'未知地点'
  // 定位与预览只切换视图，不能通过 interaction.end() 结束真实的私聊邀请。
  const choose=resetView
  const change=(home:boolean)=>{setInside(home);setFriend('');choose()}
  const pick=(id:string)=>{resetView();setFriend(id)}
  const locate=(stop:Stop)=>{
    const target=journeyTarget(scene,stop)
    const npc=plan?.forStop(stop)
    setInside(!npc&&target.inside)
    resetView(target.focus,stop.id)
    setFriend(npc??(plan?.live?'city':''))
    mapArea.current?.focus({preventScroll:true})
    mapArea.current?.scrollIntoView({block:'nearest'})
  }
  const relevant=(s:Stop)=>inside?s.place===scene.home&&s.room===selected:s.place===selected
  const city=scene.art.city==='custom'?undefined:cities[scene.art.city]
  const index=city&&!inside?assignPlaces(map,city).get(selected):undefined
  const unavailable=!!city&&!inside&&!!place&&index===undefined
  const caption=city&&!inside&&index!==undefined?landmarkName(city,index):undefined
  const visits=journey.stops.filter(relevant)
  const invitation=inside&&interaction.available&&!interaction.asleep&&!interaction.upset&&!invite&&focus?furniture[focus as Room]:undefined
  const previewControls=inside&&!invite&&!play?<div className="dshc-atlas-line">
    {demo?<select aria-label="预览活动" className="dshc-atlas-select" value={demo}
      onChange={e=>{setHello('');setFocus('');setDemo(e.currentTarget.value as Action)}}>
      {poses.map(p=><option key={p} value={p}>{actions[p][0]}</option>)}
    </select>:null}
    <Button size="sm" variant={demo?'primary':'ghost'} onClick={()=>{
      choose('')
      if(!demo)setDemo(marker?action:'idle')
    }}>{demo?'结束预览':'活动预览'}</Button>
  </div>:null
  const feeling=interaction.available?scene.companion?.feeling:undefined
  const reaction=feeling?.kind==='warn'||feeling?.kind==='thanks'?undefined:feeling?.kind
  const remote=scene.companion?.active?.source==='chat'
  const tone=scene.companion?.tone
  const response=interaction.id==='nap'||interaction.id==='bubbles'?undefined:
    tone==='quiet'?'今天想安静些，陪我一小会儿就好。':tone==='tired'?'有点困，靠近一点陪我吧。':
    tone==='familiar'?'还是和你一起最自在。':tone==='bright'?'好呀，我正想叫你过来呢！':undefined
  const feedback=liveHome&&sync.error?<strong>{sync.error}</strong>:feeling?
    <strong data-feeling={feeling.kind}>{feeling.line}{feeling.delta?<span> · 好感 {feeling.delta>0?'+':''}{feeling.delta}</span>:null}</strong>
    :hello?<strong>{hello}</strong>:invite?<span><strong>{remote?'私聊邀请 · ':''}{invite.label}</strong> · {response??invite.line} {interaction.id==='bubbles'||remote?'':'互动约 20 秒'}</span>:
    inside&&!marker?'角色正在外出':null
  const status=<div className="dshc-map-feedback" role="status">
    {replay?<strong>回放 · {clock(replay.from,scene.offset)} · {inside?roomNames[replay.room]:name(replay.place)} · {replay.title}</strong>:
      demo?<strong>仅预览 · {roomNames[homeRoom]} · 不改变日程</strong>:null}
    {feedback}
  </div>
  const games=liveHome?<HomePlayBar play={interaction} end={()=>{interaction.end();choose('')}}/>:null
  const replayControls=play?<div className="dshc-journey-controls" role="group" aria-label="回放控制">
    <Button size="sm" variant="ghost" disabled={!play.index} onClick={()=>setPlay(stepReplay(play,length,'previous'))}>上一段</Button>
    <Button size="sm" onClick={()=>setPlay(stepReplay(play,length,'toggle'))}>{play.paused?'继续回放':'暂停回放'}</Button>
    <Button size="sm" variant="ghost" disabled={play.index+1>=length} onClick={()=>setPlay(stepReplay(play,length,'next'))}>下一段</Button>
    <small>{play.index+1} / {length}</small>
  </div>:null
  const view=destination&&plan?islandView({scene,plan,destination,pick,replay:replayControls,tour:cruise.tour}):undefined
  const dock=!inside&&!play?<MapDock fish={motion!=='off'&&(!!view||scene.art.city==='desktop')} plan={plan} islands={!!view} play={islands.buttons} cruise={cruise}
    next={journey.next?()=>locate(journey.next!):undefined} enter={()=>change(true)}
    locate={()=>{pick('');setInside(!plan?.live&&scene.location===scene.home)}}
    repository={()=>pick(GITHUB_SITE_ID)} explore={()=>{pick('home');if(view)cruise.start()}}/>:null
  const detail=destination&&!play&&!cruise.tour?destination.id===GITHUB_SITE_ID?
    <RepositoryPanel events={scene.repositoryEvents??[]} offset={scene.offset}/>:
    destination.id.startsWith('npc-')?<VisitChat key={destination.id} npcId={destination.id} transport={transport}
      revision={revision} version={scene.version}/>:null:null
  const toolbar=<div className="dshc-atlas-bar dshc-journey-toolbar" ref={mapArea} role="group" tabIndex={-1} aria-label="地图工具">
    <div className="dshc-map-switch" role="group" aria-label="地图视图">
      <button type="button" aria-pressed={!inside} onClick={()=>change(false)}><MapIcon name="city"/>城市</button>
      <button type="button" aria-pressed={inside} onClick={()=>change(true)}><MapIcon name="home"/>住宅</button>
    </div>
    <select aria-label="环境动画" className="dshc-atlas-select" value={motion} onChange={e=>{
      const value=e.currentTarget.value
      if(value!=='auto'&&value!=='eco'&&value!=='off')return
      setMotion(value)
      try{localStorage.setItem('dshc.map.motion',value)}catch{/* 本页仍然有效。 */}
    }}>
      <option value="auto">动画 · 自动</option>
      <option value="eco">动画 · 节能</option>
      <option value="off">动画 · 关闭</option>
    </select>
    <div className="dshc-atlas-line dshc-map-tools">
      <button type="button" className="dshc-names-toggle" title={showNames?'隐藏地名':'显示地名'}
        aria-pressed={showNames} onClick={toggleNames}>地名</button>
      {!inside?<Button size="sm" variant="icon" label="路线" title={showPaths?'隐藏路线':'显示路线'} aria-pressed={showPaths} onClick={()=>setShowPaths(!showPaths)}>
        <MapIcon name="route"/><span>路线</span>
      </Button>:null}
      {!inside&&plan?.friends.length?<VisitPicker plan={plan} selected={destination?.id} pick={pick}/>:null}
      {destination&&!play?null:<Button size="sm" variant="ghost" disabled={!length} onClick={()=>{choose('');if(!play)setPlay({index:0,paused:false})}}>
        <MapIcon name={play?'stop':'replay'}/>{play?'结束回放':inside?'回放居家活动':'回放足迹'}
      </Button>}
    </div>
  </div>
  return <div className="dshc-atlas">
    <header className="dshc-atlas-bar dshc-map-header">
      <div className="dshc-map-now">
        <div className="dshc-atlas-line">
          <h2>{scene.name}{scene.location===scene.home&&!plan?.live?' · '+roomNames[scene.room]:''}</h2>
          <span>{reaction==='awake'?'刚醒来 · 在床边缓一缓':reaction==='annoyed'?'有点委屈 · 想安静一会儿':scene.activity||'暂无进行中的活动'}</span>
        </div>
        <div className="dshc-atlas-line dshc-map-time">
          <time>{scene.day}</time>
          <span><MapIcon name="clock"/>角色时间 {clock(scene.now,scene.offset)}</span>
          {weather?<span title="虚拟天气">{weather}</span>:null}
        </div>
      </div>
      <div className="dshc-atlas-line">
        <Button size="sm" variant="icon" label="刷新" title="刷新" disabled={busy} onClick={()=>void load()}><MapIcon name="refresh"/></Button>
        <Button size="sm" onClick={()=>open('life-calendar')} aria-label="查看日程" title="查看日程"><Icon name="calendar"/><span>查看日程</span></Button>
      </div>
    </header>
    {busy||notice||scene.selection==='pending'?<div className="dshc-map-notice" role="status">
      {busy?'正在更新地图…':notice||'正在自动匹配地图…'}
    </div>:null}
    {scene.selectionIssue&&scene.selection!=='pending'?<div className="dshc-map-notice dshc-atlas-bar">
      <span role="status">{confirming?'重试会将人设摘要、世界观、地点和日程交给模型匹配，消耗模型用量。':
        '暂用本地匹配 · '+scene.selectionIssue}</span>
      <div className="dshc-atlas-line">
        {confirming?<Button variant="ghost" size="sm" onClick={()=>setRetryVersion('')}>取消</Button>:null}
        <Button size="sm" disabled={busy} onClick={()=>confirming?void load('retry'):setRetryVersion(scene.version)}>
          {confirming?'确认重试':'重试自动匹配'}
        </Button>
      </div>
    </div>:null}
    <div className="dshc-atlas-grid">
      <section className="dshc-atlas-card dshc-atlas-sheet" aria-label="生活地图">
        {toolbar}
        <MapLens key={scene.version+'/'+scene.day} scene={inside?scene.art.home:scene.art.city}
          anchor={destination?.id??selected} dock={dock} persistent={!!view}
          footer={view?<>{view.status}{view.events}{detail}</>:<div className="dshc-atlas-bar">{status}{replayControls}{games}{previewControls}
          {play?<Button size="sm" variant="ghost" onClick={()=>choose('')}>结束回放</Button>:null}
        </div>}>
          {view&&destination?<VisitMap scene={scene} view={view} destination={destination} pick={pick} tour={cruise.tour}
            showNames={showNames} showPaths={showPaths} motion={motion} layer={islands.layer}/>:<Atlas key={inside&&!liveHome?'preview':'live'} map={map} inside={inside} focus={selected} marker={marker} preview={!!replay||!!temporary}
            reaction={reaction} helping={feeling?.kind==='thanks'}
            onHelp={interaction.available&&sync.send?interaction.help:undefined}
            onPoke={interaction.available&&sync.send?kind=>sync.send?.('poke',undefined,kind):undefined}
            signal={liveHome?interaction.signal:undefined} onCare={interaction.available?()=>sync.send?.('pet'):undefined} onPop={interaction.bubbles?interaction.finish:undefined} action={action}
            onSelect={choose} showPaths={showPaths} showNames={showNames} motion={motion} onReact={setHello}
            onTap={()=>{if(replay)choose(replay.place);else{
              setFocus('');setLocated(undefined)
              setHello(scene.location===scene.home&&action==='sleep'?'轻轻冒了个泡，继续休息。':'朝你摇了摇尾巴，打了个招呼。')
            }}}/>}
        </MapLens>
        {view?null:<>
        <div className="dshc-atlas-bar dshc-map-live">
          {status}
          {replayControls}
          {games}
          {previewControls}
        </div>
        <section className="dshc-atlas-info" aria-label="地点日程">
          <div className="dshc-atlas-bar">
            <div className="dshc-atlas-line dshc-map-place">
              <MapIcon name={inside?'home':'pin'}/>
              {inside?<strong>{roomNames[selected as Room]??'住宅'}</strong>:!place?<strong>城市</strong>:
                <select aria-label="定位地点" className="dshc-atlas-select" value={selected} onChange={e=>choose(e.currentTarget.value)}>
                  {map.places.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
                </select>}
              {!inside&&place?<small>{place.open?'当前开放':'当前未开放'} · {place.minutes===null?'不可达':place.id===scene.location?'当前位置':'约 '+place.minutes+' 分钟'}</small>:null}
              {caption&&caption!==place?.name?<small>图中为{caption}</small>:null}
            </div>
            <div className="dshc-atlas-line">
              {focus&&!plan?.live?<Button variant="ghost" size="sm" onClick={()=>choose('')}>跟随角色</Button>:null}
              {invitation?<Button size="sm" variant="ghost" onClick={()=>interaction.start(invitation)}>{prompts[invitation]}</Button>:null}
              {!inside&&plan?.live&&!play?<Button size="sm" onClick={()=>pick('')}>跟随实时</Button>:null}
              {!inside&&place?.id===scene.home?<Button size="sm" variant="ghost" onClick={()=>change(true)}>进入住宅</Button>:null}
            </div>
          </div>
          {unavailable?<small role="status">暂无对应地标，已保留日程。</small>:null}
          {visits.length?<StopTimeline key={JSON.stringify([scene.version,scene.day,inside,selected,located])}
            scene={scene} stops={visits} journey={journey} located={located} awake={reaction==='awake'} replay={replay}/>:<small>今天没有相关日程。</small>}
        </section>
        {liveHome&&scene.companion&&sync.send?<HomeJournal home={scene.companion} send={sync.send}/>:null}
        </>}
      </section>
      <JourneyPanel key={scene.version+'/'+scene.day} scene={scene} journey={journey} replay={replay}
        awake={reaction==='awake'} selected={s=>located!==undefined?s.id===located:!!focus&&relevant(s)} locate={locate}/>
    </div>
  </div>
}
