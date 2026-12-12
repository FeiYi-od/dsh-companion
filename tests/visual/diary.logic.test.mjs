/**
 * 日记页纯逻辑单测（不需要宿主、不需要浏览器）。
 *
 * 覆盖 `client/pages/diary/diary-view.ts` 的纯函数：
 *   1. parseDiaryDisplayHead —— 新（带 HH:MM）旧两种抬头都要认；
 *   2. diaryBodyOf —— 剥抬头、按空行切段、空行保留；
 *   3. weatherBadgeMeta —— 十五个天气词 + 未知词的兜底；
 *   4. diaryWordCount / diaryReadMinutes —— 「约 N 字」的口径；
 *   5. filterDiaryDates —— 日期串 / 中文月日 / 天气 / 第N天四种命中；
 *   6. buildDiaryCalendarMonth —— 月历格子（周一起始、补位格、有/无日记）；
 *   7. shiftYearMonth —— 按月翻页（含跨年、跨多年）。
 *
 * 跑法：node --test tests/visual/diary.logic.test.mjs
 * （.ts 由 Node 24 的类型剥离直接吃，文件里不能有不可擦除语法）
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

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
} from '../../client/pages/diary/diary-view.ts'

/* ── 抬头解析 ──────────────────────────────────────────────────────────── */

test('parseDiaryDisplayHead：新格式（含 HH:MM）四段全取', () => {
  const head = parseDiaryDisplayHead('2026年12月6日  周日  22:18  小雨  第 37 天\n\n正文……')
  assert.equal(head.weekday, '周日')
  assert.equal(head.weather, '小雨')
  assert.equal(head.dayNumber, 37)
  assert.equal(head.writtenAt, '22:18')
})

test('parseDiaryDisplayHead：旧格式（无 HH:MM）writtenAt 为 undefined', () => {
  const head = parseDiaryDisplayHead('2026年11月9日  周日  晴  第 37 天\n\n正文……')
  assert.equal(head.weekday, '周日')
  assert.equal(head.weather, '晴')
  assert.equal(head.dayNumber, 37)
  assert.equal(head.writtenAt, undefined)
})

test('parseDiaryDisplayHead：抬头缺字段时用 fallbackMeta 兜底', () => {
  // 完全认不出的第一行：什么都不编，字段全走 fallback
  const bare = parseDiaryDisplayHead('（这一页被人撕掉了抬头）', {
    dayNumber: 5,
    weather: '多云',
    writtenAt: '21:30',
  })
  assert.equal(bare.weekday, '')
  assert.equal(bare.weather, '多云')
  assert.equal(bare.dayNumber, 5)
  assert.equal(bare.writtenAt, '21:30')

  // 抬头有天气与天数但没有时间：只兜时间这一段
  const legacy = parseDiaryDisplayHead('2026年11月9日  周日  晴  第 37 天', { writtenAt: '21:30' })
  assert.equal(legacy.weather, '晴')
  assert.equal(legacy.dayNumber, 37)
  assert.equal(legacy.writtenAt, '21:30')
})

test('parseDiaryDisplayHead：fallback 的 writtenAt 也认 ISO 时间戳', () => {
  const iso = parseDiaryDisplayHead('2026年12月6日  周日  小雨  第 37 天', {
    writtenAt: '2026-12-06T22:18:00+08:00',
  })
  assert.equal(iso.writtenAt, '22:18')
})

test('parseDiaryDisplayHead：抬头里没有星期时从日期推（UTC 口径）', () => {
  // 2026-12-06 是周日、2026-11-09 是周一（按 UTC 计算）
  const head = parseDiaryDisplayHead('2026年12月6日  小雨  第 37 天')
  assert.equal(head.weekday, '周日')
  const monday = parseDiaryDisplayHead('2026年11月9日  小雨  第 37 天')
  assert.equal(monday.weekday, '周一')
})

