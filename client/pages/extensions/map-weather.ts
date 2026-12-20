import type {MapArt} from '../../../src/contracts/map-packs.ts'
import type {Artwork} from './map-motion-data.ts'

export type WeatherKind='rain'|'snow'|'fog'|'sun'|'cloud'|'none'

// 标题保留世界自己的天气用词，图层只认有限几类，不推断缺失的天气。
export function weatherLabel(text:string|undefined):string{
  return (text??'').trim().replace(/\s+/g,' ').slice(0,24)
}

export function weatherKind(text:string|undefined):WeatherKind{
  const label=weatherLabel(text)
  if(/雪|冰雹|snow|sleet|hail/i.test(label))return 'snow'
  if(/雨|雷|rain|drizzle|shower|thunder/i.test(label))return 'rain'
  if(/雾|霧|霾|沙尘|fog|mist|haze/i.test(label))return 'fog'
  if(/阴|陰|云|雲|湿冷|闷热|cloud|overcast/i.test(label))return 'cloud'
  if(/晴|阳光|秋高气爽|干热|sunny|clear/i.test(label))return 'sun'
  return 'none'
}

type Pane=readonly [x:number,y:number,width:number,height:number]
// 960 × 540 底图上的玻璃内沿，避开窗帘、书桌和浴桶。住宅绝不回退到全图降水。
const windows={
  nook:[[434,20,37,44],[478,20,42,44]],
  house:[[165,31,44,43],[213,31,35,43],[458,17,66,41],[628,42,57,20]],
  cottage:[[474,25,25,32],[765,20,25,29]],
  courtyard:[[461,15,46,44],[743,16,68,42]],
} as const satisfies Record<MapArt['home'],readonly Pane[]>
const city:readonly Pane[]=[[0,0,960,540]]

export function weatherIndoors(art:Artwork):art is MapArt['home']{
  return Object.hasOwn(windows,art)
}

export function weatherPanes(art:Artwork):readonly Pane[]{
  return weatherIndoors(art)?windows[art]:city
}

/** 只让可见的雨雪进入合成动画。节能、低核和省流量设备使用静态窗景。 */
export function watchWeather(layer:HTMLElement){
  const connection=(navigator as Navigator&{connection?:EventTarget&{saveData?:boolean}}).connection
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)')
  let visible=typeof IntersectionObserver==='undefined'
  function sync(){
    layer.dataset.active=String(visible&&!document.hidden&&!reduced.matches&&
      (navigator.hardwareConcurrency||8)>4&&!connection?.saveData)
  }
  const observer=typeof IntersectionObserver==='undefined'?null:new IntersectionObserver(entries=>{
    const entry=entries.at(-1)
    visible=!!entry?.isIntersecting&&entry.intersectionRatio>0
    sync()
  },{threshold:[0,.000001]})
  observer?.observe(layer)
  document.addEventListener('visibilitychange',sync)
  reduced.addEventListener('change',sync)
  connection?.addEventListener?.('change',sync)
  sync()
  return ()=>{
    observer?.disconnect()
    document.removeEventListener('visibilitychange',sync)
    reduced.removeEventListener('change',sync)
    connection?.removeEventListener?.('change',sync)
    delete layer.dataset.active
  }
}
