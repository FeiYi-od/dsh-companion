import type {Pose} from './home-activity.ts'
import type {ResidentFrame} from './resident-frames.ts'

export type PokeKind='tap'|'knock'|'tail'
export type ResidentInput=PokeKind|'pet'

export function inputPose(pose:Pose,reaction:ResidentFrame['reaction']):Pose|'seated'{
  if(pose==='walk'||reaction!=='awake'&&reaction!=='annoyed')return pose
  return pose==='sleep'?'seated':'idle'
}

// 正面和睡姿的尾鳍始终在画面右侧。其余动作跟随脚步或工作台方向翻转。
export function tailOnLeft(pose:Pose|'seated',left:boolean){
  return !left&&pose!=='idle'&&pose!=='sleep'&&pose!=='seated'
}

/** x、y 是方形画布内的相对坐标。中间留给普通的打招呼。 */
export function residentHit(pose:Pose|'seated',left:boolean,x:number,y:number):PokeKind{
  const u=tailOnLeft(pose,left)?1-x:x
  if(pose==='seated'){
    if(u>=.2&&u<=.63&&y>=.11&&y<=.43)return 'knock'
    if(u>=.73&&u<=.97&&y>=.38&&y<=.78)return 'tail'
  }else if(pose==='sleep'){
    if(u>=.12&&u<=.47&&y>=.32&&y<=.69)return 'knock'
    if(u>=.75&&u<=.96&&y>=.47&&y<=.79)return 'tail'
  }else{
    const seated=pose==='code'||pose==='read'||pose==='eat'
    if(u>=.26&&u<=.74&&y>=.09&&y<(seated ? .46 : .42))return 'knock'
    if(u>=.67&&u<=.92&&y>=.55&&y<=.88)return 'tail'
  }
  return 'tap'
}

export function dragIntent(dx:number,dy:number,width:number){
  const x=Math.abs(dx),y=Math.abs(dy)
  if(y>8||y>5&&y*2>x)return 'cancel'
  if(x>=Math.min(18,Math.max(9,width*.1))&&x>=2*y)return 'pet'
  return 'wait'
}

// 一次有足够横向位移的划过只给提示。以最远点为基准，反向划回才算抚摸。
export function headStroke(){
  let start=0,row=0,direction=0,expires=0,restUntil=0
  function reset(){expires=0;direction=0}
  function move(x:number,y:number,width:number,at:number){
    if(at<restUntil)return
    if(!expires||at>expires||Math.abs(y-row)>Math.max(6,width*.12)){
      start=x;row=y;direction=0;expires=at+750
      return
    }
    const dx=x-start
    if(direction*dx>0){start=x;return}
    if(Math.abs(dx)<Math.max(8,width*.15))return
    if(!direction){
      direction=Math.sign(dx);start=x;expires=at+750
      return 'hint'
    }
    reset()
    restUntil=at+1800
    return 'pet'
  }
  return {move,reset}
}

export function residentKey(key:string):ResidentInput|undefined{
  switch(key.toLowerCase()){
    case 'h':return 'pet'
    case 'k':return 'knock'
    case 'enter':case ' ':return 'tap'
  }
}

interface InputTarget {
  hit:(x:number,y:number)=>PokeKind
  press:(value:boolean)=>void
  send:(input:ResidentInput)=>void
}

export function bindResidentInput(button:HTMLButtonElement,target:InputTarget){
  const document=button.ownerDocument
  const window=document.defaultView!
  const hover=headStroke()
  let press:{id:number;x:number;y:number;width:number;hit:PokeKind;timer:number;drag:boolean;sent:boolean}|undefined
  let hintTimer=0
  let pendingClick:PokeKind|undefined
  function hint(){
    window.clearTimeout(hintTimer)
    button.dataset.stroke='true'
    hintTimer=window.setTimeout(()=>{delete button.dataset.stroke},320)
  }
  function release(){
    if(!press)return
    window.clearTimeout(press.timer)
    press=undefined
    target.press(false)
  }
  function cancel(){
    hover.reset()
    pendingClick=undefined
    release()
    window.clearTimeout(hintTimer)
    delete button.dataset.stroke
  }
  function point(e:PointerEvent){
    const box=button.getBoundingClientRect()
    return {width:box.width,hit:target.hit((e.clientX-box.left)/box.width,(e.clientY-box.top)/box.height)}
  }
  function pet(){
    if(!press||press.sent||document.hidden)return
    press.sent=true
    window.clearTimeout(press.timer)
    target.send('pet')
  }
  function down(e:PointerEvent){
    if(!e.isPrimary){cancel();return}
    if(e.button!==0)return
    cancel()
    // 放大地图也支持鼠标拖动。仅从角色开始的手势交给角色，保留浏览器纵向滚动。
    e.stopPropagation()
    if(e.isTrusted)button.setPointerCapture(e.pointerId)
    target.press(true)
    press={id:e.pointerId,x:e.clientX,y:e.clientY,...point(e),timer:window.setTimeout(pet,480),drag:false,sent:false}
  }
  function move(e:PointerEvent){
    if(!press){
      if(e.pointerType!=='mouse'||e.buttons!==0||document.hidden)return
      const {width,hit}=point(e)
      if(hit!=='knock')return
      const stroke=hover.move(e.clientX,e.clientY,width,e.timeStamp)
      if(stroke==='hint')hint()
      if(stroke==='pet')target.send('pet')
      return
    }
    if(press.id!==e.pointerId||press.sent)return
    const intent=dragIntent(e.clientX-press.x,e.clientY-press.y,press.width)
    if(intent==='cancel'){cancel();return}
    if(intent!=='pet'||press.drag)return
    press.drag=true
    window.clearTimeout(press.timer)
    // 触屏等到抬手才提交。滚动、缩放造成的 pointercancel 不触发抚摸。
    if(e.pointerType==='touch')hint()
    else pet()
  }
  function up(e:PointerEvent){
    if(press?.id!==e.pointerId)return
    move(e)
    if(!press)return
    if(press.drag)pet()
    if(!press.sent)pendingClick=press.hit
    release()
  }
  function activate(e:MouseEvent){
    // 键盘和辅助技术的原生 click 没有指针坐标。长按、拖动后的合成 click 只消费一次。
    const kind=e.detail?pendingClick:'tap'
    pendingClick=undefined
    if(kind)target.send(kind)
  }
  function keydown(e:KeyboardEvent){
    if(e.isComposing||e.altKey||e.ctrlKey||e.metaKey)return
    const input=residentKey(e.key)
    if(!input)return
    e.preventDefault()
    if(!e.repeat)target.send(input)
  }
  const controller=new AbortController()
  const options={signal:controller.signal}
  button.addEventListener('pointerdown',down,options)
  button.addEventListener('pointermove',move,options)
  button.addEventListener('pointerup',up,options)
  button.addEventListener('pointercancel',cancel,options)
  button.addEventListener('lostpointercapture',e=>{if(press?.id===e.pointerId)cancel()},options)
  button.addEventListener('contextmenu',e=>{if(press)e.preventDefault()},options)
  button.addEventListener('click',activate,options)
  button.addEventListener('keydown',keydown,options)
  document.addEventListener('visibilitychange',cancel,options)
  window.addEventListener('blur',cancel,options)
  return ()=>{controller.abort();cancel()}
}
