import type {LifeMap} from '../../../src/contracts/extensions.ts'

/** 引擎时间按轮次前进。同一边界只补读一次，防止时钟停在交界处不断请求。 */
export function nextMapRead(scene:LifeMap|undefined,checked?:number){
  const normal=scene?.selection==='pending'?2200:30000
  let edge=Infinity
  if(scene)for(const stop of scene.stops){
    if(stop.state!=='current'&&stop.state!=='planned')continue
    const time=stop.state==='current'?stop.until:stop.from
    if(time>scene.now&&time<edge)edge=time
  }
  const wait=scene?Math.max(1000,edge-scene.now+400):normal
  return wait<normal&&edge!==checked?{delay:wait,edge}:{delay:normal,edge:undefined}
}
