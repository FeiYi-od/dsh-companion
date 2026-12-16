/**
 * m153 · Lane 3：生活日程时间轴的合并、去噪与表述兜底。
 *
 * 覆盖 calendar-rows.ts 的 5 项行为：
 * 1. 计划中卡片不再写「到点后按当下状态实时发生」小字（行级无 description + 组件源码守卫）；
 * 2. 生活插曲（world-fragment）口语化归一 + 并入所属主日程详情，不再单独成卡；
 * 3. 浏览回执挂回浏览块，连续/同日相邻上网块合并为「上网消遣一下」；
 * 4. 跨日孤儿活动直接过滤（不改写成今天）+ 清掉「联调测试（自动清理）」脏活动；
 * 5. `polishCalendarTitle` 存量计划标题兜底润色。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  mergeFragmentIntoDescription,
  normalizeFragmentText,
  polishCalendarTitle,
  toRows,
} from '../../client/pages/life-calendar/calendar-rows.ts'
import type { LifeBlock, LifeCalendarModel } from '../../client/api/companion.ts'

function lifeBlock(input: Partial<LifeBlock> & { readonly blockId: string; readonly title: string }): LifeBlock {
  return { kind: undefined, place: undefined, startIso: undefined, endIso: undefined, ...input }
}

function calendar(parts: {
  readonly blocks?: readonly LifeBlock[]
  readonly activities?: readonly LifeBlock[]
  readonly dateKeys?: readonly string[]
  readonly engineNowIso?: string
}): LifeCalendarModel {
  return {
    blocks: parts.blocks ?? [],
    activities: parts.activities ?? [],
    ...(parts.dateKeys === undefined ? {} : { dateKeys: parts.dateKeys }),
    reason: undefined,
    now: parts.engineNowIso === undefined ? undefined : { engineNowIso: parts.engineNowIso },
    body: undefined,
  }
}

const DAY = '2026-12-16'
const at = (day: string, time: string) => `${day}T${time}:00+08:00`

/* ------------------------------------------------------------------ *
 * 5. polishCalendarTitle
 * ------------------------------------------------------------------ */

test('polishCalendarTitle：把存量计划标题润色成自然中文', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['打算先吃早饭', '早饭'],
    ['准备去楼下吃午饭', '午饭'],
    ['打算先吃晚饭', '晚饭'],
    ['桌面零食角随手吃午饭', '午饭'],
    ['打算先和蓝鲸娘聊两句', '日常工作推进'],
    ['和贴身赛博搭档待一会儿', '日常工作推进'],
    ['整理房间 · 日常推进', '日常工作推进'],
    ['顺着刚才聊到的「量子计算」查查资料', '顺着话题查找资料'],
    ['顺着聊到的「周末去哪儿」查查资料', '顺着话题查找资料'],
    ['顺着刚才聊到的「晚饭吃什么」琢磨一下', '顺着话题琢磨一下'],
    ['记几笔随想', '记录随笔'],
    ['回看自己的一个长期目标', '整理近期计划'],
    ['玩梗与接梗', '整理手头灵感'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(polishCalendarTitle(input, true), expected, input)
    assert.equal(polishCalendarTitle(input, false), expected, `${input}（已发生态同样润色）`)
  }
  // 不必润色的标题原样返回
  assert.equal(polishCalendarTitle('整理房间', true), '整理房间')
  assert.equal(polishCalendarTitle('午饭后散步', false), '午饭后散步')
})

test('polishCalendarTitle：计划态才收掉的具体地点/对象', () => {
  assert.equal(polishCalendarTitle('在便利店碰见楼下的阿姨', true), '和熟人见面')
  assert.equal(polishCalendarTitle('在公园碰见老同学', true), '和熟人见面')
  assert.equal(polishCalendarTitle('去河边走走', true), '出门走走')
  assert.equal(polishCalendarTitle('去巷口咖啡馆坐一会儿', true), '出去坐一会儿')
  // 已发生态保留具体表述（发生过的事实是细节，不是剧透）
  assert.equal(polishCalendarTitle('在便利店碰见楼下的阿姨', false), '在便利店碰见楼下的阿姨')
  assert.equal(polishCalendarTitle('去河边走走', false), '去河边走走')
  assert.equal(polishCalendarTitle('去巷口咖啡馆坐一会儿', false), '去巷口咖啡馆坐一会儿')
})

