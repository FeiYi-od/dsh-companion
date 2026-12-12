import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkDocument, type KnowledgeChunk } from '../../src/core/knowledge/knowledge-chunk.ts'
import { retrieveKnowledge, tokenize } from '../../src/core/knowledge/knowledge-retrieve.ts'

/* ── 语料 ───────────────────────────────────────────────────────────────── */

const DOC = [
  '# 第一章 材料',
  '',
  '补纸的帘纹要与原纸一致，宁可稍薄不可过厚。厚纸压不住薄书口，薄纸托不住厚书页。',
  '',
  '选纸时先对着光看帘纹密度。密则紧，疏则松，这一点最容易看走眼。',
  '',
  '## 补纸',
  '',
  '常见的是楮皮纸和竹纸。楮皮纸韧，竹纸脆。修明清书多用竹纸，修宋元本多用皮纸。',
  '',
  '# 第二章 工具',
  '',
  '镊子、棕刷、浆糊、石板。浆糊要自己打，买的成品劲儿不对，容易脱胶。',
  '',
].join('\n')

const DOC2 = [
  '# 河畔小城旧俗',
  '',
  '旧时书铺在梅雨季会闭门晒书，称作过夏。晒书要选连晴三日，翻动时轻手轻脚。',
  '',
].join('\n')

const CHUNKS: readonly KnowledgeChunk[] = [
  ...chunkDocument({ docId: 'hb', text: DOC }),
  ...chunkDocument({ docId: 'lj', text: DOC2 }),
]

const DOCS = [
  { docId: 'hb', title: '古籍修复手册', enabled: true },
  { docId: 'lj', title: '河畔小城旧俗', enabled: true },
]

/* ── 分词 ───────────────────────────────────────────────────────────────── */

test('分词：中文出单字与二元组', () => {
  const tokens = tokenize('补纸')
  assert.ok(tokens.includes('补纸'), `缺二元组：${JSON.stringify(tokens)}`)
  assert.ok(tokens.includes('补'), `缺单字：${JSON.stringify(tokens)}`)
})

test('分词：单字停用字被过滤，二元组保留', () => {
  const tokens = tokenize('这是什么的问题')
  assert.equal(tokens.includes('的'), false, '停用单字没被过滤')
  assert.equal(tokens.includes('问'), false, '停用单字没被过滤')
  // 二元组「什么」应当保留（自带区分度）
  assert.ok(tokens.includes('什么'), `二元组被误删：${JSON.stringify(tokens)}`)
})

/* ── 相关性 ─────────────────────────────────────────────────────────────── */

test('检索：相关查询能命中，且都来自对应文档', () => {
  const result = retrieveKnowledge({ query: '补纸怎么选', chunks: CHUNKS, docs: DOCS })
  assert.ok(result.hits.length > 0, '相关查询没命中任何段')
  for (const hit of result.hits) {
    assert.equal(hit.chunk.docId, 'hb', `命中了不相关的文档：${hit.chunk.docId}`)
  }
})

test('检索：**完全无关的查询必须 0 命中**（这是最关键的一条）', () => {
  /*
   * 第一版这里会命中 3 段 —— 因为中文单字分词太宽，
   * 「完全无关的问题」里的 `的`/`问`/`题` 在正文里都有。
   * 修法是两条：分词过滤单字停用字 + `hasStrongHit` 要求至少一个二元组重合。
   */
  const result = retrieveKnowledge({ query: '完全无关的问题', chunks: CHUNKS, docs: DOCS })
  assert.equal(result.hits.length, 0, `无关查询仍命中：${JSON.stringify(result.hits.map((hit) => hit.chunk.text.slice(0, 20)))}`)
})

test('检索：空查询 0 命中', () => {
  assert.equal(retrieveKnowledge({ query: '', chunks: CHUNKS, docs: DOCS }).hits.length, 0)
  assert.equal(retrieveKnowledge({ query: '   ', chunks: CHUNKS, docs: DOCS }).hits.length, 0)
})

test('检索：单字查询不做强命中判定（避免误伤）', () => {
  // 「纸」只有一个字，凑不出二元组 → hasStrongHit 走退化分支（整词包含）
  const result = retrieveKnowledge({ query: '纸', chunks: CHUNKS, docs: DOCS })
  // 不强求命中，但不能崩
  assert.ok(Array.isArray(result.hits))
})

/* ── 标题路 ─────────────────────────────────────────────────────────────── */

