import assert from 'node:assert/strict'
import {test} from 'node:test'
import {homes,type MapPoint} from '../../src/contracts/map-packs.ts'
import {anchor,homePack,trip,type House} from '../../client/pages/extensions/home-activity.ts'
import {measureWalk,redirect,walkClip,walkOpacity} from '../../client/pages/extensions/resident-walk.ts'
import {distance} from '../../client/pages/extensions/map-geometry.ts'

const pixel=([x,y]:MapPoint):MapPoint=>[x*9.6,y*5.4]
const at=(x:number,y:number):MapPoint=>[x/9.6,y/5.4]

test('蓝鲸小屋 · 可见脚点逐像素避开家具和墙，卧室横过门槛，餐桌从椅脚外侧接近',()=>{
  // 从原画读出的区域，保留床、椅面和沙发自身的指定落点。
  const blocked=[
    [241,30,334,190],[346,5,361,183],[55,236,361,248],[348,248,362,332],
    [385,86,552,211],[454,168,511,226],[574,21,664,190],[665,12,690,294],
    [697,111,754,179],[691,192,918,330],[694,372,797,434],
    [642,342,688,417],[649,413,655,446],[689,414,694,465],
    [321,324,343,431],[178,416,290,473],[498,421,532,493],[550,442,591,495],
  ] as const
  const pack=homePack('nook')
  for(const road of pack.roads)for(let i=1;i<road.length;i++){
    const a=pixel(pack.points[road[i-1]!]!),b=pixel(pack.points[road[i]!]!)
    const count=Math.ceil(Math.hypot(b[0]-a[0],b[1]-a[1]))
    for(let n=0;n<=count;n++){
      const x=a[0]+(b[0]-a[0])*n/count,y=a[1]+(b[1]-a[1])*n/count
      if(walkOpacity('nook',at(x,y))===0)continue
      assert(!blocked.some(([l,t,r,b])=>x>=l&&x<=r&&y>=t&&y<=b),`脚点 ${x},${y}`)
      if(x>=346&&x<=361&&y<248)assert(Math.abs(y-212)<1e-6)
    }
  }
})

test('浴室遮挡只在横过薄墙时出现，实况和回放双向均可迅速恢复',()=>{
  for(const key of Object.keys(homes) as House[]){
    for(const room of homes[key].slots)assert.equal(walkOpacity(key,anchor(key,room)),1)
  }
  for(const room of homes.nook.slots)for(const reverse of [true,false]){
    if(room==='bath')continue
    const path=reverse?trip('nook','bath',room):trip('nook',room,'bath')
    const route=measureWalk(path)
    for(const preview of [false,true]){
      const seconds=route.seconds(preview)
      let hiddenMs=0
      for(let ms=0;ms<seconds*1000;ms+=5){
        const p=route.at(ms/1000,seconds).point
        const alpha=walkOpacity('nook',p)
        assert(alpha>=0&&alpha<=1)
        if(alpha<1){
          const [x,y]=pixel(p)
          assert(x>=646&&x<=712&&y>=179&&y<=197)
          if(alpha>0)assert(Math.abs(y-(x<665?196:180))<1e-6)
        }
        if(alpha===0)hiddenMs+=5
      }
      assert(hiddenMs>0&&hiddenMs<300,`${room} 遮挡 ${hiddenMs} ms`)
    }
  }
})

test('中途改道从脚下起步，首段只能朝当前道路两端，所有房间都能精确到达',()=>{
  for(const house of Object.keys(homes) as House[]){
    const pack=homePack(house)
    for(const road of pack.roads)for(let i=1;i<road.length;i++){
      const a=pack.points[road[i-1]!]!,b=pack.points[road[i]!]!
      const mid:MapPoint=[a[0]*.4+b[0]*.6,a[1]*.4+b[1]*.6]
      for(const room of homes[house].slots){
        const path=redirect(pack,mid,room)
        assert.deepEqual(path[0],mid)
        assert(path[1]===a||path[1]===b,house+' 中途斜穿')
        const route=measureWalk(path)
        for(const preview of [true,false]){
          const seconds=route.seconds(preview)
          assert.deepEqual(route.at(0,seconds).point,mid)
          assert.deepEqual(route.at(seconds,seconds).point,anchor(house,room))
        }
      }
    }
  }
})

test('纯纵向保持原朝向，小幅偏斜不翻面，转弯朝运动方向且脚程连续',()=>{
  const down=[at(480,170),at(480,280)]
  for(const left of [true,false])assert.equal(measureWalk(down,left).at(.4,1).left,left)
  const route=measureWalk([...down,at(600,280),at(596,390),at(496,390)])
  let prev=route.at(0,1)
  assert.equal(prev.left,false)
  let turns=0
  for(let n=1;n<=200;n++){
    const cur=route.at(n/200,1)
    assert(distance(prev.point,cur.point)*.6<=cur.distance-prev.distance+1e-6)
    if(cur.left!==prev.left)turns++
    prev=cur
  }
  assert.equal(turns,1)
  assert.equal(prev.left,true)
  for(const end of ['kitchen','table'] as const){
    const fromDesk=measureWalk(trip('cottage','desk',end))
    assert.equal(fromDesk.at(.25,1).left,false)
  }
})

test('庭院和木屋只有对应过道的木柱遮挡步行帧，中央空地不裁切',()=>{
  for(const [x,y] of [[361,173],[658,150],[595,278],[390,385],[570,395]] as const){
    assert.match(walkClip('courtyard',at(x,y)),/^polygon\(/u)
    assert.equal(walkClip('nook',at(x,y)),'')
  }
  assert.match(walkClip('cottage',at(650,137)),/^polygon\(/u)
  for(const house of Object.keys(homes) as House[]){
    assert.equal(walkClip(house,at(480,350)),'')
  }
})
