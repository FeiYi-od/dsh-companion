/**
 * m153 · Lane 3 —— 生活日程时间轴的纯逻辑层。
 *
 * 组件（LifeCalendarPage）与单测（tests/host/calendar-rows-m153.test.ts）共用这里的一切：
 * 1. `polishCalendarTitle`：存量计划标题的展示兜底润色（不依赖后端重写）；
 * 2. 生活插曲（`world-fragment`）口语化归一 + 并入所属主日程详情，不再单独成卡；
 * 3. 浏览回执（`*-browse-result`）挂回对应浏览块；相邻 ≤20 分钟的上网块合并为「上网消遣一下」；
 * 4. 跨日孤儿活动直接过滤（不再改写成今天），并清掉「联调测试（自动清理）」残留脏数据。
 *
 * 这里只有纯函数，不引用任何视觉资源，也不含颜色字面量。
 */
import type { LifeBlock, LifeCalendarModel } from '../../api/companion.ts'

export type Tone = 'plan' | 'active' | 'done' | 'event' | 'stopped'

export interface ScheduleRow {
  readonly id: string
  readonly day?: string
  readonly start?: string
  readonly end?: string
  readonly title: string
  readonly description?: string
  readonly sources?: LifeBlock['sources']
  readonly place?: string
  readonly tone: Tone
  readonly status: string
  readonly isPlannedSkeleton?: boolean
  readonly replanReason?: string
  readonly replanTrigger?: LifeBlock['replanTrigger']
  readonly replacedTitle?: string
}

type Source = { readonly title: string; readonly url: string }

const MINUTE_MS = 60_000
/** 上网消遣：相邻/间隔 ≤ 20 分钟的多条浏览块合并为一条。 */
const BROWSE_MERGE_GAP_MS = 20 * MINUTE_MS
/** 生活插曲落到主日程的容差窗口：`[start - 5min, end + 15min]`。 */
const FRAGMENT_LOOKBACK_MS = 5 * MINUTE_MS
const FRAGMENT_LOOKAHEAD_MS = 15 * MINUTE_MS

const FRAGMENT_KIND = 'world-fragment'
const INCIDENT_KIND = 'world-incident'
/** 残留的测试脏活动标题标记。 */
const DIRTY_TITLE_MARK = '联调测试（自动清理）'
const BROWSE_TITLE = '上网消遣一下'
const MEAL_PATTERN = /早饭|午饭|晚饭|早餐|午餐|晚餐/u

interface BrowsePlatform {
  readonly key: string
  readonly kind: string
  readonly phrase: string
  readonly titlePattern: RegExp
}

/** 能识别为「上网消遣」的平台；`kind` 与标题两路兜底。 */
const BROWSE_PLATFORMS: readonly BrowsePlatform[] = [
  { key: 'bilibili', kind: 'bilibili-browse', phrase: '刷了会儿 B 站', titlePattern: /(?:刷|逛|看)一会儿\s*B\s*站/iu },
  { key: 'zhihu', kind: 'zhihu-browse', phrase: '刷了会儿知乎', titlePattern: /(?:刷|逛)一会儿知乎/u },
  { key: 'douyin', kind: 'douyin-browse', phrase: '刷了会儿抖音', titlePattern: /(?:刷|逛)一会儿抖音/u },
  { key: 'xiaoheihe', kind: 'xiaoheihe-browse', phrase: '刷了会儿小黑盒', titlePattern: /(?:刷|逛)一会儿小黑盒/u },
  { key: 'tieba', kind: 'tieba-browse', phrase: '逛了会儿贴吧', titlePattern: /(?:逛|刷)一会儿贴吧/u },
  { key: 'news', kind: 'news-browse', phrase: '翻了会儿新闻', titlePattern: /(?:看|读|刷)一会儿新闻/u },
]

const startOf = (block: LifeBlock) => block.startedAt ?? block.startIso
const endOf = (block: LifeBlock) => block.endedAt ?? block.endIso
export const dayOf = (block: LifeBlock) => block.dateKey ?? startOf(block)?.slice(0, 10)
export const pointOf = (iso?: string) => (iso === undefined ? Number.NaN : Date.parse(iso))

/* ------------------------------------------------------------------ *
 * 1. 存量计划标题展示兜底润色
 * ------------------------------------------------------------------ */