test('parseDiaryDisplayHead：像时间但不是时间的段（99:99）当天气透出', () => {
  const head = parseDiaryDisplayHead('2026年12月6日  周日  99:99  第 37 天')
  assert.equal(head.writtenAt, undefined)
  assert.equal(head.weather, '99:99')
  assert.equal(head.dayNumber, 37)
})

test('parseDiaryDisplayHead：抬头前多了一行空行也照样认', () => {
  const head = parseDiaryDisplayHead('\n\n2026年12月6日  周日  22:18  小雨  第 37 天\n\n正文')
  assert.equal(head.weather, '小雨')
  assert.equal(head.writtenAt, '22:18')
  assert.equal(head.dayNumber, 37)
})

test('parseDiaryDisplayHead：手改过顺序（天气在时间前）也不丢字段', () => {
  const head = parseDiaryDisplayHead('2026年12月6日  周日  小雨  22:18  第 37 天')
  assert.equal(head.weather, '小雨')
  assert.equal(head.writtenAt, '22:18')
})

/* ── 正文切块 ──────────────────────────────────────────────────────────── */

test('diaryBodyOf：剥掉抬头、按空行切段、空行原样保留', () => {
  const text = '2026年12月6日  周日  22:18  小雨  第 37 天\n\n第一段：今天补了一页纸。\n\n\n第二段：夜里落了点小雨。\n'
  assert.deepEqual(diaryBodyOf(text), ['第一段：今天补了一页纸。', '', '', '第二段：夜里落了点小雨。'])
})

test('diaryBodyOf：旧格式抬头同样剥得掉；头尾空行不留', () => {
  const text = '2026年11月9日  周日  晴  第 37 天\n\n\n\n正文只有一段。\n\n\n'
  assert.deepEqual(diaryBodyOf(text), ['正文只有一段。'])
})

test('diaryBodyOf：没有抬头的裸 txt 不丢第一行', () => {
  assert.deepEqual(diaryBodyOf('今天没写抬头，直接开写。\n第二天补记。'), [
    '今天没写抬头，直接开写。\n第二天补记。',
  ])
})

test('diaryBodyOf：段内换行保留、行尾与段边空白清掉', () => {
  const text = '2026年12月6日  周日  小雨  第 37 天\n\n   首行缩进是我手写的习惯   \n次行跟得很紧   \n\n尾段'
  assert.deepEqual(diaryBodyOf(text), ['首行缩进是我手写的习惯\n次行跟得很紧', '', '尾段'])
})

test('diaryBodyOf：CRLF 的 txt 也能切', () => {
  const text = '2026年12月6日  周日  22:18  小雨  第 37 天\r\n\r\n第一段。\r\n\r\n第二段。\r\n'
  assert.deepEqual(diaryBodyOf(text), ['第一段。', '', '第二段。'])
})

/* ── 天气徽章 ──────────────────────────────────────────────────────────── */

