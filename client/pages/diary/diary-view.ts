/**
 * 日记页纯逻辑（2026-12-06 重排版）。
 *
 * ## 为什么单独一个纯文件
 *
 * 抬头解析、天气徽章、字数、搜索过滤这些逻辑要在
 * `tests/visual/diary.logic.test.mjs` 里直接断言 —— 所以这里
 * **只放纯函数**：不 import React、不碰 DOM，node --test 直接吃。
 *
 * ## 抬头有两种（与 src/core/life/diary.ts 的 renderDiary 对偶）
 *
 * ```
 * 新   2026年12月6日  周日  22:18  小雨  第 37 天
 * 旧   2026年11月9日  周日  晴  第 37 天
 * ```
 *
 * 面板不能只认新的：目录里躺着大量旧格式 txt，用户还可能拿记事本
 * 手改抬头。所以解析的宽窄与 src 侧 `parseDiaryHead` 保持同一口径 ——
 * 认不出的 `HH:MM`（比如 `99:99`）当天气词，认不出的字段用
 * `fallbackMeta`（来自 diaryRead 的 head / diaryList 的 entries）补。
 */

/* ── 日期零件 ─────────────────────────────────────────────────────────────── */

export interface DiaryDateParts {
  readonly year: string
  readonly month: string
  readonly day: string
}

/** 把 `2026-12-06` 拆成可读片段（月/日去掉补零：`12月6日` 用）。 */
export function diaryDateParts(date: string): DiaryDateParts {
  const [year = '', month = '', day = ''] = date.split('-')
  return { year, month: String(Number(month)), day: String(Number(day)) }
}

const CN_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/** 由 `YYYY-MM-DD` 推星期（UTC，与 src 侧 `weekdayOf` 同一口径）。 */
export function diaryWeekdayOf(date: string): string {
  const ts = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(ts)) return ''
  return CN_WEEKDAYS[new Date(ts).getUTCDay()] ?? ''
}

/* ── 抬头解析 ─────────────────────────────────────────────────────────────── */

export interface DiaryHeadFallback {
  readonly dayNumber?: number
  readonly weather?: string
  readonly writtenAt?: string
}

export interface DiaryDisplayHead {
  /** `周日`；抬头里没有就从日期推，都没有就空串。 */
  readonly weekday: string
  /** 天气原文；抬头与 fallback 都没有就空串。 */
  readonly weather: string
  /** 第几天。 */
  readonly dayNumber: number | undefined
  /** 落笔时间 `HH:MM`。 */
  readonly writtenAt: string | undefined
}

const HEAD_DATE = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/u
const HEAD_WEEKDAY = /(周[一二三四五六日天]|星期[一二三四五六日天])/u
const HEAD_DAY = /第\s*(\d+)\s*天\s*$/u
const HEAD_CLOCK = /(\d{1,2}):(\d{2})/u

/** 合法 `HH:MM`（24 小时制、补零两位）；不合法返回 undefined。 */
function normalizeClock(hour: string, minute: string): string | undefined {
  const h = Number(hour)
  const m = Number(minute)
  if (!Number.isInteger(h) || !Number.isInteger(m)) return undefined
  if (h < 0 || h > 23 || m < 0 || m > 59) return undefined
  return `${hour.padStart(2, '0')}:${minute}`
}

/**
 * fallback 的 `writtenAt` 归一化：直接给 `HH:MM`，或给 ISO 时间戳
 * （`2026-12-06T22:18:00+08:00`）都能落成 `22:18`。
 */
function normalizeFallbackWrittenAt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const direct = /^(\d{1,2}):(\d{2})/u.exec(value.trim())
  if (direct !== null) return normalizeClock(direct[1] ?? '', direct[2] ?? '')
  const iso = /T(\d{2}):(\d{2})/u.exec(value)
  if (iso !== null) return normalizeClock(iso[1] ?? '', iso[2] ?? '')
  return undefined
}

function weekdayFromHeadDate(year: string, month: string, day: string): string {
  const pad = (value: string): string => value.padStart(2, '0')
  return diaryWeekdayOf(`${year}-${pad(month)}-${pad(day)}`)
}

/**
 * 从 txt 第一行抽出「给人看」的抬头。
 *
 * 两段式：先按结构剥掉日期 / `第 N 天` / 星期 / `HH:MM`，
 * 剩下的非空段就是天气 —— 这样新旧格式、甚至字段顺序手改过的抬头都能读。
 * `fallbackMeta` 只在抬头缺字段时兜底（索引里的 weather / dayNumber / writtenAt）。
 */
