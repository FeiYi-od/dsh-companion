import assert from 'node:assert/strict'
import test from 'node:test'
import type { VideoBrief } from '../../src/core/media/bilibili-video.ts'
import { createBilibiliBrowse } from '../../src/host/dsh/bilibili-browse.ts'

const first = 'BV1xx411c7mD'
const second = 'BV1xx411c7mE'
const third = 'BV1xx411c7mF'
const page = (id: string) => `https://www.bilibili.com/video/${id}/`
const hit = (url: string) => ({ url, title: '搜索标题', snippet: '搜索摘要不应记录为内容' })
const detail = (bvid: string): VideoBrief => ({
  bvid, title: `视频 ${bvid}`, owner: '合成 UP 主', duration: '01:23', summary: '经详情接口确认的简介', parts: [],
})

test('B 站选片只发送固定兴趣主题，来源去重后验证公开视频和标题', async () => {
  const queries: string[] = []
  const lookedUp: string[] = []
  const browse = createBilibiliBrowse({
    async search(query) {
      queries.push(query)
      return [
        hit(`https://bilibili.com.evil.invalid/video/${third}/`),
        hit(`https://u@www.bilibili.com/video/${third}/`),
        hit(`http://www.bilibili.com/video/${third}/`),
        hit(`https://www.bilibili.com/video/${third}/extra`),
        hit(`${page(first)}?from=search#top`), hit(page(first)), hit(page(second)), hit(page(third)),
      ]
    },
    async read(bvid) { lookedUp.push(bvid); return detail(bvid) },
  })
  const items = await browse({ dateKey: '2026-12-03', topics: ['计划在博物馆修复纸张，内部标记 FLAG-private'] })
  assert.equal(queries[0], 'site:www.bilibili.com/video 纸质文物 修复 装裱')
  assert.ok(queries.every((query) => !query.includes('FLAG-private')))
  assert.deepEqual(lookedUp, [first, second])
  assert.deepEqual(items.map(({ url, title, author, duration, evidence }) => [url, title, author, duration, evidence]), [
    [page(first), '视频 ' + first, '合成 UP 主', '01:23', 'metadata'],
    [page(second), '视频 ' + second, '合成 UP 主', '01:23', 'metadata'],
  ])
  assert.equal(items[0]?.summary, '经详情接口确认的简介')
  assert.match(items[0]?.disclosure ?? '', /标题、简介/u)
})

test('匹配兴趣轮换，搜索失效才使用公开列表，并跳过详情不匹配的视频', async () => {
  const queries: string[] = []
  let listed = 0
  const browse = createBilibiliBrowse({
    async search(query) { queries.push(query); return [] },
    async list() { listed += 1; return [hit(page(first)), hit(page(second)), hit(page(third))] },
    async read(bvid) {
      if (bvid === first) return detail('BV1xx411c7mG')
      if (bvid === second) return undefined
      return detail(bvid)
    },
  })
  const topics = ['文物修复', '摄影旅行']
  const dayOne = await browse({ dateKey: '2026-12-03', topics })
  const dayTwo = await browse({ dateKey: '2026-12-04', topics })
  assert.notEqual(queries[0], queries[2])
  assert.equal(listed, 2)
  assert.deepEqual(dayOne.map(({ bvid, topic }) => [bvid, topic]), [[third, '公开列表']])
  assert.deepEqual(dayTwo, dayOne)
  assert.deepEqual(await browse({ dateKey: '2026-02-31', topics }), [])
  assert.equal(queries.length, 4)
})

test('取消中的浏览停止读取后续视频，并跳过公开列表', async () => {
  const controller = new AbortController()
  let read = 0
  const browse = createBilibiliBrowse({
    async search() { return [hit(page(first)), hit(page(second))] },
    async read() {
      read += 1
      controller.abort()
      return await new Promise<VideoBrief>(() => {})
    },
    async list() { assert.fail('取消后不得调用公开列表') },
  })
  assert.deepEqual(await browse({ dateKey: '2026-12-03', topics: [], signal: controller.signal }), [])
  assert.equal(read, 1)
})

test('默认公开列表使用固定匿名地址，一页内只接受合法 BV 号', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, _options?: RequestInit) =>
    Response.json({ code: 0, data: { list: [{ bvid: 'BV1xx411c7mD/extra' }, { bvid: second }] } }))
  const lookedUp: string[] = []
  const browse = createBilibiliBrowse({
    async search() { return [] },
    async read(bvid) { lookedUp.push(bvid); return detail(bvid) },
  })
  const selected = await browse({ dateKey: '2026-12-03', topics: [] })
  assert.equal(fetch.mock.callCount(), 1)
  const [url, request] = fetch.mock.calls[0]?.arguments ?? []
  assert.equal(url, 'https://api.bilibili.com/x/web-interface/popular?ps=12&pn=1')
  assert.equal(request?.redirect, 'error')
  assert.equal(request?.credentials, 'omit')
  assert.equal(new Headers(request?.headers).has('cookie'), false)
  assert.deepEqual(lookedUp, [second])
  assert.equal(selected[0]?.url, page(second))
})