function mealTitleOf(value: string): string | undefined {
  if (/桌面零食角.*吃午饭/u.test(value)) return '午饭'
  const match = /^(?:去.+)?吃?(早饭|午饭|晚饭)(?!后|前|时)/u.exec(value)
  const meal = match?.[1]
  if (meal === undefined) return undefined
  if (meal.startsWith('早')) return '早饭'
  if (meal.startsWith('午')) return '午饭'
  return '晚饭'
}

/**
 * 把后端已持久化的旧标题润色成自然中文。
 * `isPlanned` 为真时额外收掉「计划态才该隐藏」的具体地点/对象。
 */
export function polishCalendarTitle(title: string, isPlanned = false): string {
  const raw = title.trim()
  if (raw.length === 0) return raw
  const stripped = raw.replace(/^(?:打算先|打算|准备先|准备)\s*/u, '').trim()
  const value = stripped.length > 0 ? stripped : raw
  if (/蓝鲸娘|贴身赛博搭档/u.test(value)) return '日常工作推进'
  if (/(?:·|・)\s*日常推进$/u.test(value)) return '日常工作推进'
  const meal = mealTitleOf(value)
  if (meal !== undefined) return meal
  if (/顺着(?:刚才)?聊到的「.+」.*查.*资料/u.test(value)) return '顺着话题查找资料'
  if (/顺着(?:刚才)?聊到的「.+」.*琢磨一下/u.test(value)) return '顺着话题琢磨一下'
  if (value.includes('记几笔随想')) return '记录随笔'
  if (value.includes('回看自己的一个长期目标')) return '整理近期计划'
  if (value.includes('玩梗与接梗')) return '整理手头灵感'
  if (isPlanned) {
    if (/在.+碰见.+/u.test(value)) return '和熟人见面'
    if (/去.+走走/u.test(value)) return '出门走走'
    if (/去.+坐一会儿/u.test(value)) return '出去坐一会儿'
  }
  return value
}

/* ------------------------------------------------------------------ *
 * 2. 生活插曲：口语化归一 + 并入主日程详情
 * ------------------------------------------------------------------ */

/** 把繁琐的旧口语词归一成短句（`把餐具收到水槽边冲了一下` → `洗碗`）。 */
export function normalizeFragmentText(text: string): string {
  const value = text.trim().replace(/[。．.\s]+$/u, '')
  if (/^(?:把)?餐具收到水槽边冲了一下$/u.test(value)) return '洗碗'
  if (/^(?:把碗|把餐具)?洗了?碗?$/u.test(value)) return '洗碗'
  if (/^饭后顺手擦了?擦?台面$/u.test(value)) return '饭后顺手收拾了桌子'
  if (/^(?:顺手)?擦了?擦?台面$/u.test(value)) return '饭后顺手收拾了桌子'
  return value
}

function fragmentClause(text: string): string {
  if (text === '洗碗' || text === '洗了碗') return '吃完顺手去洗了碗'
  if (/收拾了?桌子|擦了?擦?台面/u.test(text)) return '饭后顺手收拾了桌子'
  if (/^中途/u.test(text)) return text
  return '中途' + text
}

/** 把插曲自然接到主日程详情后面，例如「…，吃完顺手去洗了碗。」 */
export function mergeFragmentIntoDescription(description: string | undefined, text: string): string {
  const clause = fragmentClause(text)
  const base = (description ?? '').trim().replace(/[。．.\s]+$/u, '')
  if (base.length === 0) return clause + '。'
  if (base.includes(clause)) return base + '。'
  return base + '，' + clause + '。'
}

/* ------------------------------------------------------------------ *
 * 3. 上网消遣：浏览回执挂载 + 连续浏览块合并
 * ------------------------------------------------------------------ */

function isBrowseResultKind(kind?: string | undefined): boolean {
  return kind !== undefined && /-browse-result$/u.test(kind)
}

function browsePlatformOf(entry: RowEntry): BrowsePlatform | undefined {
  const kind = (entry.kind ?? '').replace(/-result$/u, '')
  if (kind.length > 0) {
    const byKind = BROWSE_PLATFORMS.find((platform) => platform.kind === kind)
    if (byKind !== undefined) return byKind
  }
  const byId = BROWSE_PLATFORMS.find((platform) => entry.blockId.includes(platform.kind))
  if (byId !== undefined) return byId
  return BROWSE_PLATFORMS.find((platform) => platform.titlePattern.test(entry.row.title))
}