test('weatherBadgeMeta：十五个天气词全部命中八形四色调', () => {
  const expected = {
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
  for (const [weather, [icon, tone]] of Object.entries(expected)) {
    assert.deepEqual(
      weatherBadgeMeta(weather),
      { icon, tone, label: weather },
      `${weather} 必须映射到 ${icon}/${tone}`,
    )
  }
})

test('weatherBadgeMeta：未知词给中性云、label 原样透出（新词不吞）', () => {
  assert.deepEqual(weatherBadgeMeta('外星尘暴'), { icon: 'cloud', tone: 'muted', label: '外星尘暴' })
  // 首尾空白清掉再查表
  assert.deepEqual(weatherBadgeMeta('  晴  '), { icon: 'sun', tone: 'warm', label: '晴' })
})

/* ── 字数与阅读时间 ─────────────────────────────────────────────────────── */

test('diaryWordCount：空白不计、拉丁词整词计 1、CJK 逐字计', () => {
  assert.equal(diaryWordCount('你好世界'), 4)
  assert.equal(diaryWordCount('你 好\n世界\t！'), 5)
  assert.equal(diaryWordCount('hello world'), 2, '两个拉丁词 = 2')
  assert.equal(diaryWordCount('hello, 你好'), 4, "逗号 1 + hello 1 + 你好 2")
  assert.equal(diaryWordCount('今天读了3页书，用了40分钟。'), 14, 'CJK 10 + 两个数字各 1 + 标点 2')
  assert.equal(diaryWordCount('   \n\t  '), 0)
})

test('diaryReadMinutes：约 300 字/分钟，有字至少 1 分钟', () => {
  assert.equal(diaryReadMinutes(0), 0)
  assert.equal(diaryReadMinutes(-5), 0)
  assert.equal(diaryReadMinutes(Number.NaN), 0)
  assert.equal(diaryReadMinutes(1), 1, '有字就至少 1 分钟')
  assert.equal(diaryReadMinutes(300), 1)
  assert.equal(diaryReadMinutes(301), 2)
  assert.equal(diaryReadMinutes(520), 2, '520 字 ≈ 2 分钟')
  assert.equal(diaryReadMinutes(900), 3)
})

/* ── 搜索过滤 ───────────────────────────────────────────────────────────── */

const DATES = ['2026-12-06', '2026-12-05', '2026-11-09', '2025-06-01']
const ENTRIES = {
  '2026-12-06': { dayNumber: 37, weather: '小雨', writtenAt: '22:18' },
  '2026-12-05': { dayNumber: 36, weather: '晴' },
  '2026-11-09': { dayNumber: 10, weather: '雷阵雨' },
  '2025-06-01': { dayNumber: 1, weather: '多云' },
}

test('filterDiaryDates：空查询原样返回、顺序不动', () => {
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, ''), DATES)
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '   '), DATES)
})

test('filterDiaryDates：日期串与中文月日都能命中', () => {
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '2026-12'), ['2026-12-06', '2026-12-05'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '12-06'), ['2026-12-06'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '12月'), ['2026-12-06', '2026-12-05'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '6日'), ['2026-12-06'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '2026年12月6日'), ['2026-12-06'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '2026'), DATES.slice(0, 3))
})

test('filterDiaryDates：天气词按包含命中', () => {
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '雨'), ['2026-12-06', '2026-11-09'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '雷阵雨'), ['2026-11-09'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '多云'), ['2025-06-01'])
})

test('filterDiaryDates：第 N 天 —— 纯数字 / 第N天 / 第 N 天 三种写法', () => {
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '37'), ['2026-12-06'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '第37天'), ['2026-12-06'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '第 37 天'), ['2026-12-06'])
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '第 1 天'), ['2025-06-01'])
})

test('filterDiaryDates：命不中给空数组；entries 缺席也能按日期滤', () => {
  assert.deepEqual(filterDiaryDates(DATES, ENTRIES, '2031'), [])
  assert.deepEqual(filterDiaryDates(DATES, undefined, '12-06'), ['2026-12-06'])
  // 没有索引时天气/天数命不中（不冒充）
  assert.deepEqual(filterDiaryDates(DATES, undefined, '雨'), [])
})

/* ── 日期零件 ───────────────────────────────────────────────────────────── */

test('diaryDateParts / diaryWeekdayOf：月日去补零、星期按 UTC', () => {
  assert.deepEqual(diaryDateParts('2026-12-06'), { year: '2026', month: '12', day: '6' })
  assert.equal(diaryWeekdayOf('2026-12-06'), '周日')
  assert.equal(diaryWeekdayOf('2025-06-01'), '周日', '2025-06-01 是周日（UTC）')
  assert.equal(diaryWeekdayOf('not-a-date'), '')
})

/* ── 月历：shiftYearMonth ──────────────────────────────────────────────── */

test('shiftYearMonth：同一年内前后翻', () => {
  assert.deepEqual(shiftYearMonth(2026, 12, -1), { year: 2026, month: 11 })
  assert.deepEqual(shiftYearMonth(2026, 1, 1), { year: 2026, month: 2 })
  assert.deepEqual(shiftYearMonth(2026, 6, 0), { year: 2026, month: 6 })
})

