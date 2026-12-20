import assert from 'node:assert/strict'
import {test} from 'node:test'
import {cities,homes} from '../../src/contracts/map-packs.ts'
import {weatherKind,weatherLabel,weatherPanes,watchWeather} from '../../client/pages/extensions/map-weather.ts'

test('空天气和旧快照不加图层，标题保留世界给出的天气',()=>{
  for(const text of [undefined,'','  \n ']){
    assert.equal(weatherKind(text),'none')
    assert.equal(weatherLabel(text),'')
  }
  assert.equal(weatherLabel('  雷阵雨  '),'雷阵雨')
  assert.equal(weatherLabel('秋高气爽'),'秋高气爽')
  assert.equal(weatherKind('风'),'none')
  assert.equal(weatherKind('未知'),'none')
})

test('雨雪优先于云雾，晴阴与薄雾各自独立',()=>{
  for(const [kind,labels] of Object.entries({
    rain:['小雨','雷阵雨','暴雨','阴有雨','Rain showers'],
    snow:['雪','雨夹雪','大雪','Snow'],
    fog:['薄雾','雾霾','沙尘','mist'],
    cloud:['多云','阴','湿冷','overcast'],
    sun:['晴','秋高气爽','sunny'],
  }))for(const label of labels)assert.equal(weatherKind(label),kind,label)
})

test('城市和自定义底图铺满，四个住宅只允许窗格内降水',()=>{
  for(const art of [...Object.keys(cities) as (keyof typeof cities)[],'custom'] as const){
    assert.deepEqual(weatherPanes(art),[[0,0,960,540]])
  }
  for(const art of Object.keys(homes) as (keyof typeof homes)[]){
    const panes=weatherPanes(art)
    assert(panes.length>=2)
    assert(panes.some(([x,y,w,h])=>x<=485&&485<=x+w&&y<=38&&38<=y+h))
    for(const [x,y,w,h] of panes){
      assert(x>=0&&y>=0&&x+w<=960&&y+h<=78)
      assert(w>0&&w<=72&&h>0&&h<=48)
    }
  }
})

test('离屏、隐藏、减少动态与省流量暂停，卸载后清理观察器和监听',t=>{
  const doc=Object.assign(new EventTarget(),{hidden:false})
  const media=Object.assign(new EventTarget(),{matches:false})
  const connection=Object.assign(new EventTarget(),{saveData:false})
  let visibility:(ratio:number)=>void=()=>{}
  let disconnected=false
  class Observer {
    constructor(callback:(entries:unknown[])=>void){
      visibility=ratio=>callback([{isIntersecting:ratio>0,intersectionRatio:ratio}])
    }
    observe(){}
    disconnect(){disconnected=true}
  }
  for(const [key,value] of Object.entries({document:doc,window:{matchMedia:()=>media},
    navigator:{hardwareConcurrency:8,connection},IntersectionObserver:Observer})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{configurable:true,value})
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else Reflect.deleteProperty(globalThis,key)})
  }
  const layer={dataset:{}} as HTMLElement
  const stop=watchWeather(layer)
  const active=(expected:boolean)=>assert.equal(layer.dataset.active,String(expected))
  active(false)
  visibility(1);active(true)
  visibility(0);active(false)
  visibility(.5);active(true)
  doc.hidden=true;doc.dispatchEvent(new Event('visibilitychange'));active(false)
  doc.hidden=false;doc.dispatchEvent(new Event('visibilitychange'));active(true)
  media.matches=true;media.dispatchEvent(new Event('change'));active(false)
  media.matches=false;media.dispatchEvent(new Event('change'));active(true)
  connection.saveData=true;connection.dispatchEvent(new Event('change'));active(false)
  stop()
  assert(disconnected)
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(layer.dataset.active,undefined)
})
