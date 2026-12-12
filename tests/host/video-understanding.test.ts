import assert from 'node:assert/strict'
import test from 'node:test'

import { createVideoUnderstanding, extractKeyPoints } from '../../src/host/dsh/video-understanding.ts'

const bvid = 'BV1AB2CD3EF4'
const at = '2030-04-05T06:07:08.000Z'
const title = '纸桥承重实验'
const author = '示例作者'
const cover = 'https://images.example.org/cover.png'
const storyboard = 'https://images.example.org/storyboard.png'
const port = 31234
const token = 'fixture-token'
const loopback = ['127', '0', '0', '1'].join('.')
const origin = `http://${loopback}:${port}`
const inspect = `${origin}/video/inspect?bvid=${bvid}`
const view = `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`
const shots = `https://api.bilibili.com/x/player/videoshot?bvid=${bvid}&index=1`
function pngBytes(width = 2, height = 2): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.byteLength, 0)
    head.write(type, 4, 'ascii')
    // 校验只解析结构，不验证 CRC；补零即可构造合法的最小 PNG。
    return Buffer.concat([head, Buffer.from(data), Buffer.alloc(4)])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const png = pngBytes()
const summary = '实验比较平纸与折叠纸桥的承重表现，通过逐步加重观察桥面形变。\n- 平纸桥面首先在跨中下弯。\n- 折叠边缘后，桥面可以承受更大的载荷。\n- 两次实验保持支点间距一致。'
const subtitle = '开场先展示两组实验支点。'.repeat(350) + '中段开始逐步放置砝码并观察桥面。'.repeat(350) + '结尾对照两组数据并解释结果。'.repeat(350)
const localData = { title, author, durationSec: 230, aid: 100, cid: 200, category: '实验', cover,
  description: '比较平纸和折纸作为桥面时的承载能力。', duration: 230,
  // 分P 各自的 cid / 时长：选中哪一 P，cid 与 durationSec 就必须来自同一 P。
  pages: [{ cid: 200, part: '纸桥制作', duration: 230 }, { cid: 222, part: '逐步加载', duration: 185 }],
  danmakuSamples: [{ text: '注意跨中形变' }], topComments: [{ message: '可以改变两支点间距再试一次' }] }

test('完整字幕优先交给文本模型，提示保留全片首中尾，跳过图像', async (t) => {
  const fetch = t.mock.fn<typeof globalThis.fetch>(async (url, init) => {
    assert.equal(url, inspect)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('x-bilibili-token'), token)
    assert.equal(headers.get('Authorization'), null)
    return Response.json({ data: { ...localData, subtitleText: subtitle, storyboardUrls: [storyboard] } })
  })
  const summarizeText = t.mock.fn(async ({ prompt }: { prompt: string }) => {
    const sampled = prompt.split('[字幕]\n')[1]?.split('\n\n[补充资料]')[0] ?? ''
    assert.ok(sampled.length <= 6000)
    for (const part of ['开场', '中段', '结尾', '节选']) assert.ok(sampled.includes(part))
    return summary
  })
  const describeImage = t.mock.fn(async () => summary)
  const { understandBilibiliVideo } = createVideoUnderstanding({ fetch, summarizeText, describeImage,
    bilibiliEndpoint: () => ({ port, token }), now: () => Date.parse(at) })
  assert.deepEqual(await understandBilibiliVideo(bvid), {
    platform: 'bilibili', bvid, aid: 100, cid: 200, url: `https://www.bilibili.com/video/${bvid}/`, title, author,
    duration: '3:50', durationSec: 230, category: '实验', mode: 'subtitle-llm', modeLabel: '完整字幕总结',
    summary, keyPoints: extractKeyPoints(summary), subtitleUsed: true, visionUsed: false, watchedAt: at,
    recordedToHistory: false,
    transcript: subtitle,
    archiveEvidence: '简介：比较平纸和折纸作为桥面时的承载能力。\n分集：纸桥制作、逐步加载\n弹幕：注意跨中形变\n评论：可以改变两支点间距再试一次',
  })
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(summarizeText.mock.callCount(), 1)
  assert.equal(describeImage.mock.callCount(), 0)
})

