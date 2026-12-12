/**
 * 从小说里提取人设与世界观的**提示词生成 + 结果解析**（纯函数）。
 *
 * ## 为什么不做"一键全自动"
 *
 * 插件里没有现成的 `ctx.llm` 调用先例，摸清宿主接口的成本高且结果不确定；
 * 更重要的是 —— **人设和世界观是需要人判断的东西**。全自动跑一遍大概率得到
 * 一份语法正确、内容空洞的角色卡：所有字段都填了，但没有一句能让人认出这个角色。
 *
 * 所以这里做的是「**生成提示词 + 解析回填**」：
 * ```
 * ① 用户粘小说文本 + 角色名
 * ② 插件生成一段精心设计的提取提示词（可复制到任意模型）
 * ③ 用户把模型输出的 JSON 贴回来
 * ④ 本模块解析成 character / worldbook 结构，落盘
 * ```
 * 好处：不依赖宿主 LLM 通道、用户能选最好的模型、生成结果**必须先被人看一眼**。
 *
 * ## 提示词要解决的三件事
 *
 * ```
 * ① 输出必须是合法 JSON     —— LLM 最大的失误来源。要求"只输出 JSON"+"用 ```json 包裹"
 * ② 字段名必须精确          —— 一个字母错整个解析就废，所以提示词里逐字段列出
 * ③ 不许编造                —— 这是最重要的一条。小说没写的就留空/写"未提及"，
 *                              宁可字段空着，也不要让 LLM 用"合理推测"填满
 * ```
 *
 * 第 ③ 条在提示词里用**具体例子**说明（而不是抽象的"不要编造"）——
 * 实测抽象要求对模型无效，"原文没写她几岁就留 null，不要按职业猜"才有用。
 */

/* ── 字段清单（与真实 schema 对齐） ─────────────────────────────────────── */

/** `character.json` 的稳定层字段。 */
export const CHARACTER_STABLE_FIELDS = [
  'displayName',
  'identity',
  'values',
  'temperament',
  'knowledgeBoundary',
  'relationshipBoundaries',
  'contradictions',
  'backstory',
] as const

/** `character.json` 的成长层字段。 */
export const CHARACTER_GROWTH_FIELDS = [
  'interests',
  'habits',
  'preferences',
  'longTermGoals',
  'growthArc',
  'expression',
] as const

/** `worldbook.json` 的顶层键。 */
export const WORLDBOOK_KEYS = [
  'meta',
  'epoch',
  'places',
  'npcNetwork',
  'careerTrack',
  'rules',
  'timeline',
  'livingSpace',
  'resourceEnv',
  'environment',
  'socialStructure',
] as const

/* ── 提示词生成 ─────────────────────────────────────────────────────────── */

export interface PromptOptions {
  /** 角色名（小说里的称呼）。 */
  readonly characterName: string
  /** 小说正文。超长时只取前 N 字（见 `maxChars`）。 */
  readonly novelText?: string
  /** 截断上限，默认 12000 字。 */
  readonly maxChars?: number
}

const DEFAULT_MAX_CHARS = 12_000

/** 截断说明：让用户知道喂进去的不是全文。 */
function excerptOf(text: string, maxChars: number): { body: string; truncated: boolean } {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return { body: trimmed, truncated: false }
  return { body: trimmed.slice(0, maxChars), truncated: true }
}

/** 三个案子共用的"只输出 JSON、不许编造"约束块。 */
const JSON_ONLY_RULES = [
  '## 输出要求（必须严格遵守）',
  '',
  '1. **只输出一个 JSON 对象**，用 ```json 代码块包裹，前后不要写任何解释、前言、结语。',
  '2. 字段名**必须逐字照抄**下文给出的名字，不要改写、不要翻译、不要加下划线。',
  '3. 认不出的字段**留空**：字符串给 `""`，数组给 `[]`，数字给 `null`。',
  '4. **不许编造**。原文没写的信息就空着。',
  '   反例：原文只说「她在书店工作」，就不要写「她 27 岁、生日 1995-05-01、毕业于某学院」——',
  '   那是推测，不是提取。宁可 `age: null`，也不要一个看起来合理的数字。',
  '5. 提取的是**原文明确写出来的**内容。形容词和旁白推断不算。',
].join('\n')

