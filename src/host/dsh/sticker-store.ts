/**
 * 表情包库（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「表情包库怎么挂载，我希望 agent 能够自己添加表情包」
 *
 * 关键词是**她自己添加** —— 不是"用户上传"，是她在聊天里遇到合适的图
 * 就收进库里，慢慢攒出自己的表情包。这比预置一批更像活的角色。
 *
 * ## 目录结构
 *
 * ```
 * data/stickers/
 *   index.json             元数据（id → 情绪/标签/来源）
 *   <emotion>/             按情绪分目录，方便人工查看
 *     s-a1b2c3.png
 * ```
 *
 * 分目录不是为了检索（检索读 index.json），是为了**用户想手动整理时能看懂**。
 * 一个目录里躺 200 张 hash 命名的图，人根本没法维护。
 *
 * ## 为什么元数据和文件分开
 *
 * ```
 * 文件    实际字节（可能几百 KB）
 * 索引    轻量元数据（几十字节/条）
 * ```
 *
 * 启动时只读索引，不碰文件 —— 200 张图不用 200 次 stat。
 * 索引丢了可以从文件名和目录名重建（`rebuildIndex`）。
 *
 * ## 三种来源
 *
 * ```
 * user       用户传的
 * bot        她自己收的（从对话里的图、或她搜到的）
 * generated  生成的（Gemini / 本地模型）
 * ```
 *
 * `addedBy: 'bot'` 的那批是她"自己长的"表情包 —— 面板上应该能单独看。
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** 情绪分类。 */
export const STICKER_EMOTIONS = [
  'happy',
  'shy',
  'angry',
  'sad',
  'tired',
  'think',
  'smug',
  'surprised',
  'love',
  'confused',
] as const

export type StickerEmotion = (typeof STICKER_EMOTIONS)[number]

/** 情绪的中文标签。 */
export const EMOTION_LABELS: Readonly<Record<StickerEmotion, string>> = {
  happy: '开心',
  shy: '害羞',
  angry: '生气',
  sad: '难过',
  tired: '累了',
  think: '思考',
  smug: '得意',
  surprised: '惊讶',
  love: '喜欢',
  confused: '困惑',
}

/** 一张表情包。 */
export interface StickerRecord {
  /** `s-<8 位>`。 */
  readonly stickerId: string
  /** 情绪。 */
  readonly emotion: StickerEmotion
  /** 文件名（相对 `data/stickers/<emotion>/`）。 */
  readonly file: string
  /** 检索标签（中文，用户和她都能看懂）。 */
  readonly tags: readonly string[]
  /** 来源。 */
  readonly source: 'user' | 'bot' | 'generated'
  /** 加进来的人。 */
  readonly addedBy: 'user' | 'system' | 'bot'
  readonly addedAt: string
  /** 一句话说明（"什么时候用这张"）。 */
  readonly note?: string
  /** 字节数（展示用）。 */
  readonly bytes?: number
}

interface StickerIndex {
  readonly version: 1
  readonly stickers: Readonly<Record<string, StickerRecord>>
}

const EMPTY_INDEX: StickerIndex = { version: 1, stickers: {} }

const isEmotion = (value: unknown): value is StickerEmotion =>
  typeof value === 'string' && (STICKER_EMOTIONS as readonly string[]).includes(value)

