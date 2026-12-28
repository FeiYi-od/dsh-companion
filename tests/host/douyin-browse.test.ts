import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createDouyinLeisure } from '../../src/host/dsh/douyin-browse.ts'
import { douyinBrowseTarget, samplePublicPlayer, validateSamples, visibleDouyinCaption } from '../../src/host/dsh/douyin-video.ts'
import { createDouyinBrowse } from '../../src/host/dsh/platform-browse.ts'
import { publicEntryPool, readPublicLeisureWithDiag } from '../../src/host/dsh/public-leisure.ts'
import { createScheduledBrowseRuns } from '../../src/host/dsh/scheduled-browse-runs.ts'
import { createSharedLinkInbox } from '../../src/host/dsh/shared-link-inbox.ts'
import { createVideoUnderstanding } from '../../src/host/dsh/video-understanding.ts'

const site = 'https://www.douyin.com'
const hot = site + '/hot'
const url = (n: number) => site + '/video/' + (810000 + n)
const hit = (url: string) => ({ url, title: '搜索标题', snippet: '此搜索摘要不能写入浏览回执' })
const topic = '天文摄影'
const primary = 'site:www.douyin.com/video 天文摄影'
const backup = '抖音视频 site:douyin.com/video/'
const identity = 'test-world'
const dateKey = '2026-12-12'
const nowMs = Date.parse(dateKey + 'T18:29:00+08:00')
const caption = '拍摄星轨时先把相机固定在三脚架上，调整焦距对准北极星，再用间隔拍摄记录星空的变化。'
const full = '【全程分段分析 · 1 段 · 12 秒 · 含音轨】' + caption
const jpeg = Buffer.from([255,216,255,192,0,11,8,1,0,1,0,1,1,17,0,255,218,0,8,1,1,0,0,63,0,...Array(120).fill(1),255,217])
const frames = (url: string) => ({ title: '星空拍摄', url, seconds: 12, times: [1, 5, 9], bytes: jpeg })
type Options = Parameters<typeof createDouyinLeisure>[0]

function page(links: string[], text = '', title = '') {
  return { ok: true as const, page: { url: hot, text, title, trust: 'untrusted-web-content' as const,
    links: links.map((url, index) => ({ url, text: '', ref: 'link-' + (index + 1) })) } }
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const queue = createSharedLinkInbox(db)
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('禁止网络请求') })
  t.after(() => assert.equal(fetch.mock.callCount(), 0))
  const queries: string[] = [], logs: string[] = [], outcomes: string[] = [], watched: string[] = []
  const video = createVideoUnderstanding({ describeImage: async () => caption })
  const options: Options = {
    queue, identity: () => identity, now: () => nowMs, enabled: () => true, canRead: () => true,
    browser: {
      douyinDirectory: async () => undefined,
      readDouyin: async (target, _signal, preview) => {
        if (preview) watched.push(target)
        return { ok: true, frames: frames(target) }
      },
      execute: async () => ({ ok: false, code: 'BROWSER_UNAVAILABLE', message: 'isolated' }),
      closeSession: async () => {},
    },
    search: async query => { queries.push(query); return [hit(url(1))] },
    understandFrames: video.understandDouyinFrames,
    feed: value => { outcomes.push(value) }, log: message => { logs.push(message) },
  }
  return { db, queue, options, queries, logs, outcomes, watched }
}

test('兴趣搜索为空、只有聚合页或全部已见时，只追加一次指定备用查询，去重后再限量', async t => {
  const f = fixture(t)
  const old = f.queue.enqueue({ identity, url: url(1), source: 'schedule' })!
  f.queue.markFailed(old.queueId, '上次未完成')
  for (const hits of [[], [hit(site + '/shipin/810003')], [hit(url(1)), hit(url(2) + '?from=feed')]]) {
    f.queries.length = 0
    f.options.search = async q => {
      f.queries.push(q)
      return q === primary ? hits : [url(1), url(2), url(3), url(3) + '/', site + '/hot?modal_id=810004', url(5)].map(hit)
    }
    const items = await createDouyinLeisure(f.options).discover({ topics: [topic], seen: new Set([url(2)]) })
    assert.deepEqual(f.queries, [primary, backup])
    assert.deepEqual(items.map(i => i.url), [url(3), url(4)])
    assert.ok(items.every(i => !i.summary))
  }
  assert.deepEqual(f.watched, [])
  assert.doesNotMatch(f.logs.join(' '), /天文摄影|搜索标题|douyin\.com|81000/u)
})

