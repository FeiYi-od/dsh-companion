/**
 * 原生表情包轻量语义索引（跨 QQ / 微信共用同一份语义卡，不存原图字节）
 *
 * 作用域：读写迁移 `007` 创建的 `logical_sticker`、`logical_sticker_fts`、
 * `platform_sticker_binding` 以及迁移 `005` 的 `sticker_delivery` 表。
 *
 * 检索策略：
 * - 写入 `logical_sticker_fts` 时将中文字词切分为 2-gram + 原词元，匹配 SQLite `unicode61`；
 * - 查询侧做停用词过滤、2-gram 展开与同义词扩展，结合 FTS5 `bm25()` 排序；
 * - FTS 无命中时退化为子串兜底；仅返回目标平台上 `syncState === 'synced'` 且未在冷却窗内发过的条目。
 *
 * 架构边界：本模块位于核心层，依赖通过端口注入。
 */

import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  LogicalStickerRecord,
  LogicalStickerWithBindings,
  NativeStickerPlatform,
  NativeStickerSearchHit,
  NativeStickerSource,
  PlatformStickerBinding,
  PlatformStickerSyncState,
} from '../../contracts/native-sticker.ts'

export interface UpsertLogicalStickerInput {
  readonly logicalId?: string
  readonly contentMd5: string
  readonly literal: string
  readonly shortDesc: string
  readonly emotions: readonly string[]
  readonly intents: readonly string[]
  readonly scenes: readonly string[]
  readonly avoidWhen?: readonly string[]
  readonly aggression: number
  readonly personaFit: number
  readonly source: NativeStickerSource
  readonly sourceUrl?: string
}

export interface PlatformBindingStats {
  readonly synced: number
  readonly pendingSync: number
  readonly deletedRemote: number
  readonly failed: number
}

export interface NativeStickerStats {
  readonly totalLogical: number
  readonly qq: PlatformBindingStats
  readonly wechat: PlatformBindingStats
  readonly bySource: Readonly<Record<string, number>>
}

export interface SearchPlatformStickerOptions {
  readonly platform: NativeStickerPlatform
  readonly accountId?: string
  readonly conversationId?: string
  readonly limit?: number
  readonly maxAggression?: number
  readonly repeatCooldownMs?: number
}

export interface NativeStickerIndex {
  upsertLogicalSticker(input: UpsertLogicalStickerInput): LogicalStickerRecord
  findByMd5(md5: string): LogicalStickerWithBindings | undefined
  get(logicalId: string): LogicalStickerWithBindings | undefined
  listAll(options?: { readonly platform?: NativeStickerPlatform; readonly limit?: number }): readonly LogicalStickerWithBindings[]
  upsertBinding(binding: Omit<PlatformStickerBinding, 'syncedAt'> & { readonly syncedAt?: number }): void
  removeBinding(logicalId: string, platform: NativeStickerPlatform, accountId: string): void
  listPendingSync(platform: NativeStickerPlatform, accountId?: string): readonly LogicalStickerWithBindings[]
  markDeletedRemote(platform: NativeStickerPlatform, accountId: string, remoteEmojiId: string): void
  deleteLogical(logicalId: string): boolean
  searchForPlatform(query: string, options: SearchPlatformStickerOptions): readonly NativeStickerSearchHit[]
  stats(): NativeStickerStats
}

const DEFAULT_REPEAT_COOLDOWN_MS = 6 * 3_600_000

const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  饿: ['饭点', '吃饭', '干饭', '吃'],
  吃: ['饭点', '吃饭', '干饭'],
  累: ['困倦', '疲惫', '加班', '深夜'],
  困: ['困倦', '深夜', '打哈欠', '睡觉'],
  睡: ['深夜', '困倦', '休息', '晚安'],
  夸: ['被夸', '害羞', '开心'],
  开心: ['开心', '高兴', '满足', '愉悦', '笑'],
  笑: ['开心', '搞笑', '逗笑', '哈哈哈'],
  难过: ['难过', '委屈', '诉苦', '安慰'],
  哭: ['难过', '委屈', '泪目', '安慰'],
  生气: ['生气', '不满', '抗议', '吐槽'],
  撒娇: ['撒娇', '卖萌', '贴贴', '害羞'],
  抱: ['安慰', '贴贴', '抱抱', '撒娇'],
  猫: ['猫猫', '小猫', '卖萌', '可爱'],
  摸鱼: ['偷懒', '闲聊', '放松', '摸鱼'],
  无聊: ['闲聊', '放松', '发呆'],
  赞: ['点赞', '肯定', '厉害', '棒'],
  打招呼: ['打招呼', '你好', '早安', '出现'],
  晚安: ['睡觉', '休息', '晚安'],
  敷衍: ['敷衍', '哦', '行吧'],
  震惊: ['惊讶', '震惊', '目瞪口呆'],
}

