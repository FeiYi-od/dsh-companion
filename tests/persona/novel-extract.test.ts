import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildPersonaExtractionPrompt,
  buildWorldbookExtractionPrompt,
  extractJsonBlock,
  parsePersonaExtraction,
  parseWorldbookExtraction,
} from '../../src/core/persona/novel-extract.ts'

/* ── 提示词：必须带上那三条约束 ─────────────────────────────────────────── */

test('提示词：明确要求"只输出一个 JSON 对象"', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色' })
  assert.match(prompt, /只输出一个 JSON 对象/)
  assert.match(prompt, /```json/)
})

test('提示词：明确禁止编造，并给出具体反例', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色' })
  assert.match(prompt, /不许编造/)
  /*
   * 抽象要求对模型无效。必须有一个具体反例 ——
   * 「原文只说她在博物馆修纸，就不要写她 27 岁」这种才管用。
   */
  assert.match(prompt, /反例/)
  assert.match(prompt, /宁可 `age: null`/)
})

test('提示词：逐字段列出字段名（一个字母错整个解析就废）', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色' })
  for (const field of ['displayName', 'identity', 'contradictions', 'expression', 'catchphrases']) {
    assert.ok(prompt.includes(field), `缺字段：${field}`)
  }
})

test('提示词：点名 contradictions 是最重要的字段', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色' })
  assert.match(prompt, /contradictions.*最重要|最重要的字段/)
  assert.match(prompt, /先找矛盾/)
})

test('提示词：要求口头禅必须逐字引用原文', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色' })
  assert.match(prompt, /必须是\*\*原文原话\*\*|逐字引用/)
})

test('提示词：世界观版覆盖 11 个顶层键', () => {
  const prompt = buildWorldbookExtractionPrompt({ characterName: '示例角色' })
  for (const key of ['meta', 'epoch', 'places', 'npcNetwork', 'careerTrack', 'rules', 'timeline', 'livingSpace', 'resourceEnv', 'environment', 'socialStructure']) {
    assert.ok(prompt.includes(key), `缺顶层键：${key}`)
  }
})

test('提示词：世界观版要求写清 missingFeeds（下游不许编）', () => {
  const prompt = buildWorldbookExtractionPrompt({ characterName: '示例角色' })
  assert.match(prompt, /missingFeeds/)
  assert.match(prompt, /不许编|避开/)
})

test('提示词：带原文时把原文放进代码块', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色', novelText: '她在博物馆修纸。' })
  assert.ok(prompt.includes('她在博物馆修纸。'), '原文没进去')
  assert.ok(prompt.includes('## 小说原文'))
})

test('提示词：不给原文也能用（只生成模板）', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色' })
  assert.ok(prompt.includes('示例角色'))
  assert.equal(prompt.includes('## 小说原文'), false, '没给原文却出现了原文段')
})

test('提示词：超长原文会截断，并**明确告知**截断', () => {
  const long = '字'.repeat(20_000)
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色', novelText: long, maxChars: 1000 })
  assert.match(prompt, /只给了前 1000 字/, '截断了却没说明 —— 用户会以为模型看了全文')
})

test('提示词：短原文不截断，也不出现截断说明', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色', novelText: '短文本', maxChars: 1000 })
  assert.equal(prompt.includes('只给了前'), false)
})

/* ── JSON 抠取：LLM 输出花样 ────────────────────────────────────────────── */

test('抠取：```json 代码块', () => {
  const result = extractJsonBlock('```json\n{"a":1}\n```')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { a: 1 })
})

test('抠取：无语言标记的代码块', () => {
  const result = extractJsonBlock('```\n{"a":2}\n```')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { a: 2 })
})

test('抠取：前后有解释文字', () => {
  const result = extractJsonBlock('好的，结果如下：\n{"a":3}\n希望有帮助。')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { a: 3 })
})

test('抠取：裸 JSON', () => {
  assert.deepEqual(extractJsonBlock('{"a":4}').value, { a: 4 })
})

test('抠取：空输出报错', () => {
  const result = extractJsonBlock('   ')
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /空/)
})

test('抠取：非 JSON 报错，且错误里带模型输出的开头（方便判断到底出了什么）', () => {
  const result = extractJsonBlock('抱歉，我无法完成这个任务。')
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /抱歉/)
})

/* ── 解析人设：宽松降级 ─────────────────────────────────────────────────── */

test('解析人设：标准输入', () => {
  const result = parsePersonaExtraction(
    '```json\n' +
      JSON.stringify({
        displayName: '示例角色',
        temperament: '遇到麻烦先自己扛',
        values: ['手上的活'],
        contradictions: ['嘴硬心软'],
        expression: { catchphrases: ['先放着吧'], speechStyle: '短句' },
      }) +
      '\n```',
  )
  assert.equal(result.ok, true)
  assert.equal(result.value?.displayName, '示例角色')
  assert.deepEqual(result.value?.values, ['手上的活'])
  assert.deepEqual(result.value?.contradictions, ['嘴硬心软'])
})