/* ------------------------------------------------------------------ *
 * 1. 计划中卡片不写小字
 * ------------------------------------------------------------------ */

test('计划中的骨架行不带详情小字，只有发生后才带 description', () => {
  const planned = calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-read-2026-12-16',
        title: '读几页书',
        plannedTitle: '读几页书',
        dateKey: DAY,
        startIso: at(DAY, '21:00'),
        endIso: at(DAY, '21:40'),
        phase: 'planned',
        description: '不该在计划态泄露的详情',
      }),
    ],
    dateKeys: [DAY],
    engineNowIso: at(DAY, '09:00'),
  })
  const plannedRows = toRows(planned)
  assert.equal(plannedRows.length, 1)
  assert.equal(plannedRows[0]?.isPlannedSkeleton, true)
  assert.equal(plannedRows[0]?.description, undefined)

  const happened = calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-read-2026-12-16',
        title: '读几页书',
        dateKey: DAY,
        startIso: at(DAY, '21:00'),
        endIso: at(DAY, '21:40'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'daily-read-2026-12-16',
        title: '读了几页《置身事内》',
        dateKey: DAY,
        startedAt: at(DAY, '21:00'),
        endedAt: at(DAY, '21:40'),
        phase: 'completed',
        actualSummary: '读了三十来页',
      }),
    ],
    dateKeys: [DAY],
  })
  const happenedRows = toRows(happened)
  assert.equal(happenedRows.length, 1)
  assert.equal(happenedRows[0]?.isPlannedSkeleton, undefined)
  assert.equal(happenedRows[0]?.description, '读了三十来页')
})

test('组件源码里不再出现「到点后按当下状态实时发生」小字', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../client/pages/life-calendar/LifeCalendarPage.tsx', import.meta.url)),
    'utf8',
  )
  assert.equal(source.includes('到点后按当下状态实时发生'), false)
  assert.equal(source.includes('skeleton-hint'), false)
})

/* ------------------------------------------------------------------ *
 * 2. 生活插曲：归一 + 并入主日程
 * ------------------------------------------------------------------ */

test('normalizeFragmentText：旧口语词归一', () => {
  assert.equal(normalizeFragmentText('把餐具收到水槽边冲了一下'), '洗碗')
  assert.equal(normalizeFragmentText('饭后顺手擦了擦台面'), '饭后顺手收拾了桌子')
  assert.equal(normalizeFragmentText('洗碗'), '洗碗')
  assert.equal(normalizeFragmentText('泡了杯热茶顺顺口'), '泡了杯热茶顺顺口')
})

test('生活插曲按 blockId 并入所属早饭详情，且不再单独成卡', () => {
  const data = calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-breakfast-2026-12-16',
        title: '早饭',
        dateKey: DAY,
        startIso: at(DAY, '08:00'),
        endIso: at(DAY, '08:30'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'daily-breakfast-2026-12-16',
        title: '早饭',
        dateKey: DAY,
        startedAt: at(DAY, '08:00'),
        endedAt: at(DAY, '08:30'),
        phase: 'completed',
        actualSummary: '吃了粥和鸡蛋',
      }),
      lifeBlock({
        blockId: 'daily-breakfast-2026-12-16-fragment',
        title: '把餐具收到水槽边冲了一下',
        kind: 'world-fragment',
        dateKey: DAY,
        startedAt: at(DAY, '08:28'),
      }),
    ],
    dateKeys: [DAY],
  })
  const rows = toRows(data)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.status, '生活插曲' === rows[0]?.status ? '不该出现生活插曲卡片' : rows[0]?.status)
  assert.equal(rows[0]?.title, '早饭')
  assert.equal(rows[0]?.description, '吃了粥和鸡蛋，吃完顺手去洗了碗。')
})

