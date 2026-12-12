import assert from 'node:assert/strict'
import test from 'node:test'
import { createPublicWeb } from '../../src/host/dsh/public-web.ts'
import { createRestNews } from '../../src/host/dsh/rest-news.ts'

const china = 'https://www.chinanews.com.cn/rss/scroll-news.xml'
const kr = 'https://36kr.com/feed'
const sspai = 'https://sspai.com/feed'
const ithome = 'https://www.ithome.com/rss/'

test('news merges concurrent feeds and keeps five diverse, fresh, canonical articles', async () => {
  const fresh = Date.now()
  const link = (title: string, url: string, publishedAt = fresh) => ({ title, url, publishedAt })
  const started: string[] = []
  const opened: string[] = []
  const body = '科研团队分享了观测数据和分析结果。'.repeat(50)
  const chinaUrl = 'https://www.chinanews.com.cn/gn/2026/12-07/1.shtml'
  const data = new Map([
    [china, [
      link('旧报道', '/gn/2026/11-20/99.shtml', fresh - 4 * 86_400_000),
      link('深海 生态！', 'http://chinanews.com/gn/2026/12-07/1.shtml?utm_source=rss#top', NaN),
      link('同网址的标题', chinaUrl),
      link('湿地迁徙观测', '/gn/2026/12-07/2.shtml'),
      link('南极深冰芯研究', '/gn/2026/12-07/3.shtml'),
    ]],
    [kr, [
      link('深海生态', 'https://36kr.com/p/999'),
      link('新一代低功耗芯片', 'https://www.36kr.com/p/11?from=rss'),
      link('开源模型的新进展', '/p/12'),
      link('随手一条', '/p/13'),
    ]],
    [ithome, [
      link('内网', 'http://127.0.0.1/0/1/2.htm'),
      link('外部主机', 'https://ithome.com.example.org/0/1/2.htm'),
      link('其他来源的白名单域', 'https://36kr.com/p/10'),
      link('不合规路径', 'https://www.ithome.com/other/1/2.htm'),
      link('月球采样设备', 'https://ithome.com/0/1/2.htm?x=y'),
    ]],
  ])
  const browse = createRestNews({
    async rssLinks(feed, proxy) {
      assert.equal(proxy, 'configured-proxy')
      started.push(feed)
      await Promise.resolve()
      assert.equal(started.length, 4)
      if (feed === sspai) throw new Error('feed unavailable')
      return data.get(feed) ?? []
    },
    async open(url) {
      opened.push(url)
      return { url, title: '报道 ' + opened.length, text: body }
    },
  }, () => 'configured-proxy')
  const items = await browse({ signal: new AbortController().signal })
  assert.deepEqual(started, [china, kr, sspai, ithome])
  assert.deepEqual(opened, [chinaUrl, 'https://36kr.com/p/11', 'https://www.ithome.com/0/1/2.htm',
    'https://www.chinanews.com.cn/gn/2026/12-07/2.shtml', 'https://36kr.com/p/12'])
  assert.deepEqual(items.map(({ source }) => source), ['中国新闻网', '36氪', 'IT之家', '中国新闻网', '36氪'])
  assert.ok(items.every(({ summary, fullText }) => summary === body.slice(0, 320) && fullText === body))
})

test('news permits valid same-source redirects and blocks off-source redirects before DNS', async () => {
  const resolved: string[] = []
  const requests: string[] = []
  const web = createPublicWeb({
    resolve: async (domain) => {
      resolved.push(domain)
      return [{ address: '93.184.216.34', family: 4 }]
    },
    request: async (url) => {
      requests.push(url.href)
      if (url.href === sspai) {
        return { status: 200, type: 'application/xml', text: '<rss><channel>' +
          [1, 2, 3].map((id) => '<item><title>Distinct topic ' + id + '</title><link>https://sspai.com/post/' + id +
            '</link><pubDate>' + new Date().toUTCString() + '</pubDate></item>').join('') + '</channel></rss>' }
      }
      if (url.href === kr) return { status: 302, type: '', text: '', location: 'https://external.example/feed' }
      if (url.pathname === '/post/1') return { status: 302, type: '', text: '', location: 'https://external.example/post/4' }
      if (url.pathname === '/post/2') return { status: 302, type: '', text: '', location: 'https://sspai.com/other' }
      if (url.href === 'https://sspai.com/post/3') {
        return { status: 302, type: '', text: '', location: 'https://www.sspai.com/post/30' }
      }
      if (url.pathname === '/post/30') {
        return { status: 200, type: 'text/html', text: '<title>桌面工具如何归档资料</title><main>' +
          '有据可查的正文。'.repeat(22) + '</main>' }
      }
      return { status: 503, type: '', text: '' }
    },
  })
  const items = await createRestNews(web, () => '')({ signal: new AbortController().signal })
  assert.deepEqual(items.map(({ url, source }) => ({ url, source })), [{ url: 'https://sspai.com/post/30', source: '少数派' }])
  assert.ok(resolved.includes('www.sspai.com'))
  assert.ok(!resolved.includes('external.example'))
  assert.ok(!requests.includes('https://sspai.com/other'))
})
