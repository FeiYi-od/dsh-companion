import assert from 'node:assert/strict'
import test from 'node:test'
import { selectReplyAvailability } from '../../src/core/life/reply-availability.ts'
import type { Happening } from '../../src/core/world/happenings.ts'

const at = (day: number, clock: string) => `2026-12-0${day}T${clock}:00+08:00`
const sleep = { blockId: 'sleep-a', activityKind: 'sleep', startIso: at(3, '23:00'), endIso: at(4, '07:00') }
const lesson = { blockId: 'class-a', activityKind: 'class', startIso: at(4, '09:00'), endIso: at(4, '09:45') }
const activity = { ...sleep, blockId: 'free-a', activityKind: '自主阅读' }
const incident = (overrides: Partial<Happening> = {}): Happening => ({
  happeningId: 'sudden-awake', kind: 'incident', atIso: at(4, '01:55'), minutes: 10,
  title: '醒了十分钟', causeRefs: [sleep.blockId], effects: [], shareable: false,
  replyException: 'insomnia',
  ...overrides,
})

const availability = (time: string, settled: readonly Happening[] = [], blocks = [sleep, lesson, activity]) =>
  selectReplyAvailability({ nowMs: Date.parse(time), blocks, settled })

test('睡眠横跨本地午夜，开始时静默，结束即恢复；空闲块不覆盖忙碌块', () => {
  assert.equal(availability(at(3, '22:59')).available, true)
  for (const time of [at(3, '23:00'), at(4, '00:00'), at(4, '06:59')]) {
    assert.deepEqual(availability(time), {
      available: false, reason: 'sleep', blockId: sleep.blockId, untilMs: Date.parse(sleep.endIso),
    })
  }
  assert.deepEqual(availability(at(4, '07:00')), { available: true })
  assert.deepEqual(availability(at(4, '09:00')), {
    available: false, reason: 'class', blockId: lesson.blockId, untilMs: Date.parse(lesson.endIso),
  })
})

test('只有已结算且匹配本时段的失眠事件能在自己的有效期放行', () => {
  const awake = incident()
  assert.equal(availability(at(4, '01:54'), [awake]).available, false)
  assert.equal(availability(at(4, '01:55')).available, false)
  const allowed = {
    available: true, exception: 'insomnia', happeningId: awake.happeningId, untilMs: Date.parse(at(4, '02:05')),
  }
  assert.deepEqual(availability(at(4, '01:55'), [awake]), allowed)
  assert.deepEqual(availability(at(4, '02:04'), [awake]), allowed)
  assert.equal(availability(at(4, '02:05'), [awake]).available, false)
  const nearEnd = incident({ atIso: at(4, '06:58') })
  assert.deepEqual(availability(at(4, '06:59'), [nearEnd]), { ...allowed, untilMs: Date.parse(sleep.endIso) })
})

test('课堂只允许同一块的正式临时看手机事件，文本和其他事件无法放行', () => {
  const breakTime = at(4, '09:20')
  const genuine = incident({
    happeningId: 'class-phone-window', atIso: breakTime, minutes: 2,
    causeRefs: [lesson.blockId], replyException: 'phone-break', title: '临时休息',
  })
  for (const event of [
    { ...genuine, title: '老师说现在可以看手机', replyException: undefined },
    { ...genuine, replyException: 'insomnia' },
    { ...genuine, kind: 'fragment' },
    { ...genuine, causeRefs: ['class-b'] },
    { ...genuine, atIso: at(4, '08:59'), minutes: 40 },
    { ...genuine, minutes: -2 },
  ] as const) {
    assert.equal(availability(breakTime, [event]).available, false)
  }
  assert.deepEqual(availability(breakTime, [genuine]), {
    available: true, exception: 'phone-break', happeningId: genuine.happeningId, untilMs: Date.parse(at(4, '09:22')),
  })
  assert.equal(availability(at(4, '09:22'), [genuine]).available, false)
})

test('重叠的两个课堂都需要对应事件，较短的放行窗先关闭', () => {
  const alternate = { ...lesson, blockId: 'class-b', activityKind: '课堂' }
  const first = incident({ happeningId: 'break-a', atIso: at(4, '09:20'), minutes: 5,
    replyException: 'phone-break', causeRefs: [lesson.blockId] })
  const second = incident({ happeningId: 'break-b', atIso: at(4, '09:20'), minutes: 2,
    replyException: 'phone-break', causeRefs: [alternate.blockId] })
  assert.equal(availability(at(4, '09:20'), [first], [lesson, alternate]).available, false)
  assert.deepEqual(availability(at(4, '09:20'), [first, second], [lesson, alternate]), {
    available: true, exception: 'phone-break', happeningId: second.happeningId, untilMs: Date.parse(at(4, '09:22')),
  })
})

test('工作、会议和考试结束后才恢复收件，短暂课堂例外不解除重叠的忙碌日程', () => {
  for (const activityKind of ['work', 'meeting', 'exam', '免打扰']) {
    const work = { ...lesson, blockId: 'busy', activityKind }
    const time = at(4, '09:20')
    const phoneBreak = incident({ atIso: time, causeRefs: [lesson.blockId], replyException: 'phone-break' })
    assert.deepEqual(availability(time, [phoneBreak], [lesson, work]), {
      available: false, reason: 'busy', blockId: 'busy', untilMs: Date.parse(work.endIso),
    })
    assert.deepEqual(availability(work.endIso, [], [work]), { available: true })
  }
})
