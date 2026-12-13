import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  createSharedLinkInbox,
  extractSharedLinks,
  normalizeSharedUrl,
} from '../../src/host/dsh/shared-link-inbox.ts'
import {
  handlePanelRequest,
  PANEL_ROUTES,
  type PanelApi,
  type PanelRouteDeps,
} from '../../src/host/dsh/client-routes.ts'

test('extractSharedLinks 识别 B 站/抖音/知乎/公开网页链接、剥离追踪参数并去重', () => {
  const sample = [
    '刚看到这个超有意思 【深度解析：像素水波渲染】 https://www.bilibili.com/video/BV1NG3y6AEBa/?spm_id_from=333.1007&vd_source=abc#reply',
    '重复同一条 https://m.bilibili.com/video/BV1NG3y6AEBa?utm_source=copy',
    '短链也认 https://b23.tv/abcXYZ1',
    '7.64 复制打开抖音，看看【夜景延时】 https://v.douyin.com/iRNB1234/ 复制此链接',
    '知乎长文《为什么系统会越改越复杂》 https://zhuanlan.zhihu.com/p/678901234?utm_medium=social',
    '普通技术博客 https://example.org/posts/sqlite-wal?utm_campaign=feed&page=2',
  ].join('\n')

  const links = extractSharedLinks(sample)
  assert.equal(links.length, 5)
  assert.deepEqual(
    links.map((item) => item.platform),
    ['bilibili', 'bilibili', 'douyin', 'zhihu', 'web'],
  )
  assert.ok(!links[0]!.url.includes('spm_id_from'))
  assert.ok(!links[0]!.url.includes('vd_source'))
  assert.ok(!links[0]!.url.includes('#reply'))
  assert.equal(links[0]!.canonicalKey, 'bilibili:video:BV1NG3y6AEBa')
  assert.ok(links[3]!.canonicalKey.includes('678901234'))
  assert.ok(links[4]!.url.includes('page=2'))
  assert.ok(!links[4]!.url.includes('utm_campaign'))
})

test('normalizeSharedUrl 与 extractSharedLinks 拦截私网 IP、本机地址与非 http(s) 协议', () => {
  const blocked = [
    'http://127.0.0.1/admin',
    'http://' + [192, 168, 1, 10].join('.') + '/status',
    'http://' + [10, 0, 0, 5].join('.') + '/secret',
    'http://localhost:3080/dsh-companion',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://' + 'demo' + ':' + 'cred@example.org/private',
  ]
  for (const url of blocked) {
    assert.equal(normalizeSharedUrl(url), undefined, `should reject ${url}`)
  }
  assert.deepEqual(extractSharedLinks(blocked.join(' ')), [])
})

test('createSharedLinkInbox 支持入队去重、状态流转、平台优先挑选与移除', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const inbox = createSharedLinkInbox(db)
  const id = 'persona-a/world-a'
  const baseMs = Date.parse('2026-12-13T10:00:00Z')

  const addedBili = inbox.enqueue({
    identity: id,
    rawText: '【灯塔科普】 https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=333',
    senderNote: '晚上帮我看看这个',
    source: 'panel-drop',
    nowMs: baseMs,
  })
  assert.ok(addedBili)
  assert.equal(addedBili.platform, 'bilibili')
  assert.equal(addedBili.status, 'queued')

  // 同视频二次入队应去重并更新备注
  const deduped = inbox.enqueue({
    identity: id,
    url: 'https://m.bilibili.com/video/BV1xx411c7mD',
    senderNote: '重点看后半段',
    source: 'chat',
    nowMs: baseMs + 5_000,
  })
  assert.ok(deduped)
  assert.equal(deduped.queueId, addedBili.queueId)
  assert.equal(deduped.senderNote, '重点看后半段')

  const addedZhihu = inbox.enqueue({
    identity: id,
    url: 'https://www.zhihu.com/question/123456/answer/789012',
    source: 'chat',
    nowMs: baseMs + 10_000,
  })
  assert.ok(addedZhihu)
  assert.equal(addedZhihu.platform, 'zhihu')

  assert.deepEqual(inbox.stats(id), { queued: 2, scheduled: 0, watching: 0, watched: 0, failed: 0 })

  // 偏好 zhihu 时应优先挑出知乎条目
  const pickedZhihu = inbox.pickNextDue(id, baseMs + 20_000, 'zhihu')
  assert.equal(pickedZhihu?.queueId, addedZhihu.queueId)

  // 状态流转：scheduled -> watching -> watched
  const scheduled = inbox.markScheduled(addedBili.queueId, 'blk-1', '2026-12-13T12:00:00Z', baseMs + 30_000)
  assert.equal(scheduled?.status, 'scheduled')
  const watching = inbox.markWatching(addedBili.queueId, baseMs + 40_000)
  assert.equal(watching?.status, 'watching')
  const watched = inbox.markWatched(addedBili.queueId, {
    title: '灯塔光学原理详解',
    summary: '讲了菲涅尔透镜怎么把微弱光束聚成海面可见光。',
    watchedAt: baseMs + 50_000,
  })
  assert.equal(watched?.status, 'watched')
  assert.equal(watched?.resolvedTitle, '灯塔光学原理详解')

  assert.deepEqual(inbox.stats(id), { queued: 1, scheduled: 0, watching: 0, watched: 1, failed: 0 })
  assert.equal(inbox.remove(id, addedZhihu.queueId), true)
  assert.equal(inbox.remove(id, addedZhihu.queueId), false)
  assert.equal(inbox.list(id).length, 1)
})

