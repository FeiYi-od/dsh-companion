/**
 * 生活层 · 动态重排器与实时经历推演器（阶段 4）
 *
 * 1. `replanRemainingDay`：收到突发变化（主人聊起某事/聊久了、外链内容、天气或体力突发打乱、
 *    自己突发奇想）时，**只调整未来的弹性安排**：
 *    - 绝不篡改已开始/已结束的历史块（`startMs <= nowMs` 保持不动）；
 *    - 绝不侵犯 `activityKind === 'sleep'` 睡眠块；
 *    - 保证输出块按 `startIso` 严格有序、无未声明重叠。
 * 2. `realizeBlockOutcome`：到点结算时，根据此刻身体、情绪、天气、聊过的话题与待看外链，
 *    实时推演一段自然具体的「实际发生了什么」生活细节，绝不泄露数值指标或系统术语。
 */
import type { ScheduleBlock } from './schedule.ts'
import { toIso } from './time.ts'

/** 触发动态重排的四类事件类型。 */
export type ScheduleDisruptionTrigger = 'owner-chat' | 'shared-link' | 'disruption' | 'whim'

/** 突发重排事件。 */
export interface ScheduleDisruptionEvent {
  readonly trigger: ScheduleDisruptionTrigger
  /** 若为 `true`，从 `nowMs`（向下取整到分钟）立即插入/替换当前安排，而不等到当前块结束。 */
  readonly immediate?: boolean
  /** 立即改期/插入时的具体活动类型（如 `'douyin-browse'` / `'rest'` / `'study'`）。 */
  readonly activityKind?: string
  /** 立即改期/插入时的具体活动标题（如 `'刷一会儿抖音'`）。 */
  readonly activityTitle?: string
  /** 仅对 `trigger === 'owner-chat'` 生效：主人在深夜聊天时明确下达指令，允许打断 `sleep` 块。 */
  readonly allowWake?: boolean
  /** `owner-chat`：聊到的话题。 */
  readonly topic?: string
  /** `owner-chat`：聊天持续或超出的分钟数。 */
  readonly chatDurationMin?: number
  /** `shared-link`：平台名（如 B站 / 知乎 / 小红书）。 */
  readonly platform?: string
  /** `shared-link`：标题或内容提示。 */
  readonly titleHint?: string
  /** `shared-link`：队列元信息 ID。 */
  readonly queueId?: string
  /** 预期占用分钟数（立即覆盖时限制在 15..60，默认 25）。 */
  readonly durationMin?: number
  /** `disruption`：细分打乱类型。 */
  readonly disruptionKind?: 'rain' | 'low-energy' | 'errand' | 'equipment-stuck'
  /** `disruption`：人类可读打乱原因。 */
  readonly reason?: string
  /** `disruption`（下雨等）：室内替代地点 ID。 */
  readonly indoorPlaceId?: string
  /** `disruption`（下雨等）：室内替代地点名称。 */
  readonly indoorPlaceName?: string
  /** `disruption`：此刻体力（用于识别精力骤降）。 */
  readonly energy?: number
  /** `whim`：人设兴趣候选列表。 */
  readonly interests?: readonly {
    readonly interestId?: string
    readonly name: string
    readonly placeId?: string
  }[]
  /** `whim`：指定奇想标题。 */
  readonly whimIdea?: string
  /** 住处地点 ID 兜底。 */
  readonly homePlaceId?: string
  /** 住处地点名称兜底。 */
  readonly homePlaceName?: string
}

/** `replanRemainingDay` 入参。 */
export interface ReplanRemainingDayInput {
  readonly blocks: readonly ScheduleBlock[]
  readonly nowMs: number
  readonly event: ScheduleDisruptionEvent
  readonly random?: () => number
  readonly recentReplansToday?: number
  readonly maxWhimsPerDay?: number
}

/** `replanRemainingDay` 返回结果。 */
export interface ReplanResult {
  readonly blocks: readonly ScheduleBlock[]
  readonly changed: boolean
  readonly replanTrigger: ScheduleDisruptionTrigger
  readonly replanReason: string
  readonly affectedBlockIds: readonly string[]
  /** 在 `nowMs` 时段被截断或替换的原有块 ID（运行时可据此收尾或取消旧的 `in-progress` 活动）。 */
  readonly supersededBlockIds?: readonly string[]
  readonly skippedReason?: string
}

/** `realizeBlockOutcome` 入参。 */
export interface RealizeBlockContext {
  readonly block: Pick<
    ScheduleBlock,
    'blockId' | 'activityKind' | 'expectedOutput' | 'description' | 'placeId' | 'effort'
  > & {
    readonly plannedTitle?: string
  }
  readonly energy: number
  readonly sleepDebtMin: number
  readonly mood: number
  readonly stress: number
  readonly weather?: string
  readonly recentOwnerTopic?: string
  readonly pendingSharedLinkTitle?: string
  readonly recentHighlights?: readonly string[]
  readonly random?: () => number
  readonly placeName?: string
  readonly progressRatio?: number
}

/** 实时推演结果。 */
export interface RealizedBlockOutcome {
  readonly summary: string
  readonly followUps?: readonly string[]
}

const MIN_MS = 60_000
const DEFAULT_MAX_WHIMS_PER_DAY = 2
const PROTECTED_FIXED_KINDS = new Set(['sleep', 'meal', 'work', 'class'])
const OUTDOOR_HINT_RE =
  /散步|走走|公园|户外|街拍|外拍|广场|河畔|草坪|绿道|爬山|骑行|逛街|集市|出门逛|outdoor|park|market/iu
const RAIN_HINT_RE = /雨|雷|阴雨|暴雨|阵雨|rain/iu
const SUNNY_HINT_RE = /晴|阳|朗|暖|sun|clear/iu
const COLD_HINT_RE = /冷|寒|风|雪|wind|cold|snow/iu

const WHIM_IDEAS = [
  { title: '临时起意画几笔随手涂鸦', kind: 'practice' },
  { title: '翻出压箱底的小物件鼓捣一下', kind: 'practice' },
  { title: '换个花样泡杯平时少喝的热饮', kind: 'rest' },
  { title: '按刚冒出的灵感记几条小点子', kind: 'practice' },
  { title: '挑首没怎么听过的新专辑放着发呆', kind: 'rest' },
] as const

const INDOOR_RAIN_ALTERNATIVES = [
  { title: '改在室内听着雨声歇一会儿', kind: 'rest' },
  { title: '留在屋里整理手边的小物件和笔记', kind: 'rest' },
  { title: '改在室内翻两页闲书避避雨', kind: 'rest' },
] as const

function cleanShort(text: string, limit = 26): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, limit).replace(/[。！？；，]+$/u, '')
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function hashText(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function deterministicFallbackRng(seedText: string): () => number {
  let state = hashText(seedText) || 1
  return () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x100000000
  }
}

function startMsOf(block: ScheduleBlock): number {
  return Date.parse(block.startIso)
}

function endMsOf(block: ScheduleBlock): number {
  return Date.parse(block.endIso)
}

function sortBlocks(blocks: readonly ScheduleBlock[]): ScheduleBlock[] {
  return [...blocks].sort((a, b) => {
    const ds = startMsOf(a) - startMsOf(b)
    if (ds !== 0) return ds
    return endMsOf(a) - endMsOf(b)
  })
}

function isHistorical(block: ScheduleBlock, nowMs: number): boolean {
  const s = startMsOf(block)
  const e = endMsOf(block)
  return (Number.isFinite(e) && e <= nowMs) || (Number.isFinite(s) && s <= nowMs)
}

