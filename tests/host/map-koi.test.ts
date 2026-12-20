import test from 'node:test'
import assert from 'node:assert/strict'
import {koiAt} from '../../client/pages/extensions/koi.ts'

for(const bay of ['desktop','neighborhood'] as const){
  test(bay+' 锦鲤沿水道游动，投喂后靠拢并回归原有轨迹',()=>{
    const [cx,cy]=bay==='desktop'?[749,496] as const:[437,487] as const
    for(let i=0;i<(bay==='desktop'?5:4);i++){
      let range=0
      for(let tick=0;tick<600;tick++){
        const t=tick/10
        const p=koiAt(bay,i,t,80)
        const q=koiAt(bay,i,t,3.4)
        const d=Math.hypot(p.x-cx,p.y-cy)
        range=Math.max(range,d)
        assert.ok(d<55&&Math.abs(p.y-cy)<26)
        assert.ok(Math.hypot(q.x-cx,q.y-cy)<21)
        assert.deepEqual(koiAt(bay,i,t,8),p)
      }
      assert.ok(range>28)
    }
  })
}
