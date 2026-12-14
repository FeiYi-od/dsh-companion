import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { ScheduleBlock } from '../../src/core/life/schedule.ts'
import {
  createReplannedScheduleStore,
  detectOwnerScheduleDirective,
} from '../../src/host/dsh/owner-schedule-override.ts'

test('detectOwnerScheduleDirective 识别全平台即时改期指令与话题提取', () => {
  const cases: readonly {
    readonly input: string
    readonly expected: {
      readonly activityKind: string
      readonly activityTitle: string
      readonly durationMin: number
      readonly allowWake: boolean
      readonly topic?: string
    }
  }[] = [
    {
      input: '去刷抖音',
      expected: { activityKind: 'douyin-browse', activityTitle: '刷一会儿抖音', durationMin: 25, allowWake: true },
    },
    {
      input: '刷一会儿抖音',
      expected: { activityKind: 'douyin-browse', activityTitle: '刷一会儿抖音', durationMin: 25, allowWake: true },
    },
    {
      input: '先别忙了去刷抖音',
      expected: { activityKind: 'douyin-browse', activityTitle: '刷一会儿抖音', durationMin: 25, allowWake: true },
    },
    {
      input: '帮我刷抖音看看露营装备',
      expected: {
        activityKind: 'douyin-browse',
        activityTitle: '刷一会儿抖音',
        topic: '露营装备',
        durationMin: 25,
        allowWake: true,
      },
    },
    {
      input: '去刷B站',
      expected: { activityKind: 'bilibili-browse', activityTitle: '刷一会儿 B 站', durationMin: 25, allowWake: true },
    },
    {
      input: '刷一会儿哔哩哔哩',
      expected: { activityKind: 'bilibili-browse', activityTitle: '刷一会儿 B 站', durationMin: 25, allowWake: true },
    },
    {
      input: '去逛知乎',
      expected: { activityKind: 'zhihu-browse', activityTitle: '刷一会儿知乎', durationMin: 25, allowWake: true },
    },
    {
      input: '看会儿小黑盒',
      expected: { activityKind: 'xiaoheihe-browse', activityTitle: '刷一会儿小黑盒', durationMin: 25, allowWake: true },
    },
    {
      input: '去逛贴吧',
      expected: { activityKind: 'tieba-browse', activityTitle: '逛一会儿贴吧', durationMin: 25, allowWake: true },
    },
    {
      input: '刷会儿新闻',
      expected: { activityKind: 'news-browse', activityTitle: '浏览网页新闻', durationMin: 20, allowWake: true },
    },
    {
      input: '去追更小说',
      expected: { activityKind: 'novel-reading', activityTitle: '上网看几集小说', durationMin: 30, allowWake: true },
    },
    {
      input: '别干活了去歇会',
      expected: { activityKind: 'rest', activityTitle: '先歇一会儿放松一下', durationMin: 25, allowWake: false },
    },
    {
      input: '去放松一下',
      expected: { activityKind: 'rest', activityTitle: '先歇一会儿放松一下', durationMin: 25, allowWake: false },
    },
    {
      input: '现在去查一下《榫卯结构》',
      expected: {
        activityKind: 'study',
        activityTitle: '查查「榫卯结构」相关资料',
        topic: '榫卯结构',
        durationMin: 25,
        allowWake: true,
      },
    },
    {
      input: '先去研究一下水彩混色',
      expected: {
        activityKind: 'study',
        activityTitle: '查查「水彩混色」相关资料',
        topic: '水彩混色',
        durationMin: 25,
        allowWake: true,
      },
    },
  ]

  for (const c of cases) {
    assert.deepEqual(detectOwnerScheduleDirective(c.input), c.expected, `failed for "${c.input}"`)
  }
})

test('detectOwnerScheduleDirective 严格过滤过去时叙述、纯疑问句与否定句', () => {
  const negatives = [
    '',
    '   ',
    '我昨天刷抖音看到一个很有意思的手工视频',
    '我刚才看B站一个教程讲得挺细',
    '我今天逛知乎发现一个冷知识',
    '之前刷到抖音有部纪录片挺好看',
    '你刷抖音了吗',
    '你在看B站吗',
    '平时刷知乎吗',
    '你在休息吗？',
    '别刷抖音了',
    '不要看B站了',
    '不用去刷抖音',
    '先别去看小说了',
  ]

  for (const text of negatives) {
    assert.equal(detectOwnerScheduleDirective(text), undefined, `should ignore "${text}"`)
  }
})

test('createReplannedScheduleStore 支持按 identity+day 存取、列出近期日程、容错与清理过期记录', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = createReplannedScheduleStore(db)
  const idA = 'persona-alpha/world-one'
  const idB = 'persona-beta/world-one'

  assert.equal(store.read(idA, '2026-11-02'), undefined)

  const sampleBlocks = (day: string): readonly ScheduleBlock[] => [
    {
      blockId: `replan-now-${day}`,
      dateIso: day,
      startIso: `${day}T14:15:00+08:00`,
      endIso: `${day}T14:40:00+08:00`,
      activityKind: 'douyin-browse',
      placeId: 'home',
      effort: 1,
      socialLoad: 0,
      preconditions: [],
      expectedOutput: '刷一会儿抖音',
      plannedTitle: '刷一会儿抖音',
      failMode: 'none',
      conflictIds: [],
      replanTrigger: 'owner-chat',
      replanReason: '主人让先刷一会儿抖音，原计划「推进阶段工作清单」已更改',
      replacedTitle: '推进阶段工作清单',
    },
  ]

  store.save(idA, '2026-11-01', sampleBlocks('2026-11-01'), 1000)
  store.save(idA, '2026-11-02', sampleBlocks('2026-11-02'), 2000)
  store.save(idA, '2026-11-03', sampleBlocks('2026-11-03'), 3000)
  store.save(idB, '2026-11-03', sampleBlocks('2026-11-03'), 4000)

  const loaded = store.read(idA, '2026-11-02')
  assert.deepEqual(loaded, sampleBlocks('2026-11-02'))

  // 写入损坏 JSON 不应崩溃，应安全返回 undefined 且在 listRecent 中跳过
  db.prepare(
    'INSERT INTO companion_replanned_schedule (identity, day, blocks_json, updated_at) VALUES (?, ?, ?, ?)'
  ).run(idA, '2026-11-04', '{broken-json', 5000)
  assert.equal(store.read(idA, '2026-11-04'), undefined)

  const recent = store.listRecent(idA, 2)
  assert.deepEqual([...recent.keys()], ['2026-11-03'])

  const recentAll = store.listRecent(idA, 10)
  assert.deepEqual([...recentAll.keys()], ['2026-11-03', '2026-11-02', '2026-11-01'])

  store.pruneOlderThan(idA, '2026-11-02')
  assert.equal(store.read(idA, '2026-11-01'), undefined)
  assert.ok(store.read(idA, '2026-11-02'))
  assert.ok(store.read(idB, '2026-11-03'))
})
