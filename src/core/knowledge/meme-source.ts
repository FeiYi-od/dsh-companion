/**
 * 梗知识源：cnmeme.wiki（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「这个项目的知识来源是 https://cnmeme.wiki/，后续自动更新知识库可以从这里
 * 抓取，不过我认为给 agent 自己去更新更好」
 *
 * 关键词是**她自己更新** —— 不是定时任务去同步，是她在聊天里碰到不懂的梗时
 * 顺手查一下、顺手记下来。
 *
 * ## 两级结构（为什么必需）
 *
 * ```
 * 索引（719KB，随插件分发）    6792 个梗名 + 别名 + 标签
 * 详情（联网，按需）           summary / 来源 / 用法
 * ```
 *
 * 为什么不能每次直接查 API：**它没有搜索接口**。我实测过
 * `?search=` / `?q=` / `?title=` 都被忽略，返回的是默认列表。唯一的查询方式是
 * 拿**精确名字**当路径参数（`/api/v1/public/memes/<名字>`）。
 *
 * 而拉全站列表要翻 227 页（每页 30 条，限速 120ms）—— 四到五分钟。
 * 所以索引必须常驻本地，只有"确定要这个梗的详情"时才联网一次。
 *
 * ## 名字可能对不上
 *
 * ```
 * 用户说「小飞棍」      API 里是「小飞棍来咯」      → 索引模糊匹配解决
 * 用户说「真的假的」    API 里是「zdjd」+ 别名      → 别名解决
 * 用户说「小飞棍来咯」  词库里根本没有              → 老实说查不到
 * ```
 *
 * 第三条是真实情况：`小飞棍来咯` 实测 404。**查不到就说查不到**，
 * 不要编 —— 编出来的梗解释比不解释伤害大得多。
 */

/** 索引里的一条。 */
export interface MemeIndexEntry {
  /** 词条名（也是查详情用的路径参数）。 */
  readonly title: string
  /** 可用于匹配的键：标题 + slug + 别名。 */
  readonly keys: readonly string[]
  /** 标签（粗分类，只用于展示）。 */
  readonly tags: readonly string[]
}

/** 查到的详情。 */
export interface MemeDetail {
  readonly title: string
  readonly summary: string
  readonly origin: string
  readonly usage: string
  readonly tags: readonly string[]
  readonly aliases: readonly string[]
  /** 来源站点。 */
  readonly source: 'cnmeme.wiki'
}

/** 索引文件的结构。 */
interface MemeIndexFile {
  readonly version: number
  readonly source: string
  readonly builtAt: string
  readonly count: number
  readonly entries: readonly { readonly t: string; readonly k: readonly string[]; readonly g?: readonly string[] }[]
}

/** 把索引文件转成内存结构。 */
export function parseMemeIndex(raw: unknown): readonly MemeIndexEntry[] {
  if (typeof raw !== 'object' || raw === null) return []
  const file = raw as Partial<MemeIndexFile>
  if (!Array.isArray(file.entries)) return []
  const out: MemeIndexEntry[] = []
  for (const item of file.entries) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const title = typeof record['t'] === 'string' ? record['t'] : ''
    if (title.length === 0) continue
    const keys = Array.isArray(record['k'])
      ? record['k'].filter((k): k is string => typeof k === 'string' && k.length > 0)
      : [title]
    const tags = Array.isArray(record['g'])
      ? record['g'].filter((g): g is string => typeof g === 'string' && g.length > 0)
      : []
    out.push({ title, keys: keys.length === 0 ? [title] : keys, tags })
  }
  return out
}

/**
 * 在索引里找候选。
 *
 * ## 打分（高→低）
 * ```
 * 100  某个 key 完全等于查询
 *  80  key 以查询开头
 *  60  查询包含 key（用户说了长句，key 是其中一段）
 *  40  key 包含查询（用户只说了半个名字）
 * ```
 *
 * 同分时**短的优先** —— 「笑」应该先命中「笑死」而不是「笑到打鸣的十七种姿势」。
 *
 * 查询短于 2 个字直接返回空：一个字能匹配上几百条，没有检索价值。
 */
export function searchMemeIndex(
  index: readonly MemeIndexEntry[],
  query: string,
  limit = 5,
): readonly MemeIndexEntry[] {
  const needle = query.trim().toLowerCase()
  if (needle.length < 2) return []

  const scored: { entry: MemeIndexEntry; score: number; matchedKey: string }[] = []

  for (const entry of index) {
    let best = 0
    let bestKey = ''
    for (const key of entry.keys) {
      const lowered = key.toLowerCase()
      let score = 0
      if (lowered === needle) score = 100
      else if (lowered.startsWith(needle)) score = 80
      else if (needle.includes(lowered) && lowered.length >= 2) score = 60
      else if (lowered.includes(needle)) score = 40
      if (score > best) {
        best = score
        bestKey = key
      }
    }
    if (best > 0) scored.push({ entry, score: best, matchedKey: bestKey })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    /* 同分：名字短的优先；再同则按字典序稳定 */
    if (a.entry.title.length !== b.entry.title.length) return a.entry.title.length - b.entry.title.length
    return a.entry.title.localeCompare(b.entry.title)
  })

  return scored.slice(0, limit).map((s) => s.entry)
}