const STOP_WORDS: ReadonlySet<string> = new Set([
  '对方', '他说', '她说', '我说', '现在', '此刻', '时候', '什么', '怎么',
  '一个', '这个', '那个', '可以', '应该', '需要', '想要', '感觉', '好像',
  '就是', '还是', '但是', '因为', '所以', '如果', '然后', '而且', '或者',
])

function clamp01(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

function parseStringArray(value: unknown): readonly string[] {
  if (typeof value !== 'string' || value === '') return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

function tokenizeForFts(text: string): string {
  const normalized = text.toLowerCase().trim()
  if (normalized === '') return ''
  const tokens: string[] = []
  const chunks = normalized.split(/[\s,，。！？!?;；:：、"“”'‘’()（）[\]【】/\\|]+/u)
  for (const chunk of chunks) {
    if (chunk === '') continue
    tokens.push(chunk)
    if (/^[a-z0-9_-]+$/u.test(chunk)) continue
    if (chunk.length > 2) {
      for (let i = 0; i + 1 < chunk.length; i += 1) {
        tokens.push(chunk.slice(i, i + 2))
      }
    } else if (chunk.length === 2) {
      tokens.push(chunk)
    }
  }
  return [...new Set(tokens)].join(' ')
}

function meaningfulTokens(query: string): readonly string[] {
  const raw = query.replace(/\s+/gu, '').toLowerCase()
  if (raw === '') return []
  let cleaned = raw
  for (const word of STOP_WORDS) {
    cleaned = cleaned.split(word).join('')
  }

  const out: string[] = []
  const pushText = (segment: string): void => {
    if (segment === '') return
    out.push(segment)
    if (/^[a-z0-9_-]+$/u.test(segment)) return
    if (segment.length > 2) {
      for (let i = 0; i + 1 < segment.length; i += 1) {
        out.push(segment.slice(i, i + 2))
      }
    }
  }

  pushText(cleaned)
  for (const [key, values] of Object.entries(SYNONYMS)) {
    if (!raw.includes(key)) continue
    for (const value of values) {
      pushText(value.replace(/\s+/gu, '').toLowerCase())
    }
  }

  return [...new Set(out)]
}

function buildFtsMatchExpression(query: string): string {
  const tokens = meaningfulTokens(query)
  if (tokens.length === 0) return ''
  return tokens.map((t) => `"${t.replace(/"/gu, '""')}"`).join(' OR ')
}

function rowToLogical(row: Record<string, unknown>): LogicalStickerRecord {
  const sourceUrlRaw = typeof row['source_url'] === 'string' && row['source_url'] !== '' ? row['source_url'] : undefined
  return {
    logicalId: String(row['logical_id'] ?? ''),
    contentMd5: String(row['content_md5'] ?? ''),
    literal: String(row['literal'] ?? ''),
    shortDesc: String(row['short_desc'] ?? ''),
    emotions: parseStringArray(row['emotions']),
    intents: parseStringArray(row['intents']),
    scenes: parseStringArray(row['scenes']),
    avoidWhen: parseStringArray(row['avoid_when']),
    aggression: Number(row['aggression'] ?? 0),
    personaFit: Number(row['persona_fit'] ?? 0.8),
    source: (String(row['source'] ?? 'web_acquire') as NativeStickerSource),
    ...(sourceUrlRaw === undefined ? {} : { sourceUrl: sourceUrlRaw }),
    createdAt: Number(row['created_at'] ?? 0),
    updatedAt: Number(row['updated_at'] ?? 0),
  }
}

function rowToBinding(row: Record<string, unknown>): PlatformStickerBinding {
  const remoteLength =
    typeof row['remote_length'] === 'number' && Number.isFinite(row['remote_length'])
      ? row['remote_length']
      : undefined
  const remoteUrl =
    typeof row['remote_url'] === 'string' && row['remote_url'] !== ''
      ? row['remote_url']
      : undefined
  const lastError =
    typeof row['last_error'] === 'string' && row['last_error'] !== ''
      ? row['last_error']
      : undefined

  return {
    logicalId: String(row['logical_id'] ?? ''),
    platform: String(row['platform'] ?? 'qq') as NativeStickerPlatform,
    accountId: String(row['account_id'] ?? ''),
    remoteEmojiId: String(row['remote_emoji_id'] ?? ''),
    ...(remoteLength === undefined ? {} : { remoteLength }),
    ...(remoteUrl === undefined ? {} : { remoteUrl }),
    syncState: String(row['sync_state'] ?? 'pending_sync') as PlatformStickerSyncState,
    ...(lastError === undefined ? {} : { lastError }),
    syncedAt: Number(row['synced_at'] ?? 0),
  }
}

function emptyPlatformStats(): PlatformBindingStats {
  return { synced: 0, pendingSync: 0, deletedRemote: 0, failed: 0 }
}

/** 创建原生表情包轻量语义索引服务。 */
export function createNativeStickerIndex(deps: {
  readonly db: DatabaseSync
  readonly now?: () => number
}): NativeStickerIndex {
  const now = deps.now ?? (() => Date.now())

  const loadBindingsForIds = (logicalIds: readonly string[]): Map<string, PlatformStickerBinding[]> => {
    const map = new Map<string, PlatformStickerBinding[]>()
    if (logicalIds.length === 0) return map
    const placeholders = logicalIds.map(() => '?').join(',')
    const rows = deps.db
      .prepare(`select * from platform_sticker_binding where logical_id in (${placeholders}) order by platform asc, synced_at desc`)
      .all(...logicalIds) as readonly Record<string, unknown>[]
    for (const row of rows) {
      const binding = rowToBinding(row)
      const list = map.get(binding.logicalId) ?? []
      list.push(binding)
      map.set(binding.logicalId, list)
    }
    return map
  }

  const hydrateRows = (rows: readonly Record<string, unknown>[]): readonly LogicalStickerWithBindings[] => {
    const stickers = rows.map(rowToLogical)
    const bindingsById = loadBindingsForIds(stickers.map((s) => s.logicalId))
    return stickers.map((sticker) => ({
      sticker,
      bindings: bindingsById.get(sticker.logicalId) ?? [],
    }))
  }

  const syncFtsRow = (record: LogicalStickerRecord): void => {
    deps.db.prepare('delete from logical_sticker_fts where logical_id = ?').run(record.logicalId)
    deps.db
      .prepare(
        `insert into logical_sticker_fts
           (logical_id, literal, short_desc, emotions, intents, scenes)
         values (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.logicalId,
        tokenizeForFts(record.literal),
        tokenizeForFts(record.shortDesc),
        tokenizeForFts(record.emotions.join(' ')),
        tokenizeForFts(record.intents.join(' ')),
        tokenizeForFts(record.scenes.join(' ')),
      )
  }

  const recentLogicalIdsInConversation = (conversationId: string, cooldownMs: number): Set<string> => {
    const cutoff = now() - cooldownMs
    const rows = deps.db
      .prepare(
        `select distinct sticker_id from sticker_delivery
          where conversation_id = ? and at >= ? and status in ('sent', 'uncertain')`,
      )
      .all(conversationId, cutoff) as readonly Record<string, unknown>[]
    const set = new Set<string>()
    for (const row of rows) {
      const id = row['sticker_id']
      if (typeof id === 'string' && id !== '') set.add(id)
    }
    return set
  }

  return {
    upsertLogicalSticker(input) {
      const contentMd5 = input.contentMd5.trim().toLowerCase()
      const ts = now()
      const aggression = clamp01(input.aggression, 0.1)
      const personaFit = clamp01(input.personaFit, 0.8)
      const avoidWhen = input.avoidWhen ?? []

      const existingRow = deps.db
        .prepare('select * from logical_sticker where content_md5 = ? limit 1')
        .get(contentMd5) as Record<string, unknown> | undefined

      let logicalId: string
      let createdAt: number
      let sourceUrl: string | undefined

      if (existingRow !== undefined) {
        const existing = rowToLogical(existingRow)
        logicalId = existing.logicalId
        createdAt = existing.createdAt
        sourceUrl = input.sourceUrl ?? existing.sourceUrl
        deps.db
          .prepare(
            `update logical_sticker
                set literal = ?, short_desc = ?, emotions = ?, intents = ?, scenes = ?,
                    avoid_when = ?, aggression = ?, persona_fit = ?, source = ?, source_url = ?,
                    updated_at = ?
              where logical_id = ?`,
          )
          .run(
            input.literal.trim(),
            input.shortDesc.trim().slice(0, 24),
            JSON.stringify(input.emotions),
            JSON.stringify(input.intents),
            JSON.stringify(input.scenes),
            JSON.stringify(avoidWhen),
            aggression,
            personaFit,
            input.source,
            sourceUrl ?? null,
            ts,
            logicalId,
          )
      } else {
        logicalId =
          input.logicalId !== undefined && input.logicalId !== ''
            ? input.logicalId
            : `ls-${createHash('sha256').update(contentMd5).digest('hex').slice(0, 12)}`
        createdAt = ts
        sourceUrl = input.sourceUrl
        deps.db
          .prepare(
            `insert into logical_sticker
               (logical_id, content_md5, literal, short_desc, emotions, intents, scenes,
                avoid_when, aggression, persona_fit, source, source_url, created_at, updated_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            logicalId,
            contentMd5,
            input.literal.trim(),
            input.shortDesc.trim().slice(0, 24),
            JSON.stringify(input.emotions),
            JSON.stringify(input.intents),
            JSON.stringify(input.scenes),
            JSON.stringify(avoidWhen),
            aggression,
            personaFit,
            input.source,
            sourceUrl ?? null,
            createdAt,
            ts,
          )
      }

      const record: LogicalStickerRecord = {
        logicalId,
        contentMd5,
        literal: input.literal.trim(),
        shortDesc: input.shortDesc.trim().slice(0, 24),
        emotions: [...input.emotions],
        intents: [...input.intents],
        scenes: [...input.scenes],
        avoidWhen: [...avoidWhen],
        aggression,
        personaFit,
        source: input.source,
        ...(sourceUrl === undefined ? {} : { sourceUrl }),
        createdAt,
        updatedAt: ts,
      }
      syncFtsRow(record)
      return record
    },

    findByMd5(md5) {
      const normalized = md5.trim().toLowerCase()
      if (normalized === '') return undefined
      const row = deps.db
        .prepare('select * from logical_sticker where content_md5 = ? limit 1')
        .get(normalized) as Record<string, unknown> | undefined
      if (row === undefined) return undefined
      return hydrateRows([row])[0]
    },

    get(logicalId) {
      const row = deps.db
        .prepare('select * from logical_sticker where logical_id = ? limit 1')
        .get(logicalId) as Record<string, unknown> | undefined
      if (row === undefined) return undefined
      return hydrateRows([row])[0]
    },

    listAll(options = {}) {
      const limit = options.limit ?? 500
      const rows =
        options.platform === undefined
          ? (deps.db
              .prepare('select * from logical_sticker order by updated_at desc limit ?')
              .all(limit) as readonly Record<string, unknown>[])
          : (deps.db
              .prepare(
                `select distinct l.*
                   from logical_sticker l
                   join platform_sticker_binding b on b.logical_id = l.logical_id
                  where b.platform = ?
                  order by l.updated_at desc
                  limit ?`,
              )
              .all(options.platform, limit) as readonly Record<string, unknown>[])
      return hydrateRows(rows)
    },

    upsertBinding(binding) {
      const syncedAt = binding.syncedAt ?? now()
      deps.db
        .prepare(
          `insert into platform_sticker_binding
             (logical_id, platform, account_id, remote_emoji_id, remote_length, remote_url,
              sync_state, last_error, synced_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)
           on conflict(logical_id, platform, account_id) do update set
             remote_emoji_id = excluded.remote_emoji_id,
             remote_length   = excluded.remote_length,
             remote_url      = excluded.remote_url,
             sync_state      = excluded.sync_state,
             last_error      = excluded.last_error,
             synced_at       = excluded.synced_at`,
        )
        .run(
          binding.logicalId,
          binding.platform,
          binding.accountId,
          binding.remoteEmojiId,
          binding.remoteLength ?? null,
          binding.remoteUrl ?? null,
          binding.syncState,
          binding.lastError ?? null,
          syncedAt,
        )
    },

    removeBinding(logicalId, platform, accountId) {
      deps.db
        .prepare('delete from platform_sticker_binding where logical_id = ? and platform = ? and account_id = ?')
        .run(logicalId, platform, accountId)
    },

    listPendingSync(platform, accountId) {
      const rows =
        accountId === undefined
          ? (deps.db
              .prepare(
                `select distinct l.*
                   from logical_sticker l
                   join platform_sticker_binding b on b.logical_id = l.logical_id
                  where b.platform = ? and b.sync_state = 'pending_sync'
                  order by l.updated_at desc`,
              )
              .all(platform) as readonly Record<string, unknown>[])
          : (deps.db
              .prepare(
                `select distinct l.*
                   from logical_sticker l
                   join platform_sticker_binding b on b.logical_id = l.logical_id
                  where b.platform = ? and b.account_id = ? and b.sync_state = 'pending_sync'
                  order by l.updated_at desc`,
              )
              .all(platform, accountId) as readonly Record<string, unknown>[])
      return hydrateRows(rows)
    },

    markDeletedRemote(platform, accountId, remoteEmojiId) {
      deps.db
        .prepare(
          `update platform_sticker_binding
              set sync_state = 'deleted_remote',
                  synced_at = ?
            where platform = ? and account_id = ? and remote_emoji_id = ?`,
        )
        .run(now(), platform, accountId, remoteEmojiId)
    },

    deleteLogical(logicalId) {
      deps.db.prepare('delete from logical_sticker_fts where logical_id = ?').run(logicalId)
      deps.db.prepare('delete from platform_sticker_binding where logical_id = ?').run(logicalId)
      const result = deps.db.prepare('delete from logical_sticker where logical_id = ?').run(logicalId)
      return Number(result.changes) > 0
    },

    searchForPlatform(query, options) {
      const limit = options.limit ?? 5
      const maxAggression = options.maxAggression ?? 1
      const repeatCooldownMs = options.repeatCooldownMs ?? DEFAULT_REPEAT_COOLDOWN_MS
      const recentIds =
        options.conversationId !== undefined && options.conversationId !== ''
          ? recentLogicalIdsInConversation(options.conversationId, repeatCooldownMs)
          : new Set<string>()

      const ftsExpr = buildFtsMatchExpression(query)
      const hits: NativeStickerSearchHit[] = []
      const seenLogicalIds = new Set<string>()

      const accountClause = options.accountId !== undefined ? 'and b.account_id = ?' : ''
      const accountArgs = options.accountId !== undefined ? [options.accountId] : []

      if (ftsExpr !== '') {
        try {
          const rows = deps.db
            .prepare(
              `select l.*, b.account_id as b_account_id, b.remote_emoji_id as b_remote_emoji_id,
                      b.remote_length as b_remote_length, b.remote_url as b_remote_url,
                      b.sync_state as b_sync_state, b.last_error as b_last_error, b.synced_at as b_synced_at,
                      bm25(logical_sticker_fts) as rank
                 from logical_sticker_fts
                 join logical_sticker l on l.logical_id = logical_sticker_fts.logical_id
                 join platform_sticker_binding b on b.logical_id = l.logical_id
                where logical_sticker_fts match ?
                  and b.platform = ?
                  and b.sync_state = 'synced'
                  ${accountClause}
                order by rank asc
                limit ?`,
            )
            .all(ftsExpr, options.platform, ...accountArgs, Math.max(limit * 6, 30)) as readonly Record<string, unknown>[]

          for (const row of rows) {
            const sticker = rowToLogical(row)
            if (seenLogicalIds.has(sticker.logicalId)) continue
            if (sticker.aggression > maxAggression) continue
            if (recentIds.has(sticker.logicalId)) continue

            const binding = rowToBinding({
              logical_id: sticker.logicalId,
              platform: options.platform,
              account_id: row['b_account_id'],
              remote_emoji_id: row['b_remote_emoji_id'],
              remote_length: row['b_remote_length'],
              remote_url: row['b_remote_url'],
              sync_state: row['b_sync_state'],
              last_error: row['b_last_error'],
              synced_at: row['b_synced_at'],
            })
            seenLogicalIds.add(sticker.logicalId)
            hits.push({
              logicalId: sticker.logicalId,
              literal: sticker.literal,
              shortDesc: sticker.shortDesc,
              emotions: sticker.emotions,
              scenes: sticker.scenes,
              aggression: sticker.aggression,
              score: -Number(row['rank'] ?? 0) + sticker.personaFit * 0.25,
              binding,
            })
            if (hits.length >= limit) break
          }
        } catch {
          // FTS syntax edge-cases fall through to substring fallback.
        }
      }

      if (hits.length < limit) {
        const needle = query.replace(/\s+/gu, '').toLowerCase()
        const rows = deps.db
          .prepare(
            `select l.*, b.account_id as b_account_id, b.remote_emoji_id as b_remote_emoji_id,
                    b.remote_length as b_remote_length, b.remote_url as b_remote_url,
                    b.sync_state as b_sync_state, b.last_error as b_last_error, b.synced_at as b_synced_at
               from logical_sticker l
               join platform_sticker_binding b on b.logical_id = l.logical_id
              where b.platform = ?
                and b.sync_state = 'synced'
                and l.aggression <= ?
                ${accountClause}
              order by l.persona_fit desc, l.updated_at desc
              limit 200`,
          )
          .all(options.platform, maxAggression, ...accountArgs) as readonly Record<string, unknown>[]

        for (const row of rows) {
          const sticker = rowToLogical(row)
          if (seenLogicalIds.has(sticker.logicalId)) continue
          if (recentIds.has(sticker.logicalId)) continue
          const haystack = [
            sticker.literal,
            sticker.shortDesc,
            ...sticker.emotions,
            ...sticker.intents,
            ...sticker.scenes,
          ]
            .join(' ')
            .toLowerCase()
          if (needle !== '' && !haystack.includes(needle)) continue

          const binding = rowToBinding({
            logical_id: sticker.logicalId,
            platform: options.platform,
            account_id: row['b_account_id'],
            remote_emoji_id: row['b_remote_emoji_id'],
            remote_length: row['b_remote_length'],
            remote_url: row['b_remote_url'],
            sync_state: row['b_sync_state'],
            last_error: row['b_last_error'],
            synced_at: row['b_synced_at'],
          })
          seenLogicalIds.add(sticker.logicalId)
          hits.push({
            logicalId: sticker.logicalId,
            literal: sticker.literal,
            shortDesc: sticker.shortDesc,
            emotions: sticker.emotions,
            scenes: sticker.scenes,
            aggression: sticker.aggression,
            score: sticker.personaFit * 0.25,
            binding,
          })
          if (hits.length >= limit) break
        }
      }

      return hits
    },

    stats() {
      const sourceRows = deps.db
        .prepare('select source, count(*) as n from logical_sticker group by source')
        .all() as readonly Record<string, unknown>[]
      const bySource: Record<string, number> = {}
      let totalLogical = 0
      for (const row of sourceRows) {
        const src = String(row['source'] ?? '')
        const n = Number(row['n'] ?? 0)
        bySource[src] = n
        totalLogical += n
      }

      const bindingRows = deps.db
        .prepare('select platform, sync_state, count(*) as n from platform_sticker_binding group by platform, sync_state')
        .all() as readonly Record<string, unknown>[]

      const qq = { ...emptyPlatformStats() }
      const wechat = { ...emptyPlatformStats() }
      for (const row of bindingRows) {
        const platform = String(row['platform'] ?? '')
        const state = String(row['sync_state'] ?? '')
        const n = Number(row['n'] ?? 0)
        const target = platform === 'qq' ? qq : platform === 'wechat' ? wechat : undefined
        if (target === undefined) continue
        if (state === 'synced') target.synced += n
        else if (state === 'pending_sync') target.pendingSync += n
        else if (state === 'deleted_remote') target.deletedRemote += n
        else if (state === 'failed') target.failed += n
      }

      return { totalLogical, qq, wechat, bySource }
    },
  }
}