test('检索：命中章节标题时，那一段排得靠前', () => {
  const result = retrieveKnowledge({ query: '补纸', chunks: CHUNKS, docs: DOCS })
  assert.ok(result.hits.length > 0)
  const top = result.hits[0]
  const inTitledSection = top?.chunk.headingPath.some((part) => part.includes('补纸')) === true
  const inBody = top?.chunk.text.includes('补纸') === true
  assert.ok(inTitledSection || inBody, `排第一的段跟「补纸」无关：${top?.chunk.text.slice(0, 30)}`)
})

/* ── 文档开关 ───────────────────────────────────────────────────────────── */

test('检索：停用的文档不参与', () => {
  const docs = [
    { docId: 'hb', title: '古籍修复手册', enabled: false },
    { docId: 'lj', title: '河畔小城旧俗', enabled: true },
  ]
  const result = retrieveKnowledge({ query: '补纸怎么选', chunks: CHUNKS, docs })
  assert.equal(result.hits.length, 0, '停用的文档仍被检索到')
})

test('检索：docIds 能限定范围', () => {
  const result = retrieveKnowledge({
    query: '晒书',
    chunks: CHUNKS,
    docs: DOCS,
    options: { docIds: ['hb'] },
  })
  for (const hit of result.hits) assert.equal(hit.chunk.docId, 'hb')
})

/* ── 预算与去重 ─────────────────────────────────────────────────────────── */

test('检索：预算不足时截断，并记录原因', () => {
  const result = retrieveKnowledge({
    query: '补纸',
    chunks: CHUNKS,
    docs: DOCS,
    options: { budgetChars: 40 },
  })
  assert.ok(result.totalChars <= 40, `超预算了：${result.totalChars}`)
  // 要么截断标记为真，要么本来就只有一段装得下
  if (result.truncated) {
    assert.ok(result.skipped.length > 0, '标了截断但没说跳过了什么')
    assert.ok(result.skipped.some((item) => item.why.includes('预算')), `跳过原因没写清：${JSON.stringify(result.skipped)}`)
  }
})

test('检索：topK 限制生效', () => {
  const result = retrieveKnowledge({
    query: '纸',
    chunks: CHUNKS,
    docs: DOCS,
    options: { topK: 1 },
  })
  assert.ok(result.hits.length <= 1, `超出 topK：${result.hits.length}`)
})

test('检索：近重复段被 MMR 挡掉并记录原因', () => {
  /*
   * 造两份高度重合的段：同一段话复制两遍，放在不同 docId 下。
   * MMR 应该只留一段，另一段进 skipped 且理由是"高度重复"。
   */
  const dupText = '补纸的帘纹要与原纸一致，宁可稍薄不可过厚。这句话重复出现是为了测试去重逻辑。'
  const many = [
    ...chunkDocument({ docId: 'a', text: dupText }),
    ...chunkDocument({ docId: 'b', text: dupText }),
  ]
  const docs = [
    { docId: 'a', title: 'A', enabled: true },
    { docId: 'b', title: 'B', enabled: true },
  ]
  const result = retrieveKnowledge({ query: '补纸', chunks: many, docs })
  assert.ok(result.hits.length <= 1, `重复段没被挡住：${result.hits.length}`)
  if (result.hits.length === 1) {
    assert.ok(
      result.skipped.some((item) => item.why.includes('重复')),
      `跳过原因里没提重复：${JSON.stringify(result.skipped)}`,
    )
  }
})

/* ── 分数修正：质量 / 新鲜度 / 语境（2026-12 · A1a） ─────────────────────── */

/** 两篇内容几乎一样、只差 v2 字段的文档，用来单独看某一项因子。 */
function twins(extra: readonly [Record<string, unknown>, Record<string, unknown>]) {
  const text = '补纸的帘纹要与原纸一致，宁可稍薄不可过厚。厚纸压不住薄书口，薄纸托不住厚书页。'
  return {
    chunks: [...chunkDocument({ docId: 'x', text }), ...chunkDocument({ docId: 'y', text })],
    docs: [
      { docId: 'x', title: '甲', enabled: true, ...extra[0] },
      { docId: 'y', title: '乙', enabled: true, ...extra[1] },
    ],
  }
}

const scoreOf = (hits: readonly { chunk: { docId: string }; score: number }[], docId: string): number =>
  hits.find((hit) => hit.chunk.docId === docId)?.score ?? Number.NaN

test('修正：老数据（无 v2 字段、无 context）的分数逐位不变', () => {
  /*
   * 这是 A1a 的底线：新字段一个都没有时，分数必须和加这些字段之前完全相等 ——
   * 不是"接近"，是 `Object.is` 相等。任何乘 1 之外的改动都会在这里被逮住。
   */
  const base = retrieveKnowledge({ query: '补纸怎么选', chunks: CHUNKS, docs: DOCS })
  const withUndefined = retrieveKnowledge({
    query: '补纸怎么选',
    chunks: CHUNKS,
    docs: DOCS.map((doc) => ({ ...doc, category: undefined, summaryQuality: undefined, archivedAt: undefined })),
  })
  assert.deepEqual(
    withUndefined.hits.map((hit) => hit.score),
    base.hits.map((hit) => hit.score),
  )
  assert.ok(base.hits.length > 0)
})

