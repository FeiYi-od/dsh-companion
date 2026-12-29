import type { DatabaseSync } from 'node:sqlite'
import { isGreetingKey, type GreetingCare } from '../../core/proactive/initiative.ts'

const MINUTE = 60_000
type Contact = { key:string; at:number }
type Clock = (at:number)=>number
export const utcMinute:Clock = at=>new Date(at).getUTCHours()*60 + new Date(at).getUTCMinutes()

function periodOf(item:Contact, minute:Clock):GreetingCare|undefined {
  if (!isGreetingKey(item.key) || item.key.includes(':care:')) return
  const clock=minute(item.at)
  if (item.key.includes(':wake:') || clock<630 && clock>=300) return 'morning'
  if (clock>=660 && clock<900) return 'noon'
  if (clock>=1020 || clock<240) return 'evening'
}

// One gentle check-in for an unanswered greeting, not a reminder loop.
// A more recent outbound, an actual response, or a change of time window retires it.
export function careWindow(last:Contact|undefined, at:number, minute:Clock, answered:boolean) {
  if (!last || answered) return
  const period=periodOf(last,minute)
  if (!period) return
  const local=minute(at)
  const age=(at-last.at)/MINUTE
  const current: GreetingCare = period==='evening' && local<180 ? 'late' : period
  const [start,end,delay,maxAge]=({
    morning:[360,660,48,120], noon:[745,905,46,155],
    evening:[1230,1440,35,190],late:[0,180,40,180],
  } as const)[current]
  if (local<start || local>=end || age<delay || age>=maxAge) return
  return {period:current,since:last.at,until:Math.min(at+(end-local)*MINUTE,last.at+maxAge*MINUTE)}
}

// A tiny temporary feeling, independent of outreach pressure and never cumulative.
export function greetingMood(last:Contact|undefined, at:number, minute:Clock):number {
  if (!last || !isGreetingKey(last.key)) return 0
  const period=periodOf(last,minute)
  if (period!=='noon' && period!=='evening') return 0
  const age=(at-last.at)/MINUTE
  if (age<45 || age>=240) return 0
  return -.06*Math.min(1,(age-45)/30,(240-age)/120)
}

const mealQuery = /吃(?:了|的|的是|了点|点|的是个|的是些|过|的是不是)?(?:什么|啥|哪|的什么|的啥)|(?:午饭|午餐|中午|晚饭|晚餐|早饭|早餐).{0,8}(?:什么|啥).{0,3}(?:好吃|菜|饭|好东西)/u
const declined = /不想(?:聊|说|答)|不告诉|不说了|不聊了|保密|别问|不要问|不提|不用问|换个话题|打扰|先不聊|别管|不关你|别提|不方便说|算了/u
const answered = /吃(?:的|完|了|过|饱|撑)|没吃|没胃口|没顾上吃|不吃|没来得及吃|喝了|点了(?:份|个|外卖)|叫了外卖|[米炒盖煲焖拌烧团盒]饭|[泡炒汤拉拌牛肉凉切]面|[粥饺饼汤虾粽]|[螺米酸凉]粉|包子|馒头|面包|烤肉|火锅|煎蛋|鸡腿|炸鸡|披萨|汉堡|麻辣烫|寿司|三明治|沙拉|外卖|麦当劳|肯德基/u
const returned = /我来了|回来了|我回啦|我在呢|睡醒|醒了|起来了|下课了|下班了|刚(?:刚)?(?:醒|睡|忙|下课|下班|才)|睡午觉|睡了个?午觉|睡着了|午睡|现在有空|忙完|才看到|刚看|在嘛|在吗|找你|嗨|你好|哈喽|下午好|晚上好/u
const sensitive = /救命|急事|急着|好难受|难过|伤心|生病|医院|崩溃|出事|痛苦|去世|报警|帮我|报错|先处理|^[/!！]/u

/** Store the topic code and the owning turn only, never the original message or draft.
 * Returning to chat counts as contact. It does not answer a specific question. */
export function createMealThread(db:DatabaseSync, minute:Clock) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_meal_thread(scope TEXT PRIMARY KEY, asked INTEGER, meal TEXT, turn TEXT)')
  const read=db.prepare('SELECT asked,meal,turn FROM companion_meal_thread WHERE scope=?')
  const drop=db.prepare('DELETE FROM companion_meal_thread WHERE scope=?')
  const save=db.prepare('INSERT OR REPLACE INTO companion_meal_thread VALUES(?,?,?,?)')
  const labels=new Set(['早饭','午饭','晚饭'])
  return {
    sent(scope:string, at:number, text:string) {
      if (!mealQuery.test(text) || /(?:昨天|明天|后天|上次|上周|以前|记得|想不起|取决于|无论|不管).{0,12}吃|(?:吃什么|吃啥)(?:都|无所谓|也行|不重要)/u.test(text) || /(?:我|自己)(?:今天|刚才|中午|晚上|早上)?(?:要|该|想|在想|不知道)?吃(?:什么|啥)/u.test(text)) return
      const m=minute(at)
      const meal=/中午|午餐|午饭/u.test(text)?'午饭':/早饭|早餐|早上/u.test(text)?'早饭':
        /晚餐|晚饭|晚上/u.test(text)?'晚饭':m<630?'早饭':m<990?'午饭':'晚饭'
      const current=read.get(scope)
      // A callback can itself be phrased as a meal question. Never reopen it.
      if (current && at<Number(current.asked)) return
      if (current?.meal===meal && at-Number(current.asked)<10*60*MINUTE) {
        if (current.turn) drop.run(scope)
        return
      }
      save.run(scope,at,meal,'')
    },
    received(scope:string, at:number, text:string, pause:string, turn?:string) {
      const row=read.get(scope)
      if (!row || at<Number(row.asked)) return
      const elapsed=at-Number(row.asked)
      if (elapsed>10*60*MINUTE || declined.test(text) || answered.test(text) || sensitive.test(text) ||
          !text || (row.turn && row.turn!==turn && (pause || !turn))) { drop.run(scope);return }
      if (pause) { if (row.turn) drop.run(scope); return }
      if (!turn || row.turn) return
      // A short standalone food name may be a direct answer. Do not press for another.
      if (elapsed<15*MINUTE || (!returned.test(text) && text.length<=5 && !/[?？]/u.test(text))) {
        drop.run(scope); return
      }
      save.run(scope,Number(row.asked),String(row.meal),turn)
    },
    hint(scope:string, turns:ReadonlySet<string>, at:number) {
      const row=read.get(scope)
      if (!row || !row.turn || !turns.has(String(row.turn)) || !labels.has(String(row.meal)) ||
          at<Number(row.asked) || at-Number(row.asked)>10*60*MINUTE) return ''
      return '【回来后的闲聊】之前你问过对方'+String(row.meal)+'吃了什么。对方现在已经回来。先完整回应这一轮所有内容，如果对方还没回答且气氛轻松，可以顺口再问一句吃了什么。已答、正忙、话题严肃或不愿说时放下。不要责怪、催促或单独补发。'
    },
    clear(){ db.exec('DELETE FROM companion_meal_thread') },
  }
}
