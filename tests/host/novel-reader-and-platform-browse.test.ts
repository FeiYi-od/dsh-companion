import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { createBilibiliBrowse } from '../../src/host/dsh/bilibili-browse.ts'
import {
  createNovelReader,
  decodeNovelBuffer,
  splitNovelChapters,
  summarizeChapterExcerpt,
} from '../../src/host/dsh/novel-reader.ts'
import {
  DEFAULT_DOUYIN_PORT,
  DEFAULT_TIEBA_PORT,
  createDouyinBrowse,
  createTiebaBrowse,
  createXiaoheiheBrowse,
  createZhihuBrowse,
} from '../../src/host/dsh/platform-browse.ts'
import { createScheduledBrowseRuns } from '../../src/host/dsh/scheduled-browse-runs.ts'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'

test('decodeNovelBuffer 正确解码 UTF-8（含 BOM）与 GB18030 中文 TXT', () => {
  const sample = '第一章 星海初航\n微风拂过港湾灯塔。'
  const utf8 = new TextEncoder().encode(sample)
  const decodedUtf8 = decodeNovelBuffer(utf8)
  assert.equal(decodedUtf8.encoding, 'utf-8')
  assert.equal(decodedUtf8.text, sample)

  const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8])
  const decodedBom = decodeNovelBuffer(bomBytes)
  assert.equal(decodedBom.encoding, 'utf-8')
  assert.equal(decodedBom.text, sample)

  // GB18030/GBK bytes for "第一章 星海" (B5 DA D2 BB D5 C2 20 D0 C7 BA A3)
  const gbBytes = new Uint8Array([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xd0, 0xc7, 0xba, 0xa3])
  const decodedGb = decodeNovelBuffer(gbBytes)
  assert.equal(decodedGb.encoding, 'gb18030')
  assert.equal(decodedGb.text, '第一章 星海')
})

test('splitNovelChapters 按章回标题切分，并在无标题长文中按固定字数切片为多集', () => {
  const withHeaders = [
    '第一章 初遇灯塔',
    '海风吹拂着港湾，少年点亮了信号灯。'.repeat(8),
    '',
    '第2章 暗潮涌动',
    '潮水退去之后，礁石边露出了一块旧铜牌。'.repeat(8),
    '',
    '番外 守夜人的日记',
    '他在笔记本最后一页写下了一串坐标。'.repeat(8),
  ].join('\n')

  const chapters = splitNovelChapters(withHeaders)
  assert.equal(chapters.length, 3)
  assert.equal(chapters[0]?.title, '第一章 初遇灯塔')
  assert.equal(chapters[1]?.title, '第2章 暗潮涌动')
  assert.equal(chapters[2]?.title, '番外 守夜人的日记')
  assert.ok(summarizeChapterExcerpt(chapters[0]!).length > 0)
  assert.ok(summarizeChapterExcerpt(chapters[0]!).length <= 140)

  const plainLong = Array.from({ length: 180 }, (_, idx) => `第${String(idx + 1)}段：远方海雾里传来汽笛声，甲板上的灯光微微摇曳，船员们仔细核对航线图。`).join('\n\n')
  const episodes = splitNovelChapters(plainLong)
  assert.ok(episodes.length >= 2, `期望无标题长文切分为至少 2 集，实际 ${episodes.length}`)
  assert.equal(episodes[0]?.title, '第 1 集')
  assert.equal(episodes[1]?.title, '第 2 集')
})

