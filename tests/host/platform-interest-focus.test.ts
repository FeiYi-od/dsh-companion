import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import {
  createPlatformInterestFocusStore,
  detectPlatformMentionsInText,
  isCompletionNotice,
} from '../../src/host/dsh/platform-interest-focus.ts'

const DAY_MS = 86_400_000

test('detectPlatformMentionsInText 识别五大平台、提取干净主题与连载信号', () => {
  const douyinSerial = detectPlatformMentionsInText('最近抖音上有个短剧《星海奇遇》挺好看的')
  assert.deepEqual(douyinSerial, [{ platform: 'douyin', topic: '星海奇遇', serialized: true }])

  const biliSeries = detectPlatformMentionsInText('我在B站追「TypeScript并发实战」系列视频')
  assert.deepEqual(biliSeries, [{ platform: 'bilibili', topic: 'TypeScript并发实战', serialized: true }])

  const zhihuSingle = detectPlatformMentionsInText('知乎上关于睡眠节律的讨论很有意思')
  assert.equal(zhihuSingle.length, 1)
  assert.equal(zhihuSingle[0]?.platform, 'zhihu')
  assert.equal(zhihuSingle[0]?.serialized, false)
  assert.ok((zhihuSingle[0]?.topic.length ?? 0) > 0 && (zhihuSingle[0]?.topic.length ?? 99) <= 28)

  const multi = detectPlatformMentionsInText('小黑盒在聊“独立游戏节”，贴吧也在逛像素工坊吧')
  assert.equal(multi.length, 2)
  assert.equal(multi[0]?.platform, 'xiaoheihe')
  assert.equal(multi[0]?.topic, '独立游戏节')
  assert.equal(multi[0]?.serialized, false)
  assert.equal(multi[1]?.platform, 'tieba')
  assert.equal(multi[1]?.serialized, false)
  assert.ok(multi[1]?.topic.includes('像素工坊吧'))
})

test('isCompletionNotice 准确识别完结/弃剧意图', () => {
  for (const text of ['抖音那个短剧我看完了', '追完了！', '刷完了这系列', '不用再看了', '别追了', '已经弃剧']) {
    assert.equal(isCompletionNotice(text), true, text)
  }
  for (const text of ['最近在抖音看短剧', '想继续追几集']) {
    assert.equal(isCompletionNotice(text), false, text)
  }
})

test('platformInterestFocusStore 支持记录、去重刷新、进度自动完结、过期清理与完结通知', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = createPlatformInterestFocusStore(db)
  const id = 'demo:world'
  const t0 = Date.parse('2026-12-01T12:00:00Z')

  // Serialized focus: targetRuns=3, boost=5, TTL 7d
  const created = store.recordFromOwnerText(id, '最近抖音追短剧《星海奇遇》，好几集呢', t0)
  assert.equal(created.length, 1)
  assert.equal(created[0]?.boost, 5)
  assert.equal(created[0]?.targetRuns, 3)
  assert.equal(created[0]?.progressRuns, 0)
  assert.equal(created[0]?.expiresAt, t0 + 7 * DAY_MS)

  // Dedupe same identity+platform+topic and refresh timestamps
  const refreshed = store.recordFromOwnerText(id, '抖音短剧《星海奇遇》更新了', t0 + DAY_MS)
  assert.equal(refreshed.length, 1)
  assert.equal(refreshed[0]?.focusId, created[0]?.focusId)
  assert.equal(store.listActive(id, t0 + DAY_MS).length, 1)
  assert.deepEqual(store.activeTopicsFor(id, 'douyin', t0 + DAY_MS), ['星海奇遇'])

  // Progress increments and completes when reaching targetRuns=3
  const p1 = store.recordProgress(id, 'douyin', t0 + 2 * DAY_MS, ['星海奇遇 第1集'])
  assert.equal(p1[0]?.progressRuns, 1)
  assert.equal(p1[0]?.status, 'active')
  const p2 = store.recordProgress(id, 'douyin', t0 + 3 * DAY_MS)
  assert.equal(p2[0]?.progressRuns, 2)
  assert.equal(p2[0]?.status, 'active')
  const p3 = store.recordProgress(id, 'douyin', t0 + 4 * DAY_MS)
  assert.equal(p3[0]?.progressRuns, 3)
  assert.equal(p3[0]?.status, 'completed')
  assert.equal(store.listActive(id, t0 + 4 * DAY_MS).length, 0)

  // Non-serialized focus expires after 3 days
  const single = store.recordFromOwnerText(id, '贴吧有个「像素图集」可以看看', t0)
  assert.equal(single[0]?.boost, 3)
  assert.equal(single[0]?.targetRuns, 1)
  assert.equal(single[0]?.expiresAt, t0 + 3 * DAY_MS)
  assert.equal(store.listActive(id, t0 + 3 * DAY_MS - 1).length, 1)
  assert.equal(store.listActive(id, t0 + 3 * DAY_MS).length, 0)

  // Completion notice marks active platform focus completed immediately
  store.recordFromOwnerText(id, '在B站追《开源实战》合集', t0)
  assert.equal(store.activeTopicsFor(id, 'bilibili', t0 + 1000).length, 1)
  const completed = store.recordFromOwnerText(id, 'B站的开源实战已经看完了', t0 + 2000)
  assert.deepEqual(completed, [])
  assert.equal(store.activeTopicsFor(id, 'bilibili', t0 + 3000).length, 0)
})

test('computeAffinity 合并焦点、待看队列(+3上限+6)与开放线索(+3)并封顶 10', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = createPlatformInterestFocusStore(db)
  const id = 'demo:world'
  const nowMs = Date.parse('2026-12-05T12:00:00Z')

  store.recordFromOwnerText(id, '最近抖音追短剧《星海奇遇》', nowMs) // +5

  const affinity = store.computeAffinity({
    identity: id,
    nowMs,
    watchQueueItems: [
      { platform: 'douyin', status: 'queued', titleHint: '星海奇遇 第2集' }, // +3
      { platform: 'douyin', status: 'scheduled', titleHint: '星海奇遇 第3集' }, // +3 (queue capped +6)
      { platform: 'douyin', status: 'queued', titleHint: '星海奇遇 第4集' }, // +0 (queue cap)
      { platform: 'douyin', status: 'watched', titleHint: '已完成项' }, // ignored
      { platform: 'zhihu', status: 'queued', titleHint: '异步架构问答' }, // +3
      { platform: 'web', status: 'queued', titleHint: '普通网页' }, // ignored
    ],
    openLoopStatements: [
      '去抖音继续追星海奇遇新集', // +3 (5 + 6 + 3 => capped 10)
      '去贴吧看看像素地图讨论', // +3
    ],
  })

  assert.equal(affinity.douyin?.boost, 10)
  assert.equal(affinity.douyin?.focusTopic, '星海奇遇')
  assert.equal(affinity.zhihu?.boost, 3)
  assert.equal(affinity.zhihu?.focusTopic, '异步架构问答')
  assert.equal(affinity.tieba?.boost, 3)
  assert.ok((affinity.tieba?.focusTopic ?? '').includes('像素地图讨论'))
  assert.equal(affinity.bilibili, undefined)
})
