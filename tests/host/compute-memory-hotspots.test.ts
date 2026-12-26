import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { KnowledgeChunk } from '../../src/core/knowledge/knowledge-chunk.ts'
import { retrieveKnowledge, tokenize } from '../../src/core/knowledge/knowledge-retrieve.ts'
import { createMemoryQueryService } from '../../src/core/memory/query-service.ts'

function chunk(text: string, ordinal: number, docId = 'book'): KnowledgeChunk {
  return { docId, ordinal, chunkId: docId + ordinal, text, charCount: text.length, triggers: [], headingPath: [] }
}

// 小样本按原全词表算法独立计算名次。弱命中段也参与 DF，但不入最终关键词榜。
function originalRanking(chunks: KnowledgeChunk[], query: string, strong: (text: string) => boolean) {
  const terms = new Set(tokenize(query))
  const df = new Map<string, number>()
  const rows = chunks.map(item => {
    const counts = new Map<string, number>()
    for (const token of tokenize(item.text)) counts.set(token, (counts.get(token) ?? 0) + 1)
    for (const token of counts.keys()) df.set(token, (df.get(token) ?? 0) + 1)
    return { item, counts }
  })
  return rows.map(({ item, counts }) => {
    let score = 0
    for (const term of terms) {
      const tf = counts.get(term)
      if (tf) score += Math.log(1 + chunks.length / df.get(term)!) * tf
    }
    return { item, score }
  }).filter(hit => hit.score > 0 && strong(hit.item.text))
    .sort((a, b) => b.score - a.score).map(hit => hit.item.chunkId)
}

test('知识检索逐名次比对全词表，覆盖重复词、弱命中、同分、中英数字及无命中', () => {
  const docs = [{ docId: 'book', title: '', enabled: true }, { docId: 'disabled', title: '', enabled: false }]
  const samples = ['海图', '夜航 夜航', '海图 海图', '海', '海 海 海', '图 夜', '图 航',
    'ALPHA-beta 47', '47 alpha-Beta 47', '夜航 海图', '海图 Alpha-beta 47', '海图', '无关段落']
  // 互异的无关正文避免 MMR 将同分段当作重复内容移除。
  const chunks = samples.map((text, i) => chunk(text + ' ' +
    Array.from({ length: 40 }, (_, j) => String.fromCharCode(0x5100 + i * 40 + j)).join(''), i))
  const cases: [string, (text: string) => boolean][] = [
    ['海图 夜航 海图 Alpha-beta 47', text => /海图|夜航/u.test(text)],
    ['ALPHA-beta 47 47', text => /alpha-beta|47/iu.test(text)],
    ['海图 海图', text => text.includes('海图')],
    ['海', () => false], ['无匹配词', () => false], ['', () => false],
  ]
  for (const [query, strong] of cases) {
    const expected = originalRanking(chunks, query, strong)
    const result = retrieveKnowledge({ query, docs, chunks: [...chunks, chunk(query.repeat(4), 0, 'disabled')],
      options: { topK: chunks.length, budgetChars: 10000, mmrLambda: 1 } })
    assert.deepEqual(result.hits.map(hit => hit.chunk.chunkId), expected, query)
    assert.deepEqual(result.hits.map(hit => hit.ranks.keyword), expected.map((_, i) => i + 1))
    assert.deepEqual(result.routes, { keyword: expected.length > 0, title: false, vector: false })
  }
})