test('修正：降级总结打折（high 1.0 > medium 0.85 > fallback 0.6）', () => {
  const text = '补纸的帘纹要与原纸一致，宁可稍薄不可过厚。厚纸压不住薄书口，薄纸托不住厚书页。'
  const chunks = chunkDocument({ docId: 'd', text })
  const of = (summaryQuality: 'high' | 'medium' | 'fallback'): number =>
    retrieveKnowledge({ query: '补纸怎么选', chunks, docs: [{ docId: 'd', title: '甲', enabled: true, summaryQuality }] })
      .hits[0]?.score ?? Number.NaN
  assert.ok(of('high') > of('medium'), 'medium 没有比 high 低')
  assert.ok(of('medium') > of('fallback'), 'fallback 没有比 medium 低')
  assert.equal(of('high'), retrieveKnowledge({ query: '补纸怎么选', chunks, docs: [{ docId: 'd', title: '甲', enabled: true }] }).hits[0]?.score)
})

test('修正：同一份内容里，总结质量高的排在前面', () => {
  const { chunks, docs } = twins([
    { summaryQuality: 'fallback' },
    { summaryQuality: 'high' },
  ])
  const result = retrieveKnowledge({ query: '补纸怎么选', chunks, docs })
  assert.equal(result.hits[0]?.chunk.docId, 'y', '高质量总结没排在降级总结前面')
})

test('修正：经历类内容随时间淡忘，但不会掉到零', () => {
  const archivedAt = '2030-01-01T00:00:00.000Z'
  const at = (days: number): number => Date.parse(archivedAt) + days * 86_400_000
  const { chunks } = twins([{ category: 'research', archivedAt }, {}])
  const docs = [
    { docId: 'x', title: '甲', enabled: true, category: 'research' as const, archivedAt },
    { docId: 'y', title: '乙', enabled: true, category: 'research' as const, archivedAt },
  ]
  const fresh = retrieveKnowledge({ query: '补纸怎么选', chunks, docs, context: { nowMs: at(0) } })
  const stale = retrieveKnowledge({ query: '补纸怎么选', chunks, docs, context: { nowMs: at(90) } })
  const afterThreeDays = retrieveKnowledge({ query: '补纸怎么选', chunks, docs, context: { nowMs: at(3) } })
  const expectedMultiplier = 0.7 + 0.3 * Math.exp(-1)
  assert.ok(Math.abs(scoreOf(afterThreeDays.hits, 'x') / scoreOf(fresh.hits, 'x') - expectedMultiplier) < 1e-9)
  assert.ok(scoreOf(stale.hits, 'x') < scoreOf(fresh.hits, 'x'), '老资料没有衰减')
  assert.ok(scoreOf(stale.hits, 'x') >= scoreOf(fresh.hits, 'x') * 0.745 - 1e-12, '衰减跌破了记忆权重下限')
})

test('修正：手册与世界观知识不随时间淡忘', () => {
  const archivedAt = '2030-01-01T00:00:00.000Z'
  const chunks = chunkDocument({ docId: 'd', text: '补纸的帘纹要与原纸一致，宁可稍薄不可过厚。厚纸压不住薄书口。' })
  const score = (extra: Record<string, unknown>, days: number): number =>
    retrieveKnowledge({
      query: '补纸怎么选',
      chunks,
      docs: [{ docId: 'd', title: '甲', enabled: true, archivedAt, ...extra }],
      context: { nowMs: Date.parse(archivedAt) + days * 86_400_000 },
    }).hits[0]?.score ?? Number.NaN
  for (const extra of [{ category: 'manual' as const }, { category: 'video' as const, tier: 'world' as const }]) {
    assert.equal(score(extra, 3650), score(extra, 0), `${JSON.stringify(extra)} 不该衰减`)
  }
})

test('修正：语境加成只在对应触发方式下生效', () => {
  const { chunks, docs } = twins([{ category: 'video' }, { category: 'manual' }])
  const videoWith = (trigger: string): number =>
    scoreOf(retrieveKnowledge({ query: '补纸怎么选', chunks, docs, context: { trigger } }).hits, 'x')
  const manualWith = (trigger: string): number =>
    scoreOf(retrieveKnowledge({ query: '补纸怎么选', chunks, docs, context: { trigger } }).hits, 'y')

  // recall：经历类抬一档
  assert.ok(videoWith('recall') > videoWith('question'), 'recall 没给经历类加成')
  assert.equal(manualWith('recall'), manualWith('question'), 'recall 不该给手册加成')
  // 其它触发方式一律不加成
  for (const trigger of ['question', 'topic-continuation', 'unknown']) {
    assert.equal(videoWith(trigger), videoWith('question'), `${trigger} 不该有加成`)
  }
})