function browseDetail(phrases: readonly string[], titles: readonly string[]): string {
  const list = phrases.filter((item, index) => item.length > 0 && item !== phrases[index - 1])
  const head = list[0]
  if (head === undefined) return ''
  const parts: string[] = []
  if (list.length === 1) {
    parts.push(head)
  } else {
    parts.push('先' + head)
    for (const middle of list.slice(1, -1)) parts.push('又' + middle)
    const tail = list[list.length - 1]
    if (tail !== undefined) parts.push((list.length === 2 ? '又' : '最后') + tail)
  }
  let text = parts.join('，')
  const picked = titles.filter((title) => title.trim().length > 0).slice(0, 2)
  if (picked.length > 0) text += '，对《' + picked.join('》《') + '》印象挺深'
  return text
}

function mergeSources(a?: readonly Source[], b?: readonly Source[]): readonly Source[] {
  const seen = new Map<string, Source>()
  for (const item of [...(a ?? []), ...(b ?? [])]) {
    if (item.url.length === 0 || seen.has(item.url)) continue
    seen.set(item.url, item)
  }
  return [...seen.values()]
}

/* ------------------------------------------------------------------ *
 * 4. 行构建
 * ------------------------------------------------------------------ */

interface RowEntry {
  readonly blockId: string
  readonly kind: string | undefined
  row: ScheduleRow
}

function statusOf(
  planned?: LifeBlock,
  activity?: LifeBlock,
  nowIso?: string,
): Pick<ScheduleRow, 'tone' | 'status' | 'isPlannedSkeleton'> {
  const phase = activity?.phase ?? planned?.phase
  const state = activity?.state ?? planned?.state ?? planned?.status
  if (activity?.kind === 'world-incident') return { tone: 'event', status: '突发事件' }
  if (activity?.kind === 'world-fragment') return { tone: 'event', status: '生活插曲' }
  if (activity?.kind === 'self-study') return { tone: 'done', status: '主动学习' }
  if (activity?.kind === 'bilibili-browse-result') return { tone: 'done', status: 'B 站浏览记录' }
  if (activity?.kind === 'zhihu-browse-result') return { tone: 'done', status: '知乎浏览记录' }
  if (activity?.kind === 'douyin-browse-result') return { tone: 'done', status: '抖音浏览记录' }
  if (activity?.kind === 'xiaoheihe-browse-result') return { tone: 'done', status: '小黑盒浏览记录' }
  if (activity?.kind === 'tieba-browse-result') return { tone: 'done', status: '贴吧浏览记录' }
  if (activity?.kind === 'novel-reading-result') return { tone: 'done', status: '追更小说记录' }
  if (activity?.kind === 'news-browse-result') return { tone: 'done', status: '新闻浏览记录' }
  if (activity?.kind === 'creative-result') return { tone: 'done', status: '自主创作' }
  if (phase === 'skipped' || state === 'skipped') return { tone: 'stopped', status: '已跳过' }
  if (state === 'failed') return { tone: 'stopped', status: '未完成' }
  if (state === 'cancelled' || state === 'canceled') return { tone: 'stopped', status: '已取消' }
  if (state === 'missed') return { tone: 'stopped', status: '未发生' }
  if (state === 'paused') return { tone: 'stopped', status: '已暂停' }
  if (phase === 'in-progress' || state === 'running' || state === 'in-progress') {
    return { tone: 'active', status: '正在进行' }
  }
  if (phase === 'completed' || activity !== undefined || state === 'done' || state === 'completed') {
    return { tone: 'done', status: '已发生' }
  }
  const nowMs = pointOf(nowIso)
  const startMs = pointOf(planned?.startIso)
  const endMs = pointOf(planned?.endIso)
  if (state === 'due') {
    if (Number.isFinite(nowMs) && Number.isFinite(startMs) && startMs > nowMs) {
      return { tone: 'plan', status: '计划中', isPlannedSkeleton: true }
    }
    if (Number.isFinite(nowMs) && Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= nowMs && nowMs <= endMs) {
      return { tone: 'active', status: '正在进行' }
    }
    return { tone: 'active', status: '当前计划' }
  }
  if (phase === 'planned' || phase === 'replanned' || state === 'upcoming') {
    return { tone: 'plan', status: '计划中', isPlannedSkeleton: true }
  }
  const isFuture = Number.isFinite(nowMs) && (
    (Number.isFinite(startMs) && startMs > nowMs) ||
    (Number.isFinite(endMs) && endMs > nowMs)
  )
  if (isFuture || !Number.isFinite(nowMs)) {
    return { tone: 'plan', status: '计划中', isPlannedSkeleton: true }
  }
  return { tone: 'plan', status: '已排定' }
}

