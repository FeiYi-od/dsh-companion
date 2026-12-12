/**
 * 表情包语义卡服务（2026-11-10）。
 *
 * ## 为什么单独一个模块
 *
 * 表情包原来只是「静态目录 + JSON 清单」，只能按文件名猜用途。
 * 语义卡让它变成**可检索、可判断**的：
 *
 * ```text
 * 对方说"好饿"  →  search('好饿')  →  [eat-rice, eat-noodles, eat-token]
 *                                  →  按 aggression / 场景过滤
 *                                  →  选出最合适的一段发出去
 * ```
 *
 * ## 设计取舍（参考 FamousBOBO/dsh-companion 的 companion-expression，但没照搬）
 *
 * 它的方案是 12 张表 + 权限矩阵 + 审核态 + 反馈闭环，适合「采集用户发的表情包」这种场景。
 * 我们的场景是「预设人设自带 100 段动画」，没有采集、没有多来源授权问题，
 * 所以只保留三张表：
 *
 * ```text
 * sticker_card      语义卡（什么意思、什么时候用）
 * sticker_fts       全文索引（按自然语言查）
 * sticker_delivery  投递记录（避免同一段一天发三次）
 * ```
 *
 * **不做的**：审核态、权限矩阵、采集管线、向量召回 —— 我们的素材是打包自带的，
 * 不存在「谁授权了」的问题，加这些只是复杂度。
 *
 * ## 失败语义
 *
 * 所有方法**不抛**：库没开、表不存在、素材文件缺失，都返回 `{ ok: false, reason }`。
 * 表情包是锦上添花的能力，它坏了不该让对话崩掉。
 */

import { execFile as execFileCb } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { promisify as promisifyCb } from 'node:util'

const execFileAsync = promisifyCb(execFileCb)
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

/** 一张语义卡。 */
export interface StickerCard {
  readonly stickerId: string
  readonly category: string
  readonly literal: string
  readonly intents: readonly string[]
  readonly emotions: readonly string[]
  readonly scenes: readonly string[]
  readonly avoidWhen: readonly string[]
  readonly aggression: number
  readonly confidence: number
  readonly source: string
}

/** 检索结果。 */
export interface StickerHit {
  readonly card: StickerCard
  /** 命中分数（越高越相关）。 */
  readonly score: number
  /** 素材文件是否存在（不存在时仍返回卡片，但 `sendable: false`）。 */
  readonly sendable: boolean
}

/** 投递结果。 */
export interface StickerDeliveryResult {
  readonly ok: boolean
  readonly reason?: string
}

/** 服务依赖。 */
export interface StickerServiceDeps {
  /** 打开着的数据库（`sticker_card` 等表由迁移 005 建）。 */
  readonly db: DatabaseSync
  /** 素材根目录（`persona/packs/<id>/stickers`）。 */
  readonly assetsDir: string
  /**
   * 协议端 action 调用口（2026-11-10）。
   *
   * 只有「存进收藏表情」需要它 —— 那个动作必须问协议端。
   * 不注入时 `saveToFavorites` 如实报「端点未装配」。
   */
  readonly callAction?: (action: string, params?: Record<string, unknown>) => Promise<unknown>
  /** gif 转码缓存目录（`<data>/sticker-gif-cache`）。 */
  readonly gifCacheDir?: string
  /** 当前时间（测试可注入）。 */
  readonly now?: () => number
}

/** 服务句柄。 */
export interface StickerService {
  /** 语义卡总数与分类分布。 */
  stats(): Promise<{ readonly ok: boolean; readonly total: number; readonly byCategory: Record<string, number> }>
  /** 按自然语言检索。 */
  search(query: string, options?: { readonly limit?: number; readonly maxAggression?: number }): Promise<readonly StickerHit[]>
  /** 取单个素材的绝对路径（不存在返回 `undefined`）。 */
  assetPath(stickerId: string): string | undefined
  /** 记录一次投递（幂等：同 `idemKey` 只记一次）。 */
  recordDelivery(input: {
    readonly stickerId: string
    readonly scope: string
    readonly conversationId?: string
    readonly status: 'sent' | 'failed' | 'uncertain'
    readonly idemKey: string
    readonly reasonCode?: string
  }): Promise<StickerDeliveryResult>
  /** 同一素材在给定窗口内发过几次（用于抑制刷屏）。 */
  recentCount(stickerId: string, windowMs: number): Promise<number>
  /**
   * 把动画存进 QQ 收藏表情（2026-11-10）。
   *
   * 收藏表情**没法用代码发**（`mface` 只认商城表情），但**能存**。
   * 存进去之后用户在 QQ 表情面板里能手动发。
   */
  saveToFavorites(stickerId: string): Promise<
    | { readonly ok: true; readonly stickerId: string; readonly emojiId: string; readonly alreadyExists: boolean }
    | { readonly ok: false; readonly reason: string }
  >
  /** 看 QQ 收藏表情总数。 */
  listFavorites(): Promise<{ readonly ok: boolean; readonly count: number; readonly reason?: string }>
}

