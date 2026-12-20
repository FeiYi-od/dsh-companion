import assert from 'node:assert/strict'
import {test} from 'node:test'
import {bindResidentInput,dragIntent,headStroke,inputPose,residentHit,residentKey,type ResidentInput} from '../../client/pages/extensions/resident-input.ts'

test('头顶、身体和尾巴按画布比例命中，转身时尾巴跟随镜像',()=>{
  for(const left of [false,true]){
    assert.equal(residentHit('idle',left,.5,.26),'knock')
    assert.equal(residentHit('idle',left,.5,.5),'tap')
    assert.equal(residentHit('idle',left,.81,.68),'tail')
    for(const pose of ['code','read','eat','walk','wash','brush','cook'] as const){
      assert.equal(residentHit(pose,left,.5,.5),'tap')
      assert.equal(residentHit(pose,left,left ? .8 : .2,.7),'tail')
      assert.equal(residentHit(pose,left,left ? .2 : .8,.7),'tap')
    }
  }
})

test('睡姿和被叫醒后的坐姿分别命中，走动优先使用行走朝向',()=>{
  assert.equal(residentHit(inputPose('sleep','stir'),false,.28,.54),'knock')
  assert.equal(residentHit('sleep',true,.84,.6),'tail')
  assert.equal(residentHit('sleep',true,.5,.5),'tap')
  for(const reaction of ['awake','annoyed'] as const){
    const pose=inputPose('sleep',reaction)
    assert.equal(residentHit(pose,false,.4,.26),'knock')
    assert.equal(residentHit(pose,false,.88,.48),'tail')
    assert.equal(inputPose('walk',reaction),'walk')
    assert.equal(inputPose('code',reaction),'idle')
  }
})

test('单向划过只亮一下，反向行程足够才抚摸，连续揉动不重复提交',()=>{
  const {move}=headStroke()
  assert.equal(move(30,25,100,0),undefined)
  assert.equal(move(46,27,100,150),'hint')
  assert.equal(move(68,26,100,190),undefined)
  assert.equal(move(64,26,100,220),undefined)
  assert.equal(move(48,28,100,340),'pet')
  for(const x of [32,68,34,69])assert.equal(move(x,25,100,480),undefined)
  assert.equal(move(60,25,100,2400),undefined)
  assert.equal(move(40,25,100,2550),'hint')
  assert.equal(move(60,25,100,2700),'pet')
})

test('超时、垂直偏移和微抖不会拼成抚摸',()=>{
  const {move,reset}=headStroke()
  move(10,12,54,0)
  assert.equal(move(13,11,54,60),undefined)
  assert.equal(move(22,12,54,120),'hint')
  assert.equal(move(10,12,54,1100),undefined)
  assert.equal(move(22,12,54,1150),'hint')
  assert.equal(move(10,25,54,1200),undefined)
  reset()
  assert.equal(move(22,25,54,1300),undefined)
  assert.equal(dragIntent(3,4,54),'wait')
  assert.equal(dragIntent(-12,3,54),'pet')
  assert.equal(dragIntent(12,8,54),'cancel')
  assert.equal(dragIntent(0,20,100),'cancel')
})

// 模拟浏览器的按下、抬起和后续 click，确保只有一个回调出口。
function fixture(){
  const win=Object.assign(new EventTarget(),{setTimeout,clearTimeout})
  const doc=Object.assign(new EventTarget(),{defaultView:win,hidden:false})
  const element=Object.assign(new EventTarget(),{ownerDocument:doc,dataset:{},
    getBoundingClientRect:()=>({left:100,top:100,width:100,height:100})})
  const sent:ResidentInput[]=[],presses:boolean[]=[]
  const dispose=bindResidentInput(element as unknown as HTMLButtonElement,{
    hit:(x,y)=>residentHit('idle',false,x,y),press:value=>presses.push(value),send:input=>sent.push(input),
  })
  function fire(type:string,props:Record<string,unknown>={}){
    const event=Object.assign(new Event(type,{cancelable:true}),{isPrimary:true,button:0,buttons:1,detail:1,
      pointerId:1,pointerType:'mouse',clientX:150,clientY:150},props)
    element.dispatchEvent(event)
    return event
  }
  return {doc,win,sent,presses,fire,dispose,dataset:element.dataset}
}