function isFlexibleFuture(block: ScheduleBlock, nowMs: number, targetDateIso: string): boolean {
  if (isHistorical(block, nowMs)) return false
  if (block.activityKind === 'sleep') return false
  if (block.dateIso !== targetDateIso) return false
  return !PROTECTED_FIXED_KINDS.has(block.activityKind)
}

function inferHomePlaceId(blocks: readonly ScheduleBlock[], fallback?: string): string {
  if (fallback && fallback.trim() !== '') return fallback.trim()
  const sleep = blocks.find((b) => b.activityKind === 'sleep')
  if (sleep && sleep.placeId) return sleep.placeId
  const rest = blocks.find((b) => b.activityKind === 'rest' || b.activityKind === 'meal')
  if (rest && rest.placeId) return rest.placeId
  return blocks[0]?.placeId ?? 'home'
}

function resolveTargetDateIso(sorted: readonly ScheduleBlock[], nowMs: number): string | undefined {
  const active = sorted.find((b) => {
    const s = startMsOf(b)
    const e = endMsOf(b)
    return s <= nowMs && nowMs < e
  })
  if (active) return active.dateIso
  const next = sorted.find((b) => startMsOf(b) > nowMs)
  if (next) return next.dateIso
  return sorted[sorted.length - 1]?.dateIso
}

function earliestCursorMs(sorted: readonly ScheduleBlock[], nowMs: number): number {
  let cursor = nowMs
  for (const b of sorted) {
    const s = startMsOf(b)
    const e = endMsOf(b)
    if (s <= nowMs && nowMs < e && e > cursor) {
      cursor = e
    }
  }
  const ceiled = Math.ceil(cursor / MIN_MS) * MIN_MS
  return ceiled <= nowMs ? ceiled + MIN_MS : ceiled
}

function dayEndBoundaryMs(sorted: readonly ScheduleBlock[], nowMs: number, targetDateIso: string, earliestMs: number): number {
  const nextSleep = sorted.find(
    (b) => b.activityKind === 'sleep' && startMsOf(b) > nowMs && startMsOf(b) <= earliestMs + 24 * 60 * MIN_MS
  )
  if (nextSleep) return startMsOf(nextSleep)
  const dayLast = sorted.filter((b) => b.dateIso === targetDateIso).at(-1)
  if (dayLast && endMsOf(dayLast) > earliestMs) {
    return Math.max(endMsOf(dayLast), earliestMs + 4 * 60 * MIN_MS)
  }
  return earliestMs + 12 * 60 * MIN_MS
}

interface TimeGap {
  readonly startMs: number
  readonly endMs: number
}

function findFreeGaps(
  fromMs: number,
  toMs: number,
  allBlocks: readonly ScheduleBlock[],
  minDurationMin: number,
  excludeIds: ReadonlySet<string> = new Set()
): TimeGap[] {
  if (toMs <= fromMs) return []
  const occupied = allBlocks
    .filter((b) => !excludeIds.has(b.blockId))
    .map((b) => ({ s: startMsOf(b), e: endMsOf(b) }))
    .filter((iv) => Number.isFinite(iv.s) && Number.isFinite(iv.e) && iv.e > fromMs && iv.s < toMs)
    .sort((a, b) => a.s - b.s)

  const gaps: TimeGap[] = []
  let cursor = fromMs
  for (const iv of occupied) {
    if (iv.s > cursor) {
      const gapMin = Math.floor((iv.s - cursor) / MIN_MS)
      if (gapMin >= minDurationMin) gaps.push({ startMs: cursor, endMs: iv.s })
    }
    if (iv.e > cursor) cursor = iv.e
  }
  if (toMs > cursor && Math.floor((toMs - cursor) / MIN_MS) >= minDurationMin) {
    gaps.push({ startMs: cursor, endMs: toMs })
  }
  return gaps
}

function hasAnyConflict(
  startMs: number,
  endMs: number,
  allBlocks: readonly ScheduleBlock[],
  excludeIds: ReadonlySet<string> = new Set()
): boolean {
  return allBlocks.some((b) => {
    if (excludeIds.has(b.blockId)) return false
    const bs = startMsOf(b)
    const be = endMsOf(b)
    return startMs < be && bs < endMs
  })
}

function makeUniqueBlockId(baseId: string, existing: readonly ScheduleBlock[]): string {
  const used = new Set(existing.map((b) => b.blockId))
  if (!used.has(baseId)) return baseId
  let idx = 2
  while (used.has(`${baseId}-${idx}`)) idx += 1
  return `${baseId}-${idx}`
}

function nextOccupiedStartAfter(
  afterMs: number,
  allBlocks: readonly ScheduleBlock[],
  excludeIds: ReadonlySet<string>
): number | undefined {
  let minStart: number | undefined
  for (const b of allBlocks) {
    if (excludeIds.has(b.blockId)) continue
    const s = startMsOf(b)
    if (s >= afterMs && (minStart === undefined || s < minStart)) {
      minStart = s
    }
  }
  return minStart
}

function annotateReplan(
  block: ScheduleBlock,
  trigger: ScheduleDisruptionTrigger,
  reason: string
): ScheduleBlock {
  return {
    ...block,
    replanTrigger: trigger,
    replanReason: reason,
  }
}