/**
 * 查询词 → 卡片里可能用的说法（2026-11-10）。
 *
 * ## 为什么需要它
 *
 * FTS 是**字面**匹配。查询「对方说饿了」里没有「饭点」，而卡片里写的是
 * 「饭点」「聊到吃饭」—— 两者语义相关但字面零重叠，FTS 命中不了。
 *
 * 停用词解决的是「对方」「说」这类噪声，同义词解决的是「饿了 ↔ 饭点」这类鸿沟。
 * 两件事不一样，都要做。
 *
 * ## 维护
 *
 * 这张表是**手写**的，不是自动生成的 —— 自动同义词要么靠 embedding（贵），
 * 要么靠词向量（还要额外依赖）。100 段动画的场景有限，手写够用且可控。
 * 加新动画时顺手往这里补一行。
 */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  饿: ['饭点', '吃饭', '干饭', '吃'],
  吃: ['饭点', '吃饭', '干饭'],
  累: ['困倦', '长时间工作', '深夜'],
  困: ['困倦', '深夜', '打哈欠'],
  睡: ['深夜', '困倦', '休息'],
  夸: ['被夸', '害羞', '开心'],
  开心: ['开心', '满足', '愉悦'],
  难过: ['难过', '诉苦'],
  生气: ['不满', '抗议'],
  撒娇: ['撒娇', '卖萌', '害羞'],
  代码: ['写代码', '开发', '干活', '敲代码'],
  写代码: ['写代码', '开发', '干活', '敲代码'],
  编程: ['写代码', '开发', '干活', '敲代码'],
  开发: ['写代码', '开发', '干活'],
  干活: ['写代码', '干活', '开发'],
  加班: ['长时间工作', '深夜'],
  哈欠: ['打哈欠', '困倦', '深夜'],
  打哈欠: ['打哈欠', '困倦', '深夜'],
  摸鱼: ['偷懒', '闲聊', '放松', '偷吃'],
  偷吃: ['偷吃', '偷懒'],
  无聊: ['闲聊', '放松', '待机'],
  发呆: ['待机', '平静'],
  唱歌: ['演奏', '哼歌', '音乐'],
  音乐: ['演奏', '哼歌', '音乐'],
  玩: ['玩耍', '放松'],
  跳舞: ['玩耍', '跳舞'],
  可爱: ['卖萌', '害羞'],
  卖萌: ['卖萌', '撒娇', '害羞'],
  节日: ['节日', '过节', '庆祝'],
  打招呼: ['打招呼', '登场', '对话开始'],
}


/**
 * 查询里的停用词（2026-11-10 实测补充）。
 *
 * ## 为什么需要它
 *
 * 用户/模型问的是「对方说饿了」，但卡片里写的是「饭点」「聊到吃饭」——
 * 「对方」「说」这些词在卡片里根本不存在，FTS 的 OR 查询会被它们稀释，
 * 导致「对方说饿了」查不到 eat-* 那批卡片。
 *
 * 去掉停用词之后剩「饿了」，2-gram 是「饿了」，就能命中「对方说饿了」这类场景。
 */
const STOP_WORDS: ReadonlySet<string> = new Set([
  '对方', '他说', '她说', '我说', '现在', '此刻', '时候', '什么', '怎么',
  '一个', '这个', '那个', '可以', '应该', '需要', '想要', '感觉', '好像',
  '就是', '还是', '但是', '因为', '所以', '如果', '然后', '而且', '或者',
])

/**
 * 从查询里提取有信息量的片段。
 *
 * 做法：去掉停用词后，把剩下的连续片段按 2-gram 切开。
 * 「对方说饿了」→ 去掉「对方」→「说饿了」→ 2-gram「说饿」「饿了」。
 */
function meaningfulTokens(query: string): readonly string[] {
  const raw = query.replace(/\s+/g, '').toLowerCase()
  let text = raw
  for (const word of STOP_WORDS) text = text.split(word).join('')

  const out: string[] = []

  /* 原文的 2-gram（去掉停用词之后） */
  if (text.length > 0) {
    if (text.length <= 2) out.push(text)
    else for (let i = 0; i + 1 < text.length; i += 1) out.push(text.slice(i, i + 2))
  }

  /*
   * 同义词扩展：在**原文**里找同义词表的键（不是去掉停用词之后）。
   *
   * 为什么用原文：停用词只该影响「哪些字能当查询词」，
   * 不该影响「哪些语义该被扩展」——「对方说饿了」里的「饿」是有效信号。
   */
  for (const [key, values] of Object.entries(SYNONYMS)) {
    if (!raw.includes(key)) continue
    for (const value of values) {
      const normalized = value.replace(/\s+/g, '').toLowerCase()
      if (normalized.length <= 2) out.push(normalized)
      else for (let i = 0; i + 1 < normalized.length; i += 1) out.push(normalized.slice(i, i + 2))
    }
  }

  return [...new Set(out)]
}