/* ── HTML → 纯文本（和上游 sync 脚本同一套规则，独立实现）──────────────── */

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function inlineText(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

function blockText(html: string): string {
  const out: string[] = []
  const pattern = /<(p|ul|ol|blockquote|pre)[^>]*>([\s\S]*?)<\/\1>/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html)) !== null) {
    const tag = (match[1] ?? '').toLowerCase()
    const inner = match[2] ?? ''
    if (tag === 'ul' || tag === 'ol') {
      const items = [...inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
        .map((m) => inlineText(m[1] ?? '').replace(/\s*\n\s*/g, ' ').trim())
        .filter((text) => text.length > 0)
      if (items.length > 0) out.push(items.map((text) => `- ${text}`).join('\n'))
    } else if (tag === 'blockquote') {
      const nested = blockText(inner)
      if (nested.length > 0) out.push(nested)
      else {
        const text = inlineText(inner)
        if (text.length > 0) out.push(text)
      }
    } else {
      const text = inlineText(inner)
      if (text.length > 0) out.push(text)
    }
  }
  return out.join('\n\n')
}

/** 按 `<h2>` 拆节。 */
export function splitSections(html: string): readonly { title: string; body: string }[] {
  const sections: { title: string; body: string }[] = []
  const pattern = /<h2[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2|$)/gi
  for (const match of html.matchAll(pattern)) {
    const title = inlineText(match[1] ?? '').trim()
    const body = blockText(match[2] ?? '').trim()
    if (title.length > 0) sections.push({ title, body })
  }
  return sections
}

/** 把 API 返回的一条转成 `MemeDetail`。 */
export function toMemeDetail(raw: unknown): MemeDetail | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const wrapper = raw as Record<string, unknown>
  /* 详情接口有两种形状：老的扁平词条 / 新的 { schema_version, item } */
  const item =
    typeof wrapper['item'] === 'object' && wrapper['item'] !== null
      ? (wrapper['item'] as Record<string, unknown>)
      : wrapper

  const title = typeof item['title'] === 'string' ? item['title'].trim() : ''
  if (title.length === 0) return undefined

  const sections = splitSections(typeof item['content_html'] === 'string' ? item['content_html'] : '')
  const pick = (name: string): string => sections.find((s) => s.title === name)?.body ?? ''

  const asList = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    if (typeof value === 'string' && value.trim().length > 0) {
      return value
        .replace(/，/g, '、')
        .replace(/,/g, '、')
        .split('、')
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
    }
    return []
  }

  return {
    title,
    summary: typeof item['summary'] === 'string' ? item['summary'].trim() : '',
    origin: pick('来源'),
    usage: pick('用法'),
    tags: asList(item['tags']),
    aliases: asList(item['aliases']),
    source: 'cnmeme.wiki',
  }
}

/** 把详情渲染成知识库文档正文。 */
export function renderMemeAsKnowledge(detail: MemeDetail): string {
  const lines: string[] = [`# ${detail.title}`, '']
  if (detail.summary.length > 0) lines.push(detail.summary, '')
  if (detail.origin.length > 0) lines.push('## 出处', '', detail.origin, '')
  if (detail.usage.length > 0) lines.push('## 怎么用', '', detail.usage, '')
  if (detail.aliases.length > 0) lines.push(`**别名**：${detail.aliases.join('、')}`, '')
  if (detail.tags.length > 0) lines.push(`**标签**：${detail.tags.join('、')}`, '')
  lines.push('---', '', `来源：${detail.source}`)
  return lines.join('\n')
}

/** 客户端依赖（便于测试）。 */
export interface MemeSourceDeps {
  readonly fetchJson: (url: string) => Promise<unknown>
  readonly baseUrl?: string
}

const DEFAULT_BASE = 'https://cnmeme.wiki/api/v1/public/memes'

/**
 * 按名字查一条详情。
 *
 * 依次试 `keys`（标题、slug、别名）—— 上游的路径参数就是名字本身，
 * 而 `.jpg` 这种标题的 slug 是 `jpg`，两个都得试。
 */
export async function fetchMemeDetail(
  deps: MemeSourceDeps,
  entry: { readonly title: string; readonly keys: readonly string[] },
): Promise<MemeDetail | undefined> {
  const base = deps.baseUrl ?? DEFAULT_BASE
  for (const key of entry.keys.slice(0, 4)) {
    try {
      const raw = await deps.fetchJson(`${base}/${encodeURIComponent(key)}`)
      const detail = toMemeDetail(raw)
      if (detail !== undefined) return detail
    } catch {
      /* 这个名字查不到，试下一个 */
    }
  }
  return undefined
}
