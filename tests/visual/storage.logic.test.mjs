/**
 * 文件存储页（m114）· 路由规格 + 纯逻辑单测
 *
 * 三个部分：
 *   1. 路由规格：`workspaceOverview` / `workspaceRaw` 的 path、method、queryKeys 白名单；
 *   2. `workspaceRawUrl`：相对 URL、查询串编码、`download=1` 语义、apiBase 覆盖；
 *   3. `storage-logic` 的纯函数：字节格式化、配额分段、排序/筛选、徽标、GB 解析。
 *
 * 第 2 部分的编码断言不是走过场 —— `routeUrl` 只发出白名单里的键，
 * 而媒体元素拿到的是一个裸 URL，一旦 `path` 里带 `#` / `+` / 中文没编码，
 * `<img>` 会在不报错的情况下永远 404，页面只剩一个破图。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ROUTES, routeUrl, apiBase } from '../../client/api/routes.ts'
import { fetchWorkspaceOverview, workspaceRawUrl } from '../../client/api/storage.ts'
import { BINARY_MIME, WORKSPACE_FILE_CATEGORIES, workspaceFileType } from '../../src/host/dsh/workspace-file-types.ts'
import {
  archiveFolder,
  STORAGE_CATEGORIES,
  CATEGORY_LABELS,
  buildQuotaSegments,
  filterByCategory,
  filterByQuery,
  formatBytes,
  formatModifiedAt,
  isPdf,
  isWorkspaceCategory,
  parseGigabytes,
  previewKindOf,
  quotaTone,
  rootLabel,
  sortNewestFirst,
  typeBadge,
} from '../../client/pages/storage/storage-logic.ts'

/* ────────────────────────── 1. 路由规格 ────────────────────────── */

test('workspaceOverview / workspaceRaw：path、method 与 queryKeys 白名单', () => {
  assert.deepEqual(ROUTES.workspaceOverview, {
    path: 'workspace/overview',
    method: 'GET',
    queryKeys: ['root', 'category', 'q', 'limit'],
  })
  assert.deepEqual(ROUTES.workspaceRaw, {
    path: 'workspace/raw',
    method: 'GET',
    queryKeys: ['root', 'path', 'download'],
  })
})