/**
 * 生成人设提取提示词。
 *
 * 输出目标是 `character.json` 的一部分（稳定层 + 成长层共 14 个字段）。
 */
export function buildPersonaExtractionPrompt(options: PromptOptions): string {
  const name = options.characterName.trim()
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const excerpt =
    options.novelText === undefined ? undefined : excerptOf(options.novelText, maxChars)

  const lines: string[] = [
    `# 任务：从小说中提取「${name}」的人设`,
    '',
    `请阅读下面的小说片段，提取角色「${name}」的人设信息，输出一个 JSON 对象。`,
    '',
    JSON_ONLY_RULES,
    '',
    '## 字段清单',
    '',
    '```',
    '{',
    '  "displayName": "角色名，就是上面那个名字",',
    '  "identity": {',
    '    "fullName": "全名（原文没写就与 displayName 相同）",',
    '    "shortName": "别人怎么称呼她/他",',
    '    "age": null,              // 数字。原文没明确写年龄就给 null',
    '    "birthday": "",           // 形如 "1995-05-01" 或 "05-01"。没写就空串',
    '    "occupation": {',
    '      "title": "职位/职业",',
    '      "organization": "单位。原文没写就给空串",',
    '      "stage": "junior | mid | senior（按原文判断，判断不了给 junior）"',
    '    },',
    '    "education": "学历/师承。没写就空串",',
    '    "selfDescription": "她会怎么介绍自己 —— 用原文的语气，不要润色成书面语"',
    '  },',
    '  "values": ["她在意的、会为之让步的东西。每条一句短句"],',
    '  "temperament": "性格。写具体行为倾向，不要写「温柔善良」这类标签",',
    '  "knowledgeBoundary": {',
    '    "known": ["她明确懂的事"],',
    '    "unknown": ["她明确不懂/会承认不会的事"]',
    '  },',
    '  "relationshipBoundaries": ["人际上的界线。原文有体现才写"],',
    '  "contradictions": ["她的自相矛盾之处 —— 这是让人物立起来的关键，优先提取"],',
    '  "backstory": "来历。原文没写就空串，不要编",',
    '  "interests": [{ "name": "兴趣名", "depth": "casual | hobby | devoted", "practice": "具体怎么玩" }],',
    '  "habits": ["习惯动作、口头禅之外的行为习惯"],',
    '  "preferences": ["喜欢/讨厌的具体东西"],',
    '  "longTermGoals": ["她自己说过的长期打算"],',
    '  "growthArc": "她正在经历的变化。原文没体现就空串",',
    '  "expression": {',
    '    "catchphrases": ["原文里的原话口头禅，必须逐字引用"],',
    '    "speechStyle": "说话风格：句子长短、用不用语气词、爱不爱解释"',
    '  }',
    '}',
    '```',
    '',
    '## 特别注意',
    '',
    '- `contradictions` 是这个角色最重要的字段。**先找矛盾，再填其它**。',
    '  一个只会说正确话的角色没有辨识度，而"嘴上说不在乎、实际记得每件事"才有。',
    '- `expression.catchphrases` 必须是**原文原话**，不要自己编一句像她会说的。',
    '- `temperament` 不要写成形容词堆砌。写「遇到麻烦先自己扛三天才说」这种。',
  ]

  if (excerpt !== undefined) {
    lines.push('', '## 小说原文', '', '```', excerpt.body, '```')
    if (excerpt.truncated) {
      lines.push(
        '',
        `> 注意：原文超过 ${String(maxChars)} 字，上面只给了前 ${String(maxChars)} 字。`,
        '> 如果需要更完整的提取，请分段多次调用，或自行截取与角色相关的章节。',
      )
    }
  }

  return lines.join('\n')
}

/**
 * 生成世界观提取提示词。
 *
 * 输出目标是 `worldbook.json`（11 个顶层键）。
 */