test('文本模型缺失、报错或只返回链接时，从字幕直接摘录', async (t) => {
  const describeImage = t.mock.fn(async () => summary)
  for (const summarizeText of [undefined, async () => { throw new Error('test') }, async () => cover]) {
    const { understandBilibiliVideo } = createVideoUnderstanding({
      fetch: async () => Response.json({ ...localData, subtitleText: subtitle, storyboardUrls: [storyboard] }),
      bilibiliEndpoint: () => ({ port }), summarizeText, describeImage,
    })
    const result = await understandBilibiliVideo(bvid)
    assert.equal(result?.mode, 'subtitle-extract')
    assert.equal(result?.subtitleUsed, true)
    assert.equal(result?.visionUsed, false)
    assert.ok(result.summary.length <= 400)
    assert.equal(result.keyPoints.length, 3)
    assert.match(result.summary, /开场[\s\S]+中段[\s\S]+结尾/u)
  }
  assert.equal(describeImage.mock.callCount(), 0)
})

test('本地频道离线时使用公开稿件与 videoshot，优先用独立视觉模型理解分镜', async (t) => {
  const fetch = t.mock.fn<typeof globalThis.fetch>(async (url, init) => {
    if (url === inspect) throw new Error('offline')
    assert.equal(new Headers(init?.headers).get('Authorization'), null)
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'error')
    if (url === view) return Response.json({ code: 0, data: {
      ...localData, author: undefined, owner: { name: author }, duration: 230, durationSec: undefined, pic: cover, cover: undefined,
    } })
    if (url === shots) return Response.json({ code: 0, data: { image: [storyboard.replace('https:', '')] } })
    assert.equal(url, storyboard)
    return new Response(png)
  })
  const describeImage = t.mock.fn(async ({ bytes, prompt }: { bytes: Uint8Array; prompt: string }) => {
    assert.deepEqual([...bytes], [...png])
    assert.match(prompt, /关键帧时间轴拼图[\s\S]+逐步加载/u)
    return summary
  })
  const result = await createVideoUnderstanding({ fetch, describeImage, bilibiliEndpoint: () => ({ port, token }) }).understandBilibiliVideo(bvid)
  assert.equal(result?.mode, 'vision-storyboard')
  assert.equal(result?.summary, summary)
  assert.equal(result?.author, author)
  assert.equal(result?.duration, '3:50')
  assert.equal(result?.visionUsed, true)
  assert.equal(result?.subtitleUsed, false)
  assert.equal(fetch.mock.callCount(), 4)
  assert.equal(describeImage.mock.callCount(), 1)
})

test('videoshot 为空时使用公开稿件封面', async (t) => {
  const fetch = t.mock.fn<typeof globalThis.fetch>(async (url) => {
    if (url === view) return Response.json({ code: 0, data: { title, pic: cover } })
    if (url === shots) return Response.json({ code: 0, data: { image: [] } })
    assert.equal(url, cover)
    return new Response(png)
  })
  const describeImage = t.mock.fn(async ({ prompt }: { prompt: string }) => {
    assert.match(prompt, /这是视频封面/u)
    return summary
  })
  const result = await createVideoUnderstanding({ fetch, describeImage }).understandBilibiliVideo(bvid)
  assert.equal(result?.mode, 'vision-cover')
  assert.equal(result?.visionUsed, true)
  assert.equal(describeImage.mock.callCount(), 1)
  assert.equal(fetch.mock.callCount(), 3)
})

test('跳过非公开图像、超限图像和错误文件头，归纳简介、分集、弹幕和评论', async (t) => {
  for (const badImage of [`https://${loopback}/private.png`, 'http://images.example.org/insecure.png', storyboard]) {
    const describeImage = t.mock.fn(async () => summary)
    const fetch = t.mock.fn<typeof globalThis.fetch>(async (url) => {
      if (url === inspect) return Response.json({ ...localData, storyboardUrls: [badImage] })
      if (url === storyboard) return new Response(png, { headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) } })
      assert.equal(url, cover)
      return new Response('<html>not an image</html>')
    })
    const result = await createVideoUnderstanding({ fetch, describeImage, bilibiliEndpoint: () => ({ port }) }).understandBilibiliVideo(bvid)
    assert.equal(result?.mode, 'metadata-fallback')
    assert.equal(result?.keyPoints.length, 4)
    assert.match(result.summary, /简介[\s\S]+分集[\s\S]+弹幕看点[\s\S]+评论看点/u)
    assert.equal(describeImage.mock.callCount(), 0)
    assert.equal(fetch.mock.callCount(), badImage === storyboard ? 3 : 2)
  }
})