test('有新作品不追加搜索，无兴趣只用备用查询，已看目录先筛掉旧链接', async t => {
  const f = fixture(t)
  const service = createDouyinLeisure(f.options)
  assert.equal((await service.discover({ topic }))[0]?.url, url(1))
  assert.deepEqual(f.queries, [primary])
  await service.discover({})
  assert.deepEqual(f.queries, [primary, backup])
  const seed = f.queue.enqueue({ identity, url: url(1), source: 'schedule' })!
  f.queue.markWatched(seed.queueId, { summary: full })
  f.options.browser.douyinDirectory = async current => ({ current, series: [],
    related: [url(2), url(2) + '/', url(3), url(4)].map(hit) })
  const items = await service.discover({ topic, seen: new Set([url(2)]) })
  assert.deepEqual(items.map(item => item.url), [url(3), url(4)])
  assert.equal(f.queries.length, 2)
})

test('通道在线也不默认请求消息记录，显式适配器里的消息内容不能充当作品', async t => {
  const f = fixture(t)
  const browse = createDouyinBrowse({ port: 6732, search: f.options.search })
  assert.deepEqual((await browse({ topic })).map(item => item.url), [url(1)])
  const adapter = createDouyinBrowse({
    fetch: async () => Response.json({ data: { items: [
      { conversation: 'fixture', text: '聊天附言 ' + url(2), url: url(2), title: '不能作为作品' },
      { text: '聊天附言 ' + url(3) },
    ] } }),
    search: f.options.search,
  })
  assert.deepEqual((await adapter({ topic })).map(item => item.url), [url(1)])
  assert.deepEqual(f.queries, [primary, primary])
})

test('搜索期间出现同链接待看记录时保留原来源和附言，不抢占或重复播放', async t => {
  const f = fixture(t)
  f.options.search = async () => {
    f.queue.enqueue({ identity, url: url(1), source: 'chat', senderNote: 'fixture' })
    return [hit(url(1)), hit(url(2))]
  }
  const items = await createDouyinLeisure(f.options).browse({ topic })
  assert.deepEqual(items.map(item => item.url), [url(2)])
  assert.deepEqual(f.watched, [url(2)])
  const original = f.queue.list(identity).find(row => row.source === 'chat')
  assert.equal(original?.status, 'queued')
  assert.equal(original?.senderNote, 'fixture')
})

test('关闭公开浏览、搜索冷却、主动取消、身份切换或查询异常时不追加搜索', async t => {
  const f = fixture(t)
  for (const reason of ['disabled', 'limited', 'cooldown', 'abort', 'switch', 'error']) {
    const control = new AbortController()
    let called = false
    const service = createDouyinLeisure({
      ...f.options, enabled: () => !called || reason !== 'disabled',
      canRead: () => !called || reason !== 'cooldown', canSearch: () => !called || reason !== 'limited',
      identity: () => called && reason === 'switch' ? 'other' : identity,
      search: async query => {
        f.queries.push(query)
        called = true
        if (reason === 'abort') control.abort()
        if (reason === 'error') throw Error('HTTP 429')
        return []
      },
    })
    assert.deepEqual(await service.browse({ topic, signal: control.signal }), [])
    assert.deepEqual(f.queries.splice(0), [primary], reason)
  }
  for (const guard of ['enabled', 'canRead', 'canSearch']) {
    await createDouyinLeisure({ ...f.options, [guard]: () => false }).discover({ topic })
    assert.deepEqual(f.queries, [])
  }
  assert.deepEqual(f.queue.list(identity), [])
})

