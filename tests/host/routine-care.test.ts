import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createShareFeedback} from '../../src/host/dsh/share-feedback.ts'
import {careMaterial, lifeDetail} from '../../src/core/proactive/initiative.ts'
import {adaptiveSharingDesire} from '../../src/core/proactive/policy.ts'
import {groundedInitiative} from '../../src/host/dsh/proactive-share-composer.ts'
import {createContinuityTurns} from '../../src/host/dsh/continuity-turns.ts'

const min=60000
const noon=Date.parse('2026-12-27T12:00:00Z')
const key='share:p-owner:greeting:meal:day:lunch'
function setup(t:TestContext){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  let identity='A'
  let clock=noon
  const open=()=>createShareFeedback(db,{identity:()=>identity,now:()=>clock})
  const feedback=open()
  function lunch(){
    feedback.delivered({key,platform:'qq',title:'饭点想起你',body:'你中午吃了什么呀？',at:noon})
  }
  function reply(text:string,turn='one',at=noon+120*min){
    clock=at
    feedback.receive({platform:'wechat',key:'event'+turn,text,turn,at})
  }
  return {db,open,feedback,lunch,reply,swap:()=>{identity=identity==='A'?'B':'A'}}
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

test('跨平台回来消除失落，只有当前回合能接上没答的午饭问题，合并消息中补答后失效',t=>{
  const {feedback:f,lunch,reply,open,swap}=setup(t)
  const now=noon+120*min
  const turns=createContinuityTurns(()=> 'A',()=>now,0)
  const a=turns.enqueue('session','first')
  turns.claim('session','first',1)
  lunch()
  reply('大肥鱼我回来啦，刚才在睡午觉',a.id)
  assert.equal(f.replyAt(key),now)
  assert.equal(f.inspect(now).moodDelta,0)
  assert.equal(f.care(now),undefined)
  const hint=()=>open().returnPrompt(turns.query('session').exclude,now)
  assert.match(hint(),/午饭/)
  swap();assert.equal(hint(),'');swap()
  assert.equal(f.returnPrompt(new Set(['another']),now),'')
  const b=turns.enqueue('session','second')
  turns.claim('session','second',1)
  reply('对了，中午吃的是牛肉面',b.id)
  assert.equal(hint(),'')
})

test('普通回复提出的餐食问题也只接一次，忙碌时留到空闲再说',t=>{
  const {feedback:f,reply}=setup(t)
  f.askedMeal(noon,'你午饭吃的啥呀？')
  reply('我在忙')
  assert.equal(f.inspect(noon+120*min).busy,true)
  assert.equal(f.returnPrompt(new Set(['one']),noon+120*min),'')
  reply('刚忙完，现在有空了','two',noon+130*min)
  assert.match(f.returnPrompt(new Set(['two']),noon+130*min),/午饭/)
  f.askedMeal(noon+131*min,'那你中午吃什么啦？')
  reply('我回来啦','three',noon+166*min)
  assert.equal(f.returnPrompt(new Set(['three']),noon+166*min),'')
})

for(const response of ['不想说了','中午没吃','一碗面','医院有急事','吃过了','换个话题','我想先休息']) {
  test('回来不催问 · '+response,t=>{
    const {feedback:f,lunch,reply}=setup(t)
    lunch();reply(response)
    assert.equal(f.inspect(noon+120*min).moodDelta,0)
    assert.equal(f.returnPrompt(new Set(['one']),noon+120*min),'')
  })
}
test('私聊清除和超时都能撤下问题',t=>{
  const {feedback:f,lunch,reply}=setup(t)
  lunch();reply('在吗')
  assert.equal(f.returnPrompt(new Set(['one']),noon+620*min),'')
  f.clear()
  assert.equal(f.returnPrompt(new Set(['one']),noon+120*min),'')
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
