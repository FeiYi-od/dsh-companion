import assert from 'node:assert/strict'
import {test} from 'node:test'
import {daylight,daylightStyle,lampPositions} from '../../client/pages/extensions/daylight.ts'
import {effects} from '../../client/pages/extensions/map-motion-data.ts'
import {cities,homes} from '../../src/contracts/map-packs.ts'

const hour=3600000
const at=(h:number)=>daylight(h*hour,0)

test('使用世界偏移分钟数，支持半小时时区、跨日和负时间戳',()=>{
  assert.deepEqual(daylight(Date.UTC(2026,11,31,22,30),480),at(6.5))
  assert.deepEqual(daylight(Date.UTC(2026,0,1,0),-330),at(18.5))
  assert.deepEqual(daylight(-1.5*hour,480),at(6.5))
  assert.deepEqual(at(24),at(0))
  assert.deepEqual(daylight(NaN,480),at(12))
})

test('晨曦从夜色过渡到原色，夕照后入夜，灯光随时间渐亮渐灭',()=>{
  assert.deepEqual(at(0),{dawn:0,dusk:0,night:1,lamps:1})
  assert.equal(at(6.5).dawn,1)
  assert.equal(at(18.5).dusk,1)
  for(const h of [9,12,16]){
    assert.deepEqual(at(h),{dawn:0,dusk:0,night:0,lamps:0})
    assert.deepEqual(daylightStyle('nook',h*hour,0),{display:'none'})
  }
  for(const channel of ['night','lamps'] as const){
    assert(at(5)[channel]>at(6.5)[channel]&&at(6.5)[channel]>at(8)[channel])
    assert(at(17)[channel]<at(18.5)[channel]&&at(18.5)[channel]<at(21)[channel])
  }
})

test('全天各光层透明度有界，按分钟刷新时不突变',()=>{
  let previous=at(0)
  for(let minute=1;minute<=1440;minute++){
    const current=daylight(minute*60000,0)
    for(const channel of ['dawn','dusk','night','lamps'] as const){
      assert(current[channel]>=0&&current[channel]<=1)
      assert(Math.abs(current[channel]-previous[channel])<.02)
    }
    previous=current
  }
})

test('四套住宅的发光中心对应灯具、灶火或壁炉',()=>{
  for(const [key,x,y] of [['nook',424,95],['house',203,245],['courtyard',670,266],['cottage',111,350]] as const){
    assert(lampPositions[key].some(([u,v])=>Math.hypot(u-x,v-y)<4),key)
  }
})

test('邻里地图的夜灯对齐院灯，按世界时钟在白天熄灭、黄昏渐亮',()=>{
  const lights=effects.neighborhood.lights
  assert(lights?.length)
  for(const [x,y,r] of lights){
    assert(lampPositions.neighborhood.some(([u,v,radius])=>x===u&&y===v&&radius>r))
  }
  assert.deepEqual(daylightStyle('neighborhood',4*hour,480),{display:'none'})
  const dusk=daylightStyle('neighborhood',10.5*hour,480)
  assert.equal(dusk['--daylight-dusk'],1)
  const strength=dusk['--daylight-lamps']
  assert(strength!==undefined&&strength>0&&strength<1)
})

test('住宅、城市、邻里和自定义地图均有按底图比例定位的静态光晕',()=>{
  const art={...homes,...cities,neighborhood:null,custom:null}
  for(const key of Object.keys(art) as (keyof typeof art)[]){
    const points=lampPositions[key]
    for(const [x,y,r] of points)assert(x>0&&x<960&&y>0&&y<540&&r>0,key)
    const style=daylightStyle(key,16*hour,480)
    assert.equal(style['--daylight-lamps'],1)
    const gradient=style['--daylight-map']
    assert(gradient&&gradient.includes('radial-gradient('),key)
    assert.equal(gradient.match(/radial-gradient\(/g)?.length,points.length)
    assert.doesNotMatch(gradient,/NaN|Infinity|url\(/)
  }
})