test('生活插曲按同日时间落点并入所属日程（午饭）', () => {
  const data = calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-lunch-2026-12-16',
        title: '午饭',
        dateKey: DAY,
        startIso: at(DAY, '12:00'),
        endIso: at(DAY, '12:40'),
        phase: 'planned',
      }),
      lifeBlock({
        blockId: 'daily-work-2026-12-16',
        title: '整理房间',
        dateKey: DAY,
        startIso: at(DAY, '14:00'),
        endIso: at(DAY, '15:00'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'daily-lunch-2026-12-16',
        title: '午饭',
        dateKey: DAY,
        startedAt: at(DAY, '12:00'),
        endedAt: at(DAY, '12:40'),
        phase: 'completed',
        actualSummary: '下了碗面',
      }),
      lifeBlock({
        blockId: 'loose-9f2a1c',
        title: '饭后顺手擦了擦台面',
        kind: 'world-fragment',
        dateKey: DAY,
        startedAt: at(DAY, '12:45'),
      }),
    ],
    dateKeys: [DAY],
  })
  const rows = toRows(data)
  assert.equal(rows.length, 2)
  const lunch = rows.find((row) => row.title === '午饭')
  assert.equal(lunch?.description, '下了碗面，饭后顺手收拾了桌子。')
  assert.equal(rows.some((row) => row.title.includes('台面')), false)
})

test('插曲落在计划中的主日程上：不并入、不单独成卡', () => {
  const data = calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-dinner-2026-12-16',
        title: '晚饭',
        dateKey: DAY,
        startIso: at(DAY, '18:30'),
        endIso: at(DAY, '19:10'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'daily-dinner-2026-12-16-fragment',
        title: '泡了杯热茶顺顺口',
        kind: 'world-fragment',
        dateKey: DAY,
        startedAt: at(DAY, '19:00'),
      }),
    ],
    dateKeys: [DAY],
    engineNowIso: at(DAY, '10:00'),
  })
  const rows = toRows(data)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.title, '晚饭')
  assert.equal(rows[0]?.isPlannedSkeleton, true)
  assert.equal(rows[0]?.description, undefined)
})

test('找不到归属的插曲不成卡；真正的突发事件（world-incident）保留原样', () => {
  const data = calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-work-2026-12-16',
        title: '整理房间',
        dateKey: DAY,
        startIso: at(DAY, '14:00'),
        endIso: at(DAY, '15:00'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'daily-work-2026-12-16',
        title: '整理房间',
        dateKey: DAY,
        startedAt: at(DAY, '14:00'),
        endedAt: at(DAY, '15:00'),
        phase: 'completed',
      }),
      lifeBlock({
        blockId: 'loose-fragment-1',
        title: '泡了杯热茶顺顺口',
        kind: 'world-fragment',
        dateKey: DAY,
        startedAt: at(DAY, '22:30'),
      }),
      lifeBlock({
        blockId: 'loose-incident-1',
        title: '楼下快递柜坏了',
        kind: 'world-incident',
        dateKey: DAY,
        startedAt: at(DAY, '22:40'),
      }),
    ],
    dateKeys: [DAY],
  })
  const rows = toRows(data)
  assert.equal(rows.some((row) => row.title === '泡了杯热茶顺顺口'), false)
  assert.equal(rows.some((row) => row.status === '生活插曲'), false)
  const incident = rows.find((row) => row.title === '楼下快递柜坏了')
  assert.equal(incident?.status, '突发事件')
  assert.equal(incident?.tone, 'event')
})

test('mergeFragmentIntoDescription：无原详情时也能接上插曲', () => {
  assert.equal(mergeFragmentIntoDescription(undefined, '洗碗'), '吃完顺手去洗了碗。')
  assert.equal(mergeFragmentIntoDescription('午饭吃了面', '泡了杯热茶顺顺口'), '午饭吃了面，中途泡了杯热茶顺顺口。')
})

/* ------------------------------------------------------------------ *
 * 3. 上网消遣
 * ------------------------------------------------------------------ */

function browseBlocks(phase: 'planned' | 'completed') {
  return [
    lifeBlock({
      blockId: 'daily-zhihu-browse-2026-12-16',
      title: '刷一会儿知乎',
      kind: 'zhihu-browse',
      dateKey: DAY,
      startIso: at(DAY, '15:05'),
      endIso: at(DAY, '15:20'),
      phase,
    }),
    lifeBlock({
      blockId: 'daily-douyin-browse-2026-12-16',
      title: '刷一会儿抖音',
      kind: 'douyin-browse',
      dateKey: DAY,
      startIso: at(DAY, '15:20'),
      endIso: at(DAY, '15:48'),
      phase,
    }),
  ]
}