function replanOwnerChat(
  sorted: readonly ScheduleBlock[],
  nowMs: number,
  targetDateIso: string,
  earliestMs: number,
  dayEndMs: number,
  event: ScheduleDisruptionEvent
): ReplanResult {
  const topic = cleanShort(event.topic ?? '', 24)
  const chatMin = clamp(Math.round(event.chatDurationMin ?? 20), 10, 45)
  const homePlaceId = inferHomePlaceId(sorted, event.homePlaceId)
  const reason = topic
    ? `刚才和主人聊到「${topic}」，留出一点时间顺着查查资料、琢磨一下`
    : '刚才和主人多聊了一会儿，把后面的安排往后顺延并收紧了点节奏'

  // 1) 若聊到具体话题，优先找空档直接插入「顺着聊到的话题查查资料/琢磨一下」
  if (topic) {
    const gaps = findFreeGaps(earliestMs, dayEndMs, sorted, 20)
    const firstGap = gaps[0]
    if (firstGap !== undefined) {
      const durMin = Math.min(30, Math.floor((firstGap.endMs - firstGap.startMs) / MIN_MS))
      const newBlock: ScheduleBlock = {
        blockId: makeUniqueBlockId(`replan-chat-${targetDateIso}`, sorted),
        dateIso: targetDateIso,
        startIso: toIso(firstGap.startMs),
        endIso: toIso(firstGap.startMs + durMin * MIN_MS),
        activityKind: 'study',
        placeId: homePlaceId,
        effort: 1,
        socialLoad: 0,
        preconditions: [],
        expectedOutput: '顺着话题查找资料',
        plannedTitle: '顺着话题查找资料',
        description: `刚才聊起「${topic}」挺有意思的，趁现在有空仔细琢磨并查点资料`,
        failMode: 'none',
        conflictIds: [],
        replanTrigger: 'owner-chat',
        replanReason: reason,
      }
      return {
        blocks: sortBlocks([...sorted, newBlock]),
        changed: true,
        replanTrigger: 'owner-chat',
        replanReason: reason,
        affectedBlockIds: [newBlock.blockId],
      }
    }
  }

  // 2) 找下一个未来弹性块做顺延 / 压缩 / 切分插入
  const flex = sorted.find((b) => isFlexibleFuture(b, nowMs, targetDateIso))
  if (flex !== undefined) {
    const fStart = startMsOf(flex)
    const fEnd = endMsOf(flex)
    const fDurMin = Math.round((fEnd - fStart) / MIN_MS)
    const exclude = new Set([flex.blockId])
    const nextStart = nextOccupiedStartAfter(fEnd, sorted, exclude)
    const slackAfterMin =
      nextStart === undefined
        ? Math.max(0, Math.floor((dayEndMs - fEnd) / MIN_MS))
        : Math.max(0, Math.floor((nextStart - fEnd) / MIN_MS))

    if (topic && fDurMin >= 45) {
      const insertDur = 25
      const followStart = fStart + insertDur * MIN_MS
      const newBlock: ScheduleBlock = {
        blockId: makeUniqueBlockId(`replan-chat-${targetDateIso}`, sorted),
        dateIso: targetDateIso,
        startIso: toIso(fStart),
        endIso: toIso(followStart),
        activityKind: 'study',
        placeId: homePlaceId,
        effort: 1,
        socialLoad: 0,
        preconditions: [],
        expectedOutput: '顺着话题琢磨一下',
        plannedTitle: '顺着话题琢磨一下',
        description: `从原本的空档里匀出一点时间，把刚才聊到的「${topic}」梳理清楚`,
        failMode: 'none',
        conflictIds: [],
        replanTrigger: 'owner-chat',
        replanReason: reason,
      }
      const shiftedEndMs = Math.max(
        followStart + 5 * MIN_MS,
        Math.min(fEnd + Math.min(slackAfterMin, insertDur) * MIN_MS, nextStart ?? dayEndMs),
      )
      const shiftedFlex: ScheduleBlock = annotateReplan(
        {
          ...flex,
          startIso: toIso(followStart),
          endIso: toIso(shiftedEndMs),
        },
        'owner-chat',
        reason
      )
      const updated = sorted.map((b) => (b.blockId === flex.blockId ? shiftedFlex : b))
      return {
        blocks: sortBlocks([...updated, newBlock]),
        changed: true,
        replanTrigger: 'owner-chat',
        replanReason: reason,
        affectedBlockIds: [newBlock.blockId, flex.blockId],
      }
    }

    if (slackAfterMin >= 15) {
      const delayMin = Math.min(chatMin, slackAfterMin)
      const shiftedFlex = annotateReplan(
        {
          ...flex,
          startIso: toIso(fStart + delayMin * MIN_MS),
          endIso: toIso(fEnd + delayMin * MIN_MS),
        },
        'owner-chat',
        reason
      )
      if (topic && delayMin >= 20) {
        const newBlock: ScheduleBlock = {
          blockId: makeUniqueBlockId(`replan-chat-${targetDateIso}`, sorted),
          dateIso: targetDateIso,
          startIso: toIso(fStart),
          endIso: toIso(fStart + delayMin * MIN_MS),
          activityKind: 'study',
          placeId: homePlaceId,
          effort: 1,
          socialLoad: 0,
          preconditions: [],
          expectedOutput: '顺着话题查找资料',
          plannedTitle: '顺着话题查找资料',
          description: `把接下来的安排顺延了一小段，先琢磨一下刚才聊起的「${topic}」`,
          failMode: 'none',
          conflictIds: [],
          replanTrigger: 'owner-chat',
          replanReason: reason,
        }
        const updated = sorted.map((b) => (b.blockId === flex.blockId ? shiftedFlex : b))
        return {
          blocks: sortBlocks([...updated, newBlock]),
          changed: true,
          replanTrigger: 'owner-chat',
          replanReason: reason,
          affectedBlockIds: [newBlock.blockId, flex.blockId],
        }
      }
      const updated = sorted.map((b) => (b.blockId === flex.blockId ? shiftedFlex : b))
      return {
        blocks: sortBlocks(updated),
        changed: true,
        replanTrigger: 'owner-chat',
        replanReason: reason,
        affectedBlockIds: [flex.blockId],
      }
    }

    if (fDurMin >= 35) {
      const trimMin = Math.min(chatMin, fDurMin - 20)
      const compressed = annotateReplan(
        topic
          ? {
              ...flex,
              expectedOutput: '顺着话题琢磨一下',
              plannedTitle: '顺着话题琢磨一下',
              description: `把原本这段时间改成琢磨刚才聊起的「${topic}」`,
              replacedTitle: flex.plannedTitle ?? flex.expectedOutput,
            }
          : {
              ...flex,
              startIso: toIso(fStart + trimMin * MIN_MS),
            },
        'owner-chat',
        reason
      )
      const updated = sorted.map((b) => (b.blockId === flex.blockId ? compressed : b))
      return {
        blocks: sortBlocks(updated),
        changed: true,
        replanTrigger: 'owner-chat',
        replanReason: reason,
        affectedBlockIds: [flex.blockId],
      }
    }
  }

  return {
    blocks: [...sorted],
    changed: false,
    replanTrigger: 'owner-chat',
    replanReason: reason,
    affectedBlockIds: [],
    skippedReason: '今天剩下的时段已排满固定安排或接近休息时间，未强行改动',
  }
}

function replanSharedLink(
  sorted: readonly ScheduleBlock[],
  nowMs: number,
  targetDateIso: string,
  earliestMs: number,
  dayEndMs: number,
  event: ScheduleDisruptionEvent
): ReplanResult {
  const platform = cleanShort(event.platform ?? '页面', 16) || '页面'
  const titleHint = cleanShort(event.titleHint ?? '刚收到的分享内容', 32) || '刚收到的分享内容'
  const durMin = clamp(Math.round(event.durationMin ?? 30), 15, 45)
  const homePlaceId = inferHomePlaceId(sorted, event.homePlaceId)
  // 联调测试 / 自动清理留下的占位分享一律不排进来，避免生成测试垃圾日程
  if (/联调测试|自动清理|smoke[-_\s]?test/iu.test(`${platform} ${titleHint}`)) {
    return {
      blocks: [...sorted],
      changed: false,
      replanTrigger: 'shared-link',
      replanReason: '收到的分享标题像联调测试或自动清理留下的占位内容，不排进行程',
      affectedBlockIds: [],
      skippedReason: '这条分享像联调测试 / 自动清理留下的占位内容，未排进行程',
    }
  }
  const title = '看看收到的分享'
  const plannedTitle = '逛逛收到的分享'
  const reason = `收到来自 ${platform} 的「${titleHint}」，排到下一个空闲时段去看看`

  const buildLinkBlock = (startMs: number, endMs: number): ScheduleBlock => ({
    blockId: makeUniqueBlockId(`replan-link-${targetDateIso}`, sorted),
    dateIso: targetDateIso,
    startIso: toIso(startMs),
    endIso: toIso(endMs),
    activityKind: 'watch-shared-link',
    placeId: homePlaceId,
    effort: 1,
    socialLoad: 0,
    preconditions: [],
    expectedOutput: title,
    plannedTitle,
    description: `找一段不被打扰的时间，去 ${platform} 看看「${titleHint}」`,
    failMode: 'none',
    conflictIds: [],
    replanTrigger: 'shared-link',
    replanReason: reason,
    ...(event.queueId === undefined ? {} : { queueId: event.queueId }),
    platform,
  })

  // 1) 优先找空闲时间窗
  const gaps = findFreeGaps(earliestMs, dayEndMs, sorted, 15)
  const matchingGap = gaps.find((g) => Math.floor((g.endMs - g.startMs) / MIN_MS) >= durMin) ?? gaps[0]
  if (matchingGap !== undefined) {
    const fitMin = Math.min(durMin, Math.floor((matchingGap.endMs - matchingGap.startMs) / MIN_MS))
    const block = buildLinkBlock(matchingGap.startMs, matchingGap.startMs + fitMin * MIN_MS)
    return {
      blocks: sortBlocks([...sorted, block]),
      changed: true,
      replanTrigger: 'shared-link',
      replanReason: reason,
      affectedBlockIds: [block.blockId],
    }
  }

  // 2) 没有大空档时，占用或切分下一个弹性块（绝不动历史块与 sleep）
  const flex = sorted.find((b) => isFlexibleFuture(b, nowMs, targetDateIso))
  if (flex !== undefined) {
    const fStart = startMsOf(flex)
    const fEnd = endMsOf(flex)
    const fDurMin = Math.round((fEnd - fStart) / MIN_MS)
    if (fDurMin >= durMin + 20) {
      const splitEnd = fStart + durMin * MIN_MS
      const linkBlock = buildLinkBlock(fStart, splitEnd)
      const remainFlex = annotateReplan({ ...flex, startIso: toIso(splitEnd) }, 'shared-link', reason)
      const updated = sorted.map((b) => (b.blockId === flex.blockId ? remainFlex : b))
      return {
        blocks: sortBlocks([...updated, linkBlock]),
        changed: true,
        replanTrigger: 'shared-link',
        replanReason: reason,
        affectedBlockIds: [linkBlock.blockId, flex.blockId],
      }
    }
    const replacement: ScheduleBlock = {
      ...buildLinkBlock(fStart, Math.min(fEnd, fStart + durMin * MIN_MS)),
      replacedTitle: flex.plannedTitle ?? flex.expectedOutput,
    }
    const updated = sorted.map((b) => (b.blockId === flex.blockId ? replacement : b))
    return {
      blocks: sortBlocks(updated),
      changed: true,
      replanTrigger: 'shared-link',
      replanReason: reason,
      affectedBlockIds: [replacement.blockId],
    }
  }

  return {
    blocks: [...sorted],
    changed: false,
    replanTrigger: 'shared-link',
    replanReason: reason,
    affectedBlockIds: [],
    skippedReason: '剩余时间已接近睡眠或固定安排，暂未排入外链浏览块',
  }
}