test('fetchWorkspaceOverview：GET 无 body，四个筛选参数走 query', async () => {
  const calls = []
  const transport = {
    kind: 'ipc',
    nonce: () => 'test-nonce',
    invoke: async (path, payload, query) => {
      calls.push({ path, payload, query })
      return { data: { policy: {}, usage: {}, categories: [], files: [], scanTruncated: false } }
    },
  }

  await fetchWorkspaceOverview(transport, {
    root: 'download',
    category: 'images',
    q: '猫',
    limit: 50,
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, 'workspace/overview')
  assert.equal(calls[0].payload, undefined, 'GET 不该带 body')
  assert.deepEqual(calls[0].query, {
    root: 'download',
    category: 'images',
    q: '猫',
    limit: 50,
  })
})

test('fetchWorkspaceOverview：不传参数时不伪造默认值', async () => {
  const calls = []
  const transport = {
    kind: 'ipc',
    nonce: () => 'n',
    invoke: async (path, payload, query) => {
      calls.push({ query })
      return { data: {} }
    },
  }

  await fetchWorkspaceOverview(transport)

  // 四个键都在，但值全是 undefined —— 交给 routeUrl 跳过，
  // 服务端自己套默认值（root=all、limit=200）。
  assert.deepEqual(calls[0].query, {
    root: undefined,
    category: undefined,
    q: undefined,
    limit: undefined,
  })
})

/* ────────────────────────── 2. workspaceRawUrl ────────────────────────── */

test('workspaceRawUrl：默认拼前缀、不附加 download', () => {
  assert.equal(apiBase(), '/dsh-companion')
  assert.equal(
    workspaceRawUrl('download', 'images/cat.png'),
    '/dsh-companion/workspace/raw?root=download&path=images%2Fcat.png',
  )
})

test('workspaceRawUrl：download=true 序列化成 download=1（服务端只认字符串 1）', () => {
  const url = workspaceRawUrl('work', 'novels/第一章.txt', true)
  assert.ok(url.endsWith('&download=1'), url)
  // 布尔 true 若被 String() 成 'true'，服务端 `query['download'] === '1'` 判假，
  // 点了下载会变成在线预览 —— 这条断言就是钉死那个 bug。
  assert.ok(!url.includes('download=true'), url)
})

test('workspaceRawUrl：download=false 与省略等价，都不出现 download 键', () => {
  const implicit = workspaceRawUrl('work', 'a.txt')
  const explicit = workspaceRawUrl('work', 'a.txt', false)
  assert.equal(explicit, implicit)
  assert.ok(!implicit.includes('download'), implicit)
})

test('workspaceRawUrl：空格、#、+、&、中文都被完整编码，不会撕裂查询串', () => {
  const url = workspaceRawUrl('download', 'my files/a b#c+d&e=1 中文.mp4')
  const query = new URLSearchParams(url.slice(url.indexOf('?') + 1))

  // 关键：这些字符若原样进入 URL，`#` 会把后半截变成 fragment、`&` 会切出新参数
  assert.equal(query.get('path'), 'my files/a b#c+d&e=1 中文.mp4')
  assert.equal(query.get('root'), 'download')
  assert.equal(query.getAll('root').length, 1)
  assert.ok(!url.includes('#'), '路径里的 # 必须编码成 %23')
  assert.ok(!url.includes(' '), '空格必须编码')
})

test('workspaceRawUrl：root 只能落在 query 里，且 receipt 顺序稳定', () => {
  const url = workspaceRawUrl('work', 'docs/x.pdf')
  assert.equal(url, '/dsh-companion/workspace/raw?root=work&path=docs%2Fx.pdf')
  // queryKeys 的顺序决定输出顺序 —— 稳定顺序让测试与缓存键可预测
  assert.ok(url.indexOf('root=') < url.indexOf('path='))
})

test('workspaceRawUrl：跟随 apiBase 覆盖（宿主改写前缀时不能写死 /dsh-companion）', () => {
  const previous = globalThis.__DSHC_API_BASE__
  try {
    globalThis.__DSHC_API_BASE__ = '/custom-prefix'
    assert.equal(
      workspaceRawUrl('work', 'a.txt'),
      '/custom-prefix/workspace/raw?root=work&path=a.txt',
    )
  } finally {
    if (previous === undefined) delete globalThis.__DSHC_API_BASE__
    else globalThis.__DSHC_API_BASE__ = previous
  }
  assert.equal(apiBase(), '/dsh-companion')
})

test('routeUrl 直接调用与 workspaceRawUrl 结果一致（同一编码路径）', () => {
  assert.equal(
    workspaceRawUrl('work', 'x/y.png', true),
    routeUrl('workspaceRaw', { root: 'work', path: 'x/y.png', download: '1' }),
  )
})

/* ────────────────────────── 3. 类别表 ────────────────────────── */

test('存储类别与服务端一致，创作和日记优先，其余六类保留原顺序', () => {
  assert.deepEqual(new Set(STORAGE_CATEGORIES.map((c) => c.id)), new Set(WORKSPACE_FILE_CATEGORIES.map((c) => c.id)))
  assert.deepEqual(
    STORAGE_CATEGORIES.map((c) => c.id),
    ['creations', 'diaries', 'documents', 'novels', 'images', 'audio', 'video', 'files'],
  )
  assert.deepEqual(
    STORAGE_CATEGORIES.map((c) => c.label),
    ['自主创作', '日记', '文档', '小说', '图片', '音频', '视频', '其他'],
  )
  assert.equal(CATEGORY_LABELS.documents, '文档')
  assert.equal(CATEGORY_LABELS.files, '其他')
})

test('isWorkspaceCategory：只认已注册的键，不吃原型链', () => {
  assert.equal(isWorkspaceCategory('creations'), true)
  assert.equal(isWorkspaceCategory('diaries'), true)
  assert.equal(isWorkspaceCategory('images'), true)
  assert.equal(isWorkspaceCategory('files'), true)
  assert.equal(isWorkspaceCategory('all'), false)
  assert.equal(isWorkspaceCategory('toString'), false, '原型链上的键不能漏进来')
  assert.equal(isWorkspaceCategory(''), false)
  assert.equal(isWorkspaceCategory(undefined), false)
  assert.equal(isWorkspaceCategory(3), false)
})

/* ────────────────────────── 4. formatBytes ────────────────────────── */

test('formatBytes：1024 进制、两位小数、>=100 取整', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(-1), '0 B')
  assert.equal(formatBytes(Number.NaN), '0 B')
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), '0 B')
  assert.equal(formatBytes(1), '1 B')
  assert.equal(formatBytes(1023), '1023 B')
  assert.equal(formatBytes(1024), '1.00 KB')
  assert.equal(formatBytes(1536), '1.50 KB')
  assert.equal(formatBytes(1024 * 100), '100 KB', '整数位达到 100 后不再保留小数')
  assert.equal(formatBytes(1024 * 1024 * 1.5), '1.50 MB')
  assert.equal(formatBytes(1024 ** 3 * 2), '2.00 GB')
  assert.equal(formatBytes(1024 ** 4 * 3), '3.00 TB')
  // TB 是最后一档，再大也停在 TB（1008 已过 100 门槛，按整数显示）
  assert.equal(formatBytes(1024 ** 5), '1024 TB')
  assert.equal(formatBytes(1024 ** 4 * 1.5), '1.50 TB')
})

