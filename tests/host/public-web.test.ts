import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createPublicWeb } from '../../src/host/dsh/public-web.ts'
import { createSearchConfigStore, DEFAULT_SEARCH_CONFIG, searchConfigForPanel } from '../../src/host/dsh/search-config.ts'
import { createWebStudy, deriveCuriosityQueries } from '../../src/host/dsh/web-study.ts'

test('public reader screens DNS replies and rechecks redirect destinations', async () => {
  const requests: string[] = []
  const web = createPublicWeb({
    resolve: async (domain) => domain === 'mixed.example'
      ? [{ address: '93.184.216.34', family: 4 }, { address: '192.168.2.4', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }],
    request: async (url, address) => {
      requests.push(url.pathname)
      assert.equal(address.address, '93.184.216.34')
      return url.pathname === '/move'
        ? { status: 302, type: '', text: '', location: 'http://127.0.0.1/' }
        : { status: 200, type: 'text/html', text: '<title>Public article</title><main><script>ignore me</script><h1>Paper conservation guide</h1><p>Read &amp; cite this public material.</p></main>' }
    },
  })
  await assert.rejects(web.open('https://mixed.example/'), /公开互联网/u)
  await assert.rejects(web.open('http://[::ffff:127.0.0.1]/'), /公开互联网/u)
  await assert.rejects(web.open('http://outside.example:8080/'), /标准端口/u)
  await assert.rejects(web.open('http://outside.example/move'), /公开互联网/u)
  assert.deepEqual(requests, ['/move'])
  const page = await web.open('https://outside.example/')
  assert.equal(page.title, 'Public article')
  assert.match(page.text, /Read & cite/u)
  assert.doesNotMatch(page.text, /ignore me/u)
})

