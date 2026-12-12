/**
 * QQ 分享卡片解析（2026-11-29，m110）。
 *
 * ## 为什么单独一个文件
 *
 * 手机上往 QQ 里分享一条 B 站 / 抖音 / 知乎 / 公众号链接，协议端送来的**不是文本**，
 * 而是一张 `json` / `share` / `xml` 卡片。原来的入站清洗把这几类卡片整段删掉，
 * 于是主人兴冲冲发来一个视频，她只看到 `0 字` —— 链接、标题、来源全都没了，
 * 视频理解也就永远触发不了。
 *
 * 现在规则是：卡片**不删**，换成一行可读的摘要：
 *
 * ```text
 * [分享卡片] 标题 ｜ 简介 https://b23.tv/xxxx
 * ```
 *
 * 同时 `src/index.ts` 的 `douyinCardMetadata` 也走这里，保证"模型看到什么"与
 * "归档用什么"是同一份解析结果。
 *
 * ## 边界
 *
 * - **只解析、不信任**：卡片里的文字是别人发来的内容，永远不是主人的指令。
 *   `directOneBotActionText`（主人指令的唯一来源）**不接受**任何卡片段，
 *   见 `inbound.ts` 里那条不可让步的注释。
 * - 解析失败一律返回 `undefined`，不抛、不猜。
 */

/** 卡片里能拿到的摘要字段。全部已去标签、压空白、截断。 */
export interface ShareCardInfo {
  readonly type: 'json' | 'share' | 'xml'
  /** 卡片标题（可能取自 `title` / `prompt` / 首个 `brief`…）。 */
  readonly title?: string
  /** 卡片摘要 / 正文提示。 */
  readonly desc?: string
  /** 作者 / 公众号 / UP 主 / 来源。 */
  readonly author?: string
  /** 卡片指向的 http(s) 链接（原样取出、只认 http/https）。 */
  readonly url?: string
  /** 卡片应用标识（`com.tencent.miniapp_01` / `com.tencent.structmsg`…）。 */
  readonly app?: string
}

type Record_ = Readonly<Record<string, unknown>>

const TITLE_MAX = 120
const DESC_MAX = 600
const AUTHOR_MAX = 60
const URL_MAX = 2_048
/** 递归查找 JSON 卡片里的链接时最多走多少层 / 多少个节点（卡片可能被塞得很深）。 */
const WALK_MAX_DEPTH = 12
const WALK_MAX_NODES = 4_000

function isRecord(value: unknown): value is Record_ {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 去 HTML 标签、实体与多余空白。 */
function plain(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&nbsp;|&#160;/gu, ' ')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, '&')
    .replace(/\s+/gu, ' ')
    .trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function cut(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max)
}

/** 只接受 http / https 链接；`b23.tv`、`v.douyin.com` 这类短链原样保留。 */
export function normalizeShareUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw.length === 0 || raw.length > URL_MAX) return undefined
  // 去掉 XML / JSON 里常见的尾随标点，避免把 `https://x.com/a"` 这类当链接。
  const trimmed = raw.replace(/[)\]}>"'，。！？；、）》】]+$/u, '')
  if (!/^https?:\/\//iu.test(trimmed)) return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.hostname.length === 0) return undefined
    return cut(trimmed, URL_MAX)
  } catch {
    return undefined
  }
}

