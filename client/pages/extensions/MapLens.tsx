import {useLayoutEffect,useRef,useState,type ReactNode} from 'react'

// 触屏、触控板使用原生滚动。鼠标移过阈值才接管指针，轻点仍交给地图上的按钮。
function enableDrag(view:HTMLElement){
  let start: {id:number;x:number;y:number;left:number;top:number}|undefined
  const down=(e:PointerEvent)=>{
    if(e.pointerType!=='mouse'||e.button!==0)return
    start={id:e.pointerId,x:e.clientX,y:e.clientY,left:view.scrollLeft,top:view.scrollTop}
  }
  const move=(e:PointerEvent)=>{
    if(!start||e.pointerId!==start.id||!(e.buttons&1))return
    const dx=e.clientX-start.x,dy=e.clientY-start.y
    if(!view.hasPointerCapture(e.pointerId)){
      if(Math.hypot(dx,dy)<5)return
      view.setPointerCapture(e.pointerId)
      view.dataset.dragging='true'
    }
    view.scrollTo(start.left-dx,start.top-dy)
  }
  const end=()=>{start=undefined;delete view.dataset.dragging}
  view.addEventListener('pointerdown',down)
  view.addEventListener('pointermove',move)
  view.addEventListener('pointerup',end)
  view.addEventListener('pointercancel',end)
  view.addEventListener('lostpointercapture',end)
  return ()=>{
    end()
    view.removeEventListener('pointerdown',down)
    view.removeEventListener('pointermove',move)
    view.removeEventListener('pointerup',end)
    view.removeEventListener('pointercancel',end)
    view.removeEventListener('lostpointercapture',end)
  }
}

export function MapLens({children,scene,footer,dock,anchor,persistent}:{persistent?:boolean;children:ReactNode;scene:string;footer?:ReactNode;dock?:ReactNode;anchor?:string}){
  const dialog=useRef<HTMLDialogElement|null>(null)
  const viewport=useRef<HTMLDivElement|null>(null)
  const [zoom,setZoom]=useState(0)
  const open=zoom>0
  const locate=useRef<()=>void>(()=>{})
  useLayoutEffect(()=>setZoom(0),[scene])
  useLayoutEffect(()=>{
    const el=dialog.current,view=viewport.current
    const frame=view?.firstElementChild
    if(!el||!view||!frame)return
    // 在提交后关闭，让原生对话框恢复入口焦点，避免 React 又聚焦到地图按钮。
    if(!open){el.close();return}
    const cancel=(e:Event)=>{e.preventDefault();setZoom(0)}
    el.addEventListener('cancel',cancel)
    el.showModal()

    // 首次放大对准角色。用户平移后记住相对坐标，缩放及横竖屏切换时保留视野。
    let point:{x:number;y:number}|undefined
    let left=0,top=0
    const align=()=>{
      const pin=frame.querySelector('.dshc-home-resident,.dshc-atlas-pin')??frame.querySelector('.dshc-atlas-target[aria-pressed=true]')
      const box=frame.getBoundingClientRect(),target=pin?.getBoundingClientRect()
      const x=point?point.x*box.width:target?target.left+target.width/2-box.left:box.width/2
      const y=point?point.y*box.height:target?target.top+target.height/2-box.top:box.height/2
      view.scrollTo(x-view.clientWidth/2,y-view.clientHeight/2)
      left=view.scrollLeft;top=view.scrollTop
    }
    const remember=()=>{
      if(left===view.scrollLeft&&top===view.scrollTop)return
      const box=frame.getBoundingClientRect(),area=view.getBoundingClientRect()
      point={x:(area.left+view.clientWidth/2-box.left)/box.width,y:(area.top+view.clientHeight/2-box.top)/box.height}
    }
    locate.current=()=>{point=undefined;align()}
    const sizes=new ResizeObserver(align)
    sizes.observe(view);sizes.observe(frame)
    // 住宅角色离开可见区会暂停绘制。仅在跟随时响应它的移动，不额外开动画循环。
    const movement=new MutationObserver(()=>{
      if(!point&&view.dataset.zoomed==='true'&&frame.querySelector('.dshc-home-resident'))align()
    })
    movement.observe(frame,{subtree:true,childList:true,attributeFilter:['style']})
    view.addEventListener('scroll',remember)
    const stopDrag=enableDrag(view)
    align()
    return ()=>{
      sizes.disconnect();movement.disconnect()
      view.removeEventListener('scroll',remember)
      stopDrag()
      locate.current=()=>{}
      el.removeEventListener('cancel',cancel)
    }
  },[open])
  useLayoutEffect(()=>{
    if(open)locate.current()
  },[anchor])
  const change=(step:number)=>setZoom(z=>Math.max(1,Math.min(4,z+step)))
  const reset=()=>{setZoom(1);locate.current()}
  const find=()=>{locate.current();setZoom(z=>Math.max(z,2))}
  const keyDown=(e:KeyboardEvent)=>{
    if(!open||e.ctrlKey||e.metaKey||e.altKey||e.isComposing||e.defaultPrevented)return
    if(e.target instanceof Element&&e.target.closest('.dshc-lens-footer,select,input,textarea,[contenteditable]'))return
    switch(e.key){
      case 'Escape':setZoom(0);break
      case '+':case '=':change(.5);break
      case '-':case '_':change(-.5);break
      case '0':case 'Home':reset();break
      case 'ArrowLeft':viewport.current?.scrollBy(-64,0);break
      case 'ArrowRight':viewport.current?.scrollBy(64,0);break
      case 'ArrowUp':viewport.current?.scrollBy(0,-64);break
      case 'ArrowDown':viewport.current?.scrollBy(0,64);break
      default:return
    }
    e.preventDefault();e.stopPropagation()
  }
  return <div className="dshc-map-lens">
    <button type="button" className="dshc-lens-open" title="放大地图" aria-label="放大地图" aria-haspopup="dialog"
      onClick={()=>setZoom(window.matchMedia('(orientation: portrait), (max-height: 480px)').matches?2:1)}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6m0-6-6.5 6.5M10 20H4v-6m0 6 6.5-6.5"/></svg>
    </button>
    <dialog ref={dialog} className="dshc-lens-panel" role={open?'dialog':'group'}
      aria-label={open?'放大地图':'生活地图'} onKeyDown={keyDown}>
      {open?<div className="dshc-lens-tools" role="group" aria-label="地图缩放">
        <button type="button" title="缩小 (−)" aria-label="缩小" aria-disabled={zoom===1} onClick={()=>change(-.5)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>
        </button>
        <button type="button" title="适应窗口 (0)" aria-label={`当前 ${zoom*100}%，适应窗口`} onClick={reset}>{zoom*100}%</button>
        <button type="button" title="放大 (+)" aria-label="放大" aria-disabled={zoom===4} onClick={()=>change(.5)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg>
        </button>
        <button type="button" title="定位角色或选中地点" aria-label="定位角色或选中地点" onClick={find}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 2v5m0 10v5M2 12h5m10 0h5"/></svg>
        </button>
        <button type="button" title="退出放大 (Esc)" aria-label="退出放大" onClick={()=>setZoom(0)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>
        </button>
      </div>:null}
      <div ref={viewport} className="dshc-lens-view" style={{'--lens-zoom':zoom||1}} data-zoomed={zoom>1}>
        <div className="dshc-lens-frame">{children}</div>
      </div>
      {dock}
      {(open||persistent)&&footer!=null?<div className="dshc-lens-footer">{footer}</div>:null}
    </dialog>
  </div>
}