test('解析人设：数组被写成字符串时按行拆分并记 warning', () => {
  const result = parsePersonaExtraction('{"displayName":"示例角色","values":"手上的活\\n不欠人情"}')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value?.values, ['手上的活', '不欠人情'])
  assert.ok(result.warnings.some((w) => w.includes('values')), '没记 warning')
})

test('解析人设：缺字段降级成空值而不是失败', () => {
  const result = parsePersonaExtraction('{"displayName":"示例角色"}')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value?.values, [])
  assert.equal(result.value?.temperament, '')
  assert.deepEqual(result.value?.knowledgeBoundary.known, [])
})

test('解析人设：displayName 为空要警告（落盘会被拒）', () => {
  const result = parsePersonaExtraction('{"displayName":""}')
  assert.equal(result.ok, true)
  assert.ok(result.warnings.some((w) => w.includes('displayName')), '没警告 displayName 为空')
})

test('解析人设：knowledgeBoundary 缺失时给空数组', () => {
  const result = parsePersonaExtraction('{"displayName":"示例角色"}')
  assert.deepEqual(result.value?.knowledgeBoundary, { known: [], unknown: [] })
})

test('解析人设：interest 条目保留原始对象（字段级校验留给落盘）', () => {
  const result = parsePersonaExtraction(
    '{"displayName":"示例角色","interests":[{"name":"修书","depth":"hobby"},{"name":"走路","depth":"casual"}]}',
  )
  assert.equal(result.value?.interests.length, 2)
  assert.equal(result.value?.interests[0]?.['name'], '修书')
})

test('解析人设：interests 里混进非对象时丢弃并记 warning', () => {
  const result = parsePersonaExtraction('{"displayName":"示例角色","interests":[{"name":"修书"},"随便写写",42]}')
  assert.equal(result.value?.interests.length, 1)
  assert.ok(result.warnings.some((w) => w.includes('interests')), '没记 warning')
})

test('解析人设：非 JSON 输出整体失败', () => {
  const result = parsePersonaExtraction('抱歉，我做不到。')
  assert.equal(result.ok, false)
  assert.equal(result.value, undefined)
})

/* ── 解析世界观 ─────────────────────────────────────────────────────────── */

test('解析世界观：11 个键全给', () => {
  const result = parseWorldbookExtraction(
    '```json\n' +
      JSON.stringify({
        meta: { title: '水乡老城' },
        epoch: { label: '当代江南' },
        places: [{ placeId: 'museum', name: '博物馆', kind: 'workplace' }],
        npcNetwork: [{ npcId: 'father', name: '父亲', relation: '父女' }],
        careerTrack: { title: '助理修复师' },
        rules: [{ rule: '补纸宁薄勿厚' }],
        timeline: [{ when: '2021', what: '入职' }],
        livingSpace: { residencePlaceId: 'home' },
        resourceEnv: { budget: 3000 },
        environment: { climate: '湿' },
        socialStructure: { institutions: ['博物馆'] },
      }) +
      '\n```',
  )
  assert.equal(result.ok, true)
  assert.equal(result.value?.places.length, 1)
  assert.equal(result.value?.npcNetwork.length, 1)
  assert.equal(result.value?.rules.length, 1)
  assert.equal(result.value?.meta['title'], '水乡老城')
})

test('解析世界观：缺 places 要警告（日程会没地点可用）', () => {
  const result = parseWorldbookExtraction('{"meta":{"title":"空世界"}}')
  assert.equal(result.ok, true)
  assert.ok(result.warnings.some((w) => w.includes('places')), 'places 空却没警告')
})

test('解析世界观：缺的键给空对象而不是 undefined', () => {
  const result = parseWorldbookExtraction('{}')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value?.meta, {})
  assert.deepEqual(result.value?.places, [])
  assert.deepEqual(result.value?.rules, [])
})

test('解析世界观：非 JSON 输出整体失败', () => {
  assert.equal(parseWorldbookExtraction('这不是 JSON').ok, false)
})

/* ── 端到端：提示词 → 假模型输出 → 解析 ────────────────────────────────── */

test('端到端：生成的提示词含字段名，按提示词造的 JSON 能解析回来', () => {
  const prompt = buildPersonaExtractionPrompt({ characterName: '示例角色', novelText: '她在博物馆修纸。' })
  // 提示词里出现的字段名，解析器都要认
  for (const field of ['displayName', 'values', 'contradictions', 'growthArc']) {
    assert.ok(prompt.includes(field))
  }
  const result = parsePersonaExtraction(
    JSON.stringify({ displayName: '示例角色', values: ['手上的活'], contradictions: ['嘴硬'], growthArc: '' }),
  )
  assert.equal(result.ok, true)
  assert.equal(result.value?.displayName, '示例角色')
})