test('多 P 观看记录转发 page/cid/progressSec，并准确回传上报状态', async (t) => {
  const selectedCid = 222
  const cases = [
    { response: { recorded: true, reportedToBilibili: true }, reportUpstream: true,
      recorded: true, reported: true, status: 'confirmed' },
    { response: { recorded: true, reportedToBilibili: false }, reportUpstream: true,
      recorded: true, reported: false, status: 'failed' },
    { response: { recorded: true, reportedToBilibili: false }, reportUpstream: false,
      recorded: true, reported: false, status: 'skipped' },
    { response: { recorded: false, reportedToBilibili: false }, reportUpstream: true,
      recorded: false, reported: false, status: 'failed' },
  ] as const
  for (const item of cases) {
    const fetched: string[] = []
    const fetch = t.mock.fn<typeof globalThis.fetch>(async (url, init) => {
      fetched.push(String(url))
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('x-bilibili-token'), token)
      assert.equal(headers.get('Authorization'), null)
      if (url === `${origin}/video/inspect?bvid=${bvid}&page=2`) {
        return Response.json({ data: { ...localData, cid: selectedCid, subtitleText: subtitle } })
      }
      assert.equal(url, `${origin}/history/record`)
      assert.equal(init?.method, 'POST')
      assert.equal(init?.redirect, 'error')
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      assert.equal(body['bvid'], bvid)
      assert.equal(body['title'], title)
      assert.equal(body['page'], 2)
      assert.equal(body['cid'], selectedCid)
      // 选中 P2：时长必须跟着 cid 走，不能拿 P1 的 230。
      assert.equal(body['durationSec'], 185)
      // 有完整字幕 = 实际看完这一 P 的全片。
      assert.equal(body['progressSec'], 185)
      assert.equal(body['reportToBilibili'], item.reportUpstream)
      assert.equal(body['reportUpstream'], item.reportUpstream)
      return Response.json(item.response)
    })
    const result = await createVideoUnderstanding({ fetch, bilibiliEndpoint: () => ({ port, token }),
      now: () => Date.parse(at) }).understandBilibiliVideo(bvid, {
      recordWatch: true, page: 2, reportUpstream: item.reportUpstream,
    })
    assert.equal(fetched[0], `${origin}/video/inspect?bvid=${bvid}&page=2`)
    assert.equal(fetched[1], `${origin}/history/record`)
    assert.equal(result?.recordedToHistory, item.recorded)
    assert.equal(result?.reportedToBilibili, item.reported)
    assert.equal(result?.reportStatus, item.status)
  }
})

/*
 * 通道（dsh-channel-bilibili 0.1.7+）把结果包在 `data` 里。
 *
 * 以前这里直接读顶层 `recorded` / `localCommitted` / `reportStatus`，
 * 于是真实通道的每一条回复都被读成 undefined —— 默认成 unknown、甚至误报"已记入历史"。
 * 下面这组用例锁住三件事：拆包、字段如实映射、缺字段时不编造。
 */