test('修正：persona-gap 抬的是人物知识档', () => {
  const chunks = chunkDocument({ docId: 'd', text: '补纸的帘纹要与原纸一致，宁可稍薄不可过厚。厚纸压不住薄书口。' })
  const run = (tier: 'world' | 'skill' | 'misc', trigger?: string): number =>
    retrieveKnowledge({
      query: '补纸怎么选',
      chunks,
      docs: [{ docId: 'd', title: '甲', enabled: true, tier }],
      ...(trigger === undefined ? {} : { context: { trigger } }),
    }).hits[0]?.score ?? Number.NaN
  for (const tier of ['world', 'skill', 'misc'] as const) {
    const gap = run(tier, 'persona-gap')
    const plain = run(tier)
    if (tier === 'skill') assert.ok(gap > plain, 'persona-gap 没给技能档加成')
    else assert.equal(gap, plain, `${tier} 档不该被 persona-gap 加成`)
  }
})

/* ── 可解释性 ───────────────────────────────────────────────────────────── */

test('检索：每条命中都带来源标题与各路名次', () => {
  const result = retrieveKnowledge({ query: '补纸', chunks: CHUNKS, docs: DOCS })
  for (const hit of result.hits) {
    assert.ok(hit.docTitle.length > 0, '缺文档标题')
    assert.ok(hit.score > 0, '分数非正')
    assert.ok(
      hit.ranks.keyword !== undefined || hit.ranks.title !== undefined,
      '没记录任何一路的名次',
    )
  }
})

test('检索：routes 如实报告哪几路跑过', () => {
  const noVector = retrieveKnowledge({ query: '补纸', chunks: CHUNKS, docs: DOCS })
  assert.equal(noVector.routes.vector, false, '没给向量却报告跑过')

  const withVector = retrieveKnowledge({
    query: '补纸',
    chunks: CHUNKS,
    docs: DOCS,
    vectorScores: new Map(CHUNKS.map((chunk) => [chunk.chunkId, 0.5])),
  })
  assert.equal(withVector.routes.vector, true, '给了向量却没报告')
})

test('检索：向量路能独立把某段顶上来', () => {
  /*
   * 构造一个关键词路完全命不中、但向量分很高的场景：
   * 查询「浆糊」对『晒书』那段没有二元组重合，关键词路会过滤掉它；
   * 但只要外部给了高向量分，它就应该出现在结果里。
   */
  const sittingChunk = CHUNKS.find((chunk) => chunk.text.includes('晒书'))
  assert.ok(sittingChunk !== undefined, '语料里没有晒书段')
  const scores = new Map<string, number>([[sittingChunk.chunkId, 0.95]])
  const result = retrieveKnowledge({ query: '浆糊', chunks: CHUNKS, docs: DOCS, vectorScores: scores })
  assert.ok(
    result.hits.some((hit) => hit.chunk.chunkId === sittingChunk.chunkId),
    '向量路的高分没把段顶上来',
  )
})

test('检索：空库不炸', () => {
  const result = retrieveKnowledge({ query: '补纸', chunks: [], docs: [] })
  assert.deepEqual(result.hits, [])
  assert.equal(result.totalChars, 0)
  assert.deepEqual(result.routes, { keyword: false, vector: false, title: false })
})

test('an old exact keyword phrase can outrank a fresh partial match', () => {
  const addedAt = '2030-01-01T00:00:00.000Z'
  const archivedAt = '2020-01-01T00:00:00.000Z'
  const docs = [
    { docId: 'fresh', title: 'Daily field notes', enabled: true, addedAt },
    { docId: 'old', title: 'Equipment reference', enabled: true, addedAt: archivedAt },
  ]
  const chunks = [
    ...chunkDocument({ docId: 'fresh', text: 'The pulley design uses brackets. The field team adjusted several pulley brackets.' }),
    ...chunkDocument({ docId: 'old', text: 'Inspect the pulley calibration before applying the load.' }),
  ]
  const { hits } = retrieveKnowledge({ query: 'pulley calibration', docs, chunks, context: { nowMs: Date.parse(addedAt) } })
  assert.equal(hits[0]?.chunk.docId, 'old')
  assert.equal(hits.length, 2)
})