/* ────────────────────────── 5. buildQuotaSegments ────────────────────────── */

test('buildQuotaSegments：分母是配额上限，不是实际合计', () => {
  const { segments, usedPercent } = buildQuotaSegments(
    [
      { id: 'documents', label: '文档', bytes: 250 },
      { id: 'images', label: '图片', bytes: 250 },
    ],
    1000,
  )
  assert.equal(usedPercent, 50, '只用了 500/1000，余量要看得出来')
  assert.deepEqual(
    segments.map((s) => s.percent),
    [25, 25],
  )
})

test('buildQuotaSegments：超限时封顶 100%，各段按实际合计缩放', () => {
  const { segments, usedPercent } = buildQuotaSegments(
    [
      { id: 'documents', label: '文档', bytes: 3000 },
      { id: 'video', label: '视频', bytes: 1000 },
    ],
    2000,
  )
  assert.equal(usedPercent, 100, '超限不能画出 200% 的条')
  assert.deepEqual(
    segments.map((s) => s.percent),
    [75, 25],
  )
})

test('buildQuotaSegments：空数据 / 零配额 / 负字节都不产生 NaN', () => {
  const empty = buildQuotaSegments([], 1000)
  assert.deepEqual(empty.segments, [])
  assert.equal(empty.usedPercent, 0)

  const zeroLimit = buildQuotaSegments([{ id: 'files', label: '其他', bytes: 10 }], 0)
  assert.equal(zeroLimit.usedPercent, 100, '配额为 0 但已有占用 → 视为满')
  assert.equal(zeroLimit.segments[0].percent, 100)

  const bothZero = buildQuotaSegments([{ id: 'files', label: '其他', bytes: 0 }], 0)
  assert.equal(bothZero.usedPercent, 0)

  const negative = buildQuotaSegments([{ id: 'files', label: '其他', bytes: -50 }], 100)
  assert.equal(negative.segments[0].bytes, 0, '负占用收敛到 0')
  assert.equal(negative.usedPercent, 0)

  const nanLimit = buildQuotaSegments([{ id: 'files', label: '其他', bytes: 10 }], Number.NaN)
  assert.ok(Number.isFinite(nanLimit.usedPercent))
})

test('buildQuotaSegments：标签回落到自家中文名', () => {
  const { segments } = buildQuotaSegments([{ id: 'novels', label: '旧标签', bytes: 1 }], 10)
  assert.equal(segments[0].label, '小说')
})

