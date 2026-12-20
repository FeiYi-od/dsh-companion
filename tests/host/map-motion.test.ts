import assert from 'node:assert/strict'
import {test} from 'node:test'
import {effects} from '../../client/pages/extensions/map-motion-data.ts'
import {weatherIndoors,weatherPanes} from '../../client/pages/extensions/map-weather.ts'

type Point=readonly [number,number]

// 用水平射线检测水域，不依赖浏览器的 Path2D。
function contains(polygon:readonly Point[],x:number,y:number){
  let inside=false
  let [a,b]=polygon.at(-1)!
  for(const [u,v] of polygon){
    if((b>y)!==(v>y)&&x<a+(u-a)*(y-b)/(v-b))inside=!inside
    a=u
    b=v
  }
  return inside
}

test('邻里航线穿过三座桥，船身和尾波的可见水域避开桥面、礁石和中央小屋',()=>{
  const {sail,waterWindows}=effects.neighborhood
  assert(sail&&waterWindows)
  const region=(x:number,y:number)=>waterWindows.findIndex(p=>contains(p,x,y))
  for(const [x,y] of [[319,110],[346,255],[428,381],[342,169],[482,246],[510,525]] as const){
    assert.equal(region(x,y),-1,`遮挡点 ${x},${y}`)
  }
  // 沿每条线段逐像素采样，桥间不能出现额外的遮挡或露出。
  const crossings:number[]=[]
  for(let i=1;i<sail.length;i++){
    const [a,b]=sail[i-1]!,[x,y]=sail[i]!
    const length=Math.hypot(x-a,y-b)
    assert(length>0)
    for(let d=0;d<length;d++){
      const v=b+(y-b)*d/length
      if(v>=540)continue
      const current=region(a+(x-a)*d/length,v)
      if(current!==crossings.at(-1))crossings.push(current)
    }
  }
  assert.deepEqual(crossings,[0,-1,1,-1,2,-1,3])
})

test('邻里和桌面都有可采样的定向水流、瀑布、波光和倒影',()=>{
  for(const key of ['neighborhood','desktop'] as const){
    const {currents,falls,reflections,water}=effects[key]
    assert(currents?.length&&falls?.length&&reflections?.length&&water?.length,key)
    for(const path of currents){
      assert(path.length>=2)
      for(const [i,[x,y]] of path.entries()){
        assert(x>0&&x<960&&y>0&&y<540)
        if(i)assert.notDeepEqual(path[i-1],[x,y])
      }
    }
    for(const [x,y,len,width,drift=0] of falls){
      assert(width&&width>0&&len>0&&y>0&&y+len<540)
      assert(x+drift>width/2&&x+drift+width/2<960)
    }
    for(const [x,y,len] of reflections)assert(x>0&&x<960&&y>0&&len>0&&y+len<=540)
  }
})

test('邻里使用室外全图天气，院灯和落樱位于小屋与面包房周围',()=>{
  assert.equal(weatherIndoors('neighborhood'),false)
  assert.deepEqual(weatherPanes('neighborhood'),[[0,0,960,540]])
  const {lights,blossom}=effects.neighborhood
  assert(lights?.some(([x,y])=>Math.hypot(x-474,y-257)<3))
  assert(blossom?.some(([x,y,r])=>Math.hypot(x-130,y-355)<r))
})