test('先开 /hot，2.2 秒仍为空时继续等异步渲染，图卡无标题也须另读详情', async t => {
  const f = fixture(t)
  assert.equal(publicEntryPool('douyin', [])[0], hot)
  let closed = 0
  const actions: unknown[] = []
  f.options.canSearch = () => false
  f.options.browser.execute = async (_id, action) => {
    actions.push(action)
    return page(actions.length < 3 ? [site + '/shipin/810001'] : [hot + '?modal_id=810002'])
  }
  f.options.browser.closeSession = async () => { closed++ }
  const start = performance.now()
  const items = await createDouyinLeisure(f.options).browse({ topic })
  assert.ok(performance.now() - start >= 4200)
  assert.deepEqual(actions, [{ action: 'open', url: hot }, { action: 'snapshot' }, { action: 'snapshot' }])
  assert.equal(closed, 1)
  assert.deepEqual(f.watched, [url(2)])
  assert.deepEqual(items, [{ title: '【仅看关键帧】星空拍摄', url: url(2),
    summary: '【抖音单条视频抽帧分析 · 3 帧，未看完】' + caption, source: 'douyin-frames' }])
  assert.deepEqual(f.outcomes, ['ok'])
  assert.deepEqual(f.queries, [])
})

test('目录、栏目或播放器要求登录验证时立即停止，不继续下一个入口或作品', async t => {
  const f = fixture(t)
  for (const response of [page([url(2)], '请先登录'), page([], '', '安全验证'),
    { ok: false as const, code: 'BROWSER_HTTP_ERROR', message: 'restricted', httpStatus: 412 }]) {
    f.options.browser.execute = async () => response
    const diag = await readPublicLeisureWithDiag(f.options.browser, 'douyin', new AbortController().signal, [], new Set())
    assert.equal(diag.outcome, 'challenge')
    assert.equal(diag.attempts, 1)
    assert.equal(diag.items.length, 0)
  }
  f.options.search = async () => [hit(url(1)), hit(url(2))]
  f.options.browser.readDouyin = async target => {
    f.watched.push(target)
    return { ok: false, reason: '抖音要求登录或验证', caption: { url: target, text: caption } }
  }
  const service = createDouyinLeisure(f.options)
  assert.deepEqual(await service.browse({ topic }), [])
  assert.deepEqual(f.watched, [url(1)])
  const seed = f.queue.enqueue({ identity, url: url(3), source: 'schedule' })!
  f.queue.markWatched(seed.queueId, { summary: full })
  f.options.browser.douyinDirectory = async (_url, _signal, block) => { block?.(); return undefined }
  assert.deepEqual(await service.discover({ topic }), [])
  assert.deepEqual(f.outcomes, ['challenge', 'challenge'])
})

test('只保存可核实的抽帧和作者文案，均保留未看完状态，不写搜索摘要或完整观看', async t => {
  const f = fixture(t)
  f.options.search = async () => [hit(url(1)), hit(url(2))]
  f.options.browser.readDouyin = async target => target === url(1)
    ? { ok: true, frames: frames(target) }
    : { ok: false, reason: '未获得关键帧摘要', caption: { url: target, text: caption } }
  const archived: string[] = []
  f.options.archiveFrames = async video => archived.push(video.summary)
  const runs = createScheduledBrowseRuns(f.db, 'douyin', createDouyinLeisure(f.options).browse)
  t.after(runs.dispose)
  assert.equal(await runs.run({ identity, dateKey, blockId: 'read', topics: [topic], nowMs }), 2)
  const items = runs.forDateRange(identity, dateKey, dateKey)[0]!.items
  assert.deepEqual(items.map(item => item.source), ['douyin-frames', 'douyin-caption'])
  assert.match(items[0]!.summary, /未看完/u)
  assert.equal(items[1]!.summary, '【公开作品文案，未观看视频】' + caption)
  assert.doesNotMatch(JSON.stringify(items), /搜索摘要|搜索标题/u)
  assert.deepEqual(archived, [items[0]!.summary])
  assert.deepEqual(f.queue.list(identity), [])
})

test('图片模型超时、无有效输出或网络异常仍保留同页文案，模型拒绝或用户取消时停止', async t => {
  const f = fixture(t)
  f.options.browser.readDouyin = async target => ({ ok: true, frames: frames(target), caption: { url: target, text: caption } })
  for (const reason of ['超时', '空结果', '网络中断', 'HTTP 403', '取消']) {
    const controller = new AbortController()
    f.options.understandFrames = async (_frames, _signal, report) => {
      if (reason === '网络中断') throw Error('network')
      if (reason === '取消') controller.abort()
      report?.('视频模型' + reason)
      return undefined
    }
    const items = await createDouyinLeisure(f.options).browse({ topic, signal: controller.signal })
    assert.deepEqual(items.map(item => item.source), ['HTTP 403', '取消'].includes(reason) ? [] : ['douyin-caption'])
  }
  assert.deepEqual(f.queue.list(identity), [])
  assert.deepEqual(f.outcomes, [])
})

