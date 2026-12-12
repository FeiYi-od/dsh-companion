import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chunkDocument } from '../../src/core/knowledge/knowledge-chunk.ts'
import { createInMemoryMaterialSource } from '../../src/core/life/study/material-source.ts'
import type { StudyPlan } from '../../src/core/life/study/plan.ts'
import { createDailyStudy } from '../../src/host/dsh/daily-study.ts'
import { createKnowledgeStore, mountDocument } from '../../src/host/dsh/knowledge-store.ts'

test('daily study forwards observations and persists the actual research excerpt for sharing', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshc-curiosity-study-'))
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE companion_daily_study (
      identity TEXT NOT NULL, day TEXT NOT NULL, title TEXT NOT NULL, doc_id TEXT NOT NULL,
      source_label TEXT NOT NULL, at_iso TEXT NOT NULL, course_id TEXT NOT NULL, chapter INTEGER NOT NULL,
      PRIMARY KEY (identity, day)) WITHOUT ROWID`)
    const store = createKnowledgeStore({ dataDir })
    const observations = ['【快讯】深海热液口如何维系生态', '韦布望远镜的镀金镜片']
    const query = '深海热液口如何维系生态'
    const passage = '研究人员用连续数月的传感器记录发现在海底热液出口附近的微生物能从硫化物中获取能量。'
    const refresh = async () => undefined
    const study = createDailyStudy(db, store, refresh, async (input) => {
      assert.deepEqual(input.observations, observations)
      return [{ url: 'https://example.org/vents', title: '热液口生态指南', text: passage.repeat(4), observationQuery: query }]
    })
    assert.equal((await study.run({
      identity: 'fixture', dateKey: '2026-12-07', atIso: '2026-12-07T10:00:00Z',
      source: createInMemoryMaterialSource({}), topics: [], observations,
    })).state, 'learned')
    const [receipt] = createDailyStudy(db, store, refresh).forDateRange('fixture', '2026-12-07', '2026-12-07')
    assert.equal(receipt?.title, '热液口生态指南')
    assert.equal(receipt.discovery?.query, query)
    assert.ok(receipt.discovery?.excerpt.includes('微生物能从硫化物中获取能量'))
  } finally {
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('自主学习基于可验证原文，生活日去重，跨重启继续下一章', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshc-study-'))
  const db = new DatabaseSync(':memory:')
  try {
    const store = createKnowledgeStore({ dataDir })
    let refreshCount = 0
    const refresh = async () => { refreshCount++ }
    const passages = ['湿敏纤维需要缓慢干燥', '记录室内湿度的变化', '先用对照样本检查颜色']
    const plan: StudyPlan = { version: 1, courses: [{ courseId: 'fixture', title: '馆藏登记', chapters: [1, 2].map((order) => ({
      order, chapterId: 'ch-' + order, title: '样本 ' + order, estMinutes: 20,
      sourceRef: { docId: 'doc-' + order, file: 'fixtures.md' },
      points: passages.map((anchor, i) => ({ pointId: 'p-' + i, title: '核对 ' + i, anchor })),
    })) }] }
    const atIso = '2026-11-27T12:00:00Z'
    const identity = 'fixture'
    const source = createInMemoryMaterialSource({ 'fixtures.md': '这是一份用于验收的模拟材料。\n' + passages.join('。\n') })
    const input = { plan, identity, atIso, dateKey: '2026-11-27', source, topics: ['馆藏登记'] }
    const start = createDailyStudy(db, store, refresh)
    assert.equal((await start.run({ ...input, source: createInMemoryMaterialSource({}) })).state, 'no-material')
    const first = await Promise.all([start.run(input), start.run(input)])
    assert.deepEqual(first.map((row) => row.state), ['learned', 'already'])
    assert.ok(first[0]?.state === 'learned')
    assert.ok((await store.readChunks(first[0].docId)).some((chunk) => chunk.text.includes(passages[0]!)))
    const restored = createDailyStudy(db, store, refresh)
    assert.equal((await restored.run(input)).state, 'already')
    assert.equal((await restored.run({ ...input, dateKey: '2026-11-28' })).state, 'learned')
    assert.ok(restored.recent(identity)[0]?.title.endsWith('样本 2'))
    assert.equal((await store.listDocs()).filter((doc) => doc.addedBy === 'bot').length, 2)
    assert.equal(refreshCount, 2)

    const shelf = { docId: 'mounted-one', title: '馆藏登记补编', source: '用户上传', kind: 'markdown' as const,
      text: '这条馆藏记录详细描述了一组样本的来源，入柜时需复核单据并记下保管人。', addedBy: 'user' as const }
    await mountDocument(store, shelf, (item) => chunkDocument(item))
    const fromShelf = await restored.run({ ...input, dateKey: '2026-11-29' })
    assert.ok(fromShelf.state === 'learned' && fromShelf.docId === shelf.docId)
    assert.equal((await restored.run({ ...input, dateKey: '2026-11-30' })).state, 'no-material')
  } finally {
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('学习的日期范围读取包含 30 条之前的回执且限定到角色', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshc-study-range-'))
  const db = new DatabaseSync(':memory:')
  try {
    const study = createDailyStudy(db, createKnowledgeStore({ dataDir }), async () => undefined)
    const insert = db.prepare('INSERT INTO companion_daily_study (identity, day, title, doc_id, source_label, at_iso, course_id, chapter) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const seed = (identity: string, dateKey: string) => {
      const title = '已读馆藏资料'
      const docId = `${identity}-${dateKey}`
      const sourceLabel = '馆藏文献记录'
      const atIso = `${dateKey}T10:30:00+08:00`
      insert.run(identity, dateKey, title, docId, sourceLabel, atIso, '', 0)
      return { title, docId, sourceLabel, atIso, dateKey }
    }
    seed('fixture', '2026-09-29')
    const from = seed('fixture', '2026-09-30')
    const through = seed('fixture', '2026-10-01')
    seed('foreign', '2026-10-01')
    for (let day = 2; day <= 31; day++) seed('fixture', `2026-10-${String(day).padStart(2, '0')}`)
    seed('fixture', '2026-11-01')

    assert.equal(study.recent('fixture').length, 30)
    assert.ok(!study.recent('fixture').some(({ docId }) => docId === through.docId))
    const receipts = (start: string, end: string) => study.forDateRange('fixture', start, end).map((row) => ({ ...row }))
    assert.deepEqual(receipts('2026-09-30', '2026-10-01'), [through, from])
    assert.deepEqual(receipts('2026-10-01', '2026-10-01'), [through])
    assert.deepEqual(study.forDateRange('missing', '2026-09-30', '2026-10-01'), [])
  } finally {
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

const WEB_TEXT =
  '馆藏登记的第一步是核对入柜单据，单据上的编号必须与实物标签逐字一致，任何涂改都要登记。' +
  '第二步是记录保管环境，湿度偏高时先做除湿处理，再放入样本，避免纤维受潮变色。' +
  '交接后将责任人、日期、温湿度读数和分类位置录入当日清单，并留下对应的复核记录。'

test('网页学习入库：只收已读有效页面，同源去重，最终 URL 作引文', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshc-study-web-'))
  const db = new DatabaseSync(':memory:')
  try {
    const store = createKnowledgeStore({ dataDir })
    const refresh = async () => undefined
    const input = {
      identity: 'fixture', atIso: '2026-12-01T12:00:00Z', dateKey: '2026-12-01',
      source: createInMemoryMaterialSource({}), topics: ['馆藏登记'],
    }
    const calls: { identity: string; dateKey: string; topics: readonly string[] }[] = []
    const browse = async (query: { identity: string; dateKey: string; topics: readonly string[] }) => {
      calls.push(query)
      return [
        { title: '空页', url: 'https://example.org/short', text: '太短' },
        { title: '凭据', url: 'https://' + 'user' + ':' + 'pass@example.org/secret', text: WEB_TEXT },
        { title: '非 HTTP', url: 'ftp://example.org/file', text: WEB_TEXT },
        { title: '馆藏登记指南', url: 'https://example.org/guide#intro', text: WEB_TEXT },
        // 同源（只差 hash）的重复条目，必须被吃掉。
        { title: '馆藏登记指南（重复）', url: 'https://example.org/guide', text: WEB_TEXT },
      ]
    }
    const study = createDailyStudy(db, store, refresh, browse)
    const first = await study.run(input)
    assert.ok(first.state === 'learned')
    assert.equal(first.sourceLabel, 'https://example.org/guide')
    assert.deepEqual(calls, [{ identity: 'fixture', dateKey: '2026-12-01', topics: ['馆藏登记'] }])
    const webDocs = (await store.listDocs()).filter((doc) => doc.addedBy === 'bot')
    assert.equal(webDocs.length, 1)
    assert.equal(webDocs[0]?.source, 'https://example.org/guide')
    const chunks = await store.readChunks(first.docId)
    assert.ok(chunks.some((chunk) => chunk.text.includes('核对入柜单据')))
    assert.ok(chunks.some((chunk) => chunk.text.includes('<web>')))
    assert.ok(!chunks.some((chunk) => chunk.text.includes('凭据')))

    // 同一天最多一个完成回执；重启后同源不再重复入库。
    assert.equal((await study.run({ ...input, atIso: '2026-12-01T13:00:00Z' })).state, 'already')
    const restored = createDailyStudy(db, store, refresh, async () => [{ title: '馆藏登记指南', url: 'https://example.org/guide', text: WEB_TEXT }])
    assert.equal((await restored.run({ ...input, dateKey: '2026-12-02' })).state, 'no-material')
    assert.equal((await store.listDocs()).filter((doc) => doc.addedBy === 'bot').length, 1)
    assert.equal(restored.recent('fixture').length, 1)

    // 读取失败从容退回本地书架。
    const shelf = { docId: 'shelf-web', title: '馆藏登记补编', source: '用户上传', kind: 'markdown' as const,
      text: '这条馆藏记录详细描述了一组样本的来源，入柜时需复核单据并记下保管人。', addedBy: 'user' as const }
    await mountDocument(store, shelf, (item) => chunkDocument(item))
    const failing = createDailyStudy(db, store, refresh, async () => { throw new Error('offline') })
    const fromShelf = await failing.run({ ...input, dateKey: '2026-12-03' })
    assert.ok(fromShelf.state === 'learned' && fromShelf.docId === shelf.docId)
    // 旧调用（不传 browse）仍然可用。
    const legacy = createDailyStudy(db, store, refresh)
    assert.equal((await legacy.run({ ...input, dateKey: '2026-12-04' })).state, 'no-material')
  } finally {
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
