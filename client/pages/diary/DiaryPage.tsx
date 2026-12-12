/**
 * 日记页（2026-12-06 重排版）。
 *
 * ## 视觉：从一摞纸里抽出一页来读
 *
 * 用户的要求：「样式应该是像日记纸一样，从一堆书页里面抽出阅读」。
 * 所以不是一个列表 + 一个详情面板，而是：
 * ```
 * 左边  一叠微微歪着的纸片（每张露出一条边，像抽屉里随手塞的日记）
 * 右边  当前抽出来的那一页，铺平了看（抬头 → 横线纸 → 页脚）
 * ```
 * 点左边任意一张，它"抽出来"铺到右边。
 *
 * ## 这一版升级了什么
 *
 * ```
 * 纸片   日期+星期 · 迷你天气图标 · 落笔时间 · 「第N天」小签
 *        悬停/选中是弹簧式抽拉（--dshc-e-spring，减少动态时归零）
 * 抬头   完整日期 + 星期胶囊 + 右上角「第 N 天」纪念章（斜盖的印）
 * 副抬头 天气徽章（四色调对应 --dshc-badge-* 与 --dshc-st-*）· 落笔时间 · 字数
 * 正文   14px / 28px 行高踩着 28px 横线，段落按空行切开，pre-wrap 保空白
 * 页脚   上一篇 / 下一篇（到头禁用）· 复制正文（已复制反馈）· 文件名提示
 * 键盘   ↑/→ 往新翻、↓/← 往旧翻（输入框里打字时不抢方向键）
 * 窄屏   <=900px 纸片变横向滚动条 + scroll-snap，单手也能换日记
 * ```
 *
 * ## 数据来源
 *
 * 面板只读 txt（`diary/read`），不读索引里的正文 —— **txt 是唯一事实来源**。
 * 用户可能刚拿记事本改过，面板该显示他改后的版本；`head` 与索引只当兜底。
 * 抬头新旧两种格式都认（见 diary-view.ts 的 parseDiaryDisplayHead）。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'

import { PageShell } from '../PageShell.tsx'
import { Button, Notice, SearchField, Segmented } from '../../design-system/components/index.ts'
import { call } from '../../api/transport.ts'
import {
  buildDiaryCalendarMonth,
  diaryBodyOf,
  diaryDateParts,
  diaryReadMinutes,
  diaryWeekdayOf,
  diaryWordCount,
  filterDiaryDates,
  parseDiaryDisplayHead,
  shiftYearMonth,
  weatherBadgeMeta,
  type DiaryEntries,
} from './diary-view.ts'
import { DiaryClockIcon, DiaryWeatherIcon } from './diary-icons.tsx'

const transport = { kind: 'http' as const }

interface DiaryListModel {
  readonly root: string
  readonly startedAt: string
  readonly dates: readonly string[]
  readonly entries: DiaryEntries
}

interface DiaryReadModel {
  readonly date: string
  readonly text: string
  readonly head?: { readonly weather?: string; readonly dayNumber?: number; readonly writtenAt?: string }
}

interface DiaryEntryState {
  readonly date: string
  readonly text?: string
  readonly head?: DiaryReadModel['head']
  readonly error?: string
}

/** 今天（本地时区）的 `YYYY-MM-DD`，「今日已写」判定用。 */
function localDateIso(at: Date): string {
  const year = String(at.getFullYear())
  const month = String(at.getMonth() + 1).padStart(2, '0')
  const day = String(at.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * 两种显示格式。
 *
 * - `list`（默认）：从左边的纸片堆里抽一页到右边 —— 原有样式，一个字没动；
 * - `calendar`：月历，点某一天就在右边读那一天的日记。
 */
type DiaryDisplayMode = 'list' | 'calendar'

interface YearMonth {
  readonly year: number
  readonly month: number
}

/** `2026-12-06` → `{ year: 2026, month: 12 }`；认不出就给 `fallback`。 */
function parseYearMonth(date: string | undefined, fallback: YearMonth): YearMonth {
  if (date === undefined) return fallback
  const year = Number(date.slice(0, 4))
  const month = Number(date.slice(5, 7))
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return fallback
  return { year, month }
}

/** 月历表头，周一起始（与服务端 diary 日期口径无关，纯排版）。 */
const CALENDAR_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const

/**
 * 复制正文：优先 Clipboard API，file:// 下不可用时退回 execCommand。
 * 成败由调用方反馈，这里只管把字放进去。
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 落到下面的兜底 */
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function DiaryPage(): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const activeSlipRef = useRef<HTMLButtonElement | null>(null)
  const copyTimerRef = useRef<number | undefined>(undefined)

  const [model, setModel] = useState<DiaryListModel | undefined>(undefined)
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [entry, setEntry] = useState<DiaryEntryState | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [writing, setWriting] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)
  const [view, setView] = useState<'all' | 'month'>('all')
  const [query, setQuery] = useState('')
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')

  /*
   * 显示格式：默认仍是「纸片堆」——用户明确说过不要动原有样式，
   * 日历只是另一条看路，切换不改变任何既有 DOM 结构。
   */
  const [displayMode, setDisplayMode] = useState<DiaryDisplayMode>('list')
  /*
   * 月历翻到哪个月。undefined 时跟随选中日期（首次进来落在最新一篇那月）；
   * 用户手动翻月后以手动为准，直到他点了某一天（那天所在月自动跟过去）。
   */
  const [calendarMonth, setCalendarMonth] = useState<YearMonth | undefined>(undefined)

  const today = useMemo(() => localDateIso(new Date()), [])

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const result = await call<DiaryListModel>(transport, 'diaryList')
      setModel(result)
      setSelected((date) => (date !== undefined && result.dates.includes(date) ? date : result.dates[0]))
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '读取失败' })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  /* 选中变化时读那一篇；先落进「正在读取」态，别让上一篇正文挂在新抬头下面 */
  useEffect(() => {
    if (selected === undefined) return
    let alive = true
    setEntry({ date: selected })
    call<DiaryReadModel | undefined>(transport, 'diaryRead', undefined, { date: selected })
      .then((result) => {
        if (!alive) return
        setEntry(
          typeof result?.text === 'string'
            ? { date: selected, text: result.text, head: result?.head }
            : { date: selected, error: '找不到这一天的日记文件。' },
        )
      })
      .catch((error: unknown) => {
        if (alive) setEntry({ date: selected, error: error instanceof Error ? error.message : '读取日记失败。' })
      })
    return () => {
      alive = false
    }
  }, [selected])

  const writeToday = useCallback(async (): Promise<void> => {
    setWriting(true)
    setMessage({ kind: 'info', text: '正在写今天的日记……可能要等二三十秒。' })
    try {
      const result = await call<{ ok: boolean; date?: string; reason?: string }>(transport, 'diaryGenerate', {})
      if (result.ok) {
        setMessage({ kind: 'ok', text: `写好了：${result.date ?? ''}` })
        await reload()
        if (result.date !== undefined) setSelected(result.date)
      } else {
        setMessage({ kind: 'error', text: result.reason ?? '写不出来' })
      }
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '写不出来' })
    } finally {
      setWriting(false)
    }
  }, [reload])

  /* 搜索过滤：日期串 / 中文月日 / 天气 / 第N天（口径见 filterDiaryDates） */
  const filteredDates = useMemo(
    () => filterDiaryDates(model?.dates ?? [], model?.entries, query),
    [model, query],
  )

  /* 搜索把当前选中滤掉时，挪到第一个命中的日期上 —— 左右两栏永远同步 */
  useEffect(() => {
    if (selected === undefined || filteredDates.length === 0) return
    if (filteredDates.includes(selected)) return
    const first = filteredDates[0]
    if (first !== undefined) setSelected(first)
  }, [filteredDates, selected])

  /* 选中变化后让活动纸片滚进视野（窄屏横滚条 / 长列表都要跟上） */
  useEffect(() => {
    activeSlipRef.current?.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'center' })
  }, [selected])

  /*
   * 键盘翻页：↑/→ 往新翻、↓/← 往旧翻。
   *
   * 输入框（搜索）里的方向键留给光标；分段控件/菜单自带方向键导航的
   * 也让给它们。焦点在面板外（宿主别处）时不抢 —— 焦点挂在 body 上
   * （刚打开面板、还没点过任何东西）算面板内。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      const key = event.key
      if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'ArrowLeft' && key !== 'ArrowRight') return
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return
      if (!(target instanceof Element)) return
      if (target.closest('[role="tablist"], [role="radiogroup"], [role="menu"], [role="listbox"], [contenteditable="true"]') !== null) return
      const root = rootRef.current
      if (root === null) return
      if (target !== document.body && target !== document.documentElement && !root.contains(target)) return
      if (filteredDates.length === 0) return
      const index = selected === undefined ? -1 : filteredDates.indexOf(selected)
      if (index < 0) return
      const delta = key === 'ArrowUp' || key === 'ArrowRight' ? -1 : 1
      const next = filteredDates[index + delta]
      if (next === undefined) return
      event.preventDefault()
      setSelected(next)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [filteredDates, selected])

  /** 按年月分组（`all` 视图下全平铺，`month` 视图下按月分堆）。 */
  const groups = useMemo(() => {
    if (view === 'all') return [{ key: 'all', label: '', dates: filteredDates }]
    const byMonth = new Map<string, string[]>()
    for (const date of filteredDates) {
      const month = date.slice(0, 7)
      const list = byMonth.get(month) ?? []
      list.push(date)
      byMonth.set(month, list)
    }
    return [...byMonth.entries()].map(([key, dates]) => ({
      key,
      label: `${key.slice(0, 4)}年${String(Number(key.slice(5, 7)))}月`,
      dates,
    }))
  }, [filteredDates, view])

  /* ── 右栏的显示数据 ──────────────────────────────────────────────────── */

  const selectedMeta = selected === undefined || model === undefined ? undefined : model.entries[selected]
  const selectedEntry = entry?.date === selected ? entry : undefined
  const selectedParts = selected === undefined ? undefined : diaryDateParts(selected)

  /*
   * 抬头以 txt 为准（用户手改立刻生效），diaryRead 的 head 与索引 entries
   * 只当兜底 —— 两级兜底都在 parseDiaryDisplayHead 内部做。
   */
  const displayHead =
    selectedEntry?.text === undefined
      ? undefined
      : parseDiaryDisplayHead(selectedEntry.text, {
          dayNumber: selectedEntry.head?.dayNumber ?? selectedMeta?.dayNumber,
          weather: selectedEntry.head?.weather ?? selectedMeta?.weather,
          writtenAt: selectedEntry.head?.writtenAt ?? selectedMeta?.writtenAt,
        })

  const weekday =
    displayHead !== undefined && displayHead.weekday.length > 0
      ? displayHead.weekday
      : selected !== undefined
        ? diaryWeekdayOf(selected)
        : ''
  const weather = displayHead?.weather ?? selectedMeta?.weather ?? ''
  const dayNumber = displayHead?.dayNumber ?? selectedMeta?.dayNumber
  const writtenAt = displayHead?.writtenAt ?? selectedMeta?.writtenAt
  const badge = weatherBadgeMeta(weather)

  const bodyBlocks = selectedEntry?.text === undefined ? undefined : diaryBodyOf(selectedEntry.text)
  const charCount = bodyBlocks === undefined ? 0 : diaryWordCount(bodyBlocks.join('\n'))
  const readMinutes = diaryReadMinutes(charCount)

  /* 上一篇 = 更早的一篇（日期列表新→旧，所以 +1），下一篇 = 更新的一篇 */
  const selectedIndex = selected === undefined ? -1 : filteredDates.indexOf(selected)
  const prevDate = selectedIndex >= 0 ? filteredDates[selectedIndex + 1] : undefined
  const nextDate = selectedIndex >= 0 ? filteredDates[selectedIndex - 1] : undefined

  const todayWritten = model !== undefined && model.dates.includes(today)
  const fullPath =
    model !== undefined && selected !== undefined && model.root.length > 0
      ? `${model.root}/${selected}.txt`
      : undefined

  /* ── 日历视图：当前展示的年月与格子 ─────────────────────────────────── */

  /** 今天所在月 —— 没有日记可跟时日历停在这里。 */
  const todayMonth = useMemo(() => parseYearMonth(today, { year: 2026, month: 1 }), [today])

  /**
   * 实际展示的月份：手动翻过就以手动为准；没翻过就跟着选中日期走
   * （`selected` 由 `reload` 置成最新一篇，所以首次进入正好落在有日记的月份）。
   */
  const shownMonth = useMemo(() => {
    if (calendarMonth !== undefined) return calendarMonth
    if (selected !== undefined) return parseYearMonth(selected, todayMonth)
    return todayMonth
  }, [calendarMonth, selected, todayMonth])

  const calendarCells = useMemo(
    () => buildDiaryCalendarMonth(shownMonth.year, shownMonth.month, model?.dates ?? [], model?.entries),
    [shownMonth, model],
  )

  const calendarMonthCount = useMemo(
    () => calendarCells.filter((cell) => cell.inMonth && cell.hasDiary).length,
    [calendarCells],
  )

  /*
   * 翻月：以「当前展示的月份」为基准做加减（而不是只看手动翻过的值），
   * 这样自动跟随选中后用户第一次点「上月」也是从眼前这一月往前。
   */
  const goMonth = useCallback(
    (delta: number): void => {
      setCalendarMonth(shiftYearMonth(shownMonth.year, shownMonth.month, delta))
    },
    [shownMonth],
  )

  const goToday = useCallback((): void => {
    setCalendarMonth(todayMonth)
    if (model !== undefined && model.dates.includes(today)) setSelected(today)
  }, [model, today, todayMonth])

  /** 点了某一天：选中它读右边，同时把日历停到那一天所在月。 */
  const pickCalendarDay = useCallback((date: string): void => {
    setSelected(date)
    setCalendarMonth(parseYearMonth(date, { year: 2000, month: 1 }))
  }, [])

  /*
   * 外部改了选中（键盘翻页 / 搜索跳转 / 刚写完今天）时，
   * 让日历跟过去 —— 但只在那个月真跟当前月不同时才动手，避免抖动。
   */
  useEffect(() => {
    if (selected === undefined) return
    const target = parseYearMonth(selected, todayMonth)
    setCalendarMonth((current) =>
      current !== undefined && current.year === target.year && current.month === target.month
        ? current
        : target,
    )
  }, [selected, todayMonth])

  const copyBody = useCallback(async (): Promise<void> => {
    const text = selectedEntry?.text
    if (text === undefined) return
    const ok = await copyText(diaryBodyOf(text).filter((block) => block.length > 0).join('\n\n'))
    setCopyState(ok ? 'done' : 'failed')
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopyState('idle'), 1800)
  }, [selectedEntry])

  /* 换页就复位复制反馈；卸载时清掉计时器 */
  useEffect(() => {
    setCopyState('idle')
  }, [selected])

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    },
    [],
  )

  return (
    <PageShell
      title="日记"
      purpose="每晚九点后，把今天留在纸页上。"
      dataSource={model === undefined ? '读取中…' : `data/diary（${String(model.dates.length)} 篇）`}
      ready={!loading}
    >
      <div className="dshc-diary-root" ref={rootRef}>
        {/* ── 工具条：写今天 · 分组 · 搜索 · 统计 ─────────────────────────── */}
        <div className="dshc-diary-toolbar">
          <Button variant="primary" loading={writing} disabled={writing} onClick={() => void writeToday()}>
            写今天的
          </Button>
          {todayWritten ? (
            <span className="dshc-diary__written-today" role="status">
              今日已写
            </span>
          ) : null}
          <Segmented
            label="显示格式"
            options={[
              { value: 'list', label: '列表' },
              { value: 'calendar', label: '日历' },
            ]}
            value={displayMode}
            onChange={(value) => setDisplayMode(value === 'calendar' ? 'calendar' : 'list')}
          />
          {/* 「分组」只对纸片堆有意义：日历本身已经按月分好了 */}
          {displayMode === 'list' ? (
            <Segmented
              label="分组"
              options={[
                { value: 'all', label: '全部' },
                { value: 'month', label: '按年月' },
              ]}
              value={view}
              onChange={(value) => setView(value === 'month' ? 'month' : 'all')}
            />
          ) : null}
          <div className="dshc-diary-toolbar__search">
            <SearchField
              label="搜索日记"
              value={query}
              onChange={setQuery}
              placeholder="搜日期或天气…"
              empty={query.trim().length > 0 && filteredDates.length === 0}
            />
          </div>
          {model === undefined ? null : (
            <span className="dshc-diary-toolbar__stats">
              {query.trim().length > 0
                ? `命中 ${String(filteredDates.length)} / ${String(model.dates.length)} 篇`
                : `共 ${String(model.dates.length)} 篇`}
              {model.startedAt.length > 0 ? ` · 自 ${model.startedAt} 起` : ''}
            </span>
          )}
        </div>

        {message === null ? null : (
          <Notice kind={message.kind === 'ok' ? 'success' : message.kind === 'error' ? 'danger' : 'info'}>
            {message.text}
          </Notice>
        )}

        {!loading && model?.dates.length === 0 ? (
          <div className="dshc-diary__empty">
            {/* 空态插图（Gemini 3.8 Flash 生成）：一叠空白旧日记纸 */}
            <div className="dshc-diary__empty-art" role="img" aria-label="一叠空白的旧日记纸" />
            <Notice kind="info" variant="inline" title="还没有日记">
              今天有生活记录时，也可以点「写今天的」生成一篇。
            </Notice>
          </div>
        ) : null}

        {!loading && model !== undefined && model.dates.length > 0 && filteredDates.length === 0 ? (
          <Notice kind="info" variant="inline">
            没有匹配「{query}」的日记 —— 试试日期（2026-12）、天气（雨）或「第37天」。
          </Notice>
        ) : null}

        <div className="dshc-diary" data-display-mode={displayMode}>
          {/* ── 左：一摞纸片（列表）／月历（日历） ─────────────────────────── */}
          {displayMode === 'calendar' ? (
            <section className="dshc-diary-cal" aria-label={`${String(shownMonth.year)}年${String(shownMonth.month)}月日历`}>
              <div className="dshc-diary-cal__head">
                <Button variant="ghost" size="sm" onClick={() => goMonth(-1)} aria-label="上个月">
                  ‹ 上月
                </Button>
                <span className="dshc-diary-cal__title">
                  {shownMonth.year}年{shownMonth.month}月
                </span>
                <Button variant="ghost" size="sm" onClick={() => goMonth(1)} aria-label="下个月">
                  下月 ›
                </Button>
              </div>

              <div className="dshc-diary-cal__subhead">
                <span className="dshc-diary-cal__count">
                  {calendarMonthCount > 0 ? `本月 ${String(calendarMonthCount)} 篇` : '本月还没有日记'}
                </span>
                <Button variant="ghost" size="sm" onClick={goToday}>
                  本月
                </Button>
              </div>

              <div className="dshc-diary-cal__weekdays" aria-hidden="true">
                {CALENDAR_WEEKDAYS.map((label) => (
                  <span key={label} className="dshc-diary-cal__weekday">
                    {label}
                  </span>
                ))}
              </div>

              <div className="dshc-diary-cal__grid" role="grid" aria-label="本月日记日历">
                {calendarCells.map((cell) => {
                  const isSelected = selected === cell.date
                  const isToday = cell.date === today
                  const cellBadge = weatherBadgeMeta(cell.weather ?? '')
                  const parts = diaryDateParts(cell.date)
                  const dayLabel = `${parts.year}年${parts.month}月${parts.day}日`
                  const label = [
                    dayLabel,
                    diaryWeekdayOf(cell.date),
                    cellBadge.label.length > 0 ? cellBadge.label : undefined,
                    cell.dayNumber === undefined ? undefined : `第 ${String(cell.dayNumber)} 天`,
                    '有日记',
                  ]
                    .filter((part) => part !== undefined && part.length > 0)
                    .join(' ')
                  return (
                    <div
                      key={cell.date}
                      role="gridcell"
                      className="dshc-diary-cal__cell"
                      data-outside={cell.inMonth ? 'false' : 'true'}
                      data-empty={cell.hasDiary ? 'false' : 'true'}
                      data-selected={isSelected ? 'true' : 'false'}
                      data-today={isToday ? 'true' : 'false'}
                      aria-selected={isSelected}
                    >
                      {cell.hasDiary ? (
                        <button
                          type="button"
                          className="dshc-diary-cal__day"
                          onClick={() => pickCalendarDay(cell.date)}
                          aria-current={isSelected ? 'date' : undefined}
                          aria-label={label}
                          title={label}
                        >
                          <span className="dshc-diary-cal__num">{cell.day}</span>
                          {cell.weather !== undefined && cell.weather.length > 0 ? (
                            <span
                              className="dshc-diary-cal__weather"
                              data-weather-tone={cellBadge.tone}
                              aria-hidden="true"
                            >
                              <DiaryWeatherIcon icon={cellBadge.icon} size={12} />
                            </span>
                          ) : null}
                          <span className="dshc-diary-cal__dot" aria-hidden="true" />
                        </button>
                      ) : (
                        /* 没写日记的日子：只报日号，不是按钮 —— 不去 tab 序列，点了也没反应 */
                        <span
                          className="dshc-diary-cal__day"
                          data-empty-button="true"
                          aria-disabled="true"
                          title={`${dayLabel} · 没有日记`}
                        >
                          <span className="dshc-diary-cal__num">{cell.day}</span>
                        </span>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          ) : (
            <div className="dshc-diary__stack" role="list" aria-label="日记列表">
            {groups.map((group) => (
              <div
                key={group.key}
                className="dshc-diary__group"
                role="group"
                aria-label={group.label.length > 0 ? group.label : undefined}
              >
                {view === 'month' && group.label.length > 0 ? (
                  <span className="dshc-diary__group-label">{group.label}</span>
                ) : null}
                {group.dates.map((date) => {
                  const meta = model?.entries[date]
                  const p = diaryDateParts(date)
                  const slipBadge = weatherBadgeMeta(meta?.weather ?? '')
                  const isActive = selected === date
                  return (
                    <button
                      key={date}
                      type="button"
                      role="listitem"
                      ref={isActive ? activeSlipRef : undefined}
                      className="dshc-diary__slip"
                      data-active={isActive ? 'true' : 'false'}
                      aria-current={isActive ? 'date' : undefined}
                      onClick={() => setSelected(date)}
                      title={[
                        `${p.year}年${p.month}月${p.day}日`,
                        slipBadge.label.length > 0 ? slipBadge.label : undefined,
                        meta?.dayNumber === undefined ? undefined : `第 ${String(meta.dayNumber)} 天`,
                      ]
                        .filter((part) => part !== undefined)
                        .join(' · ')}
                    >
                      <span className="dshc-diary__slip-row">
                        <span className="dshc-diary__slip-date">
                          {p.month}月{p.day}日
                        </span>
                        <span className="dshc-diary__slip-weekday">{diaryWeekdayOf(date)}</span>
                        {meta?.dayNumber === undefined ? null : (
                          <span className="dshc-diary__slip-day">第{String(meta.dayNumber)}天</span>
                        )}
                      </span>
                      {meta !== undefined &&
                      ((meta.weather !== undefined && meta.weather.length > 0) || meta.writtenAt !== undefined) ? (
                        <span className="dshc-diary__slip-row">
                          {meta.weather !== undefined && meta.weather.length > 0 ? (
                            <span className="dshc-diary__slip-weather" data-weather-tone={slipBadge.tone}>
                              <DiaryWeatherIcon icon={slipBadge.icon} size={13} />
                              <span>{slipBadge.label}</span>
                            </span>
                          ) : null}
                          {meta.writtenAt !== undefined ? (
                            <span className="dshc-diary__slip-time">{meta.writtenAt}</span>
                          ) : null}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ))}
            </div>
          )}

          {/* ── 右：抽出来的那一页 ─────────────────────────────────────────── */}
          <div className="dshc-diary__sheet">
            {selected === undefined || selectedParts === undefined ? (
              <p className="dshc-diary__sheet-empty">
                {displayMode === 'calendar' ? '点日历上的某一天来读' : '左边挑一篇'}
              </p>
            ) : (
              <div className="dshc-diary__sheet-in dshc-anim-lift" key={selected}>
                {/* 抬头：完整日期 + 星期胶囊 + 右侧「第 N 天」纪念章 */}
                <div className="dshc-diary__masthead">
                  <span className="dshc-diary__sheet-date">
                    {selectedParts.year}年{selectedParts.month}月{selectedParts.day}日
                  </span>
                  {weekday.length > 0 ? <span className="dshc-diary__weekday-pill">{weekday}</span> : null}
                  {dayNumber === undefined ? null : (
                    <span className="dshc-diary__day-stamp">第 {String(dayNumber)} 天</span>
                  )}
                </div>

                {/* 副抬头：天气徽章 · 落笔时间 · 字数 */}
                <div className="dshc-diary__submasthead">
                  {weather.length > 0 ? (
                    <span className="dshc-diary__weather-badge" data-weather-tone={badge.tone}>
                      <DiaryWeatherIcon icon={badge.icon} size={15} />
                      <span>{badge.label}</span>
                    </span>
                  ) : null}
                  {writtenAt === undefined ? null : (
                    <span className="dshc-diary__written-at">
                      <DiaryClockIcon size={12} />
                      落笔 {writtenAt}
                    </span>
                  )}
                  {selectedEntry?.text === undefined ? null : (
                    <span className="dshc-diary__charcount">
                      约 {String(charCount)} 字{readMinutes > 0 ? ` · 约 ${String(readMinutes)} 分钟` : ''}
                    </span>
                  )}
                </div>

                {/* 正文：横线纸。抬头与页脚不压横线，28px 节拍只在纸面里走 */}
                <div className="dshc-diary__paper">
                  {selectedEntry?.error !== undefined ? (
                    <Notice kind="danger" variant="inline">
                      {selectedEntry.error}
                    </Notice>
                  ) : selectedEntry?.text === undefined ? (
                    <p className="dshc-diary__sheet-empty" role="status">
                      正在读取日记…
                    </p>
                  ) : bodyBlocks === undefined ? null : (
                    <div className="dshc-diary__body">
                      {bodyBlocks.map((block, index) =>
                        block.length === 0 ? (
                          <span key={index} className="dshc-diary__blank" aria-hidden="true" />
                        ) : (
                          <p key={index} className="dshc-diary__para">
                            {block}
                          </p>
                        ),
                      )}
                    </div>
                  )}
                </div>

                {/* 页脚：上一篇 / 下一篇 · 复制正文 · 文件名提示 */}
                <div className="dshc-diary__foot">
                  <div className="dshc-diary__foot-nav">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={prevDate === undefined}
                      onClick={() => prevDate !== undefined && setSelected(prevDate)}
                    >
                      上一篇
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={nextDate === undefined}
                      onClick={() => nextDate !== undefined && setSelected(nextDate)}
                    >
                      下一篇
                    </Button>
                  </div>
                  <div className="dshc-diary__foot-tools">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="dshc-diary__copy"
                      data-copied={copyState === 'done' ? 'true' : 'false'}
                      disabled={selectedEntry?.text === undefined}
                      onClick={() => void copyBody()}
                    >
                      {copyState === 'done' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制正文'}
                    </Button>
                    <span className="dshc-sr-only" role="status">
                      {copyState === 'done' ? '正文已复制到剪贴板' : ''}
                    </span>
                    <span className="dshc-diary__path" title={fullPath}>
                      {selected}.txt
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </PageShell>
  )
}