/* ────────────────────────── 6. 排序与筛选 ────────────────────────── */

const file = (over) => ({
  root: 'work',
  relativePath: 'a.txt',
  bytes: 1,
  modifiedAt: '2026-01-01T00:00:00.000Z',
  name: 'a.txt',
  ext: '.txt',
  category: 'documents',
  mimeType: 'text/plain',
  previewable: 'text',
  ...over,
})

test('sortNewestFirst：新 → 旧，时间相同按 root 再按路径', () => {
  const files = [
    file({ relativePath: 'old.txt', modifiedAt: '2025-01-01T00:00:00.000Z' }),
    file({ relativePath: 'b.txt', modifiedAt: '2026-05-01T00:00:00.000Z' }),
    file({ root: 'download', relativePath: 'a.txt', modifiedAt: '2026-05-01T00:00:00.000Z' }),
    file({ relativePath: 'new.txt', modifiedAt: '2026-09-01T00:00:00.000Z' }),
  ]
  assert.deepEqual(
    sortNewestFirst(files).map((f) => f.relativePath),
    ['new.txt', 'a.txt', 'b.txt', 'old.txt'],
  )
  // 不改原数组
  assert.equal(files[0].relativePath, 'old.txt')
})

test('filterByCategory：all 原样返回，其余精确匹配', () => {
  const files = [file({ category: 'images' }), file({ category: 'video' })]
  assert.equal(filterByCategory(files, 'all').length, 2)
  assert.deepEqual(
    filterByCategory(files, 'images').map((f) => f.category),
    ['images'],
  )
  assert.equal(filterByCategory(files, 'novels').length, 0)
})

test('filterByQuery：路径与文件名都参与、大小写不敏感、空串不过滤', () => {
  const files = [
    file({ name: 'Cat.PNG', relativePath: 'images/Cat.PNG' }),
    file({ name: 'note.md', relativePath: 'docs/2026/note.md' }),
  ]
  assert.equal(filterByQuery(files, '').length, 2)
  assert.equal(filterByQuery(files, '   ').length, 2, '纯空白等于没填')
  assert.deepEqual(filterByQuery(files, 'cat').map((f) => f.name), ['Cat.PNG'])
  assert.deepEqual(filterByQuery(files, '2026').map((f) => f.name), ['note.md'], '目录名也参与匹配')
  assert.equal(filterByQuery(files, 'zzz').length, 0)
})

/* ────────────────────────── 7. 预览形态 ────────────────────────── */

test('自动归档只认工作区首段，其他根、嵌套同名目录和相似前缀仍可管理', () => {
  assert.equal(archiveFolder(file({ relativePath: 'creations/小雨/随笔/新作.txt' })), 'creations')
  assert.equal(archiveFolder(file({ relativePath: 'Diaries/小雨/今天.md' })), 'diaries')
  assert.equal(archiveFolder(file({ root: 'download', relativePath: 'diaries/小雨/今天.md' })), undefined)
  for (const relativePath of ['notes/creations/a.txt', 'diaries-old/a.md', 'creations.txt']) {
    assert.equal(archiveFolder(file({ relativePath })), undefined)
  }
})

test('游戏和脚本只在工作区自主创作目录预览纯文本，普通后缀映射保持下载限制', () => {
  for (const ext of ['.html', '.htm', '.js', '.mjs']) {
    const type = workspaceFileType(ext)
    assert.deepEqual(type, { category: 'files', mimeType: BINARY_MIME, previewable: 'none' })
    const source = file({ ...type, category: 'creations', relativePath: 'creations/小雨/作品/测试' + ext, ext })
    assert.equal(previewKindOf(source), 'text')
    assert.equal(previewKindOf({ ...source, ext: ext.toUpperCase() }), 'text')
    assert.equal(previewKindOf({ ...source, root: 'download' }), 'none')
    assert.equal(previewKindOf({ ...source, relativePath: 'files/测试' + ext }), 'none')
    assert.equal(previewKindOf({ ...source, category: 'diaries', relativePath: 'diaries/小雨/测试' + ext }), 'none')
  }
  for (const ext of ['.svg', '.xml', '.bin', '.txt', '.md', '.png']) {
    const type = workspaceFileType(ext)
    assert.equal(previewKindOf(file({
      ...type, category: 'creations', relativePath: 'creations/小雨/作品/测试' + ext, ext,
    })), type.previewable)
  }
})