export function parseDiaryDisplayHead(text: string, fallbackMeta?: DiaryHeadFallback): DiaryDisplayHead {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? ''
  let rest = firstLine

  const dateMatch = HEAD_DATE.exec(rest)
  let headYear = ''
  let headMonth = ''
  let headDay = ''
  if (dateMatch !== null) {
    headYear = dateMatch[1] ?? ''
    headMonth = dateMatch[2] ?? ''
    headDay = dateMatch[3] ?? ''
    rest = rest.slice(dateMatch.index + dateMatch[0].length)
  }

  let dayNumber: number | undefined
  const dayMatch = HEAD_DAY.exec(rest)
  if (dayMatch !== null) {
    const parsed = Number(dayMatch[1])
    if (Number.isFinite(parsed)) dayNumber = parsed
    rest = rest.slice(0, dayMatch.index)
  }

  let weekday = ''
  const weekdayMatch = HEAD_WEEKDAY.exec(rest)
  if (weekdayMatch !== null) {
    weekday = weekdayMatch[1] ?? ''
    rest = rest.replace(weekday, ' ')
  }

  let writtenAt: string | undefined
  const clockMatch = HEAD_CLOCK.exec(rest)
  if (clockMatch !== null) {
    const time = normalizeClock(clockMatch[1] ?? '', clockMatch[2] ?? '')
    /* `99:99` 不是时间 —— 留在原地，让它在天气那一段里被原样透出 */
    if (time !== undefined) {
      writtenAt = time
      rest = rest.replace(clockMatch[0] ?? '', ' ')
    }
  }

  /*
   * 只有"长得像抬头"（有日期段或有「第 N 天」）才把剩下的段当天气；
   * 裸 txt（第一行就是正文）不能把整行吞成天气 —— 那种情况走 fallback。
   */
  const looksLikeHead = dateMatch !== null || dayMatch !== null
  const weather = looksLikeHead ? rest.replace(/\s+/gu, ' ').trim() : ''
  const fallback = fallbackMeta ?? {}

  const fallbackDay =
    typeof fallback.dayNumber === 'number' && Number.isFinite(fallback.dayNumber)
      ? fallback.dayNumber
      : undefined
  const fallbackWeather = typeof fallback.weather === 'string' ? fallback.weather : ''

  return {
    weekday:
      weekday.length > 0
        ? weekday
        : headYear.length > 0
          ? weekdayFromHeadDate(headYear, headMonth, headDay)
          : '',
    weather: weather.length > 0 ? weather : fallbackWeather,
    dayNumber: dayNumber ?? fallbackDay,
    writtenAt: writtenAt ?? normalizeFallbackWrittenAt(fallback.writtenAt),
  }
}

/* ── 正文切块 ─────────────────────────────────────────────────────────────── */

const HEAD_DATE_LINE = /\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/u

/**
 * 剥掉抬头、切成段落数组。
 *
 * 规则：
 *  - 第一个非空行长得像抬头（`YYYY年M月D日…`）→ 剥掉；不像 → 当正文保留
 *    （用户手写的裸 txt 不该凭空丢一行）；
 *  - 段与段之间按空行分组；空行**原样保留**成空串条目（一行一条），
 *    渲染时就是一行空的横线 —— 段距由纸的 28px 节拍自己撑出来；
 *  - 段内换行保留（渲染走 pre-wrap），段边与行尾的空白清掉；
 *  - 头尾的空行不保留（那是 txt 的排版习惯，不是内容）。
 */
export function diaryBodyOf(text: string): readonly string[] {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  const headIndex = lines.findIndex((line) => line.trim().length > 0)
  const start =
    headIndex >= 0 && HEAD_DATE_LINE.test(lines[headIndex] ?? '') ? headIndex + 1 : 0
  const body = lines.slice(start)

  let lo = 0
  let hi = body.length
  while (lo < hi && (body[lo] ?? '').trim().length === 0) lo += 1
  while (hi > lo && (body[hi - 1] ?? '').trim().length === 0) hi -= 1

  const blocks: string[] = []
  let paragraph: string[] = []
  const flush = (): void => {
    if (paragraph.length > 0) {
      blocks.push(paragraph.map((line) => line.trimEnd()).join('\n').trim())
      paragraph = []
    }
  }
  for (const line of body.slice(lo, hi)) {
    if (line.trim().length === 0) {
      flush()
      blocks.push('')
      continue
    }
    paragraph.push(line)
  }
  flush()
  return blocks
}

/* ── 天气徽章 ─────────────────────────────────────────────────────────────── */