export function buildWorldbookExtractionPrompt(options: PromptOptions): string {
  const name = options.characterName.trim()
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const excerpt =
    options.novelText === undefined ? undefined : excerptOf(options.novelText, maxChars)

  const lines: string[] = [
    `# 任务：从小说中提取「${name}」所处世界的设定`,
    '',
    '请阅读下面的小说片段，提取这个故事发生的**世界**（地点、时代、身边的人、规矩、',
    '她住的房子、她的收入、社会结构），输出一个 JSON 对象。',
    '',
    JSON_ONLY_RULES,
    '',
    '## 字段清单',
    '',
    '```',
    '{',
    '  "meta": {',
    '    "title": "这个世界叫什么（地名或作品名）",',
    '    "fidelity": "simulated | faithful（虚构=simulated，改编真实=faithful）",',
    '    "timeModel": "real-clock-aligned | fictional",',
    '    "locale": "zh-CN",',
    '    "timezone": "Asia/Shanghai"',
    '  },',
    '  "epoch": {',
    '    "label": "时代的一句话描述",',
    '    "currentDateAnchor": "YYYY-MM-DD（故事开始的日期；判断不了就给今天）",',
    '    "season": "spring | summer | autumn | winter",',
    '    "techLevel": "contemporary | historical | futuristic",',
    '    "eraNotes": ["这个时代的具体细节。原文写出来的才算，一条一句"]',
    '  },',
    '  "places": [{',
    '    "placeId": "英文小写短横线，如 museum-repair-room",',
    '    "name": "地名",',
    '    "kind": "home | workplace | public | transit | other",',
    '    "description": "原文怎么写的这个地方（一两句）",',
    '    "sensory": "气味/声音/光线这类感官细节。原文有就写"',
    '  }],',
    '  "npcNetwork": [{',
    '    "npcId": "英文小写短横线",',
    '    "name": "名字",',
    '    "relation": "与主角的关系",',
    '    "notes": "原文写到的关于这个人的事"',
    '  }],',
    '  "careerTrack": {',
    '    "title": "岗位",',
    '    "organization": "单位",',
    '    "weeklyCommitment": "每周投入，如「五天，早九晚五」",',
    '    "milestones": [{ "title": "在赶的活", "dueHint": "什么时候要交" }]',
    '  },',
    '  "rules": [{ "rule": "这个世界/这行的规矩", "because": "为什么有这条规矩" }],',
    '  "timeline": [{ "when": "时间点", "what": "发生了什么" }],',
    '  "livingSpace": {',
    '    "residencePlaceId": "对应 places 里的一个 placeId",',
    '    "environmentState": "屋里现在什么样",',
    '    "rooms": ["房间，一行一个"],',
    '    "inventory": ["屋里有的东西，一行一个"]',
    '  },',
    '  "resourceEnv": { "budget": null, "budgetWindowDays": 30 },',
    '  "environment": {',
    '    "climate": "气候",',
    '    "seasonRules": ["季节规律，一行一条"],',
    '    "externalFeeds": [],',
    '    "missingFeeds": ["原文没交代、以后也不该凭空生成的东西"]',
    '  },',
    '  "socialStructure": {',
    '    "institutions": ["机构，一行一个"],',
    '    "norms": ["不成文的规矩，一行一条"],',
    '    "addressConventions": ["怎么称呼人，一行一条"]',
    '  }',
    '}',
    '```',
    '',
    '## 特别注意',
    '',
    '- `places` 和 `npcNetwork` 是日程生成的主要来源。**原文提到的地方和人，尽量都收进来**。',
    '- `rules` 要写「这行的规矩」这类可操作的东西（如「补纸宁可稍薄不可过厚」），',
    '  不要写「这个世界的魔法体系分为五阶」这种设定集式空话。',
    '- `environment.missingFeeds` 很重要：写清哪些东西原文没交代。',
    '  下游生成日程时会**避开**这些，不许编。',
    '- `livingSpace.inventory` 写具体物件（「铁框窗关不严」可以，「温馨的小屋」不行）。',
  ]

  if (excerpt !== undefined) {
    lines.push('', '## 小说原文', '', '```', excerpt.body, '```')
    if (excerpt.truncated) {
      lines.push('', `> 原文超过 ${String(maxChars)} 字，上面只给了前 ${String(maxChars)} 字。`)
    }
  }

  return lines.join('\n')
}