test('previewKindOf：普通文件沿用服务端的 previewable', () => {
  assert.equal(previewKindOf({ previewable: 'image' }), 'image')
  assert.equal(previewKindOf({ previewable: 'audio' }), 'audio')
  assert.equal(previewKindOf({ previewable: 'video' }), 'video')
  assert.equal(previewKindOf({ previewable: 'text' }), 'text')
  assert.equal(previewKindOf({ previewable: 'none' }), 'none')
  assert.equal(previewKindOf({}), 'none', '字段缺失时退化成不可预览')
  assert.equal(previewKindOf({ previewable: 'weird' }), 'none')
})

test('isPdf：大小写后缀都认', () => {
  assert.equal(isPdf({ ext: '.pdf' }), true)
  assert.equal(isPdf({ ext: '.PDF' }), true)
  assert.equal(isPdf({ ext: '.docx' }), false)
})

/* ────────────────────────── 8. 徽标与标签 ────────────────────────── */

test('typeBadge：后缀大写、超长截断、无后缀回落 FILE', () => {
  assert.equal(typeBadge({ ext: '.txt', name: 'a.txt' }), 'TXT')
  assert.equal(typeBadge({ ext: '.docx', name: 'a.docx' }), 'DOCX')
  assert.equal(typeBadge({ ext: '.webm', name: 'a.webm' }), 'WEBM')
  assert.equal(typeBadge({ ext: '.markdown', name: 'a.markdown' }), 'MARKD')
  assert.equal(typeBadge({ ext: '', name: 'README' }), 'FILE')
  assert.equal(typeBadge({ ext: '', name: 'archive.tar' }), 'TAR', '没有 ext 时从名字里取')
  assert.equal(typeBadge({ ext: '.', name: 'noext' }), 'FILE')
})

test('rootLabel：两个根的中文短标签', () => {
  assert.equal(rootLabel('download'), '下载区')
  assert.equal(rootLabel('work'), '工作区')
})

test('formatModifiedAt：MM-DD HH:mm，空与非法输入不崩', () => {
  assert.equal(formatModifiedAt(''), '—')
  assert.equal(formatModifiedAt('   '), '—')
  const formatted = formatModifiedAt('2026-03-07T08:05:00')
  assert.match(formatted, /^03-07 08:05$/)
  assert.equal(formatModifiedAt('not-a-date'), 'not-a-date', '解析不了就原样回显')
})

/* ────────────────────────── 9. 配额输入与状态 ────────────────────────── */

test('parseGigabytes：合法数字保留两位，非法返回 null（不静默变 0）', () => {
  assert.equal(parseGigabytes('5'), 5)
  assert.equal(parseGigabytes(' 12.345 '), 12.35)
  assert.equal(parseGigabytes('0.5'), 0.5)
  assert.equal(parseGigabytes(''), null)
  assert.equal(parseGigabytes('   '), null)
  assert.equal(parseGigabytes('0'), null, '0 GB 等于禁用存储，必须走显式校验')
  assert.equal(parseGigabytes('-3'), null)
  assert.equal(parseGigabytes('abc'), null)
  assert.equal(parseGigabytes('Infinity'), null)
  assert.equal(parseGigabytes('5GB'), null, '别猜用户的意思')
})

test('quotaTone：超限 > 预警 > 正常', () => {
  assert.equal(quotaTone({ softWarning: false, hardExceeded: false }), 'ok')
  assert.equal(quotaTone({ softWarning: true, hardExceeded: false }), 'warn')
  assert.equal(quotaTone({ softWarning: true, hardExceeded: true }), 'error')
  assert.equal(quotaTone({ softWarning: false, hardExceeded: true }), 'error')
})
