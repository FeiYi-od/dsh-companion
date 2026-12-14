import type { DatabaseSync } from 'node:sqlite'
import type { ScheduleBlock } from '../../core/life/schedule.ts'

export interface OwnerScheduleDirective {
  readonly activityKind: string
  readonly activityTitle: string
  readonly topic?: string
  readonly durationMin: number
  readonly allowWake: boolean
}

interface DirectiveRule {
  readonly activityKind: string
  readonly activityTitle: string
  readonly durationMin: number
  readonly allowWake: boolean
  readonly pattern: RegExp
}

const QUESTION_END_RE = /[？?]\s*$/u
const QUESTION_PARTICLE_RE = /(?:了吗|吗|呢|了没|有没有|是不是)[。！!？?\s]*$/u
const QUOTED_SPAN_RE = /《[^》\r\n]*》|「[^」\r\n]*」|“[^”\r\n]*”|"[^"\r\n]*"/gu

const PAST_OR_SELF_RE =
  /(?:^|[，,。；;\s])(?:我|咱|俺)?(?:昨天|前天|昨晚|刚才|刚刚才|刚刚|今天(?:早上|上午|中午|下午|晚上)?|之前|前几天|以前|曾经|平时|经常|最近|一直)(?:在|也|还)?[^\r\n，。！？；]{0,8}(?:刷|看|逛|查|研究|学|追|休息|歇|放松)/u
const SELF_ACTION_RE =
  /(?:^|[，,。；;\s])(?:我|咱|俺)(?:刚才|刚刚|昨天|今天|之前|在|正|去|刚|也)?[^\r\n，。！？；]{0,6}(?:刷|看|逛|查|研究|学|追|休息|歇|放松)/u
const PERFECTIVE_RE = /(?:刷到|看到|逛到|查到|学到|刷了|看了|逛了|查了|学了|休息了|歇了|发现)/u

const NEGATION_PREFIX_RE =
  /(?:别|不要|不用|不必|无须|无需|不能|不准|不许|少|别再|不要再|千万别|先别)\s*(?:去|再|接着|继续)?\s*$/u

const TAIL_TOPIC_RE =
  /^\s*(?:，|,)?\s*(?:顺便)?\s*(?:看看|查查|搜搜|搜一下|找一下|了解下|了解一下)\s*([^\r\n，。！？；]{1,32})/u

const LEAD = '(?:(?:现在|先|快|赶紧|顺便|帮我|替我|请|你)\\s*)?'
const OPT_GO = '(?:去|来)?\\s*'
const MODIFIER = '(?:一会儿|一会|会儿|会|一下|下)?\\s*'