/* ── 解析 ───────────────────────────────────────────────────────────────── */

export interface ParseResult<T> {
  readonly ok: boolean
  readonly value?: T
  /** 解析过程中的问题（不影响 ok 的也记下来，方便用户知道哪里空了）。 */
  readonly warnings: readonly string[]
  /** 失败原因。 */
  readonly error?: string
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/**
 * 从模型输出里抠出 JSON 对象。
 *
 * LLM 的输出花样很多，按出现频率依次尝试：
 * ```
 * ① ````json ... ```` 代码块        （最常见的正确形式）
 * ② 任意 ``` ... ``` 代码块
 * ③ 第一个 { 到最后一个 } 之间       （前后有解释文字时）
 * ```
 * 全都不行才报错 —— 而且报错里带前 200 字，让人能看出模型到底输出了什么。
 */
export function extractJsonBlock(raw: string): ParseResult<unknown> {
  const text = raw.trim()
  if (text.length === 0) return { ok: false, warnings: [], error: '输出是空的' }

  const attempts: string[] = []
  const fencedJson = /```json\s*([\s\S]*?)```/i.exec(text)
  if (fencedJson?.[1] !== undefined) attempts.push(fencedJson[1])
  const fencedAny = /```\s*([\s\S]*?)```/.exec(text)
  if (fencedAny?.[1] !== undefined) attempts.push(fencedAny[1])
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) attempts.push(text.slice(firstBrace, lastBrace + 1))
  attempts.push(text)

  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt.trim()) as unknown
      if (typeof parsed === 'object' && parsed !== null) return { ok: true, value: parsed, warnings: [] }
    } catch {
      // 换下一个策略
    }
  }

  return {
    ok: false,
    warnings: [],
    error: `没找到能解析的 JSON。模型输出开头是：${text.slice(0, 200)}`,
  }
}

/** 字符串字段：非字符串一律降级成空串（并记一条 warning）。 */
function textOf(value: unknown, path: string, warnings: string[]): string {
  if (typeof value === 'string') return value.trim()
  if (value === null || value === undefined) return ''
  warnings.push(`${path} 不是字符串，已忽略`)
  return ''
}

/** 字符串数组：也接受一个字符串（LLM 常把数组写成单条）。 */
function listOf(value: unknown, path: string, warnings: string[]): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item.trim() : String(item))).filter((item) => item.length > 0)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return []
    warnings.push(`${path} 是字符串不是数组，已按行拆分`)
    return trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  }
  if (value === null || value === undefined) return []
  warnings.push(`${path} 不是数组，已忽略`)
  return []
}

/** 对象数组：逐条保留原始对象（字段级校验交给调用方 / 落盘时）。 */
function recordsOf(value: unknown, path: string, warnings: string[]): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    if (value !== null && value !== undefined) warnings.push(`${path} 不是数组，已忽略`)
    return []
  }
  const out: Record<string, unknown>[] = []
  for (const item of value) {
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) out.push(item as Record<string, unknown>)
  }
  if (out.length !== value.length) warnings.push(`${path} 里有 ${String(value.length - out.length)} 项不是对象，已丢弃`)
  return out
}

/** 解析出的人设（字段与 `character.json` 对齐，但都是可选的）。 */
export interface ExtractedPersona {
  readonly displayName: string
  readonly identity: Record<string, unknown>
  readonly values: readonly string[]
  readonly temperament: string
  readonly knowledgeBoundary: { readonly known: readonly string[]; readonly unknown: readonly string[] }
  readonly relationshipBoundaries: readonly string[]
  readonly contradictions: readonly string[]
  readonly backstory: string
  readonly interests: readonly Record<string, unknown>[]
  readonly habits: readonly string[]
  readonly preferences: readonly string[]
  readonly longTermGoals: readonly string[]
  readonly growthArc: string
  readonly expression: Record<string, unknown>
}