export type DiaryWeatherIcon = 'sun' | 'cloud-sun' | 'cloud' | 'rain' | 'storm' | 'snow' | 'fog' | 'wind'
export type DiaryWeatherTone = 'warm' | 'cool' | 'rain' | 'muted'

export interface DiaryWeatherBadge {
  readonly icon: DiaryWeatherIcon
  readonly tone: DiaryWeatherTone
  readonly label: string
}

/*
 * 天气 → 图标 / 色调。label 一律原样透出。
 *
 * 图标八形对应 diary-icons.tsx 的八个 SVG；色调四种对应 components.css 里
 * `data-weather-tone` 的四组令牌（warm 琥珀 / cool 青绿 / rain 蓝 / muted 灰）。
 */
const WEATHER_BADGES: Readonly<Record<string, readonly [DiaryWeatherIcon, DiaryWeatherTone]>> = {
  晴: ['sun', 'warm'],
  秋高气爽: ['cloud-sun', 'cool'],
  多云: ['cloud-sun', 'cool'],
  阴: ['cloud', 'muted'],
  小雨: ['rain', 'rain'],
  阵雨: ['rain', 'rain'],
  雷阵雨: ['storm', 'rain'],
  暴雨: ['storm', 'rain'],
  雪: ['snow', 'cool'],
  雾: ['fog', 'muted'],
  风: ['wind', 'cool'],
  沙尘: ['wind', 'warm'],
  闷热: ['sun', 'warm'],
  湿冷: ['cloud', 'cool'],
  干冷: ['cloud-sun', 'cool'],
  干热: ['sun', 'warm'],
}

/**
 * 天气词 → `{ icon, tone, label }`。
 *
 * 认不出的天气（模型换词表 / 用户手改）给一套中性的云，
 * **label 原样透出** —— 新词不该被吞掉，只是不上色。
 */
export function weatherBadgeMeta(weather: string): DiaryWeatherBadge {
  const label = weather.trim()
  const meta = WEATHER_BADGES[label]
  if (meta === undefined) return { icon: 'cloud', tone: 'muted', label }
  return { icon: meta[0], tone: meta[1], label }
}

/* ── 字数与阅读时间 ───────────────────────────────────────────────────────── */

/**
 * 正文字数（「约 N 字」用）。
 *
 * 口径：空白不计；CJK 与标点逐字计；连续的拉丁字母/数字串算 1 个"字"
 * （`hello` 是一个词，不是五个字符）—— 与中文写作软件的"字数"习惯一致。
 */
export function diaryWordCount(body: string): number {
  let count = 0
  let inLatinRun = false
  for (const char of body) {
    if (/\s/u.test(char)) {
      inLatinRun = false
      continue
    }
    if (/[A-Za-z0-9]/u.test(char)) {
      if (!inLatinRun) count += 1
      inLatinRun = true
      continue
    }
    inLatinRun = false
    count += 1
  }
  return count
}

/** 中文默读约 300 字/分钟；有字就至少 1 分钟（不显示"0 分钟"）。 */
export function diaryReadMinutes(charCount: number): number {
  if (!Number.isFinite(charCount) || charCount <= 0) return 0
  return Math.max(1, Math.ceil(charCount / 300))
}

/* ── 搜索过滤 ─────────────────────────────────────────────────────────────── */

export interface DiaryEntryMeta {
  readonly dayNumber?: number
  readonly weather?: string
  readonly writtenAt?: string
}

export type DiaryEntries = Readonly<Record<string, DiaryEntryMeta>>

/**
 * 按搜索词过滤日期清单（顺序不动）。
 *
 * 一个词同时按四种口径命中（任一即留）：
 * ```
 * 日期串   2026-12 / 2026-12-06 / 12-06
 * 中文月日 12月 / 6日 / 2026年12月6日
 * 天气词   雨 → 小雨/雷阵雨/暴雨
 * 第几天   37 / 第37天 / 第 37 天
 * ```
 * 大小写不敏感；空白词原样返回整个清单。
 */
export function filterDiaryDates(
  dates: readonly string[],
  entries: DiaryEntries | undefined,
  query: string,
): readonly string[] {
  const q = query.trim().toLowerCase()
  if (q.length === 0) return dates
  const dayQuery = /^第?\s*(\d+)\s*天?$/u.exec(q)
  return dates.filter((date) => {
    const parts = diaryDateParts(date)
    const haystacks = [
      date.toLowerCase(),
      `${parts.year}年${parts.month}月${parts.day}日`,
      `${parts.month}月${parts.day}日`,
      `${parts.month}月`,
      `${parts.day}日`,
    ]
    if (haystacks.some((hay) => hay.includes(q))) return true
    const meta = entries?.[date]
    if (meta?.weather !== undefined && meta.weather.toLowerCase().includes(q)) return true
    if (dayQuery !== null && meta?.dayNumber === Number(dayQuery[1])) return true
    return false
  })
}