const PLATFORM_RULES: readonly DirectiveRule[] = [
  {
    activityKind: 'douyin-browse',
    activityTitle: '刷一会儿抖音',
    durationMin: 25,
    allowWake: true,
    pattern: new RegExp(
      `(?:${LEAD}${OPT_GO}(?:刷|看|逛)${MODIFIER}抖音|(?:去|来)\\s*抖音(?:刷|看|逛|转转))`,
      'giu'
    ),
  },
  {
    activityKind: 'bilibili-browse',
    activityTitle: '刷一会儿 B 站',
    durationMin: 25,
    allowWake: true,
    pattern: new RegExp(
      `(?:${LEAD}${OPT_GO}(?:刷|看|逛)${MODIFIER}(?:B站|哔哩哔哩|bilibili)|(?:去|来)\\s*(?:B站|哔哩哔哩|bilibili)(?:刷|看|逛|转转))`,
      'giu'
    ),
  },
  {
    activityKind: 'zhihu-browse',
    activityTitle: '刷一会儿知乎',
    durationMin: 25,
    allowWake: true,
    pattern: new RegExp(
      `(?:${LEAD}${OPT_GO}(?:刷|看|逛)${MODIFIER}知乎|(?:去|来)\\s*知乎(?:刷|看|逛|转转))`,
      'giu'
    ),
  },
  {
    activityKind: 'xiaoheihe-browse',
    activityTitle: '刷一会儿小黑盒',
    durationMin: 25,
    allowWake: true,
    pattern: new RegExp(
      `(?:${LEAD}${OPT_GO}(?:刷|看|逛)${MODIFIER}小黑盒|(?:去|来)\\s*小黑盒(?:刷|看|逛|转转))`,
      'giu'
    ),
  },
  {
    activityKind: 'tieba-browse',
    activityTitle: '逛一会儿贴吧',
    durationMin: 25,
    allowWake: true,
    pattern: new RegExp(
      `(?:${LEAD}${OPT_GO}(?:逛|刷|看)${MODIFIER}(?:百度)?贴吧|(?:去|来)\\s*(?:百度)?贴吧(?:逛|刷|看|转转))`,
      'giu'
    ),
  },
  {
    activityKind: 'news-browse',
    activityTitle: '浏览网页新闻',
    durationMin: 20,
    allowWake: true,
    pattern: new RegExp(
      `(?:${LEAD}${OPT_GO}(?:看|刷|浏览|翻|读)${MODIFIER}(?:网页)?新闻)`,
      'giu'
    ),
  },
  {
    activityKind: 'novel-reading',
    activityTitle: '上网看几集小说',
    durationMin: 30,
    allowWake: true,
    pattern: new RegExp(
      `(?:${LEAD}${OPT_GO}(?:看|读|追更|追|刷)${MODIFIER}小说)`,
      'giu'
    ),
  },
  {
    activityKind: 'rest',
    activityTitle: '先歇一会儿放松一下',
    durationMin: 25,
    allowWake: false,
    pattern:
      /(?:(?:现在|先|快|赶紧|顺便|你)\s*)?(?:去|来)?\s*(?:休息|歇|放松)(?:一会儿|一会|会儿|会|一下|下|吧)/gu,
  },
]

const STUDY_RE =
  /(?:(?:现在|先|快|赶紧|帮我|替我|请|你)\s*(?:去|来)?|(?:去|来))\s*(?:查一下|查查|查下|研究一下|研究下|学一下|学习一下|学下)\s*([^\r\n，。！？；]{1,36})/gu

function cleanTopic(raw: string): string {
  return raw
    .trim()
    .replace(/^[《「“"']+/u, '')
    .replace(/[》」”"']+$/u, '')
    .replace(/(?:相关资料|资料)$/u, '')
    .replace(/[吧啊呀呢啦哦嘛。！？!]+$/gu, '')
    .trim()
}

function isNegatedAt(text: string, index: number): boolean {
  const prefix = text.slice(Math.max(0, index - 12), index)
  return NEGATION_PREFIX_RE.test(prefix)
}

function findNonNegatedMatch(text: string, pattern: RegExp): RegExpExecArray | undefined {
  pattern.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const idx = match.index
    if (!isNegatedAt(text, idx)) {
      return match
    }
    if (match[0].length === 0) break
  }
  return undefined
}

/**
 * 从主人当前对话文本中识别即时日程改期指令（纯函数）。
 *
 * 严格排除：
 * - 过去时/自我叙述（如「我昨天刷抖音看到…」）；
 * - 纯疑问句（如「你刷抖音了吗」「你在看B站吗」）；
 * - 否定劝阻句（如「别刷抖音了」「不要看B站了」「不用去刷抖音」）。
 */
export function detectOwnerScheduleDirective(text: string): OwnerScheduleDirective | undefined {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.length > 600) return undefined

  if (QUESTION_END_RE.test(trimmed) || QUESTION_PARTICLE_RE.test(trimmed)) {
    return undefined
  }

  const unquoted = trimmed.replace(QUOTED_SPAN_RE, ' ')
  if (PAST_OR_SELF_RE.test(unquoted) || SELF_ACTION_RE.test(unquoted) || PERFECTIVE_RE.test(unquoted)) {
    return undefined
  }

  for (const rule of PLATFORM_RULES) {
    const match = findNonNegatedMatch(trimmed, rule.pattern)
    if (match === undefined) continue

    let topic: string | undefined
    if (rule.activityKind !== 'rest') {
      const tail = trimmed.slice(match.index + match[0].length)
      const tailMatch = TAIL_TOPIC_RE.exec(tail)
      if (tailMatch?.[1]) {
        const cleaned = cleanTopic(tailMatch[1])
        if (cleaned !== '' && !/^(?:这个|那个|它|这|那|一下|下|了|吧)$/u.test(cleaned)) {
          topic = cleaned
        }
      }
    }

    return {
      activityKind: rule.activityKind,
      activityTitle: rule.activityTitle,
      ...(topic === undefined ? {} : { topic }),
      durationMin: rule.durationMin,
      allowWake: rule.allowWake,
    }
  }

  const studyMatch = findNonNegatedMatch(trimmed, STUDY_RE)
  if (studyMatch?.[1]) {
    const topic = cleanTopic(studyMatch[1])
    if (topic !== '' && !/^(?:这个|那个|它|这|那|一下|下|了|吧)$/u.test(topic)) {
      return {
        activityKind: 'study',
        activityTitle: `查查「${topic}」相关资料`,
        topic,
        durationMin: 25,
        allowWake: true,
      }
    }
  }

  return undefined
}

const TABLE = 'companion_replanned_schedule'

function parseBlocksJson(raw: unknown): readonly ScheduleBlock[] | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    const valid = parsed.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>)['blockId'] === 'string' &&
        typeof (item as Record<string, unknown>)['dateIso'] === 'string' &&
        typeof (item as Record<string, unknown>)['startIso'] === 'string' &&
        typeof (item as Record<string, unknown>)['endIso'] === 'string' &&
        typeof (item as Record<string, unknown>)['activityKind'] === 'string'
    )
    return valid ? (parsed as readonly ScheduleBlock[]) : undefined
  } catch {
    return undefined
  }
}