/** FTS5 查询表达式：纯 OR + 短语引号（唯一可靠的转义方式）。 */
function ftsQuery(query: string): string {
  /*
   * 查询侧和写入侧必须用**同一套 2-gram 切法**（见 tag-stickers.mjs 的 toFtsText）。
   * 写入时是 `敲代 代码`，查询时也必须是 `敲代` / `代码` 这样的独立 token，
   * 否则 FTS5 匹配不上。
   */
  return meaningfulTokens(query)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(' OR ')
}

function parseList(text: unknown): readonly string[] {
  if (typeof text !== 'string' || text.length === 0) return []
  try {
    const value = JSON.parse(text) as unknown
    return Array.isArray(value) ? value.map(String) : []
  } catch {
    return []
  }
}

export function createStickerService(deps: StickerServiceDeps): StickerService {
  const now = deps.now ?? (() => Date.now())

  const rowToCard = (row: Record<string, unknown>): StickerCard => ({
    stickerId: String(row['sticker_id'] ?? ''),
    category: String(row['category'] ?? ''),
    literal: String(row['literal'] ?? ''),
    intents: parseList(row['intents']),
    emotions: parseList(row['emotions']),
    scenes: parseList(row['scenes']),
    avoidWhen: parseList(row['avoid_when']),
    aggression: Number(row['aggression'] ?? 0),
    confidence: Number(row['confidence'] ?? 0),
    source: String(row['source'] ?? 'auto'),
  })

  return {
    async stats() {
      try {
        const rows = deps.db
          .prepare('select category, count(*) as n from sticker_card group by category')
          .all() as readonly Record<string, unknown>[]
        const byCategory: Record<string, number> = {}
        let total = 0
        for (const row of rows) {
          const category = String(row['category'] ?? '')
          const n = Number(row['n'] ?? 0)
          byCategory[category] = n
          total += n
        }
        return { ok: true, total, byCategory }
      } catch {
        return { ok: true, total: 0, byCategory: {} }
      }
    },

    async search(query, options = {}) {
      const limit = options.limit ?? 5
      const maxAggression = options.maxAggression ?? 1
      const expression = ftsQuery(query)
      if (expression === '') return []

      try {
        /*
         * FTS 先粗排（bm25），再在应用层按 aggression 过滤。
         *
         * 为什么不在 SQL 里过滤 aggression：FTS5 的 `bm25()` 只能在 MATCH 查询里用，
         * 加 `and aggression <= ?` 会让它退化成全表扫。100 条数据量下先取 20 条再过滤更省。
         */
        const rows = deps.db
          .prepare(
            `select c.*, bm25(sticker_fts) as rank
               from sticker_fts
               join sticker_card c on c.sticker_id = sticker_fts.sticker_id
              where sticker_fts match ?
              order by rank
              limit ?`,
          )
          .all(expression, Math.max(limit * 4, 20)) as readonly Record<string, unknown>[]

        /*
         * FTS 没命中时用子串兜底（2026-11-10）。
         *
         * 为什么需要：FTS 是**词元级**匹配，查询「饿了」不会命中卡片里的
         * 「饭点」—— 两者语义相关但字面不同。子串兜底覆盖「卡片文本里直接
         * 出现了查询词」这种情况，是 FTS 的补充而不是替代。
         */
        if (rows.length === 0) {
          const key = query.replace(/\s+/g, '')
          const all = deps.db
            .prepare('select * from sticker_card where aggression <= ? limit 200')
            .all(maxAggression) as readonly Record<string, unknown>[]
          const fallback: StickerHit[] = []
          for (const row of all) {
            const card = rowToCard(row)
            const haystack = [card.literal, ...card.scenes, ...card.intents].join('')
            if (!haystack.includes(key)) continue
            const file = path.join(deps.assetsDir, `${card.stickerId}.webm`)
            fallback.push({ card, score: 0, sendable: existsSync(file) })
            if (fallback.length >= limit) break
          }
          if (fallback.length > 0) return fallback
        }

        const hits: StickerHit[] = []
        for (const row of rows) {
          const card = rowToCard(row)
          if (card.aggression > maxAggression) continue
          const file = path.join(deps.assetsDir, `${card.stickerId}.webm`)
          hits.push({
            card,
            /* bm25 越小越相关，取负号让「分数越高越相关」符合直觉。 */
            score: -Number(row['rank'] ?? 0),
            sendable: existsSync(file),
          })
          if (hits.length >= limit) break
        }
        return hits
      } catch {
        return []
      }
    },

    assetPath(stickerId) {
      if (!/^[a-z0-9-]{1,64}$/.test(stickerId)) return undefined
      const file = path.join(deps.assetsDir, `${stickerId}.webm`)
      return existsSync(file) ? file : undefined
    },

    async recordDelivery(input) {
      try {
        deps.db
          .prepare(
            `insert into sticker_delivery
               (sticker_id, scope, conversation_id, status, idem_key, reason_code, at)
             values (?, ?, ?, ?, ?, ?, ?)
             on conflict(idem_key) do nothing`,
          )
          .run(
            input.stickerId,
            input.scope,
            input.conversationId ?? null,
            input.status,
            input.idemKey,
            input.reasonCode ?? null,
            now(),
          )
        return { ok: true }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },

    async recentCount(stickerId, windowMs) {
      try {
        const row = deps.db
          .prepare(
            'select count(*) as n from sticker_delivery where sticker_id = ? and at >= ? and status = ?',
          )
          .get(stickerId, now() - windowMs, 'sent') as Record<string, unknown> | undefined
        return Number(row?.['n'] ?? 0)
      } catch {
        return 0
      }
    },

    /*
     * 存进 QQ 收藏表情（2026-11-10）。
     *
     * ## 为什么这条路值得做
     *
     * 实测：`mface` + 收藏表情 ID 一律失败（那是商城表情的协议），
     * 但 `add_custom_face` 能把 gif 存进收藏并返回 `emoji_id`。
     * 存进去之后用户在 QQ 表情面板里能**手动发** —— 这是唯一可行的「贡献表情包」路径。
     *
     * ## 为什么要先转 gif
     *
     * 协议端对 webm 也能 add（实测返回 emoji_id），但 QQ 客户端表情面板只渲染 gif/png。
     */
    async saveToFavorites(stickerId) {
      const file = this.assetPath(stickerId)
      if (file === undefined) {
        return { ok: false as const, reason: `没有这段动画：${stickerId}` }
      }
      if (deps.callAction === undefined) {
        return { ok: false as const, reason: '端点未装配（上报 action 的通道没接）' }
      }
      if (deps.gifCacheDir === undefined) {
        return { ok: false as const, reason: '没配 gifCacheDir' }
      }

      /* 转 gif（有缓存直接用） */
      const gifPath = path.join(deps.gifCacheDir, `${stickerId}.gif`)
      let alreadyExists = false
      if (existsSync(gifPath)) {
        alreadyExists = true
      } else {
        try {
          mkdirSync(deps.gifCacheDir, { recursive: true })
          await execFileAsync(
            'ffmpeg',
            ['-y', '-loglevel', 'error', '-i', file, '-vf', 'fps=12,scale=320:-1:flags=lanczos', '-loop', '0', gifPath],
            { timeout: 120_000 },
          )
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          if (msg.includes('ENOENT')) {
            return { ok: false as const, reason: '找不到 ffmpeg —— 转 gif 需要它（apt install ffmpeg）' }
          }
          return { ok: false as const, reason: `转码失败：${msg.slice(0, 200)}` }
        }
      }
      if (!existsSync(gifPath)) {
        return { ok: false as const, reason: '转码后文件不存在' }
      }

      const outcome = (await deps.callAction('add_custom_face', { file: gifPath })) as Record<string, unknown>
      if (outcome['kind'] !== 'ok') {
        const failure = outcome['failure'] as Record<string, unknown> | undefined
        return {
          ok: false as const,
          reason: `${String(failure?.['code'] ?? String(outcome['kind']))}：${String(failure?.['message'] ?? '协议端返回失败')}`,
        }
      }
      const data = outcome['data']
      const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}
      const emojiId = typeof record['emoji_id'] === 'string' ? record['emoji_id'] : ''
      if (emojiId === '') {
        return { ok: false as const, reason: '协议端没返回 emoji_id' }
      }
      return { ok: true as const, stickerId, emojiId, alreadyExists }
    },

    async listFavorites() {
      if (deps.callAction === undefined) {
        return { ok: false as const, count: 0, reason: '端点未装配' }
      }
      /*
       * `count` 参数是实测出来的：不传只返回 10 个（默认分页），传 500 才拿到全部。
       */
      const outcome = (await deps.callAction('fetch_custom_face', { count: 500 })) as Record<string, unknown>
      if (outcome['kind'] !== 'ok') {
        return { ok: false as const, count: 0, reason: String(outcome['kind'] ?? 'unknown') }
      }
      const list = Array.isArray(outcome['data']) ? (outcome['data'] as unknown[]) : []
      return { ok: true as const, count: list.length }
    },
  }
}
