import type { InitiativePurpose, ProactiveCandidate, ShareFeedback } from './policy.ts'

export const initiativeLabels: Record<InitiativePurpose,string> = {
  company: '情感陪伴', greeting: '日常问候', life: '生活分享', interest: '兴趣分享', followup: '话题延续',
}

const HOUR = 3_600_000
type Destination = Required<Pick<ProactiveCandidate, 'contactId' | 'conversationId' | 'platform'>>

// v1.3.03 already wrote this key into both the feedback history and the ledger.
// Never infer a greeting from a substring in an arbitrary article or user message.
export const isGreetingKey = (key: string) => /^share:[^:]+:greeting:/u.test(key)
export const isDiscoveryKey = (key: string) => /^share:[^:]+:discovery:/u.test(key)
export type GreetingCare = 'morning'|'noon'|'evening'|'late'
export const careMaterial: Record<GreetingCare,string> = {
  morning: '早安之后的清晨。也许还没睡醒，可以轻轻开个赖床的小玩笑，也可以让对方多睡一会。',
  noon: '午间饭点之后。可以关心有没有睡个午觉，不再重复问吃了什么。',
  evening: '晚安前后的夜里。可能已经睡着，轻轻留一句祝愿，不等回答。',
  late: '深夜。如果对方还醒着，可以轻声道晚安，愿对方早点休息。',
}

export function careOpportunity(target:Destination, at:number, window:{period:GreetingCare; since:number; until:number}):ProactiveCandidate {
  const key='greeting:care:'+window.period+':'+window.since
  return {...target,care:window.period,intentKey:'share:p-owner:'+key,dedupeKey:'share:'+key,materialIds:[key],
    materialText:careMaterial[window.period],createdAtMs:at,expiresAtMs:window.until,importance:.57,relevance:.64}
}

const openings = [
  '想和你闲聊一会儿。可以问今天有没有一件让你开心的小事。',
  '想找你玩个轻松的二选一。可以从自己的喜好出发，问一个有趣的小问题。',
  '心里忽然想你了，想陪你待一会儿，也可以俏皮地打个招呼。',
  '有点好奇你此刻最想做什么。可以聊一个没有标准答案的小假设。',
]

// Personal contact has its own clock. Neither article responses nor an unanswered
// good morning participate. A new verified conversation resets the quiet streak.
export function companyOpportunity(input: {
  target: Destination; at: number; lastChat: number; lastOutbound: number
  desire: number; affection: number; feedback: Pick<ShareFeedback,'busy'|'state'|'pending'|'silent'>
}) : ProactiveCandidate | undefined {
  const { at, lastChat, lastOutbound, target, feedback, desire } = input
  if (!Number.isFinite(lastChat) || lastChat <= 0 || feedback.busy || feedback.state === '暂不打扰'
    || desire < 24 || !Number.isFinite(desire + input.affection)) return
  const last = Math.max(lastChat, lastOutbound)
  const quiet = Math.min(4,feedback.pending + feedback.silent)
  const baseMinutes = 171 - .85 * desire - .48 * Math.min(100,Math.max(0,input.affection))
  const gap = (Math.max(64,baseMinutes) + 65 * quiet + 26 * quiet ** 2) * 60_000
  if (at - last < gap) return
  // One choice per window, even across process restarts and small mood changes.
  const window = Math.floor((at - last) / (2 * HOUR))
  const key = 'company:' + last + ':' + window
  return {
    ...target, purpose:'company', intentKey:'share:p-owner:' + key, dedupeKey:'share:' + key,
    materialIds:[key], createdAtMs:at, expiresAtMs:Math.min(at + HOUR, last + (window+1)*2*HOUR),
    materialText:openings[(Math.floor(last/60000)+window)%openings.length]!,
    importance:0.65, relevance:0.76, sharingDesire:desire/100,
  }
}

export function purposeOf(candidate: ProactiveCandidate, relation: string): InitiativePurpose {
  if (candidate.threadRef) return 'followup'
  if (candidate.greeting || candidate.care) return 'greeting'
  if (candidate.purpose === 'company' || candidate.purpose === 'life') return candidate.purpose
  if (relation === 'continue' || relation === 'revisit') return 'followup'
  return 'interest'
}

// The caller supplies only completed, evidenced activities. A real rest or a
// meal need not contain verbs such as “完成” or “学会” to count as a life event.
export function lifeDetail(summary:string) {
  // Some older schedules clipped the place in the middle of a parenthesis.
  return summary.replace(/[（(][^（）()]*[）)]/gu,'').replace(/[（(][^，。！？]{0,30}?(?:Tok(?:en)?|$)/giu,'').trim()
}

export function personalMoment(kind: string, text: string, activity: string, importance: number) {
  if (!Number.isFinite(importance) || importance < .52 || text.trim().length < 6 ||
      /browse|watch-shared|sleep|wake|nap|social|goal-review/iu.test(activity)) return false
  if (/https?:|未记录|未取得|报错|接口|超时|验证失败|任务失败|进入队列|同步失败|尚未|准备执行|^计划|^打算|^准备|自动收束|测试占位|自动清理|^(?:刚)?(?:刷|逛)(?:了|到)|(?:抖音|知乎|贴吧|小黑盒|B站|哔哩哔哩)|(?:daily|replan|activity)[-_:.]/iu.test(text)) return false
  return kind==='surprise' || kind==='feeling' || (kind==='takeaway'||kind==='detail') && !!activity
}