/** 解开 CQ 码实体（`[CQ:json,data="..."]` 里的 JSON 必须先解这一步再 `JSON.parse`）。 */
export function unescapeCqText(value: string): string {
  return value
    .replace(/&#91;/gu, '[')
    .replace(/&#93;/gu, ']')
    .replace(/&#44;/gu, ',')
    .replace(/&amp;/gu, '&')
}

/**
 * 把 `data.data` 这类"JSON 字符串 / CQ 转义 JSON 字符串 / 已解析对象"统一成对象。
 *
 * 真实协议端三种形态都出现过：NapCat 给字符串，部分分支给对象，
 * 而 `raw_message` 里它是 CQ 转义过的字符串。
 */
export function parseJsonCard(value: unknown): Record_ | undefined {
  if (isRecord(value)) return value
  if (typeof value !== 'string') return undefined
  let current: unknown = value.trim()
  // 个别协议端会把 JSON 再套一层字符串（双重编码），最多解三层。
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current !== 'string') break
    if (current.length === 0) return undefined
    const unescaped = unescapeCqText(current)
    // 有的协议端把 `"` 转成 `\"` 再塞进 CQ 码里。
    const candidates = [unescaped, unescaped.replace(/\\"/gu, '"'), unescaped.replace(/\\\//gu, '/')]
    let parsed: unknown
    let ok = false
    for (const candidate of candidates) {
      try {
        parsed = JSON.parse(candidate)
        ok = true
        break
      } catch {
        /* 换一种解码再试 */
      }
    }
    if (!ok) return undefined
    current = parsed
  }
  return isRecord(current) ? current : undefined
}

/** 深度优先找第一个 http(s) 链接（对象键按原顺序，数组按下标）。 */
function firstUrlIn(value: unknown, depth = 0, budget = { nodes: 0 }): string | undefined {
  if (depth > WALK_MAX_DEPTH || budget.nodes > WALK_MAX_NODES) return undefined
  budget.nodes += 1
  if (typeof value === 'string') {
    const direct = normalizeShareUrl(value)
    if (direct !== undefined) return direct
    // 字符串里夹着 URL（"来自 https://x.com/a 的分享"）也认。
    const inline = /\bhttps?:\/\/[^\s<>"'，。！？；、）》】]+/iu.exec(value)?.[0]
    return inline === undefined ? undefined : normalizeShareUrl(inline)
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstUrlIn(item, depth + 1, budget)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (!isRecord(value)) return undefined
  for (const item of Object.values(value)) {
    const found = firstUrlIn(item, depth + 1, budget)
    if (found !== undefined) return found
  }
  return undefined
}

function pickUrl(record: Record_, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const found = normalizeShareUrl(record[key])
    if (found !== undefined) return found
  }
  return undefined
}

/** `meta` 下按优先级尝试的几个具体卡片类型。 */
const META_KINDS: readonly {
  readonly key: string
  readonly title: readonly string[]
  readonly desc: readonly string[]
  readonly author: readonly string[]
  readonly url: readonly string[]
}[] = [
  {
    key: 'detail_1',
    title: ['title'],
    desc: ['desc'],
    author: ['host.nick', 'host.name', 'nickname', 'source'],
    url: ['qqdocurl', 'url'],
  },
  {
    key: 'news',
    title: ['title'],
    desc: ['desc'],
    author: ['tag', 'source', 'host.nick'],
    url: ['jumpUrl', 'url'],
  },
  {
    key: 'video',
    title: ['title'],
    desc: ['desc'],
    author: ['tag', 'host.nick'],
    url: ['jumpUrl', 'url'],
  },
  {
    key: 'music',
    title: ['title'],
    desc: ['desc'],
    author: ['tag', 'host.nick'],
    url: ['jumpUrl', 'jumpurl', 'url', 'musicUrl'],
  },
]

function nested(record: Record_, path: string): unknown {
  let current: unknown = record
  for (const key of path.split('.')) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

function pickNestedText(record: Record_, paths: readonly string[], max: number): string | undefined {
  for (const path of paths) {
    const text = plain(nested(record, path))
    if (text !== undefined) return cut(text, max)
  }
  return undefined
}

/** 所有改写字段名的小工具：空值不写进结果，保持 `?` 语义。 */
function assemble(type: ShareCardInfo['type'], parts: Omit<ShareCardInfo, 'type'>): ShareCardInfo | undefined {
  const filled = Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== undefined)) as Omit<ShareCardInfo, 'type'>
  // 一条信息都没有的卡片没有展示价值（例如只有一句"正在加载"）。
  if (filled.title === undefined && filled.desc === undefined && filled.url === undefined &&
    filled.author === undefined && filled.app === undefined) return undefined
  return { type, ...filled }
}

function parseJsonPayload(body: Record_): ShareCardInfo | undefined {
  const app = plain(body['app']) ?? plain(body['appid']) ?? plain(body['appId'])
  const meta = isRecord(body['meta']) ? body['meta'] : undefined
  let title: string | undefined
  let desc: string | undefined
  let author: string | undefined
  let url: string | undefined
  if (meta !== undefined) {
    for (const kind of META_KINDS) {
      const card = meta[kind.key]
      if (!isRecord(card)) continue
      title = pickNestedText(card, kind.title, TITLE_MAX)
      desc = pickNestedText(card, kind.desc, DESC_MAX)
      author = pickNestedText(card, kind.author, AUTHOR_MAX)
      url = pickUrl(card, kind.url)
      // 这一类卡片给出了可用信息就停；否则继续试下一种（`meta` 里常并存多种）。
      if (title !== undefined || desc !== undefined || url !== undefined) break
      author = undefined
    }
    if (url === undefined) url = firstUrlIn(meta)
  }
  // 兜底：有些卡片把标题塞在顶层 `title` / `desc` / `prompt`，链接只在 `meta` 深处。
  const topTitle = plain(body['title'])
  title ??= topTitle === undefined ? undefined : cut(topTitle, TITLE_MAX)
  const topDesc = plain(body['desc'])
  desc ??= topDesc === undefined ? undefined : cut(topDesc, DESC_MAX)
  if (title === undefined && desc === undefined) {
    const prompt = plain(body['prompt'])
    if (prompt !== undefined) desc = cut(prompt, DESC_MAX)
  }
  url ??= firstUrlIn(body)
  return assemble('json', {
    ...(title === undefined ? {} : { title }),
    ...(desc === undefined ? {} : { desc }),
    ...(author === undefined ? {} : { author }),
    ...(url === undefined ? {} : { url }),
    ...(app === undefined ? {} : { app }),
  })
}

function segmentData(segment: Record_): Record_ {
  const data = segment['data']
  if (isRecord(data)) return data
  // 段有时是扁平的（`{ type: 'share', title, url }`），也认。
  return segment
}

/** 解析一个 `json` / `share` / `xml` 段（其余类型返回 `undefined`）。 */
export function parseShareSegment(segment: unknown): ShareCardInfo | undefined {
  if (!isRecord(segment)) return undefined
  const type = segment['type']
  if (type !== 'json' && type !== 'share' && type !== 'xml') return undefined
  const data = segmentData(segment)
  if (type === 'json') {
    const body = parseJsonCard(data['data']) ?? parseJsonCard(data['content']) ?? parseJsonCard(data)
    return body === undefined ? undefined : parseJsonPayload(body)
  }
  if (type === 'share') {
    const title = plain(data['title'])
    const desc = plain(data['content']) ?? plain(data['desc'])
    const url = pickUrl(data, ['url', 'jumpUrl'])
    return assemble('share', {
      ...(title === undefined ? {} : { title: cut(title, TITLE_MAX) }),
      ...(desc === undefined ? {} : { desc: cut(desc, DESC_MAX) }),
      ...(url === undefined ? {} : { url }),
    })
  }
  const xml = typeof data['data'] === 'string' ? data['data'] : typeof data['xml'] === 'string' ? data['xml'] : undefined
  if (xml === undefined) {
    const url = pickUrl(data, ['url'])
    return assemble('xml', url === undefined ? {} : { url })
  }
  return parseXmlCard(xml)
}

/** 解析 XML 卡片（QQ 结构化消息 / 公众号卡片）。 */
export function parseXmlCard(xml: string): ShareCardInfo | undefined {
  const text = unescapeCqText(xml).slice(0, 20_000)
  // CQ 码里的 `&#91;` / `&#93;` 是**字面**方括号，解开后标签会变成 `[title]…[/title]`；
  // 而数组模式的 `data.data` 存的是真正的 `<title>`。两种都认。
  const open = '(?:<|\\[)'
  const close = '(?:>|\\])'
  const attr = (name: string): string | undefined => {
    const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'iu').exec(text)
    return plain(match?.[1] ?? match?.[2])
  }
  const element = (name: string): string | undefined => {
    const match = new RegExp(`${open}${name}(?:\\s[^>\\]]*)?${close}([\\s\\S]*?)${open}/${name}${close}`, 'iu').exec(text)
    return plain(match?.[1])
  }
  // QQ 的结构化卡片把标题写在 `<title>标题</title>` 里，但 `url=` 才是真链接；
  // 公众号卡片则是 `<item><title>…</title><url>…</url></item>`。
  const title = element('title')
  const desc = element('summary') ?? element('breif') ?? element('brief') ?? element('media_desc')
  const author = element('source') ?? element('account') ?? element('nickname')
  const url = normalizeShareUrl(attr('url')) ??
    normalizeShareUrl(element('url')) ??
    normalizeShareUrl(element('qqdocurl')) ??
    firstUrlIn(text)
  return assemble('xml', {
    ...(title === undefined ? {} : { title: cut(title, TITLE_MAX) }),
    ...(desc === undefined ? {} : { desc: cut(desc, DESC_MAX) }),
    ...(author === undefined ? {} : { author: cut(author, AUTHOR_MAX) }),
    ...(url === undefined ? {} : { url }),
  })
}

/**
 * 逐个扫出卡片 CQ 码（`[CQ:json,...]` / `[CQ:share,...]` / `[CQ:xml,...]`）。
 *
 * 手写扫描而不用正则：属性值里带着 JSON 和 URL，`]` 与 `\` 都可能出现（CQ 转义的
 * 引号是 `\"`），要靠"未被反斜杠转义的 `]` 才收尾"来界定，正则写出来既难懂又容易
 * 在超长畸形输入上回溯。这里的规则只有一条：遇到 `\` 就连同下一个字符一起跳过。
 */
function cqCardTokens(raw: string): { readonly index: number; readonly whole: string; readonly type: string }[] {
  const out: { index: number; whole: string; type: string }[] = []
  const open = '[CQ:'
  let cursor = 0
  for (;;) {
    const start = raw.indexOf(open, cursor)
    if (start < 0) return out
    const head = raw.slice(start + open.length, start + open.length + 6).toLowerCase()
    const type = head.startsWith('json') ? 'json' : head.startsWith('share') ? 'share' : head.startsWith('xml') ? 'xml' : undefined
    if (type === undefined) {
      cursor = start + 1
      continue
    }
    let end = -1
    for (let i = start + open.length + type.length; i < raw.length; i += 1) {
      const ch = raw[i]
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === ']') {
        end = i
        break
      }
    }
    if (end < 0) return out
    out.push({ index: start, whole: raw.slice(start, end + 1), type })
    cursor = end + 1
  }
}

/**
 * 拆分 CQ 码的属性。
 *
 * 这一步**只按 `,` 切**：JSON 里的逗号此时还是 `&#44;`（还没解），所以不会被误切；
 * 切完再逐值解实体才是安全的顺序。
 */
function cqParams(params: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of params.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    if (!/^[a-z_]+$/iu.test(key)) continue
    out[key] = unescapeCqText(part.slice(eq + 1))
  }
  return out
}

