import {test} from 'node:test'
import assert from 'node:assert/strict'
import {drawMaterials, MOON, SUN} from '../../client/pages/memory-graph/planet-library.ts'
import {planetAtlases} from '../../client/pages/memory-graph/planet-atlases.ts'
import {orbitLayout} from '../../client/pages/memory-graph/planet-system.ts'

test('行星贴图区分星系、种子及卫星，分页和进入详情保留贴图',()=>{
  assert.equal(planetAtlases.length*8,SUN)
  for(const atlas of planetAtlases){
    assert.match(atlas,/^data:image\/webp;base64,UklGR/)
  }
  for(const moons of [true,false]){
    const ids=drawMaterials(41,'阅读',33,moons)
    assert.deepEqual(drawMaterials(41,'阅读',10,moons),ids.slice(0,10))
    assert.notDeepEqual(ids,drawMaterials(41,'旅行',33,moons))
    assert.notDeepEqual(ids,drawMaterials(42,'阅读',33,moons))
    for(const i of [0,8,16,24]){
      assert.equal(new Set(ids.slice(i,i+8)).size,8)
      if(!moons)assert.ok([0,2,4,5,7,9].includes(ids[i+1]!))
    }
    assert.ok(ids.every(id=>moons?id>=MOON&&id<SUN:id>=0&&id<MOON))
    const pool=new Set(Array.from({length:60},(_,seed)=>drawMaterials(seed,'游戏',8,moons)).flat())
    assert.equal(pool.size,moons?SUN-MOON:MOON)
  }
})

test('整圈采样检查桌面和窄屏轨道，球面不相交，朝向恒星的光线已归一化',()=>{
  for(const [width,height] of [[1094,590],[420,410],[390,440],[203,320]] as const){
    for(const moons of [true,false]){
      for(let t=0;t<180;t+=0.5){
        const {center,bodies}=orbitLayout(width,height,width<420?4:8,t,moons)
        for(const [i,p] of bodies.entries()){
          assert.ok(Math.min(p.x,p.y,width-p.x,height-p.y)>p.radius)
          assert.ok(Math.hypot(p.x-width/2,p.y-height/2)>p.radius+center)
          assert.ok(Math.abs(Math.hypot(p.lx,p.ly,p.lz)-1)<1e-6)
          assert.ok((width/2-p.x)*p.lx+(height/2-p.y)*p.ly>0)
          for(const q of bodies.slice(i+1)){
            assert.ok(Math.hypot(p.x-q.x,p.y-q.y)>p.radius+q.radius)
          }
        }
      }
    }
  }
})
