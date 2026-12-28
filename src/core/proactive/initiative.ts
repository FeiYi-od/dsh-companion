import type { InitiativePurpose, ProactiveCandidate, ShareFeedback } from './policy.ts'

export const initiativeLabels: Record<InitiativePurpose,string> = {
  company: '情感陪伴', greeting: '日常问候', life: '生活分享', interest: '兴趣分享', followup: '话题延续',
}

const HOUR = 3_600_000
type Destination = Required<Pick<ProactiveCandidate, 'contactId' | 'conversationId' | 'platform'>>

// A quiet stretch opens an opportunity, never an obligation. Base it on the last
// verified interaction rather than process start, midnight or a per-day quota.
export function companyOpportunity(input: {
  target: Destination; at: number; lastChat: number; lastOutbound: number
  desire: number; affection: number; feedback: Pick<ShareFeedback,'busy'|'state'|'pending'|'silent'>
}): ProactiveCandidate | undefined {
  const { at, lastChat, lastOutbound, target, feedback, desire } = input
  if (!Number.isFinite(lastChat) || lastChat <= 0 || feedback.busy || feedback.state === '暂不打扰'
      || feedback.pending || desire < 27 || !Number.isFinite(desire + input.affection)) return
  const last = Math.max(lastChat, lastOutbound)
  const gap = HOUR * Math.max(3, 10 - desire * 0.055 - Math.min(100, Math.max(0,input.affection)) * 0.025
    + Math.min(3,feedback.silent) * 4)
  if (at - last < gap) return
  // Retain a stable key when mood drifts. A skipped opportunity cannot be
  // regenerated on the next one-minute tick.
  const window = Math.floor((at - last) / (6 * HOUR))
  const key = 'company:' + last + ':' + window
  return {
    ...target, purpose:'company', intentKey:'share:p-owner:' + key, dedupeKey:'share:' + key,
    materialIds:[key], createdAtMs:at, expiresAtMs:Math.min(at + HOUR, last + (window+1)*6*HOUR),
    materialText:'心里忽然想你了，想和你说说话，随便聊聊，打个招呼，陪你待一会儿。',
    importance:0.65, relevance:0.76, sharingDesire:desire/100,
  }
}

export function purposeOf(candidate: ProactiveCandidate, relation: string): InitiativePurpose {
  if (candidate.greeting) return 'greeting'
  if (candidate.purpose === 'company') return 'company'
  if (relation === 'continue' || relation === 'revisit') return 'followup'
  return candidate.purpose === 'life' ? 'life' : 'interest'
}

// Restrict independent life updates to concrete personal experiences. A
// browsing task, a scheduled intention or a health counter is not an anecdote.
export function personalMoment(kind: string, text: string, activity: string, importance: number) {
  if (importance < 0.7 || text.trim().length < 8 || /browse|watch-shared|meal|sleep|rest|wake|nap|goal-review/iu.test(activity)) return false
  if (/https?:|未记录|未取得|报错|接口|超时|验证失败|任务失败|进入队列|同步失败|尚未|准备执行|^计划|^打算|^准备/u.test(text)) return false
  return kind === 'surprise' || /creative|practice|work|study/u.test(activity) && /做成|做完|写完|写好|画完|学会|发现|弄懂|完成|没做成|卡在|解决|试了/u.test(text)
}