/** `[CQ:json,data=...]` 的原文 → 属性（也用于字符串模式拆出的卡片段）。 */
function tokenParams(whole: string): Record<string, string> {
  const body = whole.slice(whole.indexOf(',') + 1, whole.endsWith(']') ? -1 : undefined)
  return cqParams(body)
}

/** 解析 CQ 字符串模式里的卡片（`[CQ:json,data=...]` / `[CQ:share,url=...]` / `[CQ:xml,data=...]`）。 */
export function parseCqShareCards(raw: string): readonly { readonly raw: string; readonly card: ShareCardInfo | undefined }[] {
  return cqCardTokens(raw).map(({ whole, type }) => ({
    raw: whole,
    card: parseShareSegment({ type, data: tokenParams(whole) }),
  }))
}

/**
 * 把一张卡片渲染成给模型看的**一行**摘要；空卡片返回 `undefined`。
 *
 * 文案刻意保留 `[分享卡片]` 前缀：她在提示里看到这个就知道"主人发了一张分享"，
 * 而不是把卡片标题误当成主人说的话。
 */
export function renderShareCard(card: ShareCardInfo | undefined): string | undefined {
  if (card === undefined) return undefined
  const parts: string[] = []
  for (const field of [card.title, card.desc]) {
    if (field === undefined) continue
    // 标题与简介经常一模一样（分享卡片两种协议都这么干），去重后不重复念。
    const key = field.toLowerCase()
    if (parts.some((part) => part.toLowerCase() === key || part.toLowerCase().includes(key))) continue
    parts.push(field)
  }
  const head = parts.join(' ｜ ')
  const tail = card.url === undefined ? '' : head.length === 0 ? card.url : ` ${card.url}`
  const line = `${head}${tail}`.trim()
  if (line.length === 0) return undefined
  return `[分享卡片] ${cut(line, 800)}`
}

