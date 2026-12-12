import type { Happening } from '../world/happenings.ts'
import type { ScheduleBlock } from './schedule.ts'
import { MINUTE_MS, parseIso } from './time.ts'

const SLEEP = new Set(['sleep', 'nap', '睡觉', '睡眠', '午睡'])
const CLASS = new Set(['class', 'lesson', 'lecture', 'classroom', 'school-class', '上课', '课程', '课堂'])
const BUSY = new Set(['work', 'meeting', 'exam', 'busy', '工作', '会议', '考试', '忙碌', '免打扰'])

export type BusyKind = 'sleep' | 'class' | 'busy'
type ReplyException = 'insomnia' | 'phone-break'
type ReplyBlock = Pick<ScheduleBlock, 'blockId' | 'activityKind' | 'startIso' | 'endIso'>

export type ReplyAvailability =
  | { readonly available: true; readonly exception?: undefined }
  | { readonly available: true; readonly exception: ReplyException; readonly happeningId: string; readonly untilMs: number }
  | { readonly available: false; readonly reason: BusyKind; readonly blockId: string; readonly untilMs: number }

export function busyReplyKind(activityKind: string): BusyKind | undefined {
  const kind = activityKind.trim().toLowerCase()
  if (SLEEP.has(kind)) return 'sleep'
  if (CLASS.has(kind)) return 'class'
  if (BUSY.has(kind)) return 'busy'
  return undefined
}

/** Pass only settled events from the same active persona and world. */
export function selectReplyAvailability(input: {
  readonly nowMs: number
  readonly blocks: readonly ReplyBlock[]
  readonly settled: readonly Happening[]
}): ReplyAvailability {
  const { nowMs, blocks, settled } = input
  let permission: Extract<ReplyAvailability, { exception: ReplyException }> | undefined

  for (const block of blocks) {
    const reason = busyReplyKind(block.activityKind)
    if (reason === undefined) continue
    const start = parseIso(block.startIso)
    const end = parseIso(block.endIso)
    if (start === undefined || end === undefined || !(start <= nowMs && nowMs < end)) continue
    if (reason === 'busy') return { available: false, reason, blockId: block.blockId, untilMs: end }

    const exception: ReplyException = reason === 'sleep' ? 'insomnia' : 'phone-break'
    let matching: typeof permission
    for (const event of settled) {
      if (event.kind !== 'incident' || event.replyException !== exception || !event.causeRefs.includes(block.blockId)) continue
      const at = parseIso(event.atIso)
      if (at === undefined || at < start || at > nowMs || !Number.isFinite(event.minutes) || event.minutes <= 0) continue
      const untilMs = Math.min(end, at + event.minutes * MINUTE_MS)
      if (untilMs > nowMs && (matching === undefined || untilMs > matching.untilMs)) {
        matching = { available: true, exception, happeningId: event.happeningId, untilMs }
      }
    }
    if (matching === undefined) return { available: false, reason, blockId: block.blockId, untilMs: end }
    // If several busy blocks overlap, every one needs an active exception.
    if (permission === undefined || matching.untilMs < permission.untilMs) permission = matching
  }

  return permission ?? { available: true }
}
