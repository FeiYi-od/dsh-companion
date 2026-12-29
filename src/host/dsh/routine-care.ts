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