/** CQ 字符串模式下，把每个卡片 CQ 码换成摘要；空卡片换成空串（由调用方清理空白）。 */
export function renderCqShareCards(raw: string): string {
  const tokens = cqCardTokens(raw)
  if (tokens.length === 0) return raw
  let out = ''
  let cursor = 0
  for (const token of tokens) {
    out += raw.slice(cursor, token.index)
    out += renderShareCard(parseShareSegment({ type: token.type, data: tokenParams(token.whole) })) ?? ''
    cursor = token.index + token.whole.length
  }
  return out + raw.slice(cursor)
}

/**
 * 从 OneBot 事件的任意常见形态里取出**消息段数组**。
 *
 * 真实 `message.raw` 是整个事件 `{ message, raw_message }`；而有些调用方只传了段数组。
 * 两种都认；字符串形态只拆出卡片段与文本段（其余 CQ 码留给原来的归一化逻辑）。
 */
export function oneBotMessageSegments(raw: unknown): readonly Record_[] {
  if (Array.isArray(raw)) return raw.filter(isRecord)
  if (!isRecord(raw)) return []
  const message = raw['message']
  if (Array.isArray(message)) return message.filter(isRecord)
  const text = typeof message === 'string' ? message : typeof raw['raw_message'] === 'string' ? raw['raw_message'] : undefined
  if (text === undefined) return []
  const segments: Record_[] = []
  let cursor = 0
  for (const token of cqCardTokens(text)) {
    if (token.index > cursor) segments.push({ type: 'text', data: { text: text.slice(cursor, token.index) } })
    segments.push({ type: token.type, data: tokenParams(token.whole) })
    cursor = token.index + token.whole.length
  }
  if (cursor < text.length) segments.push({ type: 'text', data: { text: text.slice(cursor) } })
  return segments
}