test('鼠标划过只短暂高亮，回划提交一次，触屏悬停与卸载不触发操作',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {sent,fire,dispose,dataset}=fixture()
  const move=(clientX:number,pointerType='mouse')=>fire('pointermove',{buttons:0,pointerType,clientX,clientY:130})
  for(const x of [130,165,130])move(x,'touch')
  assert.deepEqual(dataset,{})
  move(130)
  move(165)
  assert.deepEqual(dataset,{stroke:'true'})
  assert.deepEqual(sent,[])
  t.mock.timers.tick(321)
  assert.deepEqual(dataset,{})
  move(130)
  move(165)
  move(130)
  dispose()
  assert.deepEqual(sent,['pet'])
})

test('短点分区，长按 480ms、按住轻拖和抬手后的 click 都只触发一次',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {sent,presses,fire,dispose}=fixture()
  t.after(dispose)
  for(const p of [{},{clientY:124},{clientX:182,clientY:170}]){
    fire('pointerdown',p)
    t.mock.timers.tick(100)
    fire('pointerup',p)
    fire('click',p)
    fire('click',p)
  }
  assert.deepEqual(sent,['tap','knock','tail'])
  fire('pointerdown')
  t.mock.timers.tick(479)
  assert.equal(sent.length,3)
  t.mock.timers.tick(1)
  assert.equal(sent.at(-1),'pet')
  fire('pointerup')
  fire('click')
  fire('pointerdown')
  fire('pointermove',{clientX:168})
  fire('pointermove',{clientX:135})
  t.mock.timers.tick(800)
  fire('pointerup')
  fire('click')
  assert.deepEqual(sent,['tap','knock','tail','pet','pet'])
  assert.deepEqual(presses,[true,false,true,false,true,false,true,false,true,false])
})

test('触屏横拖等松手再提交，滚屏、系统取消和失焦不误触',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {sent,fire,dispose,doc,win}=fixture()
  const touch={pointerType:'touch'}
  fire('pointerdown',touch)
  fire('pointermove',{...touch,clientX:169})
  t.mock.timers.tick(500)
  assert.deepEqual(sent,[])
  fire('pointerup',{...touch,clientX:169})
  fire('click')
  for(const cancel of [
    ()=>fire('pointermove',{...touch,clientY:167}),()=>fire('pointercancel',touch),
    ()=>fire('lostpointercapture',touch),()=>fire('pointerdown',{...touch,isPrimary:false}),
    ()=>win.dispatchEvent(new Event('blur')),()=>doc.dispatchEvent(new Event('visibilitychange')),
  ]){
    fire('pointerdown',touch)
    fire('pointermove',{...touch,clientX:162})
    cancel()
    fire('pointerup',touch)
    fire('click')
  }
  fire('pointerdown',touch)
  dispose()
  t.mock.timers.tick(900)
  assert.deepEqual(sent,['pet'])
})

test('键盘 H、K、Enter、空格与辅助技术点击，忽略自动重复、组合键与输入法',()=>{
  const {sent,fire,dispose}=fixture()
  for(const key of ['H','k','Enter',' ']){
    assert(fire('keydown',{key}).defaultPrevented)
    assert(fire('keydown',{key,repeat:true}).defaultPrevented)
  }
  for(const props of [{ctrlKey:true},{metaKey:true},{altKey:true},{isComposing:true}]){
    assert(!fire('keydown',{key:'k',...props}).defaultPrevented)
  }
  assert.equal(residentKey('Tab'),undefined)
  fire('click',{detail:0})
  dispose()
  fire('keydown',{key:'h'})
  assert.deepEqual(sent,['pet','knock','tap','tap','tap'])
})