export interface ReplannedScheduleStore {
  read(identity: string, day: string): readonly ScheduleBlock[] | undefined
  save(identity: string, day: string, blocks: readonly ScheduleBlock[], updatedAtMs: number): void
  listRecent(identity: string, limit?: number): ReadonlyMap<string, readonly ScheduleBlock[]>
  pruneOlderThan(identity: string, minDayIso: string): void
}

/**
 * 持久化每日动态重排后的日程块，防止服务重启后当日临时改期丢失。
 */
export function createReplannedScheduleStore(db: DatabaseSync): ReplannedScheduleStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      identity TEXT NOT NULL,
      day TEXT NOT NULL,
      blocks_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (identity, day)
    ) WITHOUT ROWID
  `)

  const selectOne = db.prepare(`SELECT blocks_json FROM ${TABLE} WHERE identity = ? AND day = ?`)
  const upsertOne = db.prepare(`
    INSERT INTO ${TABLE} (identity, day, blocks_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(identity, day) DO UPDATE SET
      blocks_json = excluded.blocks_json,
      updated_at = excluded.updated_at
  `)
  const selectRecent = db.prepare(
    `SELECT day, blocks_json FROM ${TABLE} WHERE identity = ? ORDER BY day DESC LIMIT ?`
  )
  const deleteOlder = db.prepare(`DELETE FROM ${TABLE} WHERE identity = ? AND day < ?`)

  return {
    read(identity: string, day: string): readonly ScheduleBlock[] | undefined {
      const row = selectOne.get(identity, day) as { blocks_json?: unknown } | undefined
      if (row === undefined) return undefined
      return parseBlocksJson(row.blocks_json)
    },

    save(identity: string, day: string, blocks: readonly ScheduleBlock[], updatedAtMs: number): void {
      const ts = Number.isFinite(updatedAtMs) ? Math.trunc(updatedAtMs) : Date.now()
      upsertOne.run(identity, day, JSON.stringify(blocks), ts)
    },

    listRecent(identity: string, limit = 14): ReadonlyMap<string, readonly ScheduleBlock[]> {
      const safeLimit = Math.max(1, Math.min(365, Math.floor(limit)))
      const rows = selectRecent.all(identity, safeLimit) as Array<{ day?: unknown; blocks_json?: unknown }>
      const result = new Map<string, readonly ScheduleBlock[]>()
      for (const row of rows) {
        if (typeof row.day !== 'string' || row.day === '') continue
        const blocks = parseBlocksJson(row.blocks_json)
        if (blocks !== undefined) result.set(row.day, blocks)
      }
      return result
    },

    pruneOlderThan(identity: string, minDayIso: string): void {
      deleteOlder.run(identity, minDayIso)
    },
  }
}