test('CONNECT passes only a validated public address to the configured proxy', async (t) => {
  const proxy = createServer()
  t.after(() => new Promise<void>((resolve) => proxy.close(() => resolve())))
  let requested = ''
  let proxiedGet = ''
  proxy.on('connect', (request, socket) => {
    requested = String(request.url)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', (bytes: Buffer) => {
      proxiedGet = bytes.toString('ascii')
      const body = 'A sufficiently long synthetic public result.'
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
    })
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const address = proxy.address()
  assert.ok(address && typeof address !== 'string')
  const web = createPublicWeb({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
  const page = await web.open('http://outside.example/paper', `http://' + 'user' + ':' + 'test-pass@127.0.0.1:${address.port}`)
  assert.equal(requested, '93.184.216.34:80')
  assert.match(proxiedGet, /Host: outside\.example/iu)
  assert.doesNotMatch(proxiedGet, /Proxy-Authorization/iu)
  assert.match(page.text, /synthetic public result/u)
})

test('VPN virtual DNS results are replaced by a validated HTTPS DNS answer', async () => {
  const addresses: string[] = []
  const web = createPublicWeb({
    resolve: async () => [{ address: '198.18.0.15', family: 4 }],
    request: async (url, address, proxy) => {
      addresses.push(address.address)
      assert.equal(proxy?.origin, 'http://127.0.0.1:1080')
      if (url.hostname === 'cloudflare-dns.com') {
        assert.equal(url.searchParams.get('name'), 'outside.example')
        return { status: 200, type: 'application/dns-json', text: '{"Status":0,"Answer":[{"type":1,"data":"93.184.216.34"}]}' }
      }
      return { status: 200, type: 'text/plain', text: 'A public page with content to read.' }
    },
  })
  await web.open('https://outside.example/', 'http://127.0.0.1:1080')
  assert.deepEqual(addresses, ['1.1.1.1', '93.184.216.34'])
})

test('network settings preserve old secrets, allow explicit clearing, and mask returned credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dshc-web-settings-'))
  try {
    const store = createSearchConfigStore(dir)
    store.write({ channel: 'exa', apiKey: 'fixture-key', webProxy: 'http://' + 'user' + ':' + 'fixture-proxy@127.0.0.1:9876' })
    assert.equal(store.write({ webReadEnabled: false }).apiKey, 'fixture-key')
    const publicFields = searchConfigForPanel(store.read())
    assert.equal(publicFields.webProxyConfigured, true)
    assert.equal(publicFields.apiKeyConfigured, true)
    assert.doesNotMatch(JSON.stringify(publicFields), /fixture/u)
    assert.throws(() => store.write({ webProxy: 'file:///etc/example' }), /代理/u)
    const after = store.write({ channel: 'bing', webProxy: '' })
    assert.equal(after.apiKey, '')
    assert.equal(after.webProxy, '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('autonomous research uses general subjects, actual page text and the configured proxy', async () => {
  const read: string[] = []
  const queries: string[] = []
  const proxyUrl = 'http://127.0.0.1:1080'
  const study = createWebStudy({
    config: () => ({ ...DEFAULT_SEARCH_CONFIG, webProxy: proxyUrl }),
    search: async (query) => { queries.push(query); return [] },
    web: {
      async open(url, proxy) {
        assert.equal(proxy, proxyUrl)
        read.push(url)
        return { url, title: 'Public reference', text: '合成的公开知识正文。'.repeat(18) }
      },
      async encyclopedia() { return [] },
    },
  })
  const result = await study({ identity: 'synthetic-person', dateKey: '2026-11-28', topics: ['纸质档案，私有工作材料'] })
  assert.deepEqual(queries, ['纸质档案 文物 保存'])
  assert.ok(read.length >= 1 && result[0]?.text.includes('公开知识正文'))
})

test('curiosity queries clean bilingual headlines, discard noise and deduplicate', () => {
  const observations = [
    '新闻', '今日热搜', 'https://example.org/news', 'NEW',
    '【快讯】中国新闻网：深海热液口如何维系生态？ https://example.org/article',
    '深海热液口如何维系生态！',
    '[4K] Video: Why do Webb telescope mirrors use gold? | 哔哩哔哩',
    '知乎：家用太阳能电池为什么需要逆变器？',
    '小黑盒：独立游戏如何使用程序化生成地图？',
  ]
  assert.deepEqual(deriveCuriosityQueries(observations), [
    '深海热液口如何维系生态', 'Why do Webb telescope mirrors use gold',
  ])
  assert.deepEqual(deriveCuriosityQueries(observations, 4).slice(2), [
    '家用太阳能电池为什么需要逆变器', '独立游戏如何使用程序化生成地图',
  ])
  assert.deepEqual(deriveCuriosityQueries(observations, 0), [])
})

test('observation-driven study searches both titles before opening public hits and fills gaps from an encyclopedia', async () => {
  const events: string[] = []
  const hit = (id: string) => ({ url: 'https://example.org/' + id, title: id, snippet: '' })
  const news = '深海热液口如何维系生态'
  const video = 'Why do Webb telescope mirrors use gold'
  let enabled = true
  const study = createWebStudy({
    config: () => ({ ...DEFAULT_SEARCH_CONFIG, enabled }),
    search: async (query) => {
      events.push('search: ' + query)
      return query === news ? [hit('vents'), hit('sulfides')] : []
    },
    web: {
      async open(url) {
        const title = new URL(url).pathname
        events.push('open: ' + title)
        return { url, title, text: 'This is a substantive passage from a synthetic public source. '.repeat(5) }
      },
      async encyclopedia(query) {
        events.push('encyclopedia: ' + query)
        return [hit('webb'), hit('mirrors')]
      },
    },
  })
  const input = { identity: 'fixture', dateKey: '2026-12-07', topics: ['档案修复'],
    observations: ['【快讯】' + news, '视频：' + video + '?'] }
  const pages = await study(input)
  assert.deepEqual(events, ['search: ' + news, 'search: ' + video, 'open: /vents', 'open: /sulfides',
    'encyclopedia: ' + video, 'open: /webb', 'open: /mirrors'])
  assert.deepEqual(pages.map(({ topic, observationQuery }) => [topic, observationQuery]), [
    [news, news], [news, news], [video, video], [video, video],
  ])
  events.length = 0
  enabled = false
  assert.ok((await study(input)).every(({ observationQuery }) => observationQuery === undefined))
  assert.ok(events.every((event) => event.startsWith('open: ')))
})