function browseActivities() {
  return [
    lifeBlock({
      blockId: 'daily-zhihu-browse-2026-12-16',
      title: '刷一会儿知乎',
      kind: 'zhihu-browse',
      dateKey: DAY,
      startedAt: at(DAY, '15:05'),
      endedAt: at(DAY, '15:20'),
      phase: 'completed',
    }),
    lifeBlock({
      blockId: 'daily-douyin-browse-2026-12-16',
      title: '刷一会儿抖音',
      kind: 'douyin-browse',
      dateKey: DAY,
      startedAt: at(DAY, '15:20'),
      endedAt: at(DAY, '15:48'),
      phase: 'completed',
    }),
    lifeBlock({
      blockId: 'daily-zhihu-browse-2026-12-16-result',
      title: '知乎浏览记录',
      kind: 'zhihu-browse-result',
      dateKey: DAY,
      startedAt: at(DAY, '15:21'),
      sources: [{ title: '如何评价冬日里的第一杯热茶', url: 'https://zhihu.example/q/1' }],
    }),
  ]
}

test('连续上网块 + 浏览回执合并成一条「上网消遣一下」', () => {
  const rows = toRows(calendar({
    blocks: browseBlocks('planned'),
    activities: browseActivities(),
    dateKeys: [DAY],
  }))
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row?.title, '上网消遣一下')
  assert.equal(row?.start, at(DAY, '15:05'))
  assert.equal(row?.end, at(DAY, '15:48'))
  assert.equal(row?.description, '先刷了会儿知乎，又刷了会儿抖音，对《如何评价冬日里的第一杯热茶》印象挺深')
  assert.equal(row?.sources?.length, 1)
  assert.equal(row?.sources?.[0]?.url, 'https://zhihu.example/q/1')
  assert.equal(row?.tone, 'done')
  // 不再有孤立的「知乎浏览记录」卡片
  assert.equal(rows.some((item) => item.title.includes('浏览记录')), false)
})

test('整组仍处于计划中：只有「上网消遣一下」，不写小字也不剧透平台', () => {
  const rows = toRows(calendar({
    blocks: browseBlocks('planned'),
    dateKeys: [DAY],
    engineNowIso: at(DAY, '09:00'),
  }))
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row?.title, '上网消遣一下')
  assert.equal(row?.isPlannedSkeleton, true)
  assert.equal(row?.description, undefined)
  assert.equal(row?.sources, undefined)
  assert.equal(row?.tone, 'plan')
  assert.equal(row?.status, '计划中')
  assert.equal(row?.start, at(DAY, '15:05'))
  assert.equal(row?.end, at(DAY, '15:48'))
})

test('单条独立的计划中浏览块（逛一会儿贴吧）也统一成「上网消遣一下」', () => {
  const rows = toRows(calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-tieba-browse-2026-12-16',
        title: '逛一会儿贴吧',
        dateKey: DAY,
        startIso: at(DAY, '20:00'),
        endIso: at(DAY, '20:25'),
        phase: 'planned',
      }),
    ],
    dateKeys: [DAY],
    engineNowIso: at(DAY, '09:00'),
  }))
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.title, '上网消遣一下')
  assert.equal(rows[0]?.isPlannedSkeleton, true)
  assert.equal(rows[0]?.description, undefined)
})

test('单条已发生的浏览块：发生后详情写清刷了贴吧', () => {
  const rows = toRows(calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-tieba-browse-2026-12-16',
        title: '逛一会儿贴吧',
        kind: 'tieba-browse',
        dateKey: DAY,
        startIso: at(DAY, '20:00'),
        endIso: at(DAY, '20:25'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'daily-tieba-browse-2026-12-16',
        title: '逛一会儿贴吧',
        kind: 'tieba-browse',
        dateKey: DAY,
        startedAt: at(DAY, '20:00'),
        endedAt: at(DAY, '20:25'),
        phase: 'completed',
      }),
    ],
    dateKeys: [DAY],
  }))
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.title, '上网消遣一下')
  assert.equal(rows[0]?.description, '逛了会儿贴吧')
})