/* ── 日历视图（2026-12-07） ───────────────────────────────────────────────── */

/**
 * 日历格里的一格。
 *
 * `inMonth === false` 的是「补位格」：上一月的月末 / 下一月的月初，
 * 只为了让每周都从周一开始对齐 —— 面板里把它们画淡、不可点。
 */
export interface DiaryCalendarCell {
  /** `YYYY-MM-DD`。 */
  readonly date: string
  /** 日号（1–31），直接显示用。 */
  readonly day: number
  /** 是否属于当前查看的月份。 */
  readonly inMonth: boolean
  /** 这天有没有日记（决定可不可点）。 */
  readonly hasDiary: boolean
  /** 索引里的天气词（没写日记就没有）。 */
  readonly weather?: string
  /** 索引里的落笔时间。 */
  readonly writtenAt?: string
  /** 第几天。 */
  readonly dayNumber?: number
}

/** `YYYY-MM` / `YYYY-MM-DD` 两种写法都能出 `YYYY-MM-DD`（月日补零）。 */
function isoDateOf(year: number, month: number, day: number): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`
}

/**
 * 把年月挪 `deltaMonths` 个月（负数往前），自动跨年。
 *
 * `Date` 在这里只是算术：用 `setMonth` 会有「1 月 31 日 + 1 个月」这类
 * 溢出日陷阱，所以这里只在**月初**上做加减，绝不会被日号影响。
 */
export function shiftYearMonth(
  year: number,
  month: number,
  deltaMonths: number,
): { readonly year: number; readonly month: number } {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(deltaMonths)) {
    return { year: 2026, month: 1 }
  }
  const base = Math.trunc(year) * 12 + (Math.trunc(month) - 1) + Math.trunc(deltaMonths)
  const nextYear = Math.floor(base / 12)
  const nextMonth = base - nextYear * 12 + 1
  return { year: nextYear, month: nextMonth }
}

/**
 * 生成某月的月历格（周一起始，7 列）。
 *
 * 行数按需取 5 行（35 格）或 6 行（42 格）：一个月的头尾余量
 * 加起来最多 6 天，加上本月的 28–31 天，35 格在 2 月起始就凑不满 ——
 * 所以只补到整行，不补到固定 6 行（多出一整行空排会让面板忽高忽低）。
 */
export function buildDiaryCalendarMonth(
  year: number,
  month: number,
  datesWithDiary: readonly string[],
  entries?: DiaryEntries,
): readonly DiaryCalendarCell[] {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return []

  const diarySet = new Set<string>()
  for (const raw of datesWithDiary) {
    const trimmed = raw.trim()
    if (trimmed.length >= 10) diarySet.add(trimmed.slice(0, 10))
  }

  const monthStartTs = Date.UTC(year, month - 1, 1)
  const firstWeekday = new Date(monthStartTs).getUTCDay()
  /** 周一 = 0，周日 = 6。 */
  const leading = (firstWeekday + 6) % 7
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const total = Math.ceil((leading + daysInMonth) / 7) * 7

  const cells: DiaryCalendarCell[] = []
  for (let index = 0; index < total; index += 1) {
    const offset = index - leading + 1
    // 用 UTC 毫秒推日期：跨月、跨年、闰年都由 Date 自己算，不用手写日历
    const ts = monthStartTs + (offset - 1) * 86_400_000
    const probe = new Date(ts)
    const cellYear = probe.getUTCFullYear()
    const cellMonth = probe.getUTCMonth() + 1
    const cellDay = probe.getUTCDate()
    const date = isoDateOf(cellYear, cellMonth, cellDay)
    const inMonth = offset >= 1 && offset <= daysInMonth
    const hasDiary = diarySet.has(date)
    const meta = hasDiary ? entries?.[date] : undefined
    cells.push({
      date,
      day: cellDay,
      inMonth,
      hasDiary,
      ...(meta?.weather === undefined ? {} : { weather: meta.weather }),
      ...(meta?.writtenAt === undefined ? {} : { writtenAt: meta.writtenAt }),
      ...(meta?.dayNumber === undefined ? {} : { dayNumber: meta.dayNumber }),
    })
  }
  return cells
}
