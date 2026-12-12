import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  computeMemoryRetention,
  createKnowledgeStore,
  inferCategory,
  isExperientialDoc,
  isUpgradeableVideoDoc,
  mountDocument,
} from '../../src/host/dsh/knowledge-store.ts'
import { retrieveKnowledge } from '../../src/core/knowledge/knowledge-retrieve.ts'
import { chunkDocument } from '../../src/core/knowledge/knowledge-chunk.ts'

/** 每个测试一个独立临时目录，跑完删掉。 */
function withStore(run: (store: ReturnType<typeof createKnowledgeStore>, dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-store-'))
    const store = createKnowledgeStore({ dataDir: dir })
    try {
      await run(store, dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

const SAMPLE = [
  '# 第一章 材料',
  '',
  '补纸的帘纹要与原纸一致，宁可稍薄不可过厚。厚纸压不住薄书口，薄纸托不住厚书页。',
  '',
  '## 补纸',
  '',
  '常见的是楮皮纸和竹纸。楮皮纸韧，竹纸脆。修明清书多用竹纸，修宋元本多用皮纸。',
  '',
].join('\n')

const mount = (store: ReturnType<typeof createKnowledgeStore>, docId = 'handbook') =>
  mountDocument(
    store,
    { docId, source: '古籍修复手册.md', kind: 'markdown', text: SAMPLE },
    (input) => chunkDocument(input),
  )

/* ── 挂载与读回 ─────────────────────────────────────────────────────────── */

test(
  '挂载：段与元数据都能读回',
  withStore(async (store) => {
    const record = await mount(store)
    assert.equal(record.docId, 'handbook')
    assert.equal(record.title, '古籍修复手册', '标题没从文件名推导')
    assert.ok(record.chunkCount > 0, '段数为 0')
    assert.ok(record.charCount > 0, '字数为 0')
    assert.equal(record.enabled, true, '新挂载的文档默认应启用')

    const docs = await store.listDocs()
    assert.equal(docs.length, 1)
    assert.equal(docs[0]?.docId, 'handbook')

    const chunks = await store.readChunks('handbook')
    assert.equal(chunks.length, record.chunkCount, '读回的段数与记录不一致')
    assert.ok(chunks.every((chunk) => chunk.text.length > 0), '有空的段')
    assert.ok(chunks.every((chunk) => chunk.triggers.length > 0), '有段没触发词')
  }),
)

test(
  '挂载：同一 docId 再挂一次是覆盖，不产生重复',
  withStore(async (store) => {
    await mount(store)
    await mount(store)
    const docs = await store.listDocs()
    assert.equal(docs.length, 1, `产生了重复文档：${docs.length}`)
  }),
)

test(
  '并发入库与调用回执都能保留',
  withStore(async (store) => {
    const ids = Array.from({ length: 8 }, (_, index) => `fixture-${String(index)}`)
    await Promise.all(ids.flatMap((id) => [
      mount(store, id),
      store.appendReceipt({
        atIso: '2026-11-20T12:00:00.000Z',
        origin: 'probe',
        trigger: 'manual',
        query: id,
        hits: [],
        truncated: false,
        totalChars: 0,
        latencyMs: 1,
        skipped: [],
      }),
    ]))
    const snapshot = await store.readSnapshot()
    assert.deepEqual(snapshot.docs.map(({ docId }) => docId).sort(), ids)
    assert.deepEqual([...new Set(snapshot.chunks.map(({ docId }) => docId))].sort(), ids)
    const receipts = await store.recentReceipts(8)
    assert.deepEqual(receipts.map(({ query }) => query).sort(), ids)
    assert.ok(receipts.every(({ origin }) => origin === 'probe'))
  }),
)

/* ── 开关 ───────────────────────────────────────────────────────────────── */

test(
  '启用开关：停用后 readAllChunks 不再返回它',
  withStore(async (store) => {
    const record = await mount(store)
    assert.ok((await store.readAllChunks()).length > 0)

    await store.upsertDoc({ ...record, enabled: false })
    assert.equal((await store.readAllChunks()).length, 0, '停用后仍被读到')
    // 但 includeDisabled 能看到
    assert.ok((await store.readAllChunks(true)).length > 0, 'includeDisabled 拿不到')
    // 段的原始数据也还在
    assert.ok((await store.readChunks('handbook')).length > 0, '停用把数据也删了')
  }),
)

/* ── 删除 ───────────────────────────────────────────────────────────────── */

test(
  '删除：清单和段都清掉',
  withStore(async (store) => {
    await mount(store)
    await store.removeDoc('handbook')
    assert.equal((await store.listDocs()).length, 0)
    assert.equal((await store.readAllChunks(true)).length, 0, '段没被删')
  }),
)

test(
  '删除：不存在的 docId 不报错',
  withStore(async (store) => {
    await store.removeDoc('never-existed')
    assert.equal((await store.listDocs()).length, 0)
  }),
)

/* ── docId 校验（路径穿越） ─────────────────────────────────────────────── */

test(
  '安全：docId 里的路径分隔符被拒绝',
  withStore(async (store) => {
    for (const bad of ['../escape', 'a/b', 'a\\b', '']) {
      await assert.rejects(
        () => store.writeChunks(bad, []),
        /不合法/,
        `没拒绝危险 docId：${bad}`,
      )
    }
  }),
)

test(
  '安全：读危险 docId 返回空而不是抛错',
  withStore(async (store) => {
    assert.deepEqual(await store.readChunks('../../etc/passwd'), [])
  }),
)

/* ── 回执 ───────────────────────────────────────────────────────────────── */

test(
  '回执：追加后能读回，且新的在前',
  withStore(async (store) => {
    for (const query of ['第一次', '第二次', '第三次']) {
      await store.appendReceipt({
        atIso: new Date().toISOString(),
        trigger: 'trigger-word',
        query,
        hits: [],
        truncated: false,
        totalChars: 0,
        latencyMs: 1,
        skipped: [],
      })
    }
    const recent = await store.recentReceipts()
    assert.equal(recent.length, 3)
    assert.equal(recent[0]?.query, '第三次', `新的没排在前面：${recent.map((item) => item.query).join(',')}`)
  }),
)

test(
  '回执：limit 生效',
  withStore(async (store) => {
    for (let i = 0; i < 10; i += 1) {
      await store.appendReceipt({
        atIso: new Date().toISOString(),
        trigger: 'manual',
        query: `q${String(i)}`,
        hits: [],
        truncated: false,
        totalChars: 0,
        latencyMs: 1,
        skipped: [],
      })
    }
    assert.equal((await store.recentReceipts(3)).length, 3)
  }),
)

test(
  '回执：单行损坏不影响其它行',
  withStore(async (store, dir) => {
    await store.appendReceipt({
      atIso: '2026-11-09T00:00:00.000Z',
      trigger: 'manual',
      query: '好的那条',
      hits: [],
      truncated: false,
      totalChars: 0,
      latencyMs: 1,
      skipped: [],
    })
    // 手动插一行坏 JSON
    const file = join(dir, 'knowledge', 'receipts.jsonl')
    writeFileSync(file, `${String(await import('node:fs').then((fs) => fs.readFileSync(file, 'utf8')))}{ 这不是 json\n`, 'utf8')
    const recent = await store.recentReceipts()
    assert.ok(recent.some((item) => item.query === '好的那条'), '好行被坏行带崩了')
  }),
)

/* ── 损坏恢复 ───────────────────────────────────────────────────────────── */

test(
  '容错：docs.json 损坏时当作空清单，不抛错',
  withStore(async (store, dir) => {
    mkdirSync(join(dir, 'knowledge'), { recursive: true })
    writeFileSync(join(dir, 'knowledge', 'docs.json'), '{ 这是坏 JSON', 'utf8')
    assert.deepEqual(await store.listDocs(), [])
  }),
)

test(
  '容错：段文件损坏时返回空数组，不抛错',
  withStore(async (store, dir) => {
    await mount(store)
    writeFileSync(join(dir, 'knowledge', 'chunks', 'handbook.json'), 'not json at all', 'utf8')
    assert.deepEqual(await store.readChunks('handbook'), [])
  }),
)

/* ── 清空 ───────────────────────────────────────────────────────────────── */

test(
  '清空：文档、段、回执全没了',
  withStore(async (store) => {
    await mount(store)
    await store.appendReceipt({
      atIso: new Date().toISOString(),
      trigger: 'manual',
      query: 'q',
      hits: [],
      truncated: false,
      totalChars: 0,
      latencyMs: 1,
      skipped: [],
    })
    await store.clear()
    assert.equal((await store.listDocs()).length, 0)
    assert.equal((await store.readChunks('handbook')).length, 0)
    assert.equal((await store.recentReceipts()).length, 0)
  }),
)

/* ── v2 字段与召回统计（2026-12 · A1a） ─────────────────────────────────── */

const BOT_DOC = {
  docId: 'kb-fixture01',
  title: '机械滑轮',
  source: '视频总结 · B 站视频（完整字幕总结） · https://www.bilibili.com/video/BVFixture001/',
  kind: 'markdown' as const,
  chunkCount: 0,
  charCount: 0,
  addedAt: '2030-04-05T06:07:08.000Z',
  enabled: true,
  tier: 'misc' as const,
  addedBy: 'bot' as const,
  category: 'video' as const,
  summaryQuality: 'high' as const,
  summaryMode: '完整字幕总结',
  archivedAt: '2030-04-05T06:07:08.000Z',
  bvid: 'BVFixture001',
}

test(
  'v2 字段：写进去能原样读回（老字段一个不少）',
  withStore(async (store, dir) => {
    await store.upsertDoc(BOT_DOC)
    const [doc] = await store.listDocs()
    assert.deepEqual(doc, BOT_DOC)
    // 版本号不动：新字段是可选的，老程序读新文件不该被拒绝
    const raw = JSON.parse(readFileSync(join(dir, 'knowledge', 'docs.json'), 'utf8')) as { version: number }
    assert.equal(raw.version, 1, 'schema 版本被改了')
  }),
)

test(
  'v2 字段：老数据没有这些字段时不会被补成 null',
  withStore(async (store) => {
    await mount(store)
    const [doc] = await store.listDocs()
    assert.equal(doc === undefined ? 'missing' : 'category' in doc, false, '老文档被塞进了 category')
    assert.equal(doc === undefined ? 'missing' : 'recallCount' in doc, false, '老文档被塞进了 recallCount')
  }),
)

test(
  '召回统计：bumpDocStats 累加计数并记下时间，缺失的 docId 跳过',
  withStore(async (store) => {
    await store.upsertDoc(BOT_DOC)
    await store.bumpDocStats([BOT_DOC.docId, 'kb-不存在'], '2030-05-01T00:00:00.000Z')
    let [doc] = await store.listDocs()
    assert.equal(doc?.recallCount, 1)
    assert.equal(doc?.lastRecalledAt, '2030-05-01T00:00:00.000Z')

    await store.bumpDocStats([BOT_DOC.docId], '2030-05-02T00:00:00.000Z')
    ;[doc] = await store.listDocs()
    assert.equal(doc?.recallCount, 2, '计数没有累加')
    assert.equal(doc?.lastRecalledAt, '2030-05-02T00:00:00.000Z', '时间没更新')

    // 其余字段一个都没被碰
    assert.equal(doc?.title, BOT_DOC.title)
    assert.equal(doc?.summaryQuality, 'high')
    assert.equal(doc?.enabled, true)
  }),
)

test(
  '召回统计：空列表与不存在的文档都是空操作，不写盘也不抛错',
  withStore(async (store, dir) => {
    await store.upsertDoc(BOT_DOC)
    const docsPath = join(dir, 'knowledge', 'docs.json')
    const before = readFileSync(docsPath, 'utf8')
    await store.bumpDocStats([], '2030-05-01T00:00:00.000Z')
    await store.bumpDocStats(['kb-不存在'], '2030-05-01T00:00:00.000Z')
    assert.equal(readFileSync(docsPath, 'utf8'), before)
  }),
)

test('分类推断：从来源串认出老数据的内容分类', () => {
  assert.equal(inferCategory('视频总结 · B 站视频（完整字幕总结） · https://x/1'), 'video')
  assert.equal(inferCategory('观看记录 · 抖音 · https://x/2'), 'video')
  assert.equal(inferCategory('阅读记录 · 小说 · https://x/3'), 'novel')
  assert.equal(inferCategory('主动检索 · 蜂巢纹路'), 'research')
  assert.equal(inferCategory('学习笔记 · 弦论'), 'note')
  assert.equal(inferCategory('阅读记录 · https://x/4'), 'article')
  assert.equal(inferCategory('古籍修复手册.md'), undefined, '手册被误判成经历')
  assert.equal(inferCategory(''), undefined)
})

test('经历判定：机器人归的档才算经历，世界观与人物知识不算', () => {
  const doc = { category: 'video' as const, source: '', addedBy: 'bot' as const, tier: 'misc' as const }
  assert.equal(isExperientialDoc(doc), true)
  assert.equal(isExperientialDoc({ ...doc, addedBy: 'user' }), false, '用户上传的不算经历')
  assert.equal(isExperientialDoc({ ...doc, addedBy: 'system' }), false)
  assert.equal(isExperientialDoc({ ...doc, tier: 'world' }), false, '世界观知识不该算经历')
  assert.equal(isExperientialDoc({ ...doc, tier: 'skill' }), false, '人物知识不该算经历')
  assert.equal(isExperientialDoc({ ...doc, category: 'manual' }), false)
  // 老数据没有 category：靠来源推断
  assert.equal(isExperientialDoc({ source: '视频总结 · B 站视频', addedBy: 'bot', tier: 'misc' }), true)
  assert.equal(isExperientialDoc({ source: '古籍修复手册.md', addedBy: 'bot', tier: 'misc' }), false)
})

test('可升级判定：降级或不明质量的视频总结才值得重做', () => {
  assert.equal(isUpgradeableVideoDoc(BOT_DOC), false, '高质量总结不该被重做')
  assert.equal(isUpgradeableVideoDoc({ ...BOT_DOC, summaryQuality: 'fallback' }), true)
  assert.equal(isUpgradeableVideoDoc({ ...BOT_DOC, summaryQuality: 'medium' }), false, '中等质量不算可升级')
  const legacy = { ...BOT_DOC, summaryQuality: undefined }
  assert.equal(isUpgradeableVideoDoc(legacy), true, '老视频总结（没有质量字段）应可升级')
  assert.equal(isUpgradeableVideoDoc({ ...BOT_DOC, category: 'manual', summaryQuality: 'fallback' }), false)
})

/* ── 空库 ───────────────────────────────────────────────────────────────── */

test(
  '空库：所有读操作都返回空，不抛错',
  withStore(async (store) => {
    assert.deepEqual(await store.listDocs(), [])
    assert.deepEqual(await store.readAllChunks(), [])
    assert.deepEqual(await store.recentReceipts(), [])
    assert.deepEqual(await store.readChunks('x'), [])
  }),
)

test('full text preserves UTF-8, supports bounded reads and is removed with the document', withStore(async (store) => {
  const start = '首行 😀\r\n\r\n'
  const detail = '精确细节：终点使用钛合金销钉。'
  const text = start + '正文记录。\n'.repeat(10_000) + detail
  const record = await mountDocument(store, { docId: 'complete', source: 'note.md', text }, chunkDocument)
  const path = join(store.root(), 'fulltext', 'complete.txt')
  assert.equal(readFileSync(path, 'utf8'), text)
  assert.equal(record.hasFullText, true)
  assert.equal(record.fullTextChars, text.length)
  assert.ok(record.charCount <= 6000)

  const page = await store.readFullText(record.docId, { offset: start.length, limit: 12 })
  assert.ok(page.ok)
  assert.equal(page.content, text.slice(start.length, start.length + 12))
  assert.equal(page.totalChars, text.length)
  assert.equal(page.truncated, true)
  const defaultPage = await store.readFullText(record.docId)
  const capped = await store.readFullText(record.docId, { limit: 99_999 })
  assert.ok(defaultPage.ok && capped.ok)
  assert.equal(defaultPage.content.length, 6000)
  assert.equal(capped.content.length, 24_000)

  const selected = await store.readFullText(record.docId, { query: '钛合金销钉', limit: 90 })
  assert.ok(selected.ok)
  assert.ok(selected.matchedExcerpts?.some((excerpt) => excerpt.includes('钛合金销钉')))
  assert.ok(selected.content.length <= 90)
  const missing = await store.readFullText(record.docId, { query: '月球陨石' })
  assert.ok(missing.ok)
  assert.deepEqual(missing.matchedExcerpts, [])

  await assert.rejects(mountDocument(store, { docId: 'complete', source: 'note.md', text: '字'.repeat(2_000_000) }, chunkDocument), /5 MiB/u)
  assert.equal(readFileSync(path, 'utf8'), text)
  await store.removeDoc(record.docId)
  assert.throws(() => readFileSync(path), { code: 'ENOENT' })
  assert.equal((await store.readFullText(record.docId)).ok, false)
  assert.equal((await store.readFullText('../complete')).ok, false)
}))

test('legacy documents read their chunks in ordinal order', withStore(async (store) => {
  const chunks = [
    { chunkId: 'legacy-c2', docId: 'legacy', ordinal: 1, text: 'second', charCount: 6, triggers: [] },
    { chunkId: 'legacy-c1', docId: 'legacy', ordinal: 0, text: 'first', charCount: 5, triggers: [] },
  ]
  await store.saveDocument({
    docId: 'legacy', title: 'Legacy', source: 'legacy.txt', kind: 'text', enabled: true,
    addedAt: '2026-12-01T00:00:00.000Z', chunkCount: 2, charCount: 11,
  }, chunks)
  const result = await store.readFullText('legacy')
  assert.ok(result.ok)
  assert.equal(result.hasFullText, false)
  assert.equal(result.content, 'first\n\nsecond')
  assert.equal(result.recallCount, 0)
  assert.equal(result.truncated, false)
}))

test('reinforcement persists concurrent recalls and improves ranking at the same age', withStore(async (store) => {
  const addedAt = '2030-01-01T00:00:00.000Z'
  const start = Date.parse(addedAt)
  const day = 86_400_000
  assert.equal(computeMemoryRetention({ createdAt: addedAt }, start).strength, 100)
  assert.equal(computeMemoryRetention({ createdAt: addedAt }, start + 3 * day).strength, 37)
  assert.deepEqual(computeMemoryRetention({ createdAt: addedAt }, start + 100 * day), { retention: 0.15, strength: 15 })
  for (const docId of ['forgotten', 'recalled']) {
    const content = '补纸的帘纹要与原纸一致，试验材料需要用薄纸。'
    const chunks = chunkDocument({ docId, text: content })
    await store.saveDocument({ docId, title: '纸张材料', source: 'note.md', kind: 'markdown', addedAt, enabled: true,
      chunkCount: chunks.length, charCount: content.length }, chunks)
  }
  await Promise.all([
    store.recordRecall('recalled', 'associative', start),
    store.recordRecall('recalled', 'deep', start),
  ])
  const { docs, chunks } = await store.readSnapshot()
  const recalled = docs.find(({ docId }) => docId === 'recalled')
  assert.equal(recalled?.recallCount, 3)
  assert.equal(recalled?.lastRecalledAt, addedAt)
  assert.equal(recalled?.memoryStrength, 100)
  const result = retrieveKnowledge({ query: '试验材料', docs, chunks, context: { nowMs: start + 10 * day } })
  assert.equal(result.hits[0]?.chunk.docId, 'recalled')
  const forgotten = retrieveKnowledge({ query: '试验材料', docs, chunks, options: { docIds: ['forgotten'] },
    context: { nowMs: start + 10 * day } })
  assert.equal(forgotten.hits[0]?.chunk.docId, 'forgotten')
}))