test('18:29 未读到内容，18:33 去重耗尽后备用查询找到新作品，成功回执阻止换平台', async t => {
  const f = fixture(t)
  f.options.browser.readDouyin = async target => {
    if (target === url(2)) return { ok: true, frames: frames(target) }
    return { ok: false, reason: '没有画面' }
  }
  f.options.search = async query => { f.queries.push(query); return [hit(query === backup ? url(2) : url(1))] }
  let rotations = 0
  const runs = createScheduledBrowseRuns(f.db, 'douyin', createDouyinLeisure(f.options).browse)
  t.after(runs.dispose)
  const slot = { identity, dateKey, blockId: 'evening', topics: [topic], nowMs, exhausted: async () => { rotations++ } }
  assert.equal(await runs.run(slot), 0)
  assert.equal(await runs.run({ ...slot, nowMs: nowMs + 239999 }), undefined)
  assert.equal(await runs.run({ ...slot, nowMs: nowMs + 240000 }), 1)
  assert.deepEqual(f.queries, [primary, primary, backup])
  assert.equal(rotations, 0)
  assert.deepEqual(runs.forDateRange(identity, dateKey, dateKey)[0]!.items.map(item => item.url), [url(2)])
})

test('两次都只有候选而未读到内容时保留原来的四分钟重试及换平台行为', async t => {
  const f = fixture(t)
  f.options.search = async q => [hit(q === backup ? url(2) : url(1))]
  f.options.browser.readDouyin = async () => ({ ok: false, reason: '未取得画面' })
  let rotations = 0
  const runs = createScheduledBrowseRuns(f.db, 'douyin', createDouyinLeisure(f.options).browse)
  t.after(runs.dispose)
  const slot = { identity, dateKey, blockId: 'empty', topics: [topic], nowMs, exhausted: async () => { rotations++ } }
  assert.equal(await runs.run(slot), 0)
  assert.equal(rotations, 0)
  assert.equal(await runs.run({ ...slot, nowMs: nowMs + 240000 }), 0)
  assert.equal(rotations, 1)
  assert.equal(f.queue.stats(identity).watched, 0)
  assert.equal(runs.forDateRange(identity, dateKey, dateKey)[0]?.items.length, 0)
})

test('无依据、错作品、元数据和短文案都不能产生回执', async t => {
  const f = fixture(t)
  for (const result of [
    { ok: false, reason: '无画面' },
    { ok: false, reason: '未看完', caption: { url: url(1), text: '短文案 #星空' } },
    { ok: false, reason: '未看完', caption: { url: url(2), text: caption } },
    { ok: true, frames: frames(url(2)) },
  ] as const) {
    f.options.browser.readDouyin = async () => result
    assert.deepEqual(await createDouyinLeisure(f.options).browse({ topic }), [])
  }
  f.options.browser.readDouyin = async () => ({ ok: true, frames: frames(url(1)) })
  const understand = f.options.understandFrames
  f.options.understandFrames = async (input, signal) => ({ ...(await understand(input, signal))!, mode: 'metadata-llm' })
  assert.deepEqual(await createDouyinLeisure(f.options).browse({ topic }), [])
})