function toRow(id: string, block: LifeBlock, planned?: LifeBlock, activity?: LifeBlock, nowIso?: string): ScheduleRow {
  const resolved = statusOf(planned, activity, nowIso)
  const plannedTitle = planned?.plannedTitle ?? activity?.plannedTitle
  const actualSummary = activity?.actualSummary ?? planned?.actualSummary
  const replanReason = activity?.replanReason ?? planned?.replanReason
  const replanTrigger = activity?.replanTrigger ?? planned?.replanTrigger
  const replacedTitle = activity?.replacedTitle ?? planned?.replacedTitle
  const title = resolved.isPlannedSkeleton ? (plannedTitle ?? block.title) : block.title
  const rawDescription = resolved.isPlannedSkeleton
    ? undefined
    : (actualSummary ?? activity?.note ?? activity?.description ?? planned?.description ?? planned?.note)
  return {
    id,
    day: planned?.dateKey ?? dayOf(block),
    start: (planned === undefined ? undefined : startOf(planned)) ?? startOf(block),
    end: (planned === undefined ? undefined : endOf(planned)) ?? endOf(block),
    title,
    place: block.place ?? planned?.place,
    description: rawDescription !== undefined && rawDescription !== title ? rawDescription : undefined,
    sources: resolved.isPlannedSkeleton ? undefined : activity?.sources,
    ...resolved,
    ...(replanReason === undefined ? {} : { replanReason }),
    ...(replanTrigger === undefined ? {} : { replanTrigger }),
    ...(replacedTitle === undefined ? {} : { replacedTitle }),
  }
}

function isDirtyRow(row: ScheduleRow): boolean {
  return row.title.includes(DIRTY_TITLE_MARK) || (row.description ?? '').includes(DIRTY_TITLE_MARK)
}

function withinWindow(at: number, row: ScheduleRow, beforeMs: number, afterMs: number): boolean {
  const start = pointOf(row.start)
  if (!Number.isFinite(start)) return false
  const end = pointOf(row.end)
  const stop = Number.isFinite(end) ? Math.max(end, start) : start
  return at >= start - beforeMs && at <= stop + afterMs
}

/** 浏览回执 → 对应浏览块：先认 blockId（去掉 `-result` 前缀），再认同日相近时间。 */
function findBrowseOwnerIndex(entries: readonly RowEntry[], index: number, dropped: ReadonlySet<number>): number | undefined {
  const entry = entries[index]
  if (entry === undefined) return undefined
  const base = entry.blockId.replace(/-result$/u, '')
  const byId = entries.findIndex((other, i) => i !== index && !dropped.has(i) && other.blockId === base)
  if (byId >= 0) return byId
  const at = pointOf(entry.row.start)
  if (!Number.isFinite(at)) return undefined
  const byTime = entries.findIndex((other, i) => {
    if (i === index || dropped.has(i) || other === entry) return false
    if (isBrowseResultKind(other.kind)) return false
    if (browsePlatformOf(other) === undefined) return false
    if (other.row.day !== entry.row.day) return false
    return withinWindow(at, other.row, FRAGMENT_LOOKBACK_MS, FRAGMENT_LOOKAHEAD_MS)
  })
  return byTime >= 0 ? byTime : undefined
}

function attachBrowseResults(entries: RowEntry[], dropped: Set<number>): void {
  for (const [index, entry] of entries.entries()) {
    if (dropped.has(index) || !isBrowseResultKind(entry.kind)) continue
    const ownerIndex = findBrowseOwnerIndex(entries, index, dropped)
    if (ownerIndex === undefined) continue
    const owner = entries[ownerIndex]
    if (owner === undefined) continue
    const sources = mergeSources(owner.row.sources, entry.row.sources)
    entries[ownerIndex] = {
      ...owner,
      row: { ...owner.row, sources: sources.length > 0 ? sources : undefined },
    }
    dropped.add(index)
  }
}