test('知识库尾段仍可命中，保留标题、向量、预算与重复段的处理', () => {
  const docs = [{ docId: 'book', title: '', enabled: true }]
  const chunks = Array.from({ length: 2000 }, (_, i) => chunk('普通材料' + i, i))
  const tail = chunk('楮皮纸的纤维有韧性，适合修补书页。', chunks.length)
  const near = { ...tail, chunkId: 'duplicate', ordinal: tail.ordinal + 1 }
  const title = { ...chunk('纸张分类章节', near.ordinal + 1), headingPath: ['楮皮纸'] }
  const result = retrieveKnowledge({ docs, query: '楮皮纸', chunks: [...chunks, tail, near, title],
    vectorScores: new Map([[tail.chunkId, 1]]), options: { budgetChars: tail.charCount, topK: 5 } })
  assert.deepEqual(result.routes, { keyword: true, title: true, vector: true })
  assert.equal(result.hits[0]?.chunk, tail)
  assert.equal(result.hits[0]?.ranks.keyword, 1)
  assert.equal(result.hits[0]?.ranks.vector, 1)
  assert.ok(result.skipped.some(hit => hit.chunkId === 'duplicate' && hit.why.includes('重复')))
  assert.ok(result.skipped.some(hit => hit.chunkId === title.chunkId && hit.why.includes('预算')))
})

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec('create table memory(persona_id text, world_id text, scope text, scope_owner_id text, deleted_at integer, status text, updated_at integer)')
  const service = createMemoryQueryService({
    getDb: () => db, identityIds: () => ({ personaId: 'current', worldId: 'here' }),
    labelFor: id => id === 'p-local' ? '优先使用此名称' : undefined,
    relationTierFor: id => id === 'p-local' ? 'friend' : undefined,
  })
  return { db, async viewers() {
    const result = await service.viewers!()
    assert.ok(result.ok)
    return result.value.items
  } }
}

test('面板读取范围限于当前页及别名，保留首个有效平台、主人优先和人设世界隔离', async t => {
  const { db, viewers } = fixture()
  t.after(() => db.close())
  let names = 0, links = 0
  db.function('read_name', value => { names++; return value })
  db.function('read_platform', value => { links++; return value })
  db.exec(`
    create table people(person_id text primary key, display_name text);
    create table links(person_id text, platform text, platform_uid text, created_at integer);
    create view companion_person as select person_id, read_name(display_name) display_name from people;
    create view companion_person_link as select person_id, read_platform(platform) platform, platform_uid, created_at from links;
    with recursive s(i) as (values(1) union all select i+1 from s where i < 10000)
      insert into people select 'p-'||i, '合成'||i from s;
    insert into links select person_id, 'qq', substr(person_id,3), rowid from people;
    insert into people values ('p-local', '旧别名');
    insert into links values ('p-local','unknown','unused',1), ('p-local','wechat','only-uid',2),
      ('p-local','qq','another',3), ('unrelated','bilibili','grp',4);
    insert into memory values
      ('other','here','contact_private','p-1',null,'active',1),
      ('current','elsewhere','contact_private','p-2',null,'active',2),
      ('current','here','contact_private','p-3',1,'deleted',3),
      ('current','here','contact_private','p-local',null,'active',4),
      ('current','here','platform_interaction','p-local',null,'active',5),
      ('current','here','group_public','p-grp',null,'active',6),
      ('current','here','contact_private','9876',null,'active',7),
      ('current','here','contact_private','p-owner',null,'active',8);
  `)
  const rows = await viewers()
  assert.deepEqual(rows.map(row => [row.id, row.label, row.platform, row.count]), [
    ['p-owner', '主人', undefined, 1], ['p-local', '优先使用此名称', 'wechat', 2],
    ['9876', '合成9876', 'qq', 1], ['p-grp', undefined, 'bilibili', 1],
  ])
  assert.equal(names, 2)
  assert.equal(links, 5)
  db.exec("delete from links where platform='wechat'")
  assert.equal((await viewers())[1]?.platform, 'qq')
  db.exec('delete from memory')
  const previous = [names, links]
  assert.deepEqual(await viewers(), [])
  assert.deepEqual([names, links], previous)
})

test('面板 256 个对象不缩页，缺失可选目录时仍可读取，建表后可补齐页尾对象', async t => {
  const { db, viewers } = fixture()
  t.after(() => db.close())
  db.exec(`
    with recursive s(i) as (values(1) union all select i+1 from s where i < 300)
      insert into memory select 'current','here','contact_private','p-'||i,null,'active',i from s;
  `)
  const rows = await viewers()
  assert.equal(rows.length, 256)
  assert.equal(rows.at(-1)?.id, 'p-45')
  db.exec(`
    create table companion_person(person_id text primary key, display_name text);
    create table companion_person_link(person_id text, platform text, platform_uid text, created_at integer);
    insert into companion_person values ('p-45','页尾');
    insert into companion_person_link values ('p-45','tieba','x',1);
  `)
  const last = (await viewers()).at(-1)
  assert.equal(last?.label, '页尾')
  assert.equal(last?.platform, 'tieba')
})