test('间隔超过 20 分钟的上网块不合并', () => {
  const rows = toRows(calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-zhihu-browse-2026-12-16',
        title: '刷一会儿知乎',
        kind: 'zhihu-browse',
        dateKey: DAY,
        startIso: at(DAY, '15:05'),
        endIso: at(DAY, '15:20'),
        phase: 'planned',
      }),
      lifeBlock({
        blockId: 'daily-douyin-browse-2026-12-16',
        title: '刷一会儿抖音',
        kind: 'douyin-browse',
        dateKey: DAY,
        startIso: at(DAY, '15:41'),
        endIso: at(DAY, '15:50'),
        phase: 'planned',
      }),
    ],
    dateKeys: [DAY],
    engineNowIso: at(DAY, '09:00'),
  }))
  assert.equal(rows.length, 2)
  assert.equal(rows.every((row) => row.title === '上网消遣一下'), true)
})

test('浏览回执按同日相近时间挂到浏览块（blockId 前缀对不上时）', () => {
  const rows = toRows(calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-bilibili-browse-2026-12-16',
        title: '刷一会儿 B 站',
        kind: 'bilibili-browse',
        dateKey: DAY,
        startIso: at(DAY, '20:00'),
        endIso: at(DAY, '20:40'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'daily-bilibili-browse-2026-12-16',
        title: '刷一会儿 B 站',
        kind: 'bilibili-browse',
        dateKey: DAY,
        startedAt: at(DAY, '20:00'),
        endedAt: at(DAY, '20:40'),
        phase: 'completed',
      }),
      lifeBlock({
        blockId: 'browse-log-2026-12-16-8f31',
        title: 'B 站浏览记录',
        kind: 'bilibili-browse-result',
        dateKey: DAY,
        startedAt: at(DAY, '20:35'),
        sources: [{ title: '十分钟看懂手冲咖啡', url: 'https://bilibili.example/v/1' }],
      }),
    ],
    dateKeys: [DAY],
  }))
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.title, '上网消遣一下')
  assert.equal(rows[0]?.description, '刷了会儿 B 站，对《十分钟看懂手冲咖啡》印象挺深')
  assert.equal(rows[0]?.sources?.[0]?.title, '十分钟看懂手冲咖啡')
})

/* ------------------------------------------------------------------ *
 * 4. 跨日孤儿与脏活动
 * ------------------------------------------------------------------ */

test('跨日孤儿活动不再塞进今天；「联调测试（自动清理）」脏活动被过滤', () => {
  const rows = toRows(calendar({
    blocks: [
      lifeBlock({
        blockId: 'daily-breakfast-2026-12-16',
        title: '早饭',
        dateKey: DAY,
        startIso: at(DAY, '08:00'),
        endIso: at(DAY, '08:30'),
        phase: 'planned',
      }),
    ],
    activities: [
      lifeBlock({
        blockId: 'legacy-dirty-2026-12-13',
        title: '联调测试（自动清理）',
        dateKey: '2026-12-13',
        startedAt: at('2026-12-13', '10:00'),
      }),
      lifeBlock({
        blockId: 'legacy-walk-2026-12-13',
        title: '散步',
        dateKey: '2026-12-13',
        startedAt: at('2026-12-13', '11:00'),
      }),
      lifeBlock({
        blockId: 'legacy-noday-2026-12-13',
        title: '看书',
        startedAt: at('2026-12-13', '12:00'),
      }),
      lifeBlock({
        blockId: 'dirty-today-2026-12-16',
        title: '联调测试（自动清理）',
        dateKey: DAY,
        startedAt: at(DAY, '09:00'),
      }),
      lifeBlock({
        blockId: 'today-walk-2026-12-16',
        title: '去河边走走',
        dateKey: DAY,
        startedAt: at(DAY, '16:00'),
      }),
    ],
    dateKeys: [DAY],
    engineNowIso: at(DAY, '09:00'),
  }))
  assert.equal(rows.length, 2)
  assert.equal(rows.every((row) => row.day === DAY), true)
  assert.equal(rows.some((row) => row.title.includes('联调测试（自动清理）')), false)
  assert.equal(rows.some((row) => row.title === '散步' || row.title === '看书'), false)
  assert.equal(rows.some((row) => row.title === '去河边走走'), true)
})