/** 宽松校验一条记录；坏数据丢弃（不崩）。 */
function normalizeRecord(value: unknown): StickerRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>

  const stickerId = typeof record['stickerId'] === 'string' ? record['stickerId'] : ''
  if (!/^s-[0-9a-f]{8}$/.test(stickerId)) return undefined

  const emotion = isEmotion(record['emotion']) ? record['emotion'] : 'happy'
  const file = typeof record['file'] === 'string' && record['file'].length > 0 ? record['file'] : ''
  if (!new RegExp(`^${stickerId}\\.(?:png|jpe?g|gif|webp)$`, 'i').test(file)) return undefined

  const tags = Array.isArray(record['tags'])
    ? record['tags'].filter((t): t is string => typeof t === 'string' && t.trim().length > 0).slice(0, 12)
    : []

  const source =
    record['source'] === 'user' || record['source'] === 'bot' || record['source'] === 'generated'
      ? record['source']
      : 'user'
  const addedBy =
    record['addedBy'] === 'user' || record['addedBy'] === 'system' || record['addedBy'] === 'bot'
      ? record['addedBy']
      : 'user'

  return {
    stickerId,
    emotion,
    file,
    tags,
    source,
    addedBy,
    addedAt: typeof record['addedAt'] === 'string' ? record['addedAt'] : new Date(0).toISOString(),
    ...(typeof record['note'] === 'string' && record['note'].trim().length > 0 ? { note: record['note'].trim() } : {}),
    ...(typeof record['bytes'] === 'number' && Number.isFinite(record['bytes']) ? { bytes: record['bytes'] } : {}),
  }
}

export interface AddStickerInput {
  /** 图片字节。 */
  readonly data: Uint8Array
  /** 扩展名（`png` / `jpg` / `gif` / `webp`）。不含点。 */
  readonly ext?: string
  readonly emotion: StickerEmotion
  readonly tags?: readonly string[]
  readonly source?: 'user' | 'bot' | 'generated'
  readonly addedBy?: 'user' | 'system' | 'bot'
  readonly note?: string
}

export interface StickerStore {
  /** 库根目录（排障用）。 */
  root(): string
  /** 全部表情（索引序）。 */
  all(): readonly StickerRecord[]
  /** 某个情绪下有哪些。 */
  byEmotion(emotion: StickerEmotion): readonly StickerRecord[]
  /** 按标签/情绪/说明做一次粗检索。 */
  search(query: string): readonly StickerRecord[]
  /** 加一张。 */
  add(input: AddStickerInput): StickerRecord
  /** 删一张。 */
  remove(stickerId: string): boolean
  /** 图片的绝对路径（出站用）。 */
  pathOf(stickerId: string): string | undefined
  /** 统计（面板用）。 */
  stats(): { readonly total: number; readonly byEmotion: Readonly<Record<string, number>>; readonly byAddedBy: Readonly<Record<string, number>> }
}

/** 认扩展名（防路径穿越：只认白名单）。 */
function normalizeExt(ext: string | undefined): string {
  const lowered = (ext ?? 'png').toLowerCase().replace(/^\./, '')
  return ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(lowered) ? (lowered === 'jpeg' ? 'jpg' : lowered) : 'png'
}