function inferDisruptionKind(event: ScheduleDisruptionEvent): 'rain' | 'low-energy' | 'errand' | 'equipment-stuck' {
  if (event.disruptionKind !== undefined) return event.disruptionKind
  if (event.energy !== undefined && event.energy < 35) return 'low-energy'
  if (event.reason && RAIN_HINT_RE.test(event.reason)) return 'rain'
  if (event.reason && /卡壳|故障|坏了|卡住|器材|工具|设备/u.test(event.reason)) return 'equipment-stuck'
  return 'errand'
}

function replanDisruption(
  sorted: readonly ScheduleBlock[],
  nowMs: number,
  targetDateIso: string,
  earliestMs: number,
  dayEndMs: number,
  event: ScheduleDisruptionEvent,
  random: () => number
): ReplanResult {
  const kind = inferDisruptionKind(event)
  const homePlaceId = inferHomePlaceId(sorted, event.homePlaceId)
  const homeName = event.homePlaceName ?? '室内'

  if (kind === 'rain') {
    const indoorPlaceId = event.indoorPlaceId ?? homePlaceId
    const indoorName = event.indoorPlaceName ?? homeName
    const reason = cleanShort(event.reason ?? '', 40) || '外头突然下起雨来，把接下来的户外计划改成了室内安排'
    const affected: string[] = []
    const updated = sorted.map((b) => {
      if (isHistorical(b, nowMs) || b.activityKind === 'sleep' || b.dateIso !== targetDateIso) return b
      const haystack = `${b.placeId} ${b.expectedOutput} ${b.description ?? ''}`
      if (!OUTDOOR_HINT_RE.test(haystack)) return b
      affected.push(b.blockId)
      const alt =
        INDOOR_RAIN_ALTERNATIVES[Math.floor(random() * INDOOR_RAIN_ALTERNATIVES.length)] ??
        INDOOR_RAIN_ALTERNATIVES[0]
      const nextTitle =
        b.activityKind === 'practice'
          ? `改在${indoorName}整理相关笔记与细节`
          : alt.title
      return annotateReplan(
        {
          ...b,
          placeId: indoorPlaceId,
          activityKind: b.activityKind === 'practice' ? 'practice' : alt.kind,
          effort: Math.min(b.effort, 1),
          expectedOutput: nextTitle,
          plannedTitle: nextTitle,
          description: `因为下雨不宜出门，改留在${indoorName}安静地做替代安排`,
          replacedTitle: b.plannedTitle ?? b.expectedOutput,
        },
        'disruption',
        reason
      )
    })

    if (affected.length > 0) {
      return {
        blocks: sortBlocks(updated),
        changed: true,
        replanTrigger: 'disruption',
        replanReason: reason,
        affectedBlockIds: affected,
      }
    }

    const fallbackFlex = sorted.find((b) => isFlexibleFuture(b, nowMs, targetDateIso))
    if (fallbackFlex !== undefined) {
      const next = annotateReplan(
        {
          ...fallbackFlex,
          placeId: indoorPlaceId,
          effort: 0,
          expectedOutput: `留在${indoorName}听雨歇息`,
          plannedTitle: `留在${indoorName}听雨歇息`,
          description: `窗外下着雨，留在${indoorName}放慢节奏歇一歇`,
          replacedTitle: fallbackFlex.plannedTitle ?? fallbackFlex.expectedOutput,
        },
        'disruption',
        reason
      )
      return {
        blocks: sortBlocks(sorted.map((b) => (b.blockId === fallbackFlex.blockId ? next : b))),
        changed: true,
        replanTrigger: 'disruption',
        replanReason: reason,
        affectedBlockIds: [fallbackFlex.blockId],
      }
    }

    return {
      blocks: [...sorted],
      changed: false,
      replanTrigger: 'disruption',
      replanReason: reason,
      affectedBlockIds: [],
      skippedReason: '剩余日程中没有需要调整的户外或弹性安排',
    }
  }

  if (kind === 'low-energy') {
    const reason = cleanShort(event.reason ?? '', 40) || '精力突然见底犯困，临时插进一段小睡回回神'
    const desiredNapMin = clamp(Math.round(event.durationMin ?? 30), 25, 40)
    const buildNap = (startMs: number, mins: number): ScheduleBlock => ({
      blockId: makeUniqueBlockId(`replan-nap-${targetDateIso}`, sorted),
      dateIso: targetDateIso,
      startIso: toIso(startMs),
      endIso: toIso(startMs + mins * MIN_MS),
      activityKind: 'rest',
      placeId: homePlaceId,
      effort: 0,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '临时小睡一会儿',
      plannedTitle: '小睡一会儿缓过来',
      description: '人实在是困得撑不住了，留在安静的地方闭眼小眯一阵',
      failMode: 'none',
      conflictIds: [],
      replanTrigger: 'disruption',
      replanReason: reason,
    })

    const gaps = findFreeGaps(earliestMs, dayEndMs, sorted, 25)
    const firstGap = gaps[0]
    if (firstGap !== undefined) {
      const gapMin = Math.floor((firstGap.endMs - firstGap.startMs) / MIN_MS)
      const napMin = clamp(gapMin, 25, desiredNapMin)
      const nap = buildNap(firstGap.startMs, napMin)
      return {
        blocks: sortBlocks([...sorted, nap]),
        changed: true,
        replanTrigger: 'disruption',
        replanReason: reason,
        affectedBlockIds: [nap.blockId],
      }
    }

    const flex = sorted.find((b) => isFlexibleFuture(b, nowMs, targetDateIso))
    if (flex !== undefined) {
      const fStart = startMsOf(flex)
      const fEnd = endMsOf(flex)
      const fDur = Math.round((fEnd - fStart) / MIN_MS)
      if (fDur >= 50) {
        const nap = buildNap(fStart, desiredNapMin)
        const remainder = annotateReplan(
          { ...flex, startIso: toIso(fStart + desiredNapMin * MIN_MS) },
          'disruption',
          reason
        )
        return {
          blocks: sortBlocks([...sorted.map((b) => (b.blockId === flex.blockId ? remainder : b)), nap]),
          changed: true,
          replanTrigger: 'disruption',
          replanReason: reason,
          affectedBlockIds: [nap.blockId, flex.blockId],
        }
      }
      if (fDur >= 25) {
        const napMin = clamp(fDur, 25, 40)
        const nap: ScheduleBlock = {
          ...buildNap(fStart, napMin),
          replacedTitle: flex.plannedTitle ?? flex.expectedOutput,
        }
        return {
          blocks: sortBlocks(sorted.map((b) => (b.blockId === flex.blockId ? nap : b))),
          changed: true,
          replanTrigger: 'disruption',
          replanReason: reason,
          affectedBlockIds: [nap.blockId],
        }
      }
    }

    return {
      blocks: [...sorted],
      changed: false,
      replanTrigger: 'disruption',
      replanReason: reason,
      affectedBlockIds: [],
      skippedReason: '当前没有足够窗口插入小睡且不侵犯后续睡眠或固定块',
    }
  }

  // errand / equipment-stuck：临时突发琐事或器材卡壳，推迟原计划或插入处理块
  const defaultReason =
    kind === 'equipment-stuck'
      ? '手头器材突然有点卡壳，得先匀出时间排查再推迟原计划'
      : '临时冒出件突发琐事，先把接下来的计划往后挪一挪'
  const reason = cleanShort(event.reason ?? '', 40) || defaultReason
  const delayMin = clamp(Math.round(event.durationMin ?? 25), 15, 40)

  const target =
    sorted.find((b) => isFlexibleFuture(b, nowMs, targetDateIso)) ??
    sorted.find((b) => !isHistorical(b, nowMs) && b.activityKind !== 'sleep' && b.dateIso === targetDateIso)

  if (target !== undefined) {
    const tStart = startMsOf(target)
    const tEnd = endMsOf(target)
    const tDur = Math.round((tEnd - tStart) / MIN_MS)
    const exclude = new Set([target.blockId])
    const nextStart = nextOccupiedStartAfter(tEnd, sorted, exclude)
    const slackAfterMin =
      nextStart === undefined
        ? Math.max(0, Math.floor((dayEndMs - tEnd) / MIN_MS))
        : Math.max(0, Math.floor((nextStart - tEnd) / MIN_MS))

    const errandTitle =
      kind === 'equipment-stuck'
        ? '排查手头卡壳的小状况'
        : event.reason
          ? `处理临时状况：${cleanShort(event.reason, 18)}`
          : '临时处理一件突发琐事'

    const buildErrand = (startMs: number, mins: number): ScheduleBlock => ({
      blockId: makeUniqueBlockId(`replan-errand-${targetDateIso}`, sorted),
      dateIso: targetDateIso,
      startIso: toIso(startMs),
      endIso: toIso(startMs + mins * MIN_MS),
      activityKind: 'rest',
      placeId: target.placeId || homePlaceId,
      effort: 1,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: errandTitle,
      plannedTitle: `得先${errandTitle}`,
      description: reason,
      failMode: 'none',
      conflictIds: [],
      replanTrigger: 'disruption',
      replanReason: reason,
    })

    if (slackAfterMin >= 15) {
      const shift = Math.min(delayMin, slackAfterMin)
      const shiftedEnd = tEnd + shift * MIN_MS
      if (!hasAnyConflict(tStart + shift * MIN_MS, shiftedEnd, sorted, exclude)) {
        const delayedTarget = annotateReplan(
          {
            ...target,
            startIso: toIso(tStart + shift * MIN_MS),
            endIso: toIso(shiftedEnd),
          },
          'disruption',
          reason
        )
        const errand = buildErrand(tStart, shift)
        return {
          blocks: sortBlocks([...sorted.map((b) => (b.blockId === target.blockId ? delayedTarget : b)), errand]),
          changed: true,
          replanTrigger: 'disruption',
          replanReason: reason,
          affectedBlockIds: [errand.blockId, target.blockId],
        }
      }
    }

    if (tDur >= 45) {
      const splitMin = Math.min(delayMin, tDur - 20)
      const errand = buildErrand(tStart, splitMin)
      const delayedTarget = annotateReplan(
        {
          ...target,
          startIso: toIso(tStart + splitMin * MIN_MS),
        },
        'disruption',
        reason
      )
      return {
        blocks: sortBlocks([...sorted.map((b) => (b.blockId === target.blockId ? delayedTarget : b)), errand]),
        changed: true,
        replanTrigger: 'disruption',
        replanReason: reason,
        affectedBlockIds: [errand.blockId, target.blockId],
      }
    }
  }

  return {
    blocks: [...sorted],
    changed: false,
    replanTrigger: 'disruption',
    replanReason: reason,
    affectedBlockIds: [],
    skippedReason: '后续时间被睡眠或固定日程紧邻，无法在不重叠前提下顺延',
  }
}