/** 生活插曲 → 主日程：`${day}-${parentBlockId}-fragment` 或同日时间落点。 */
function findFragmentParentIndex(entries: readonly RowEntry[], index: number, dropped: ReadonlySet<number>): number | undefined {
  const entry = entries[index]
  if (entry === undefined) return undefined
  if (/-fragment$/u.test(entry.blockId)) {
    const prefix = entry.blockId.replace(/-fragment$/u, '')
    const byId = entries.findIndex((other, i) =>
      i !== index && !dropped.has(i) && other.kind !== FRAGMENT_KIND &&
      (entry.row.day === undefined || other.row.day === undefined || other.row.day === entry.row.day) &&
      (prefix === other.blockId || prefix.endsWith('-' + other.blockId)))
    if (byId >= 0) return byId
  }
  const at = pointOf(entry.row.start)
  if (!Number.isFinite(at)) return undefined
  const candidates = entries
    .map((other, i) => ({ other, i }))
    .filter(({ other, i }) => {
      if (i === index || dropped.has(i)) return false
      if (other.kind === FRAGMENT_KIND || other.kind === INCIDENT_KIND) return false
      if (isBrowseResultKind(other.kind)) return false
      if (other.row.tone === 'event') return false
      if (other.row.day !== entry.row.day) return false
      return withinWindow(at, other.row, FRAGMENT_LOOKBACK_MS, FRAGMENT_LOOKAHEAD_MS)
    })
  if (candidates.length === 0) return undefined
  const meal = candidates.find(({ other }) => MEAL_PATTERN.test(other.row.title))
  return (meal ?? candidates[0])?.i
}

function mergeFragments(entries: RowEntry[], dropped: Set<number>): void {
  for (const [index, entry] of entries.entries()) {
    if (dropped.has(index) || entry.kind !== FRAGMENT_KIND) continue
    const parentIndex = findFragmentParentIndex(entries, index, dropped)
    dropped.add(index)
    if (parentIndex === undefined) continue
    const parent = entries[parentIndex]
    if (parent === undefined || parent.row.isPlannedSkeleton === true) continue
    const text = normalizeFragmentText(entry.row.title)
    if (text.length === 0) continue
    entries[parentIndex] = {
      ...parent,
      row: { ...parent.row, description: mergeFragmentIntoDescription(parent.row.description, text) },
    }
  }
}

function timeOfIndex(entries: readonly RowEntry[], index: number): number {
  const entry = entries[index]
  if (entry === undefined) return Number.MAX_SAFE_INTEGER
  const value = pointOf(entry.row.start)
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER
}

function endTimeOfIndex(entries: readonly RowEntry[], index: number, start: number): number {
  const entry = entries[index]
  const value = pointOf(entry?.row.end)
  return Number.isFinite(value) ? Math.max(value, start) : start
}

function collapseBrowseGroup(entries: RowEntry[], dropped: Set<number>, group: readonly number[]): void {
  const members = group.flatMap((index) => {
    const entry = entries[index]
    return entry === undefined ? [] : [{ index, entry }]
  })
  const first = members[0]
  if (first === undefined) return
  const last = members[members.length - 1] ?? first
  const occurred = members.filter(({ entry }) => entry.row.isPlannedSkeleton !== true)
  const anchor = occurred.find(({ entry }) => entry.row.tone === 'active')?.entry
    ?? occurred[occurred.length - 1]?.entry
    ?? first.entry
  const replanMember = members.find(({ entry }) => entry.row.replanReason !== undefined || entry.row.replacedTitle !== undefined)?.entry
  const planned = occurred.length === 0
  const sources = members.reduce<readonly Source[]>(
    (accumulated, { entry }) => mergeSources(accumulated, entry.row.sources),
    [],
  )
  const phrases = occurred.flatMap(({ entry }) => {
    const platform = browsePlatformOf(entry)
    return platform === undefined ? [] : [platform.phrase]
  })
  const row: ScheduleRow = {
    ...first.entry.row,
    id: first.entry.row.id,
    title: BROWSE_TITLE,
    start: first.entry.row.start ?? last.entry.row.start,
    end: last.entry.row.end ?? first.entry.row.end,
    description: planned ? undefined : browseDetail(phrases, sources.map(({ title }) => title)),
    sources: planned || sources.length === 0 ? undefined : sources,
    tone: anchor.row.tone,
    status: anchor.row.status,
    isPlannedSkeleton: anchor.row.isPlannedSkeleton,
    ...(replanMember?.row.replanReason === undefined ? {} : { replanReason: replanMember.row.replanReason }),
    ...(replanMember?.row.replanTrigger === undefined ? {} : { replanTrigger: replanMember.row.replanTrigger }),
    ...(replanMember?.row.replacedTitle === undefined ? {} : { replacedTitle: replanMember.row.replacedTitle }),
  }
  entries[first.index] = { ...first.entry, row }
  for (const { index } of members.slice(1)) dropped.add(index)
}