test('createNovelReader 本地 TXT 入架、一次连看 3 集、同 blockId 幂等、读完自动标记 finished', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dshc-novel-local-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dataDir = join(dir, 'data')
  const downloadDir = join(dir, 'downloads')
  const workDir = join(dir, 'workspace')
  mkdirSync(join(workDir, 'novels'), { recursive: true })
  mkdirSync(downloadDir, { recursive: true })

  const policyStore = createStoragePolicyStore(dataDir)
  policyStore.update({ downloadDir, workDir, maxStorageGb: 1 })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const guard = createWorkspaceFsGuard({ getPolicy: () => policyStore.get(), db })
  guard.ensureRoots()

  const novelText = [1, 2, 3, 4, 5]
    .map((n) => `第${String(n)}章 航程阶段${String(n)}\n` + `这是第${String(n)}章的正文内容，风浪渐起，主角发现了藏在船舱里的线索。`.repeat(12))
    .join('\n\n')
  writeFileSync(join(workDir, 'novels', '星海漫游记.txt'), novelText, 'utf8')

  const reader = createNovelReader({ db, storageGuard: guard, now: () => Date.parse('2026-12-05T20:00:00+08:00') })
  t.after(() => reader.dispose())

  const shelf0 = reader.scanLocalNovels('demo:world')
  assert.equal(shelf0.length, 1)
  assert.equal(shelf0[0]?.title, '星海漫游记')
  assert.equal(shelf0[0]?.totalChapters, 5)
  assert.equal(shelf0[0]?.nextChapter, 0)

  const run1 = await reader.readNextEpisodes({
    identity: 'demo:world',
    day: '2026-12-05',
    blockId: 'blk-novel-1',
    chaptersPerSession: 3,
    allowOnlineSearch: false,
  })
  assert.ok(run1 !== undefined)
  assert.equal(run1.bookTitle, '星海漫游记')
  assert.equal(run1.fromChapter, 1)
  assert.equal(run1.toChapter, 3)
  assert.equal(run1.chaptersRead, 3)
  assert.equal(run1.chapterTitles.length, 3)
  assert.equal(run1.excerptNotes.length, 3)

  // Same blockId must be idempotent and NOT advance nextChapter again
  const run1Again = await reader.readNextEpisodes({
    identity: 'demo:world',
    day: '2026-12-05',
    blockId: 'blk-novel-1',
    chaptersPerSession: 3,
    allowOnlineSearch: false,
  })
  assert.equal(run1Again?.toChapter, 3)
  assert.equal(reader.listShelf('demo:world')[0]?.nextChapter, 3)

  // Second block reads remaining episodes 4..5 and marks finished
  const run2 = await reader.readNextEpisodes({
    identity: 'demo:world',
    day: '2026-12-06',
    blockId: 'blk-novel-2',
    chaptersPerSession: 3,
    allowOnlineSearch: false,
  })
  assert.ok(run2 !== undefined)
  assert.equal(run2.fromChapter, 4)
  assert.equal(run2.toChapter, 5)
  assert.equal(run2.chaptersRead, 2)
  assert.equal(reader.listShelf('demo:world')[0]?.status, 'finished')
  assert.equal(reader.forDateRange('demo:world', '2026-12-05', '2026-12-06').length, 2)
})

test('createNovelReader 联网搜索公开 TXT 下载受配额管控并拒绝内网 URL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dshc-novel-online-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dataDir = join(dir, 'data')
  const downloadDir = join(dir, 'downloads')
  const workDir = join(dir, 'workspace')
  mkdirSync(downloadDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const policyStore = createStoragePolicyStore(dataDir)
  policyStore.update({ downloadDir, workDir, maxStorageGb: 1 })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const guard = createWorkspaceFsGuard({ getPolicy: () => policyStore.get(), db })
  guard.ensureRoots()

  const onlineText = [1, 2, 3, 4]
    .map((n) => `第${String(n)}章 云端奇遇${String(n)}\n` + `在星空与海雾交界处，冒险小队发现了古老的信号塔。`.repeat(14))
    .join('\n\n')
  const fetched: string[] = []

  const reader = createNovelReader({
    db,
    storageGuard: guard,
    search: async () => [
      { url: 'http://127.0.0.1/private.txt', title: '内网测试', snippet: '应被拦截' },
      { url: 'https://books.example.com/public/cloud-tale.txt', title: '云端奇遇记 TXT', snippet: '公开短篇小说' },
    ],
    fetchText: async (url) => {
      fetched.push(url)
      return { url, bytes: new TextEncoder().encode(onlineText) }
    },
  })
  t.after(() => reader.dispose())

  // Private directUrl must be rejected
  const blocked = await reader.findAndAddOnlineNovel({
    identity: 'demo:world',
    directUrl: 'http://127.0.0.1/secret.txt',
  })
  assert.equal(blocked, undefined)
  assert.equal(fetched.length, 0)

  // Public search skips loopback and downloads valid public TXT
  const found = await reader.findAndAddOnlineNovel({
    identity: 'demo:world',
    query: '科幻奇遇',
  })
  assert.ok(found !== undefined)
  assert.equal(fetched.length, 1)
  assert.equal(fetched[0], 'https://books.example.com/public/cloud-tale.txt')
  assert.equal(found.totalChapters, 4)
})