function replanWhim(
  sorted: readonly ScheduleBlock[],
  nowMs: number,
  targetDateIso: string,
  earliestMs: number,
  dayEndMs: number,
  event: ScheduleDisruptionEvent,
  random: () => number,
  recentReplansToday: number,
  maxWhimsPerDay: number
): ReplanResult {
  if (recentReplansToday >= maxWhimsPerDay) {
    return {
      blocks: [...sorted],
      changed: false,
      replanTrigger: 'whim',
      replanReason: '今天已经临时换过几次主意了，剩下的按原计划稳稳往下走',
      affectedBlockIds: [],
      skippedReason: '已达到每日突发奇想冷却上限',
    }
  }

  const homePlaceId = inferHomePlaceId(sorted, event.homePlaceId)
  const reason = '忽然冒出个新鲜念头，趁这段空闲换件更想做的事'
  const flexCandidates = sorted.filter((b) => isFlexibleFuture(b, nowMs, targetDateIso))
  const target =
    flexCandidates.length > 0
      ? flexCandidates[Math.floor(random() * flexCandidates.length)]
      : undefined

  const pickIdea = (currentTitle?: string): { readonly title: string; readonly kind: string; readonly placeId: string } => {
    if (event.whimIdea && event.whimIdea.trim() !== '') {
      const cleanIdea = cleanShort(event.whimIdea, 28)
      return { title: cleanIdea, kind: 'practice', placeId: homePlaceId }
    }
    const interestPool = (event.interests ?? []).filter(
      (i) => i.name.trim() !== '' && !(currentTitle ?? '').includes(i.name)
    )
    if (interestPool.length > 0 && random() < 0.65) {
      const picked = interestPool[Math.floor(random() * interestPool.length)]!
      return {
        title: `临时起意折腾一下「${cleanShort(picked.name, 16)}」`,
        kind: 'practice',
        placeId: picked.placeId ?? homePlaceId,
      }
    }
    const freshWhims = WHIM_IDEAS.filter((w) => w.title !== currentTitle)
    const pool = freshWhims.length > 0 ? freshWhims : WHIM_IDEAS
    const picked = pool[Math.floor(random() * pool.length)] ?? WHIM_IDEAS[0]
    return { title: picked.title, kind: picked.kind, placeId: homePlaceId }
  }

  if (target !== undefined) {
    const idea = pickIdea(target.expectedOutput)
    const updatedBlock = annotateReplan(
      {
        ...target,
        activityKind: idea.kind,
        placeId: idea.placeId,
        effort: idea.kind === 'rest' ? 0 : 1,
        expectedOutput: idea.title,
        plannedTitle: `临时想${idea.title}`,
        description: `临时起意换了件事做：${idea.title}`,
        replacedTitle: target.plannedTitle ?? target.expectedOutput,
      },
      'whim',
      reason
    )
    return {
      blocks: sortBlocks(sorted.map((b) => (b.blockId === target.blockId ? updatedBlock : b))),
      changed: true,
      replanTrigger: 'whim',
      replanReason: reason,
      affectedBlockIds: [target.blockId],
    }
  }

  const gaps = findFreeGaps(earliestMs, dayEndMs, sorted, 25)
  const gap = gaps[0]
  if (gap !== undefined) {
    const durMin = Math.min(40, Math.floor((gap.endMs - gap.startMs) / MIN_MS))
    const idea = pickIdea()
    const newBlock: ScheduleBlock = {
      blockId: makeUniqueBlockId(`replan-whim-${targetDateIso}`, sorted),
      dateIso: targetDateIso,
      startIso: toIso(gap.startMs),
      endIso: toIso(gap.startMs + durMin * MIN_MS),
      activityKind: idea.kind,
      placeId: idea.placeId,
      effort: idea.kind === 'rest' ? 0 : 1,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: idea.title,
      plannedTitle: `临时想${idea.title}`,
      description: `空档里忽然兴起：${idea.title}`,
      failMode: 'none',
      conflictIds: [],
      replanTrigger: 'whim',
      replanReason: reason,
    }
    return {
      blocks: sortBlocks([...sorted, newBlock]),
      changed: true,
      replanTrigger: 'whim',
      replanReason: reason,
      affectedBlockIds: [newBlock.blockId],
    }
  }

  return {
    blocks: [...sorted],
    changed: false,
    replanTrigger: 'whim',
    replanReason: reason,
    affectedBlockIds: [],
    skippedReason: '剩余时间没有可用于临时换事的弹性空档',
  }
}