/** 同日相邻/间隔 ≤20 分钟的上网块合并成一条「上网消遣一下」。 */
function mergeBrowseSessions(entries: RowEntry[], dropped: Set<number>): void {
  const buckets = new Map<string, number[]>()
  for (const [index, entry] of entries.entries()) {
    if (dropped.has(index) || isBrowseResultKind(entry.kind)) continue
    if (browsePlatformOf(entry) === undefined) continue
    const key = entry.row.day ?? ''
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [index])
    else bucket.push(index)
  }
  for (const bucket of buckets.values()) {
    const ordered = [...bucket].sort((a, b) => timeOfIndex(entries, a) - timeOfIndex(entries, b) || a - b)
    const groups: number[][] = []
    let current: number[] = []
    let currentEnd = Number.NaN
    for (const index of ordered) {
      const start = timeOfIndex(entries, index)
      if (current.length === 0) {
        current = [index]
        currentEnd = endTimeOfIndex(entries, index, start)
        continue
      }
      if (Number.isFinite(start) && Number.isFinite(currentEnd) && start - currentEnd <= BROWSE_MERGE_GAP_MS) {
        current.push(index)
        currentEnd = Math.max(currentEnd, endTimeOfIndex(entries, index, start))
        continue
      }
      groups.push(current)
      current = [index]
      currentEnd = endTimeOfIndex(entries, index, start)
    }
    if (current.length > 0) groups.push(current)
    for (const group of groups) collapseBrowseGroup(entries, dropped, group)
  }
}

function presentRow(row: ScheduleRow): ScheduleRow {
  const title = polishCalendarTitle(row.title, row.isPlannedSkeleton === true)
  if (title === row.title) return row
  return { ...row, title, description: row.description === title ? undefined : row.description }
}

export function toRows(data: LifeCalendarModel): ScheduleRow[] {
  const nowIso = data.now?.engineNowIso
  const coveredDates = new Set<string>(data.dateKeys ?? [])
  const activityById = new Map(data.activities.map((item) => [item.blockId, item]))
  const scheduled = new Set(data.blocks.map(({ blockId }) => blockId))
  const entries: RowEntry[] = []

  for (const block of data.blocks) {
    const activity = activityById.get(block.blockId)
    const row = toRow('plan-' + block.blockId, activity ?? block, block, activity, nowIso)
    if (isDirtyRow(row)) continue
    entries.push({ blockId: block.blockId, kind: activity?.kind ?? block.kind, row })
  }

  for (const activity of data.activities) {
    if (scheduled.has(activity.blockId)) continue
    const row = toRow('record-' + activity.blockId, activity, undefined, activity, nowIso)
    if (isDirtyRow(row)) continue
    // 跨日孤儿活动直接过滤：绝不改写成今天再塞进时间轴。
    if (coveredDates.size > 0 && row.day !== undefined && !coveredDates.has(row.day)) continue
    entries.push({ blockId: activity.blockId, kind: activity.kind, row })
  }

  const dropped = new Set<number>()
  attachBrowseResults(entries, dropped)
  mergeFragments(entries, dropped)
  mergeBrowseSessions(entries, dropped)

  return entries
    .filter((_, index) => !dropped.has(index))
    .map((entry) => presentRow(entry.row))
    .sort((a, b) => (a.day ?? '').localeCompare(b.day ?? '') ||
      (a.start === undefined ? Number.MAX_VALUE : pointOf(a.start)) -
      (b.start === undefined ? Number.MAX_VALUE : pointOf(b.start)))
}