test('createZhihuBrowse / createXiaoheiheBrowse 优先通道真实接口、离线回退搜索、支持 scheduledBrowseRuns 持久化', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const zhihuOnline = createZhihuBrowse({
    fetch: (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            items: [
              { title: '为什么现代终端工具越来越流行？', url: 'https://www.zhihu.com/question/123456', summary: '性能与可组合性讨论' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch,
  })
  const zhItems = await zhihuOnline({ dateKey: '2026-12-05', topics: ['编程开发'] })
  assert.equal(zhItems.length, 1)
  assert.equal(zhItems[0]?.title, '为什么现代终端工具越来越流行？')

  const xhhFallback = createXiaoheiheBrowse({
    fetch: (async () => { throw new Error('ECONNREFUSED') }) as typeof fetch,
    search: async () => [
      { title: '独立游戏新作试玩前瞻', url: 'https://www.xiaoheihe.cn/app/bbs/link/999', snippet: '玩法机制很有趣' },
    ],
  })
  const xhhItems = await xhhFallback({ dateKey: '2026-12-05', topics: ['独立游戏'] })
  assert.equal(xhhItems.length, 1)
  assert.equal(xhhItems[0]?.title, '独立游戏新作试玩前瞻')

  const offlineEmpty = createZhihuBrowse({
    fetch: (async () => { throw new Error('offline') }) as typeof fetch,
    search: async () => [],
  })
  assert.deepEqual(await offlineEmpty({ dateKey: '2026-12-05', topics: ['测试'] }), [])

  const zhRuns = createScheduledBrowseRuns(db, 'zhihu', zhihuOnline)
  const xhhRuns = createScheduledBrowseRuns(db, 'xiaoheihe', xhhFallback)
  t.after(() => { zhRuns.dispose(); xhhRuns.dispose() })

  const nowMs = Date.parse('2026-12-05T18:00:00+08:00')
  assert.equal(await zhRuns.run({ identity: 'demo:world', dateKey: '2026-12-05', blockId: 'blk-zh-1', nowMs, topics: ['编程'] }), 1)
  assert.equal(await xhhRuns.run({ identity: 'demo:world', dateKey: '2026-12-05', blockId: 'blk-xhh-1', nowMs, topics: ['游戏'] }), 1)
  assert.equal(zhRuns.forDateRange('demo:world', '2026-12-05', '2026-12-05')[0]?.items.length, 1)
  assert.equal(xhhRuns.forDateRange('demo:world', '2026-12-05', '2026-12-05')[0]?.items.length, 1)
})

test('createBilibiliBrowse 匹配编程/游戏/动漫/小说等人设主题', async () => {
  const queries: string[] = []
  const browse = createBilibiliBrowse({
    search: async (query) => {
      queries.push(query)
      return [{ url: 'https://www.bilibili.com/video/BV1xx411c7mD/', title: '开源项目实战分享', snippet: '' }]
    },
    read: async (bvid) => ({
      bvid,
      title: '开源项目实战分享',
      owner: '技术UP主',
      duration: '12:30',
      summary: '分享命令行与自动化技巧',
    }),
    list: async () => [],
  })

  const items = await browse({ dateKey: '2026-12-05', topics: ['写代码与开源工具', '独立游戏'] })
  assert.equal(items.length, 1)
  assert.ok(queries.some((q) => /编程|代码|开源|游戏/u.test(q)), `期望检索词匹配编程或游戏主题，实际: ${queries.join(' | ')}`)
})

test('scheduled browse runs keep and archive at most five items per slot', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const found = Array.from({ length: 7 }, (_, n) => ({ title: 'Article ' + n, url: 'https://example.org/articles/' + n }))
  let archived: readonly unknown[] = []
  const runs = createScheduledBrowseRuns(db, 'news', async () => found, (items) => { archived = items })
  const dateKey = '2026-12-07'
  const input = { identity: 'fixture', dateKey, blockId: 'slot', nowMs: Date.parse(dateKey + 'T12:00:00Z'), topics: [] }
  assert.equal(await runs.run(input), 5)
  assert.deepEqual(archived, found.slice(0, 5))
  assert.deepEqual(runs.forDateRange(input.identity, dateKey, dateKey)[0]?.items, found.slice(0, 5))
  assert.equal(await runs.run(input), undefined)
})

test('createDouyinBrowse 优先本机通道、校验公开域名、离线回退公开视频搜索', async () => {
  assert.equal(DEFAULT_DOUYIN_PORT, 6732)
  const seenUrls: string[] = []
  const seenTokens: string[] = []
  const channelBrowse = createDouyinBrowse({
    token: 'dy-tok',
    fetch: (async (url, init) => {
      seenUrls.push(String(url))
      seenTokens.push(new Headers(init?.headers).get('x-douyin-token') ?? '')
      return new Response(
        JSON.stringify({
          items: [
            { title: '城市漫步短片', url: 'https://www.douyin.com/video/7400000000001', summary: '街头夜景合集' },
            { title: '内网测试应过滤', url: 'http://127.0.0.1/secret', summary: 'bad' },
            { title: '外链域名应过滤', url: 'https://example.org/other', summary: 'bad' },
            { title: '短链视频', url: 'https://v.douyin.com/iAbCdEf/', summary: '轻松日常' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch,
  })
  const channelItems = await channelBrowse({ topics: ['城市摄影'] })
  assert.deepEqual(seenUrls, ['http://127.0.0.1:6732/recent?limit=8'])
  assert.deepEqual(seenTokens, ['dy-tok'])
  assert.equal(channelItems.length, 2)
  assert.equal(channelItems[0]?.source, 'douyin-channel')
  assert.equal(channelItems[1]?.url, 'https://v.douyin.com/iAbCdEf/')

  const searchQueries: string[] = []
  const fallbackBrowse = createDouyinBrowse({
    fetch: (async () => { throw new Error('ECONNREFUSED') }) as typeof fetch,
    search: async (query) => {
      searchQueries.push(query)
      return [
        { url: 'https://www.douyin.com/video/7400000000002', title: '手工微缩模型制作', snippet: '慢节奏治愈视频' },
        { url: 'https://www.douyin.com/video/7400000000002', title: '重复项应去重', snippet: 'dup' },
        { url: 'https://evil.example.com/phish', title: '非抖音域名应跳过', snippet: 'skip' },
        { url: 'https://v.douyin.com/xyz123/', title: '海边日落延时', snippet: '海岸风景' },
      ]
    },
  })
  const fallbackItems = await fallbackBrowse({ topic: '微缩模型' })
  assert.deepEqual(searchQueries, ['site:www.douyin.com/video 微缩模型'])
  assert.equal(fallbackItems.length, 2)
  assert.equal(fallbackItems[0]?.source, 'douyin-search')
  assert.equal(fallbackItems[1]?.url, 'https://v.douyin.com/xyz123/')
})

test('createTiebaBrowse 优先本机通道、附带双认证头、离线回退贴吧帖子搜索', async () => {
  assert.equal(DEFAULT_TIEBA_PORT, 6742)
  const seenUrls: string[] = []
  const seenHeaders: { token: string; auth: string }[] = []
  const channelBrowse = createTiebaBrowse({
    token: 'tb-tok',
    fetch: (async (url, init) => {
      seenUrls.push(String(url))
      const h = new Headers(init?.headers)
      seenHeaders.push({ token: h.get('x-tieba-token') ?? '', auth: h.get('authorization') ?? '' })
      return new Response(
        JSON.stringify({
          data: {
            items: [
              { title: '像素游戏引擎入门贴', url: 'https://tieba.baidu.com/p/900000001', summary: '从零搭瓦片地图' },
              { title: '非贴吧域名应跳过', url: 'https://example.org/p/123', summary: 'bad' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch,
  })
  const channelItems = await channelBrowse({ topics: ['独立游戏'] })
  assert.deepEqual(seenUrls, ['http://127.0.0.1:6742/recent'])
  assert.deepEqual(seenHeaders, [{ token: 'tb-tok', auth: 'Bearer tb-tok' }])
  assert.equal(channelItems.length, 1)
  assert.equal(channelItems[0]?.source, 'tieba-channel')

  const searchQueries: string[] = []
  const fallbackBrowse = createTiebaBrowse({
    fetch: (async () => { throw new Error('offline') }) as typeof fetch,
    search: async (query) => {
      searchQueries.push(query)
      return [
        { url: 'https://tieba.baidu.com/p/900000002', title: '机械键盘轴体讨论', snippet: '手感对比' },
        { url: 'http://127.0.0.1/p/1', title: '内网地址跳过', snippet: 'skip' },
        { url: 'https://tieba.baidu.com/p/900000003', title: '键盘客制化指南', snippet: '组装经验' },
      ]
    },
  })
  const fallbackItems = await fallbackBrowse({ topic: '机械键盘' })
  assert.deepEqual(searchQueries, ['site:tieba.baidu.com/p 机械键盘'])
  assert.equal(fallbackItems.length, 2)
  assert.equal(fallbackItems[0]?.source, 'tieba-search')
  assert.equal(fallbackItems[1]?.url, 'https://tieba.baidu.com/p/900000003')
})