test('shiftYearMonth：向前跨年（1 月 → 上一年 12 月）', () => {
  assert.deepEqual(shiftYearMonth(2026, 1, -1), { year: 2025, month: 12 })
})

test('shiftYearMonth：向后跨年（12 月 → 下一年 1 月）', () => {
  assert.deepEqual(shiftYearMonth(2026, 12, 1), { year: 2027, month: 1 })
})

test('shiftYearMonth：一次翻几个月、跨多年都算对', () => {
  assert.deepEqual(shiftYearMonth(2026, 12, 13), { year: 2028, month: 1 })
  assert.deepEqual(shiftYearMonth(2026, 1, -13), { year: 2024, month: 12 })
  assert.deepEqual(shiftYearMonth(2026, 3, 24), { year: 2028, month: 3 })
})

test('shiftYearMonth：非法输入给一个安全的默认月（界面不至于炸）', () => {
  assert.deepEqual(shiftYearMonth(Number.NaN, 5, 1), { year: 2026, month: 1 })
  assert.deepEqual(shiftYearMonth(2026, Number.NaN, 1), { year: 2026, month: 1 })
})

/* ── 月历：buildDiaryCalendarMonth ─────────────────────────────────────── */

/** 取某月格子里的「本月」日号，验证月份边界有没有算错。 */
function inMonthDays(cells) {
  return cells.filter((cell) => cell.inMonth).map((cell) => cell.day)
}

test('buildDiaryCalendarMonth：格数是 7 的整数倍，只会是 35 或 42', () => {
  for (let month = 1; month <= 12; month += 1) {
    const cells = buildDiaryCalendarMonth(2026, month, [])
    assert.equal(cells.length % 7, 0, `${month} 月格数应为 7 的倍数`)
    assert.ok(cells.length === 35 || cells.length === 42, `${month} 月格数应为 35 或 42，实际 ${cells.length}`)
  }
})

test('buildDiaryCalendarMonth：2026-12（1 号周二）→ 35 格，首格是 11-30（周一）', () => {
  const cells = buildDiaryCalendarMonth(2026, 12, [])
  assert.equal(cells.length, 35)
  assert.equal(cells[0].date, '2026-11-30')
  assert.equal(cells[0].inMonth, false)
  assert.equal(cells[cells.length - 1].date, '2027-01-03')
  assert.equal(cells[cells.length - 1].inMonth, false)
  assert.equal(inMonthDays(cells).length, 31)
  assert.equal(inMonthDays(cells)[0], 1)
  assert.equal(inMonthDays(cells).at(-1), 31)
})

test('buildDiaryCalendarMonth：2026-02（1 号周日、28 天）→ 35 格，前面补满 6 天', () => {
  const cells = buildDiaryCalendarMonth(2026, 2, [])
  assert.equal(cells.length, 35)
  // 周一 → 周日：周日前面还有 6 天（上周一 ~ 上周六）
  assert.equal(cells.slice(0, 6).every((cell) => !cell.inMonth), true)
  assert.equal(cells[6].date, '2026-02-01')
  assert.equal(cells[6].inMonth, true)
  assert.equal(inMonthDays(cells).length, 28)
})

test('buildDiaryCalendarMonth：2026-08（1 号周六、31 天）→ 42 格（塞不下 5 行）', () => {
  const cells = buildDiaryCalendarMonth(2026, 8, [])
  assert.equal(cells.length, 42)
  // 周六前面有 5 天 + 31 天 = 36，超过 35 → 要 6 行
  assert.equal(cells[5].date, '2026-08-01')
  assert.equal(cells[5].inMonth, true)
  assert.equal(inMonthDays(cells).length, 31)
})

test('buildDiaryCalendarMonth：周一起始 —— 每行第 1 格都是周一', () => {
  const cells = buildDiaryCalendarMonth(2026, 12, [])
  for (let row = 0; row * 7 < cells.length; row += 1) {
    const first = cells[row * 7]
    assert.equal(diaryWeekdayOf(first.date), '周一', `第 ${row + 1} 行首格 ${first.date} 应是周一`)
  }
})