test('通道回复包在 data 里时照样拆包，上报状态如实映射（不再默认 unknown）', async (t) => {
  const cases = [
    // 通道明确回报：照抄。
    { payload: { ok: true, data: { recorded: true, localCommitted: true, reportedToBilibili: true, reportStatus: 'confirmed' } },
      recorded: true, reported: true, status: 'confirmed' },
    { payload: { ok: true, data: { recorded: true, localCommitted: true, reportedToBilibili: false, reportStatus: 'failed' } },
      recorded: true, reported: false, status: 'failed' },
    // 申请了上报但通道明确说没做（比如无 cookie）：skipped，不是 failed。
    { payload: { ok: true, data: { recorded: true, localCommitted: true, reportedToBilibili: false, reportStatus: 'skipped' } },
      recorded: true, reported: false, status: 'skipped' },
    /*
     * 通道只说了 localCommitted、什么都没说上报：不能报成功。
     * 以前这里落到 `'unknown'`；现在按"未确认"记 failed，并明说没上报。
     */
    { payload: { ok: true, data: { recorded: true, localCommitted: true } },
      recorded: true, reported: false, status: 'failed' },
    // 本地都没落库：recordedToHistory 必须是 false，绝不能因为"ok: true"就当成成功。
    { payload: { ok: true, data: { recorded: true, localCommitted: false, reportedToBilibili: false, reportStatus: 'failed' } },
      recorded: false, reported: false, status: 'failed' },
    /*
     * 老版本通道不认识 data 包：顶层形状必须继续兼容。
     * 没有 reportStatus 但有 reportedToBilibili: true → 由它推出 confirmed。
     */
    { payload: { recorded: true, reportedToBilibili: true },
      recorded: true, reported: true, status: 'confirmed' },
  ] as const
  for (const item of cases) {
    const fetch = t.mock.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).startsWith(`${origin}/video/inspect`)) {
        return Response.json({ data: { ...localData, cid: 222, subtitleText: subtitle } })
      }
      assert.equal(url, `${origin}/history/record`)
      return Response.json(item.payload)
    })
    const result = await createVideoUnderstanding({ fetch, bilibiliEndpoint: () => ({ port, token }),
      now: () => Date.parse(at) }).understandBilibiliVideo(bvid, { recordWatch: true, page: 2 })
    assert.equal(result?.recordedToHistory, item.recorded, JSON.stringify(item.payload))
    assert.equal(result?.reportedToBilibili, item.reported, JSON.stringify(item.payload))
    assert.equal(result?.reportStatus, item.status, JSON.stringify(item.payload))
    // `'unknown'` 已经不在类型里了；再断言一次，防止有人把它加回来。
    assert.notEqual(result?.reportStatus as string, 'unknown')
  }
})

/*
 * 公开回退拿到的是 `pages` 数组之外的形状（只有标题字符串）时，
 * 无法确认 P2 的 cid（顶层 cid 永远是 P1 的）—— 必须整条跳过写回，
 * 绝不能把 P1 的 cid 记在 P2 名下。
 */
test('公开回退无法确认所请求的分 P 时不写观看记录，也不谎报成功', async (t) => {
  const fetched: string[] = []
  const fetch = t.mock.fn<typeof globalThis.fetch>(async (url) => {
    fetched.push(String(url))
    if (String(url).startsWith(`${origin}/video/inspect`)) throw new Error('offline')
    if (url === view) {
      // 只有 P1 的顶层 cid，pages 里只有标题 —— 没有可核对的 P2 cid。
      return Response.json({ code: 0, data: { ...localData, pages: ['纸桥制作', '逐步加载'] } })
    }
    if (String(url).startsWith('https://api.bilibili.com/x/player/videoshot')) {
      return Response.json({ code: 0, data: { image: [] } })
    }
    return new Response(png)
  })
  const result = await createVideoUnderstanding({ fetch, bilibiliEndpoint: () => ({ port, token }),
    now: () => Date.parse(at) }).understandBilibiliVideo(bvid, { recordWatch: true, page: 2, reportUpstream: true })
  assert.ok(result)
  assert.equal(fetched.includes(`${origin}/history/record`), false, '无法确认分P 时不能上报')
  assert.equal(result.recordedToHistory, false)
  // 请求了上报却没发出去：如实记 failed（而不是 skipped —— 用户以为记上了）。
  assert.equal(result.reportStatus, 'failed')
})

test('首张分镜 404 时回退第二张分镜，并把 CDN http 规范成 https', async (t) => {  const first = 'http://i0.hdslb.com/bfs/storyboard/first.png'
  const second = 'https://i1.hdslb.com/bfs/storyboard/second.png'
  const fetch = t.mock.fn<typeof globalThis.fetch>(async (url) => {
    if (url === inspect) return Response.json({ ...localData, storyboardUrls: [first, second] })
    if (url === 'https://i0.hdslb.com/bfs/storyboard/first.png') return new Response(null, { status: 404 })
    if (url === second) return new Response(png)
    throw new Error(`unexpected image request: ${String(url)}`)
  })
  const describeImage = t.mock.fn(async () => summary)
  const result = await createVideoUnderstanding({ fetch, describeImage, bilibiliEndpoint: () => ({ port, token }) })
    .understandBilibiliVideo(bvid)
  assert.equal(result?.mode, 'vision-storyboard')
  assert.equal(result?.summary, summary)
  assert.equal(describeImage.mock.callCount(), 1)
  assert.equal(fetch.mock.callCount(), 3)
})