test('client-routes 待看清单三端点支持 GET 查询且写端点强制要求 owner 与 CSRF', async () => {
  const emptyStats = { queued: 0, scheduled: 0, watching: 0, watched: 0, failed: 0 }
  const deps: PanelRouteDeps = {
    api: {
      sharing: {
        history: async () => ({ items: [] }),
        watchQueue: async () => ({ items: [], stats: emptyStats }),
        watchQueueAdd: async () => ({ ok: true, value: { items: [], stats: { ...emptyStats, queued: 1 } } }),
        watchQueueRemove: async () => ({ ok: true, value: { items: [], stats: emptyStats } }),
      },
    } as unknown as PanelApi,
    auth: {
      allowedOrigins: ['http://127.0.0.1:3000'],
      roleOfSession: (sid) => (sid === 'sess-owner' ? 'owner' : 'guest'),
      isExplicitOwnerSession: (sid) => sid === 'sess-owner',
    },
  }

  const baseReq = {
    channel: 'http' as const,
    headers: { host: '127.0.0.1:3000' },
    origin: 'http://127.0.0.1:3000',
    sessionId: 'sess-owner',
  }

  const getRes = await handlePanelRequest({ ...baseReq, method: 'GET', path: PANEL_ROUTES.sharingWatchQueue }, deps)
  assert.equal(getRes.status, 200)

  // GET 打写路径必须 405
  const badMethod = await handlePanelRequest({ ...baseReq, method: 'GET', path: PANEL_ROUTES.sharingWatchQueueAdd }, deps)
  assert.equal(badMethod.status, 405)

  // 缺 CSRF 必须 403
  const noCsrf = await handlePanelRequest({
    ...baseReq,
    method: 'POST',
    path: PANEL_ROUTES.sharingWatchQueueAdd,
    body: { url: 'https://www.bilibili.com/video/BV1xx411c7mD' },
  }, deps)
  assert.equal(noCsrf.status, 403)

  // guest 即使带 CSRF 也必须被拒
  const guestWrite = await handlePanelRequest({
    ...baseReq,
    sessionId: 'sess-guest',
    method: 'POST',
    path: PANEL_ROUTES.sharingWatchQueueAdd,
    csrfCookie: 'tok-1',
    csrfHeader: 'tok-1',
    body: { url: 'https://www.bilibili.com/video/BV1xx411c7mD' },
  }, deps)
  assert.equal(guestWrite.status, 403)

  // owner + CSRF + 合法 body → 200
  const okAdd = await handlePanelRequest({
    ...baseReq,
    method: 'POST',
    path: PANEL_ROUTES.sharingWatchQueueAdd,
    csrfCookie: 'tok-1',
    csrfHeader: 'tok-1',
    body: { url: 'https://www.bilibili.com/video/BV1xx411c7mD', note: '晚上看' },
  }, deps)
  assert.equal(okAdd.status, 200)

  // 缺 queueId → 400
  const badRemove = await handlePanelRequest({
    ...baseReq,
    method: 'POST',
    path: PANEL_ROUTES.sharingWatchQueueRemove,
    csrfCookie: 'tok-1',
    csrfHeader: 'tok-1',
    body: {},
  }, deps)
  assert.equal(badRemove.status, 400)
})