test('备用搜索 so.douyin.com/video/detail 仅用唯一 aweme_id 规范化，去重且不传递作者参数', async t => {
  const f = fixture(t)
  const base = 'https://so.douyin.com/video/detail'
  const detail = base + '?author_id=123456&aweme_id=810001&awemeType=0'
  assert.equal(douyinBrowseTarget(detail), url(1))
  assert.equal(douyinBrowseTarget(base + '?aweme_id=7888888888888888888'), site + '/video/7888888888888888888')
  for (const bad of [base, base + '?author_id=810001', detail + '&aweme_id=810001', detail + '&aweme_id=810002',
    detail + '&%61weme_id=810003', detail + '&modal_id=810002', base + '?aweme_id=12345', base + '?aweme_id=' + '1'.repeat(25),
    base + '?aweme_id=810001abc', base + '?aweme_id=810001%20', detail.replace('https:', 'http:'),
    detail.replace('so.', 'www.'), detail.replace('so.', 'user@so.'), detail.replace('.com', '.com:9000'),
    detail.replace('.com', '.com.invalid'), detail.replace('detail?', 'detail/?'), detail.replace('detail?', 'details?')]) {
    assert.equal(douyinBrowseTarget(bad), undefined, bad)
  }
  f.options.search = async q => {
    f.queries.push(q)
    return q === primary ? [] : [detail, detail.replace('810001', '810002'), detail.replace('810001', '810003')].map(hit)
  }
  const items = await createDouyinLeisure(f.options).browse({ topic, seen: new Set([url(1)]) })
  assert.deepEqual(f.queries, [primary, backup])
  assert.deepEqual(f.watched, [url(2), url(3)])
  assert.deepEqual(items.map(item => item.url), [url(2), url(3)])
  assert.doesNotMatch(JSON.stringify([items, f.logs]), /author_id|awemeType|so\.douyin/u)
})

test('只接受可核实的官方链接和当前详情可见的唯一作者文案', () => {
  assert.equal(douyinBrowseTarget(hot + '?modal_id=810001'), url(1))
  for (const bad of [site + '/shipin/810001', site + '/login?modal_id=810001', url(1) + '?modal_id=810002',
    hot + '?modal_id=810001&modal_id=810002', url(1).replace('.com', '.com.example'), url(1).replace('https:', 'http:')]) {
    assert.equal(douyinBrowseTarget(bad), undefined)
  }
  const node = (innerText: string, excluded = false) => ({ innerText, closest: () => excluded ? {} : null,
    getBoundingClientRect: () => ({ width: 100, height: 50, top: 10, bottom: 60, left: 0, right: 100 }) })
  const nodes = [node(caption), node('评论不能当作品文案', true)]
  const read = (path: string) => runInNewContext('(' + visibleDouyinCaption.toString() + ')(path)', {
    path, location: new URL(url(1)), innerHeight: 600, innerWidth: 800,
    getComputedStyle: () => ({ visibility: 'visible' }), document: { querySelectorAll: () => nodes },
  })
  assert.equal(read('/video/810001'), caption)
  assert.equal(read('/video/810002'), undefined)
  nodes.push(node('多条文案不能猜归属'))
  assert.equal(read('/video/810001'), undefined)
  nodes.length = 0
  nodes.push(Object.assign(node('短标题'), { tagName: 'H1' }))
  assert.equal(read('/video/810001'), undefined)
  nodes.push(Object.assign(node(caption), { tagName: 'H1' }))
  assert.equal(read('/video/810001'), caption)
})

test('隔离播放器仅从唯一可见且未受保护的作品采至多四帧，专门请求保留原十二帧模式', async () => {
  const location = new URL(url(1))
  const video = {
    clientWidth: 360, clientHeight: 640, videoWidth: 1080, videoHeight: 1920, readyState: 4, duration: 60,
    isConnected: true, currentSrc: 'fixture', currentTime: 0, pause() {}, closest: () => null,
    getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 640, right: 360 }),
  }
  const canvas = {
    width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage() {}, fillText() {} }),
    toDataURL: () => 'data:image/jpeg;base64,' + jpeg.toString('base64'),
  }
  const sample = async (videos: unknown[], preview = true) => runInNewContext('(' + samplePublicPlayer.toString() + ')(input)', {
    input: preview ? { path: location.pathname, preview } : location.pathname,
    location, innerWidth: 800, innerHeight: 800, setTimeout: (resolve: () => void) => resolve(),
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
    document: { querySelectorAll: () => videos, querySelector: () => null, title: '测试画面', createElement: () => canvas },
  })
  const result = validateSamples(location.href, await sample([video]))
  assert.equal(result?.times.length, 4)
  assert.ok(canvas.width <= 960 && canvas.height <= 1124)
  assert.equal((await sample([video], false)).times.length, 12)
  assert.equal(await sample([{ ...video, mediaKeys: {} }]), undefined)
  assert.equal(await sample([video, { ...video }]), undefined)
  assert.equal(await sample([{ ...video, getBoundingClientRect: () => ({ top: 820, bottom: 1500, left: 0, right: 360 }) }]), undefined)
})