/**
 * 解析人设提取结果。
 *
 * **宽松优先**：字段缺失、类型不对都降级成空值 + 记 warning，不整体失败 ——
 * 因为用户拿到的是一份"部分可用"的结果，比"全部作废重来"有用得多。
 */
export function parsePersonaExtraction(raw: string): ParseResult<ExtractedPersona> {
  const json = extractJsonBlock(raw)
  if (!json.ok || json.value === undefined) {
    return { ok: false, warnings: json.warnings, ...(json.error === undefined ? {} : { error: json.error }) }
  }

  const record = asRecord(json.value)
  const warnings: string[] = []
  const identity = asRecord(record['identity'])
  const boundary = asRecord(record['knowledgeBoundary'])
  const expression = asRecord(record['expression'])

  const displayName = textOf(record['displayName'], 'displayName', warnings)
  if (displayName.length === 0) warnings.push('displayName 是空的 —— 落盘时会被拒，请补上角色名')

  return {
    ok: true,
    warnings,
    value: {
      displayName,
      identity,
      values: listOf(record['values'], 'values', warnings),
      temperament: textOf(record['temperament'], 'temperament', warnings),
      knowledgeBoundary: {
        known: listOf(boundary['known'], 'knowledgeBoundary.known', warnings),
        unknown: listOf(boundary['unknown'], 'knowledgeBoundary.unknown', warnings),
      },
      relationshipBoundaries: listOf(record['relationshipBoundaries'], 'relationshipBoundaries', warnings),
      contradictions: listOf(record['contradictions'], 'contradictions', warnings),
      backstory: textOf(record['backstory'], 'backstory', warnings),
      interests: recordsOf(record['interests'], 'interests', warnings),
      habits: listOf(record['habits'], 'habits', warnings),
      preferences: listOf(record['preferences'], 'preferences', warnings),
      longTermGoals: listOf(record['longTermGoals'], 'longTermGoals', warnings),
      growthArc: textOf(record['growthArc'], 'growthArc', warnings),
      expression,
    },
  }
}

/** 解析出的世界观（11 个顶层键，全部可选）。 */
export interface ExtractedWorldbook {
  readonly meta: Record<string, unknown>
  readonly epoch: Record<string, unknown>
  readonly places: readonly Record<string, unknown>[]
  readonly npcNetwork: readonly Record<string, unknown>[]
  readonly careerTrack: Record<string, unknown>
  readonly rules: readonly Record<string, unknown>[]
  readonly timeline: readonly Record<string, unknown>[]
  readonly livingSpace: Record<string, unknown>
  readonly resourceEnv: Record<string, unknown>
  readonly environment: Record<string, unknown>
  readonly socialStructure: Record<string, unknown>
}

/**
 * 解析世界观提取结果。
 *
 * 同样宽松：缺的键给空对象/空数组，不整体失败。
 */
export function parseWorldbookExtraction(raw: string): ParseResult<ExtractedWorldbook> {
  const json = extractJsonBlock(raw)
  if (!json.ok || json.value === undefined) {
    return { ok: false, warnings: json.warnings, ...(json.error === undefined ? {} : { error: json.error }) }
  }

  const record = asRecord(json.value)
  const warnings: string[] = []

  const places = recordsOf(record['places'], 'places', warnings)
  if (places.length === 0) {
    warnings.push('places 是空的 —— 日程生成会没有地点可用，建议至少填「家」和「单位」')
  }

  return {
    ok: true,
    warnings,
    value: {
      meta: asRecord(record['meta']),
      epoch: asRecord(record['epoch']),
      places,
      npcNetwork: recordsOf(record['npcNetwork'], 'npcNetwork', warnings),
      careerTrack: asRecord(record['careerTrack']),
      rules: recordsOf(record['rules'], 'rules', warnings),
      timeline: recordsOf(record['timeline'], 'timeline', warnings),
      livingSpace: asRecord(record['livingSpace']),
      resourceEnv: asRecord(record['resourceEnv']),
      environment: asRecord(record['environment']),
      socialStructure: asRecord(record['socialStructure']),
    },
  }
}
