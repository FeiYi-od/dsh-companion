import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { createNovelReader, splitNovelChapters, type NovelReaderDeps } from '../../src/host/dsh/novel-reader.ts'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'

const identity = 'offline'
const day = '2026-12-14'
const url = 'https://books.example.org/read'
const story = (count: number, name = '海灯') => Array.from({ length: count }, (_, i) =>
  '第' + (i + 1) + '章 ' + name + '\n' + ('她回头望着' + name + '，忽然想起出发那天，父亲站在岸边朝她挥手。').repeat(22)).join('\n\n')

function setup(t: TestContext, options: Partial<NovelReaderDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-novel-discovery-'))
  const policy = createStoragePolicyStore(dir).get()
  const db = new DatabaseSync(':memory:')
  const storageGuard = createWorkspaceFsGuard({ getPolicy: () => policy, db })
  storageGuard.ensureRoots()
  const reader = createNovelReader({ db, storageGuard, ...options })
  t.after(() => {
    reader.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { reader, db, storageGuard, novels: join(policy.workDir, 'novels') }
}

test('走默认 HTTP 分支，允许公开 HTML、XHTML 和 TXT，拒绝非文本、超限和私网重定向', async t => {
  // 使用公网字面量跳过 DNS，所有 HTTP 由内存 Response 提供。
  const origin = 'https://8.8.8.8'
  const { reader } = setup(t)
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (target: string, init: RequestInit) => {
    assert.equal(init.redirect, 'manual')
    assert.equal(init.credentials, 'omit')
    const path = new URL(target).pathname
    requests.push(path)
    if (path === '/redirect') return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/' } })
    if (path === '/large') return new Response(story(2), { headers: { 'content-length': String(9 * 1024 * 1024) } })
    if (path === '/binary') return new Response(story(2), { headers: { 'content-type': 'image/png' } })
    if (path === '/story.txt') return new Response(story(3), { headers: { 'content-type': 'text/plain; charset=UTF-8' } })
    const name = path === '/xhtml' ? '江月' : '海雾'
    return new Response('<!doctype html><html><head><title>《' + name + '》正版小说</title></head><body>' +
      '<nav>加入购物车</nav><script>秘密广告</script><article><h1>第一章</h1>' +
      '<p>“走！”</p><div class="ad"><div>商品详情</div>隐藏推广</div><p>扫码下载阅读APP</p>' +
      '<div id="chapter-content">' + ('她望着港湾，&#x6d77;风吹动了' + name + '下的小船。<br/>').repeat(45) +
      '</div></article><aside>书评</aside><footer>下载客户端</footer></body></html>',
    { headers: { 'content-type': path === '/xhtml' ? 'application/xhtml+xml' : 'text/html; charset=utf-8' } })
  })
  const find = (path: string) => reader.findAndAddOnlineNovel({ identity, directUrl: origin + path })
  for (const path of ['/redirect', '/large', '/binary']) assert.equal(await find(path), undefined)
  const html = await find('/html')
  assert.ok(html?.localPath)
  const text = readFileSync(html.localPath, 'utf8')
  assert.match(text, /第一章[\s\S]*“走！”[\s\S]*海风吹动/u)
  assert.doesNotMatch(text, /购物车|广告|商品详情|推广|扫码|书评|客户端|<[^>]+>/u)
  assert.equal((await find('/xhtml'))?.totalChapters, 1)
  assert.equal((await find('/story.txt'))?.totalChapters, 3)
  assert.deepEqual(requests, ['/redirect', '/large', '/binary', '/html', '/xhtml', '/story.txt'])
})

test('公开寻书跳过商城、伪 TXT、目录、广告、付费墙、新闻和教程，只落盘正文', async t => {
  const pages = {
    shop: story(2),
    'download.txt': ('第一章 免费下载\n点击下载，领取优惠券。').repeat(250),
    catalog: '<html><main>' + '<a href="/read">第一章 在遥远的港湾相遇。</a>'.repeat(200) + '</main></html>',
    toc: Array.from({ length: 250 }, (_, n) => '第' + n + '章 新的旅程。').join('\n'),
    ad: '<article>第一章\n' + '限时抢购，售价三十元，包邮，精彩小说尽在本店。'.repeat(150) + '</article>',
    locked: '<article>' + story(2) + '请登录后继续阅读</article>',
    news: '<html><article>新华社报道。' + story(4) + '</article></html>',
    guide: '<article>' + '如何安装驱动。选择设备，点击确定，然后等待安装结束。'.repeat(150) + '</article>',
    real: '<article><h2>第一章 出海</h2><p>' + '小船离开码头，她回头望着岸边的渔火，听见有人叫她的名字。'.repeat(32) + '</p></article>',
  }
  const fetched: string[] = []
  const { reader, novels } = setup(t, {
    search: async () => Object.keys(pages).map(key => ({
      url: url + '/' + key, title: key === 'shop' ? '商品详情 立即购买' : '海灯', snippet: '',
    })),
    fetchText: async target => {
      const key = target.split('/').at(-1) as keyof typeof pages
      fetched.push(key)
      return { url: target, bytes: Buffer.from(pages[key]) }
    },
  })
  const book = await reader.findAndAddOnlineNovel({ identity, query: '海灯' })
  assert.equal(book?.sourceUrl, url + '/real')
  assert.equal(fetched.includes('shop'), false)
  assert.equal(readdirSync(novels).length, 1)
})

test('读完后跨重启跳过原链接、跟踪参数和镜像，续读下一本。重复寻书不会重写文件', async t => {
  const requests: string[] = []
  const deps = {
    search: async () => [url + '?utm_source=home', url + '/mirror', url + '/next'].map(target =>
      ({ title: target, url: target, snippet: '' })),
    fetchText: async (target: string) => {
      requests.push(target)
      return { url: target, bytes: Buffer.from(target.endsWith('next') ? story(3, '灯笼') : story(2)) }
    },
  }
  const { reader, db, storageGuard, novels } = setup(t, deps)
  const run = await reader.readNextEpisodes({ identity, day, blockId: 'one' })
  assert.equal(run?.chaptersRead, 2)
  reader.dispose()
  const restored = createNovelReader({ db, storageGuard, ...deps })
  t.after(() => restored.dispose())
  const next = await restored.readNextEpisodes({ identity, day, blockId: 'two' })
  assert.equal(next?.sourceUrl, url + '/next')
  assert.deepEqual(requests, [url + '?utm_source=home', url + '/mirror', url + '/next'])
  assert.equal(await restored.findAndAddOnlineNovel({ identity, directUrl: url + '#top' }), undefined)
  assert.equal(restored.scanLocalNovels(identity).length, 2)
  assert.equal(readdirSync(novels).length, 2)
})

test('连载只接受同源追加，保留旧进度，禁用联网时不检查更新', async t => {
  let text = story(1) + '\n未完待续'
  let calls = 0
  const { reader, novels } = setup(t, {
    fetchText: async target => { calls++; return { url: target, bytes: Buffer.from(text) } },
  })
  const book = await reader.findAndAddOnlineNovel({ identity, directUrl: url })
  assert.ok(book)
  const input = { identity, day, bookId: book.bookId }
  assert.equal((await reader.readNextEpisodes({ ...input, blockId: 'first' }))?.toChapter, 1)
  assert.equal(reader.listShelf(identity)[0]?.status, 'waiting')
  await reader.readNextEpisodes({ ...input, blockId: 'offline', allowOnlineSearch: false })
  assert.equal(calls, 1)
  text = story(3, '另一部书')
  assert.equal(await reader.readNextEpisodes({ ...input, blockId: 'mismatch' }), undefined)
  text = story(3) + '\n全文完'
  const run = await reader.readNextEpisodes({ ...input, blockId: 'second' })
  assert.equal(run?.bookId, book.bookId)
  assert.equal(run?.fromChapter, 2)
  assert.equal(run?.toChapter, 3)
  assert.equal(reader.scanLocalNovels(identity)[0]?.status, 'finished')
  assert.equal(readdirSync(novels).length, 1)
})

test('同一时段并发寻书只写一份，正文容器支持无标题对话，未读完时追加也能继续追更', async t => {
  let requests = 0
  const { reader, novels } = setup(t, {
    search: async () => [{ title: '山间的风', url, snippet: '' }],
    fetchText: async target => {
      requests++
      const body = '“今晚还会下雨吗？”她望着窗外，山谷里传来了鸟鸣。'.repeat(30)
      return { url: target, bytes: Buffer.from('<div class="read-content">' + body + '</div>') }
    },
  })
  const first = () => reader.readNextEpisodes({ identity, day, blockId: 'same' })
  const [a, b] = await Promise.all([first(), first()])
  assert.ok(a)
  assert.deepEqual(a, b)
  assert.equal(requests, 1)
  assert.equal(readdirSync(novels).length, 1)
  const file = join(novels, '连载.txt')
  writeFileSync(file, story(2))
  const read = (blockId: string) => reader.readNextEpisodes({ identity, day, blockId, allowOnlineSearch: false, chaptersPerSession: 1 })
  assert.equal((await read('ch1'))?.toChapter, 1)
  writeFileSync(file, story(3))
  assert.equal((await read('ch2'))?.toChapter, 2)
  assert.equal((await read('ch3'))?.toChapter, 3)
  writeFileSync(file, story(4))
  assert.equal((await read('ch4'))?.toChapter, 4)
})

test('本地连载追加后从下一章继续，提要有界，整批字数和学习覆盖落在实际范围内', async t => {
  const learned: number[] = []
  const { reader, storageGuard } = setup(t, {
    onReading: () => (_run, chapters) => learned.push(...chapters.map(ch => ch.index)),
  })
  const input = { identity, day, allowOnlineSearch: false }
  const text = story(24) + '\n未完待续'
  const saved = storageGuard.writeFile({ root: 'work', relativePath: 'novels/海灯.txt', content: text, purpose: 'workspace_temp' })
  assert.ok(saved.ok)
  const run = await reader.readNextEpisodes({ ...input, chaptersPerSession: 30, blockId: 'first' })
  assert.ok(run)
  assert.equal(run.chaptersRead, 24)
  assert.equal(run.charsRead, splitNovelChapters(text).reduce((sum, ch) => sum + ch.charCount, 0))
  assert.match(run.summary!, /第 1–24 章，共 24 章/u)
  assert.equal(run.excerptNotes.length, 6)
  assert.match(run.chapterTitles.at(-1)!, /第24章/u)
  assert.deepEqual(reader.forDateRange(identity, day, day), [run])
  assert.deepEqual(await reader.readNextEpisodes({ ...input, blockId: 'first' }), run)
  assert.deepEqual(learned, Array.from({ length: 24 }, (_, i) => i + 1))
  writeFileSync(saved.fullPath, story(25) + '\n全文完')
  assert.equal((await reader.readNextEpisodes({ ...input, blockId: 'second' }))?.fromChapter, 25)
  assert.equal(reader.listShelf(identity).length, 1)
  assert.equal(reader.listShelf(identity)[0]?.status, 'finished')
})

test('旧书架原地升级，保留零基偏移、旧摘录与角色隔离，不伪造历史字数', async t => {
  const { reader, db, storageGuard } = setup(t)
  reader.dispose()
  // 复现旧表，不复制业务 SQL。
  db.exec('ALTER TABLE companion_novel_shelf DROP COLUMN content_hash')
  db.exec('ALTER TABLE companion_novel_shelf DROP COLUMN file_bytes')
  db.exec('ALTER TABLE companion_novel_runs DROP COLUMN summary')
  db.exec('ALTER TABLE companion_novel_runs DROP COLUMN chars_read')
  const book = storageGuard.writeFile({ root: 'work', relativePath: 'novels/旧书.txt', content: story(5), purpose: 'workspace_temp' })
  assert.ok(book.ok)
  db.prepare('INSERT INTO companion_novel_shelf VALUES (?, ?, ?, NULL, ?, NULL, 5, 2, ?, ?)').run(
    identity, 'old', '旧书', book.fullPath, 'reading', day)
  db.prepare('INSERT INTO companion_novel_runs VALUES (?, ?, ?, ?, ?, ?, 1, 2, 2, ?, ?, ?, NULL)').run(
    identity, day, 'old-run', day, 'old', '旧书', '["旧章"]', '["旧摘录"]', '本地 TXT')
  const upgraded = createNovelReader({ db, storageGuard })
  t.after(() => upgraded.dispose())
  const prior = await upgraded.readNextEpisodes({ identity, day, blockId: 'old-run' })
  assert.deepEqual(prior?.excerptNotes, ['旧摘录'])
  assert.equal(prior?.charsRead, undefined)
  assert.equal(upgraded.scanLocalNovels(identity)[0]?.nextChapter, 3)
  const next = await upgraded.readNextEpisodes({ identity, day, blockId: 'new-run', allowOnlineSearch: false })
  assert.equal(next?.fromChapter, 3)
  assert.equal(next?.toChapter, 5)
  assert.equal(upgraded.scanLocalNovels(identity).length, 1)
  assert.equal(upgraded.scanLocalNovels('other')[0]?.nextChapter, 1)
})