function immediateFallbackTitle(event: ScheduleDisruptionEvent): string {
  const custom = event.activityTitle?.trim()
  if (custom) return custom
  switch (event.trigger) {
    case 'owner-chat':
      return event.topic ? '顺着话题查查资料' : '按主人说的临时换件事做'
    case 'shared-link': {
      const hint = event.titleHint?.trim() ?? ''
      if (/联调测试|自动清理|smoke[-_\s]?test/iu.test(hint)) return '看看收到的分享'
      return hint ? '看看收到的分享' : '看看收到的分享'
    }
    case 'disruption':
      return event.reason ? `先处理：${cleanShort(event.reason, 18)}` : '临时处理突发小插曲'
    case 'whim':
      return event.whimIdea ? cleanShort(event.whimIdea, 24) : '临时起意换件新鲜事做'
  }
}

function buildImmediateReason(
  event: ScheduleDisruptionEvent,
  activityTitle: string,
  replacedTitle?: string
): { readonly reason: string; readonly description: string } {
  const replacedNote = replacedTitle ? `，原计划「${replacedTitle}」已更改` : ''
  switch (event.trigger) {
    case 'owner-chat': {
      const topicPart = event.topic ? `（话题：${cleanShort(event.topic, 18)}）` : ''
      return {
        reason: `主人让先${activityTitle}${replacedNote}`,
        description: `主人刚让先${activityTitle}${topicPart}${replacedNote}`,
      }
    }
    case 'disruption': {
      const why = cleanShort(event.reason ?? '', 28) || '遇到突发安排'
      return {
        reason: `${why}${replacedNote}`,
        description: `因为${why}，先「${activityTitle}」${replacedNote}`,
      }
    }
    case 'shared-link': {
      const plat = event.platform ? `${cleanShort(event.platform, 12)}的` : ''
      return {
        reason: `刚收到${plat}分享内容，先${activityTitle}${replacedNote}`,
        description: `收到${plat}分享内容，先把时间挪出来${activityTitle}${replacedNote}`,
      }
    }
    case 'whim':
      return {
        reason: `忽然想现在就${activityTitle}${replacedNote}`,
        description: `临时起意先「${activityTitle}」${replacedNote}`,
      }
  }
}

function applyImmediateOverride(
  sorted: readonly ScheduleBlock[],
  nowMs: number,
  targetDateIso: string,
  dayEndMs: number,
  event: ScheduleDisruptionEvent
): ReplanResult {
  const startMs = Math.floor(nowMs / MIN_MS) * MIN_MS
  const durMin = clamp(Math.round(event.durationMin ?? 25), 15, 60)
  const canWake = event.trigger === 'owner-chat' && event.allowWake === true
  let endMs = Math.min(startMs + durMin * MIN_MS, dayEndMs)
  if (endMs - startMs < 10 * MIN_MS) {
    if (canWake) {
      endMs = startMs + durMin * MIN_MS
    } else {
      return {
        blocks: [...sorted],
        changed: false,
        replanTrigger: event.trigger,
        replanReason: '当前临近睡眠或当天结束，保留原有安排',
        affectedBlockIds: [],
        skippedReason: '当前临近睡眠或当天结束，保留原有安排',
      }
    }
  }

  const overlapping = sorted.filter((b) => startMsOf(b) < endMs && startMs < endMsOf(b))
  if (!canWake && overlapping.some((b) => b.activityKind === 'sleep')) {
    return {
      blocks: [...sorted],
      changed: false,
      replanTrigger: event.trigger,
      replanReason: '当前正在睡眠时段，保留睡眠安排',
      affectedBlockIds: [],
      skippedReason: '当前正在睡眠时段，保留睡眠安排',
    }
  }

  const supersededBlockIds = overlapping.map((b) => b.blockId)
  const overlappingIds = new Set(supersededBlockIds)
  const keptBlocks: ScheduleBlock[] = sorted.filter((b) => !overlappingIds.has(b.blockId))
  const affectedBlockIds: string[] = []
  let replacedTitle: string | undefined

  const primaryOrig = overlapping.find((b) => startMsOf(b) <= startMs && startMs < endMsOf(b))
  if (primaryOrig !== undefined) {
    const origStart = startMsOf(primaryOrig)
    const origEnd = endMsOf(primaryOrig)
    replacedTitle = primaryOrig.plannedTitle ?? primaryOrig.expectedOutput

    if (startMs - origStart >= 5 * MIN_MS) {
      const truncated = annotateReplan(
        {
          ...primaryOrig,
          endIso: toIso(startMs),
        },
        event.trigger,
        '因临时改期提前结束'
      )
      keptBlocks.push(truncated)
      affectedBlockIds.push(truncated.blockId)
    }

    if (origEnd - endMs >= 15 * MIN_MS && primaryOrig.activityKind !== 'sleep') {
      const resumedId = makeUniqueBlockId(`${primaryOrig.blockId}-resumed`, [...sorted, ...keptBlocks])
      const resumed = annotateReplan(
        {
          ...primaryOrig,
          blockId: resumedId,
          startIso: toIso(endMs),
          endIso: primaryOrig.endIso,
        },
        event.trigger,
        '临时安排结束后接着回到原计划'
      )
      keptBlocks.push(resumed)
      affectedBlockIds.push(resumed.blockId)
    }
  }

  for (const other of overlapping) {
    if (other.blockId === primaryOrig?.blockId) continue
    const otherStart = startMsOf(other)
    const otherEnd = endMsOf(other)
    if (otherStart < startMs || otherStart >= endMs) continue

    if (otherEnd - endMs >= 15 * MIN_MS) {
      if (other.activityKind !== 'sleep' || canWake) {
        const trimmed = annotateReplan(
          {
            ...other,
            startIso: toIso(endMs),
          },
          event.trigger,
          '因临时安排往后顺延'
        )
        keptBlocks.push(trimmed)
        affectedBlockIds.push(trimmed.blockId)
      } else {
        keptBlocks.push(other)
      }
    } else if (other.activityKind !== 'sleep' || canWake) {
      if (replacedTitle === undefined) {
        replacedTitle = other.plannedTitle ?? other.expectedOutput
      }
    } else {
      keptBlocks.push(other)
    }
  }

  const activityTitle = immediateFallbackTitle(event)
  const activityKind = event.activityKind ?? (event.trigger === 'disruption' ? 'rest' : 'leisure')
  const { reason, description } = buildImmediateReason(event, activityTitle, replacedTitle)
  const newBlockId = makeUniqueBlockId(`replan-now-${targetDateIso}`, [...sorted, ...keptBlocks])
  const newBlock: ScheduleBlock = {
    blockId: newBlockId,
    dateIso: targetDateIso,
    startIso: toIso(startMs),
    endIso: toIso(endMs),
    activityKind,
    placeId: inferHomePlaceId(sorted, event.homePlaceId),
    effort: activityKind === 'rest' ? 0 : 1,
    socialLoad: 0,
    preconditions: [],
    expectedOutput: activityTitle,
    plannedTitle: activityTitle,
    description,
    failMode: 'none',
    conflictIds: [],
    replanTrigger: event.trigger,
    replanReason: reason,
    ...(replacedTitle ? { replacedTitle } : {}),
    ...(event.queueId === undefined ? {} : { queueId: event.queueId }),
    ...(event.platform === undefined ? {} : { platform: event.platform }),
  }
  affectedBlockIds.unshift(newBlock.blockId)

  return {
    blocks: sortBlocks([...keptBlocks, newBlock]),
    changed: true,
    replanTrigger: event.trigger,
    replanReason: reason,
    affectedBlockIds,
    supersededBlockIds,
  }
}