test('截断或像素尺寸超过 4096 的图片在调用视觉模型前被拒绝', async (t) => {
  const truncated = png.subarray(0, 20)
  const oversized = pngBytes(4097, 2)
  for (const badImage of [truncated, oversized]) {
    const fetch = t.mock.fn<typeof globalThis.fetch>(async (url) => {
      if (url === inspect) return Response.json({ ...localData, storyboardUrls: [storyboard] })
      if (url === storyboard || url === cover) return new Response(badImage)
      throw new Error(`unexpected image request: ${String(url)}`)
    })
    const describeImage = t.mock.fn(async () => summary)
    const result = await createVideoUnderstanding({ fetch, describeImage, bilibiliEndpoint: () => ({ port, token }) })
      .understandBilibiliVideo(bvid)
    assert.equal(result?.mode, 'metadata-fallback')
    assert.equal(describeImage.mock.callCount(), 0)
  }
})

test('拒绝无效视频标识与取消请求，公开详情缺失时可使用公开标题回退', async (t) => {
  const fetch = t.mock.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }))
  const { understandBilibiliVideo } = createVideoUnderstanding({ fetch })
  assert.equal(await understandBilibiliVideo('BVinvalid'), undefined)
  assert.equal(await understandBilibiliVideo(bvid, { signal: AbortSignal.abort() }), undefined)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(await understandBilibiliVideo(bvid), undefined)
  const result = await understandBilibiliVideo(bvid, { fallbackTitle: title, fallbackAuthor: author })
  assert.equal(result?.title, title)
  assert.equal(result?.author, author)
  assert.equal(result?.mode, 'metadata-fallback')
  assert.doesNotMatch(result.summary, /https?:/u)
})

test('抖音视频使用文案生成摘要，链接与无证据输入不会进入摘要', async (t) => {
  const summarizeText = t.mock.fn(async ({ prompt }: { prompt: string }) => {
    assert.match(prompt, /两组实验支点/u)
    assert.doesNotMatch(prompt, /https?:/u)
    return `${summary}\nhttps://example.org/source`
  })
  const describeImage = t.mock.fn(async () => summary)
  const { understandExternalVideo } = createVideoUnderstanding({ summarizeText, describeImage })
  const input = { platform: 'douyin' as const, title, url: 'https://www.douyin.com/video/fixture', coverUrl: cover }
  const result = await understandExternalVideo({ ...input, text: `${subtitle} ${input.url}` })
  assert.equal(result?.platform, 'douyin')
  assert.equal(result?.mode, 'metadata-llm')
  assert.equal(result?.summary, summary)
  assert.equal(result?.keyPoints.length, 3)
  assert.equal(describeImage.mock.callCount(), 0)
  assert.equal(await understandExternalVideo({ ...input, coverUrl: undefined, text: input.url }), undefined)
  assert.equal(summarizeText.mock.callCount(), 1)
})

test('外部视频文案稀少时可以通过封面理解', async (t) => {
  const describeImage = t.mock.fn(async ({ prompt }: { prompt: string }) => {
    assert.match(prompt, /封面[\s\S]+纸桥实拍/u)
    return summary
  })
  const { understandExternalVideo } = createVideoUnderstanding({ describeImage, fetch: async (url, init) => {
    assert.equal(url, cover)
    assert.equal(init?.credentials, 'omit')
    return new Response(png)
  } })
  const result = await understandExternalVideo({ platform: 'web', url: 'https://example.org/video', title, text: '纸桥实拍', coverUrl: cover })
  assert.equal(result?.mode, 'vision-cover')
  assert.equal(result?.summary, summary)
  assert.equal(describeImage.mock.callCount(), 1)
})

test('要点提取识别常见列表符号，去重并限制为八条', () => {
  assert.deepEqual(extractKeyPoints('概述\n- 一\n• 二\n1. 三\n· 四\n2、五\n- 一\n* 六\n- 七\n- 八\n- 九'),
    ['一', '二', '三', '四', '五', '六', '七', '八'])
})
