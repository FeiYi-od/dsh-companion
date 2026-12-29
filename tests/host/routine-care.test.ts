import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createShareFeedback} from '../../src/host/dsh/share-feedback.ts'
import {careMaterial, lifeDetail} from '../../src/core/proactive/initiative.ts'
import {adaptiveSharingDesire} from '../../src/core/proactive/policy.ts'
import {groundedInitiative} from '../../src/host/dsh/proactive-share-composer.ts'

const min=60000
const noon=Date.parse('2026-12-27T12:00:00Z')
const key='share:p-owner:greeting:meal:day:lunch'
function setup(t:TestContext){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const identity='A'
  let clock=noon
  const open=()=>createShareFeedback(db,{identity:()=>identity,now:()=>clock})
  const feedback=open()
  function lunch(){
    feedback.delivered({key,platform:'qq',title:'饭点想起你',body:'你中午吃了什么呀？',at:noon})
  }
  function reply(text:string,turn='one',at=noon+120*min){
    clock=at
    feedback.receive({platform:'wechat',key:'event'+turn,text,at})
  }
  return {feedback,lunch,reply}
}

test('早安、午饭和晚安不占回应次数、意愿和冷却，关心最多一次，过后自然恢复', t=>{
  const {feedback:f,lunch}=setup(t)
  const before=adaptiveSharingDesire(f.inspect(noon))
  f.delivered({key:'share:p-owner:greeting:wake:1',platform:'qq',title:'刚起来想问好',body:'早安',at:noon-240*min})
  assert.equal(f.care(noon-225*min),undefined)
  assert.equal(f.care(noon-180*min)?.period,'morning')
  assert.equal(f.inspect(noon-180*min).moodDelta,0)
  lunch()
  const waiting=f.inspect(noon+80*min)
  assert.equal(waiting.pending+waiting.silent,0)
  assert.ok(waiting.moodDelta<0 && waiting.moodDelta>=-.06)
  assert.equal(adaptiveSharingDesire(waiting),before)
  assert.equal(f.care(noon+80*min)?.period,'noon')
  f.delivered({key:'share:p-owner:greeting:care:noon:123',platform:'qq',title:careMaterial.noon,body:'有睡午觉吗？',at:noon+82*min})
  assert.equal(f.care(noon+141*min),undefined)
  assert.equal(f.inspect(noon+245*min).moodDelta,0)
  assert.equal(f.inspect(noon+245*min).silent,0)
  f.delivered({key:'share:p-owner:greeting:night:1',platform:'qq',title:'准备休息',body:'晚安啦',at:noon+675*min})
  assert.equal(f.care(noon+725*min),undefined)
  assert.ok(f.inspect(noon+725*min).moodDelta<0)
})

test('从另一个平台回来已能解除问候等待，不要求同话题作答',t=>{
  const {feedback:f,lunch,reply}=setup(t)
  lunch()
  reply('大肥鱼我回来啦，刚才在睡午觉')
  assert.equal(f.replyAt(key),noon+120*min)
  assert.equal(f.inspect(noon+120*min).moodDelta,0)
  assert.equal(f.care(noon+120*min),undefined)
})

test('正在忙只暂时停止打扰',t=>{
  const {feedback:f,lunch,reply}=setup(t)
  lunch()
  reply('我在忙')
  assert.equal(f.inspect(noon+120*min).busy,true)
  reply('刚忙完，现在有空了','two',noon+130*min)
  assert.equal(f.inspect(noon+130*min).busy,false)
})
test('关心和轻松问题允许自然改写，不能断言对方在睡或指责未回复',()=>{
  assert.ok(groundedInitiative('是不是还没醒呀，小懒猪～',careMaterial.morning,'greeting'))
  assert.ok(groundedInitiative('中午有眯一会儿吗？',careMaterial.noon,'greeting'))
  assert.ok(groundedInitiative('你今天中午吃了什么呀？','饭点想起你','greeting'))
  assert.ok(groundedInitiative('奶茶和可乐你会选哪个？','二选一的小问题','company'))
  assert.ok(groundedInitiative('要是还没睡就早点休息呀。',careMaterial.late,'greeting'))
  assert.equal(groundedInitiative('你肯定在睡懒觉，怎么不回我？',careMaterial.morning,'greeting'),false)
  assert.equal(lifeDetail('刚才在桌边（小房间）吃了晚饭'),'刚才在桌边吃了晚饭')
})