/**
 * 纯函数：根据突发事件动态调整剩余（未开始）日程块。
 *
 * 严格守卫：
 * 1. `startMs <= nowMs` 的历史块（已结束或已开始）保持原样不动（`immediate: true` 仅可截断/替换覆盖 `nowMs` 的当前块，绝不修改 `endMs <= startMs` 的过去块）；
 * 2. `activityKind === 'sleep'` 睡眠块绝不被修改、挪动或覆盖（仅 `owner-chat` 且 `allowWake === true` 可在主人主动唤醒时例外）；
 * 3. 返回块按 `startIso` 严格升序且无未声明重叠。
 */
export function replanRemainingDay(input: ReplanRemainingDayInput): ReplanResult {
  const sorted = sortBlocks(input.blocks)
  const random = input.random ?? Math.random
  const recentReplansToday = input.recentReplansToday ?? 0
  const maxWhimsPerDay = input.maxWhimsPerDay ?? DEFAULT_MAX_WHIMS_PER_DAY
  const targetDateIso = resolveTargetDateIso(sorted, input.nowMs)

  if (sorted.length === 0 || targetDateIso === undefined) {
    return {
      blocks: sorted,
      changed: false,
      replanTrigger: input.event.trigger,
      replanReason: '当前没有可调整的后续日程',
      affectedBlockIds: [],
      skippedReason: sorted.length === 0 ? '日程为空' : '当前日期无待调整块',
    }
  }

  const earliestMs = earliestCursorMs(sorted, input.nowMs)
  const dayEndMs = dayEndBoundaryMs(sorted, input.nowMs, targetDateIso, earliestMs)

  if (input.event.immediate === true) {
    if (input.event.trigger === 'whim' && recentReplansToday >= maxWhimsPerDay) {
      return {
        blocks: [...sorted],
        changed: false,
        replanTrigger: 'whim',
        replanReason: '今天已经临时换过几次主意了，剩下的按原计划稳稳往下走',
        affectedBlockIds: [],
        skippedReason: '已达到每日突发奇想冷却上限',
      }
    }
    return applyImmediateOverride(sorted, input.nowMs, targetDateIso, dayEndMs, input.event)
  }

  switch (input.event.trigger) {
    case 'owner-chat':
      return replanOwnerChat(sorted, input.nowMs, targetDateIso, earliestMs, dayEndMs, input.event)
    case 'shared-link':
      return replanSharedLink(sorted, input.nowMs, targetDateIso, earliestMs, dayEndMs, input.event)
    case 'disruption':
      return replanDisruption(sorted, input.nowMs, targetDateIso, earliestMs, dayEndMs, input.event, random)
    case 'whim':
      return replanWhim(
        sorted,
        input.nowMs,
        targetDateIso,
        earliestMs,
        dayEndMs,
        input.event,
        random,
        recentReplansToday,
        maxWhimsPerDay
      )
  }
}

function stripPlanPrefix(rawTitle: string): string {
  const cleaned = rawTitle
    .trim()
    .replace(/^(?:打算先|打算|准备先|准备|计划|想要|想先|临时想|得先)/u, '')
    .replace(/[。！？；]+$/u, '')
    .trim()
  return cleaned || '手头这件事'
}

function pickFresh(
  options: readonly string[],
  rand: () => number,
  recentHighlights: readonly string[] | undefined
): string {
  if (options.length === 0) return ''
  const highlights = recentHighlights ?? []
  const fresh = options.filter((opt) => {
    const key = opt.slice(0, 8)
    return !highlights.some((h) => h.includes(key))
  })
  const pool = fresh.length > 0 ? fresh : options
  const idx = Math.floor(rand() * pool.length)
  return pool[idx] ?? pool[0] ?? ''
}

function weatherCue(weather: string | undefined, rand: () => number, recent: readonly string[] | undefined): string {
  if (!weather || weather.trim() === '') return ''
  if (RAIN_HINT_RE.test(weather)) {
    return pickFresh(
      [
        '窗外正淅淅沥沥落着雨，屋里倒被衬得安静下来',
        '外头阴雨不停，空气湿润润的，听着雨声反而容易静心',
        '窗玻璃上沾着细细的雨丝，干脆守着屋里的一点暖光慢下来',
      ],
      rand,
      recent
    )
  }
  if (SUNNY_HINT_RE.test(weather)) {
    return pickFresh(
      [
        '阳光斜斜地落进屋里，整片桌面都显得亮堂堂的',
        '外头天气晴好，顺着风飘进来的空气让人觉得敞亮',
        '窗外日头正暖，光影晃在手边让人心情跟着轻快',
      ],
      rand,
      recent
    )
  }
  if (COLD_HINT_RE.test(weather)) {
    return pickFresh(
      [
        '外头风有些凉，先把手边热饮端近了才继续往下忙',
        '天冷下来之后屋里更显安稳，裹紧袖口倒也能静下心',
      ],
      rand,
      recent
    )
  }
  return ''
}

/**
 * 实时推演一段「这段时间实际发生了什么」的生活细节。
 *
 * 严格禁止输出任何体力/压力/睡眠债/热度数字或系统术语。
 */