export function createStickerStore(dataDir: string): StickerStore {
  const root = join(dataDir, 'stickers')
  const indexPath = join(root, 'index.json')

  const readIndex = (): StickerIndex => {
    try {
      const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as unknown
      if (typeof raw !== 'object' || raw === null) return EMPTY_INDEX
      const stickersRaw = (raw as Record<string, unknown>)['stickers']
      if (typeof stickersRaw !== 'object' || stickersRaw === null) return EMPTY_INDEX
      const stickers: Record<string, StickerRecord> = {}
      for (const [id, value] of Object.entries(stickersRaw as Record<string, unknown>)) {
        const record = normalizeRecord(value)
        if (record !== undefined && record.stickerId === id) stickers[id] = record
      }
      return { version: 1, stickers }
    } catch {
      return EMPTY_INDEX
    }
  }

  const writeIndex = (index: StickerIndex): void => {
    mkdirSync(root, { recursive: true })
    const temp = `${indexPath}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(index, null, 2) + '\n', 'utf8')
    try {
      renameSync(temp, indexPath)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* 保留原始错误 */ }
      throw error
    }
  }

  const all = (): readonly StickerRecord[] =>
    Object.values(readIndex().stickers).sort((a, b) => a.addedAt.localeCompare(b.addedAt))

  return {
    root: () => root,
    all,

    byEmotion(emotion) {
      return all().filter((s) => s.emotion === emotion)
    },

    search(query) {
      const needle = query.trim().toLowerCase()
      if (needle.length === 0) return all()
      return all().filter((s) => {
        if (s.emotion.toLowerCase().includes(needle)) return true
        if (EMOTION_LABELS[s.emotion].includes(needle)) return true
        if (s.tags.some((t) => t.toLowerCase().includes(needle))) return true
        if (s.note !== undefined && s.note.toLowerCase().includes(needle)) return true
        return false
      })
    },

    add(input) {
      if (input.data.byteLength === 0) throw new Error('表情包是空文件')
      const emotion: StickerEmotion = isEmotion(input.emotion) ? input.emotion : 'happy'
      const ext = normalizeExt(input.ext)

      const stickerId = `s-${randomUUID().replace(/-/g, '').slice(0, 8)}`
      const file = `${stickerId}.${ext}`
      const dir = join(root, emotion)
      /*
       * `mode: 0o644` 不能省（2026-11-09 实测踩到）。
       *
       * 默认权限受进程 umask 影响 —— NAS 上是 `0o077`，写出来的文件是
       * `----------`（000）。**本插件读得出来（同一个进程），但协议端
       * 读不出来**：QQ 发表情时报 `failed`，而日志里只有一行
       * `表情包已发 ... → failed`，看不出是权限问题。
       */
      mkdirSync(dir, { recursive: true, mode: 0o755 })
      writeFileSync(join(dir, file), input.data, { mode: 0o644 })

      const record: StickerRecord = {
        stickerId,
        emotion,
        file,
        tags: (input.tags ?? []).filter((t) => t.trim().length > 0).slice(0, 12),
        source: input.source ?? 'user',
        addedBy: input.addedBy ?? 'user',
        addedAt: new Date().toISOString(),
        ...(input.note === undefined || input.note.trim().length === 0 ? {} : { note: input.note.trim() }),
        bytes: input.data.byteLength,
      }

      const index = readIndex()
      writeIndex({ version: 1, stickers: { ...index.stickers, [stickerId]: record } })
      return record
    },

    remove(stickerId) {
      const index = readIndex()
      const record = index.stickers[stickerId]
      if (record === undefined) return false

      try {
        unlinkSync(join(root, record.emotion, record.file))
      } catch {
        /* 文件不在了也算删成功 —— 索引才是事实来源 */
      }

      const next = { ...index.stickers }
      delete next[stickerId]
      writeIndex({ version: 1, stickers: next })
      return true
    },

    pathOf(stickerId) {
      const record = readIndex().stickers[stickerId]
      return record === undefined ? undefined : join(root, record.emotion, record.file)
    },

    stats() {
      const list = all()
      const byEmotion: Record<string, number> = {}
      const byAddedBy: Record<string, number> = {}
      for (const s of list) {
        byEmotion[s.emotion] = (byEmotion[s.emotion] ?? 0) + 1
        byAddedBy[s.addedBy] = (byAddedBy[s.addedBy] ?? 0) + 1
      }
      return { total: list.length, byEmotion, byAddedBy }
    },
  }
}

/**
 * 从磁盘重建索引（索引丢了时用）。
 *
 * 靠目录名（情绪）+ 文件名（`s-xxxxxxxx.ext`）能完全恢复结构信息；
 * 标签和 note 恢复不了 —— 那些只存在索引里。所以这是**兜底**，
 * 不是常规路径。
 */
export function rebuildStickerIndex(dataDir: string): number {
  const root = join(dataDir, 'stickers')
  const stickers: Record<string, StickerRecord> = {}

  for (const emotion of STICKER_EMOTIONS) {
    let files: string[]
    try {
      files = readdirSync(join(root, emotion))
    } catch {
      continue
    }
    for (const file of files) {
      const match = /^(s-[0-9a-f]{8})\.(png|jpg|gif|webp)$/i.exec(file)
      if (match === null) continue
      const stickerId = match[1]
      if (stickerId === undefined) continue
      stickers[stickerId] = {
        stickerId,
        emotion,
        file,
        tags: [],
        source: 'user',
        addedBy: 'system',
        addedAt: new Date(0).toISOString(),
        note: '从磁盘重建（标签与来源已丢失）',
      }
    }
  }

  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'index.json'), JSON.stringify({ version: 1, stickers }, null, 2) + '\n', 'utf8')
  return Object.keys(stickers).length
}