test('buildDiaryCalendarMonth：闰年 2 月有 29 天', () => {
  const cells = buildDiaryCalendarMonth(2000, 2, [])
  const days = inMonthDays(cells)
  assert.equal(days.length, 29)
  assert.equal(days.at(-1), 29)
  // 2000-02-01 是周二 → 前面补 1 天，1 + 29 = 30 → 35 格
  assert.equal(cells.length, 35)
})

test('buildDiaryCalendarMonth：hasDiary 只标有日记的日子，补位格不带 metadata', () => {
  const cells = buildDiaryCalendarMonth(
    2026,
    12,
    ['2026-12-06', '2026-11-30', '2026-12-31'],
    {
      '2026-12-06': { weather: '小雨', writtenAt: '22:18', dayNumber: 37 },
      '2026-11-30': { weather: '晴', dayNumber: 31 },
    },
  )
  const byDate = new Map(cells.map((cell) => [cell.date, cell]))

  const dec6 = byDate.get('2026-12-06')
  assert.equal(dec6.hasDiary, true)
  assert.equal(dec6.weather, '小雨')
  assert.equal(dec6.writtenAt, '22:18')
  assert.equal(dec6.dayNumber, 37)

  // 11-30 以补位格出现：它确实有日记，所以 hasDiary 仍是 true（可点）
  const nov30 = byDate.get('2026-11-30')
  assert.equal(nov30.inMonth, false)
  assert.equal(nov30.hasDiary, true)

  // 12-31 有日记但没进索引 → 只有 hasDiary，不带天气/天数
  const dec31 = byDate.get('2026-12-31')
  assert.equal(dec31.hasDiary, true)
  assert.equal(dec31.weather, undefined)
  assert.equal(dec31.dayNumber, undefined)

  // 12-07 没写 → hasDiary false
  const dec7 = byDate.get('2026-12-07')
  assert.equal(dec7.hasDiary, false)
  assert.equal(dec7.weather, undefined)
})

test('buildDiaryCalendarMonth：entries 缺席也能标 hasDiary（只是没有天气）', () => {
  const cells = buildDiaryCalendarMonth(2026, 12, ['2026-12-06'])
  const dec6 = cells.find((cell) => cell.date === '2026-12-06')
  assert.equal(dec6.hasDiary, true)
  assert.equal(dec6.weather, undefined)
  assert.equal(dec6.dayNumber, undefined)
})

test('buildDiaryCalendarMonth：日期串带时间/空白也能认（只取前 10 位）', () => {
  const cells = buildDiaryCalendarMonth(2026, 12, [' 2026-12-06 ', '2026-12-07T22:18:00+08:00'])
  const marked = cells.filter((cell) => cell.hasDiary).map((cell) => cell.date)
  assert.deepEqual(marked, ['2026-12-06', '2026-12-07'])
})

test('buildDiaryCalendarMonth：所有格子日期都是合法 YYYY-MM-DD 且跨年不断档', () => {
  const cells = buildDiaryCalendarMonth(2026, 12, [])
  for (const cell of cells) {
    assert.match(cell.date, /^\d{4}-\d{2}-\d{2}$/u)
    assert.ok(Number.isFinite(Date.parse(`${cell.date}T00:00:00Z`)), `${cell.date} 应可解析`)
  }
  // 相邻两格正好差一天（补位格也连着）
  for (let index = 1; index < cells.length; index += 1) {
    const prev = Date.parse(`${cells[index - 1].date}T00:00:00Z`)
    const next = Date.parse(`${cells[index].date}T00:00:00Z`)
    assert.equal(next - prev, 86_400_000, `${cells[index].date} 与前一格不连续`)
  }
})

test('buildDiaryCalendarMonth：年月非法给空数组（不画半张歪网格）', () => {
  assert.deepEqual(buildDiaryCalendarMonth(2026, 13, []), [])
  assert.deepEqual(buildDiaryCalendarMonth(2026, 0, []), [])
  assert.deepEqual(buildDiaryCalendarMonth(2026.5, 3, []), [])
})