export function realizeBlockOutcome(context: RealizeBlockContext): RealizedBlockOutcome {
  const rand = context.random ?? deterministicFallbackRng(`${context.block.blockId}:${context.energy}:${context.mood}`)
  const action = stripPlanPrefix(context.block.plannedTitle ?? context.block.expectedOutput)
  const place = context.placeName ? `在${cleanShort(context.placeName, 14)}` : ''
  const kind = context.block.activityKind
  const recent = context.recentHighlights
  const followUps: string[] = []

  const isLowEnergy = context.energy < 38 || context.sleepDebtMin >= 180
  const isHighEnergy = context.energy >= 68 && context.sleepDebtMin < 90
  const isStressed = context.stress >= 60 || context.mood <= -0.45
  const isCheerful = context.mood >= 0.45 && context.stress < 40
  const partial = context.progressRatio !== undefined && context.progressRatio < 0.85

  const envLine = weatherCue(context.weather, rand, recent)
  let core = ''

  if (kind === 'sleep') {
    if (context.sleepDebtMin >= 180 || isLowEnergy) {
      core = pickFresh(
        [
          `${place}一沾枕头没多久就沉沉睡了过去，连翻身都没顾上，醒来总算把积攒的困倦缓过来一大截`,
          `实在是困极了，${place}躺下后睡得特别深，一直到外头光线微亮才迷迷糊糊醒来`,
        ],
        rand,
        recent
      )
    } else if (isStressed) {
      core = pickFresh(
        [
          `${place}躺下后思绪还绕了一阵才慢慢安静下来，睡得不算特别沉，好在后半夜总算踏实了些`,
          `睡前心口还有点紧，翻来覆去了一小会儿才迷糊过去，醒后揉揉眉心缓了口气`,
        ],
        rand,
        recent
      )
    } else {
      core = pickFresh(
        [
          `${place}安安稳稳地睡了一觉，呼吸放得很匀，醒过来时整个人觉得松快不少`,
          `这一觉睡得很踏实，中间没怎么被惊醒，睁眼时心里轻轻松松的`,
        ],
        rand,
        recent
      )
    }
  } else if (kind === 'meal') {
    if (isLowEnergy) {
      core = pickFresh(
        [
          `${place}没力气折腾太复杂，热乎乎吃过${action}，胃里暖起来后人也清醒了一点`,
          `打着哈欠慢吞吞把${action}吃完，喝完最后一口热汤才觉得精神回笼了些`,
        ],
        rand,
        recent
      )
    } else if (isCheerful) {
      core = pickFresh(
        [
          `${place}心情不错地慢慢享用完${action}，连味道都觉得比平时更合胃口`,
          `胃口正好，${place}踏踏实实把${action}吃得干干净净，顺便放空着歇了一小阵`,
        ],
        rand,
        recent
      )
    } else {
      core = pickFresh(
        [
          `${place}按时吃过${action}，饭菜热乎顺口，正好把前后两段节奏隔开缓一缓`,
          `把手头的事搁在一旁，${place}专心吃完这顿${action}，收拾好桌面又轻松了些`,
        ],
        rand,
        recent
      )
    }
  } else if (kind === 'watch-shared-link') {
    const targetLink = cleanShort(context.pendingSharedLinkTitle ?? action, 28)
    if (isLowEnergy) {
      core = pickFresh(
        [
          `点开「${targetLink}」撑着眼皮看了一段，有意思的地方默默记在心里，实在犯困就先停在半途了`,
          `困意一阵阵涌上来，还是顺着「${targetLink}」仔细翻了一阵，剩下的打算精神好点再接着看`,
        ],
        rand,
        recent
      )
      followUps.push(`找个清醒的时候把「${targetLink}」剩下的部分看完`)
    } else if (isCheerful || isHighEnergy) {
      core = pickFresh(
        [
          `兴致勃勃点开「${targetLink}」从头认真看了一遍，看到妙处忍不住多回味了两眼，越看越觉得有意思`,
          `一口气把「${targetLink}」认真看完了，顺手把里头戳中自己的细节记进了念头里`,
        ],
        rand,
        recent
      )
    } else {
      core = pickFresh(
        [
          `安安静静把「${targetLink}」看了一阵，中间还顺着里面提到的东西稍微想了想`,
          `打开「${targetLink}」慢慢看过去，虽然节奏不快，但也跟着换了换脑子`,
        ],
        rand,
        recent
      )
    }
  } else if (kind === 'rest') {
    if (isLowEnergy) {
      core = pickFresh(
        [
          `${place}什么都不想地靠着闭目养神，困倦像潮水似的慢慢退下去一点，总算缓过一口气`,
          `整个人实在乏了，干脆${place}蜷着彻底放空歇了一阵，让紧绷的肩颈松了下来`,
        ],
        rand,
        recent
      )
    } else if (isStressed) {
      core = pickFresh(
        [
          `本来心里还拧着一股劲，${place}泡了杯热饮慢慢啜着，盯着远处发了会儿呆才把浮躁压下去`,
          `${place}刻意放下手边零碎念头做${action}，深呼吸几轮后，烦闷总算散开了一些`,
        ],
        rand,
        recent
      )
    } else {
      core = pickFresh(
        [
          `${place}舒舒服服做着${action}，步调放得很慢，只觉时间流得又轻又稳`,
          `趁这段空闲${place}顺手${action}，心头轻快得很，整个人都跟着舒展开了`,
        ],
        rand,
        recent
      )
    }
  } else {
    // work / class / study / practice / social / creative / goal-review
    if (partial || isLowEnergy) {
      core = pickFresh(
        [
          `${place}着手「${action}」时眼皮直往下坠，磨磨蹭蹭只往前推了一截，只好先把记号留好改天再续`,
          `实在有些打不起精神，${place}勉强跟着「${action}」理出了个开头，中途接了杯水歇口气便先收了手`,
          `困意搅得思路断断续续，「${action}」没能一口气顺下来，只挑了最紧要的一小块先落好`,
        ],
        rand,
        recent
      )
      followUps.push(`等精力回笼后再接着把「${action}」往后推`)
    } else if (isStressed) {
      core = pickFresh(
        [
          `${place}做「${action}」时心里一直绷得有点紧，中间在一个小细节上反复打转，好在耐着性子捋顺了些`,
          `总觉得时间赶着人走，做「${action}」时略有点毛躁，停下来喘匀一口气才稳稳接下去`,
        ],
        rand,
        recent
      )
    } else if (isHighEnergy && isCheerful) {
      core = pickFresh(
        [
          `精神头特别足，${place}做「${action}」一路顺风顺水，不仅按想好的做完了，还顺手理出了额外的小灵感`,
          `脑子清亮得像洗过一样，${place}投入「${action}」很快进了状态，收尾的时候心里特别畅快`,
        ],
        rand,
        recent
      )
    } else if (isHighEnergy) {
      core = pickFresh(
        [
          `趁着状态饱满，${place}一口气把「${action}」稳稳往前推进了一大步，关键节点都核对得清清楚楚`,
          `${place}下手格外利索，「${action}」的几处难点接连解开，做完之后连桌面都收拾得齐齐整整`,
        ],
        rand,
        recent
      )
    } else {
      core = pickFresh(
        [
          `${place}不急不缓地做着「${action}」，一步一步照着自己的节奏往下走，倒也挺有章法`,
          `稳下心神${place}做了会儿「${action}」，虽然没赶出什么惊天动地的进度，但也扎实落了地`,
        ],
        rand,
        recent
      )
    }
  }

  const parts: string[] = [core]
  if (envLine) parts.push(envLine)

  if (context.recentOwnerTopic && kind !== 'sleep') {
    const topic = cleanShort(context.recentOwnerTopic, 22)
    if (topic && !core.includes(topic)) {
      const topicLine = pickFresh(
        [
          `中间还忍不住顺着刚才聊到的「${topic}」走神想了两句，心里觉得挺有意思`,
          `一边弄着一边想起前面提过的「${topic}」，暗自多琢磨了一小会儿`,
        ],
        rand,
        recent
      )
      parts.push(topicLine)
    }
  }

  if (context.pendingSharedLinkTitle && kind !== 'watch-shared-link' && kind !== 'sleep') {
    const linkTitle = cleanShort(context.pendingSharedLinkTitle, 24)
    if (linkTitle && !core.includes(linkTitle)) {
      parts.push(`心里还记着「${linkTitle}」还没看，打算腾出手就点开瞧瞧`)
    }
  }

  const summary = parts
    .map((p) => p.replace(/[。]+$/u, '').trim())
    .filter(Boolean)
    .join('，')
    .concat('。')

  return {
    summary,
    ...(followUps.length > 0 ? { followUps } : {}),
  }
}
