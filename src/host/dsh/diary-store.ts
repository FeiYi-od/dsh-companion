/**
 * 日记存储（2026-11-09）。
 *
 * ## 目录结构
 *
 * ```
 * data/diary/
 *   index.json          索引（起始日 + 每篇的天数/天气）
 *   2026-11-09.txt      当天日记正文
 *   2026-11-10.txt
 * ```
 *
 * ## 为什么 txt 是唯一事实来源
 *
 * 用户要求「以 txt 形式保存到插件目录的一个文件夹里面」。所以：
 * ```
 * ✗ 正文存 json、txt 只是导出   用户改了 txt 会被覆盖
 * ✓ 正文就是 txt                用户随时能拿记事本打开、改、备份
 * ```
 *
 * `index.json` 只存**从 txt 推不出来的东西**：起始日。
 * 天数、天气、写作时间都能从抬头行 parse 出来 —— 索引丢了可以重建，反过来不行。
 *
 * 写作时间（`writtenAt`，`HH:MM`）是可选字段：旧索引没有它也照样有效，
 * `rebuildIndex()` 会从新格式抬头里把它捞回来。
 *
 * 这也是「人填基座、生成器推演衍生」在存储层的体现：
 * 用户手改了一篇日记，那就是真的改掉了，系统不该把他改的覆盖回模型生成的版本。
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { type DiaryEntry, isWrittenAt, parseDiaryHead, renderDiary, truncateDiary } from '../../core/life/diary.ts'

/** 索引里每篇的元数据（天数、天气，以及可选的写作时间）。 */
export interface DiaryIndexEntry {
  readonly dayNumber: number
  readonly weather: string
  /**
   * 写作时间（本地 `HH:MM`，可选）。
   *
   * 旧索引、旧 txt 没有这一项 —— 缺省即旧格式，照常有效。
   */
  readonly writtenAt?: string
}

/** 索引。 */
interface DiaryIndex {
  /**
   * 开始写日记的日期（`YYYY-MM-DD`）。
   *
   * 用户设定：「遇到"我"之后开始喜欢上写日记」。所以这个日期是
   * 「遇见主人」那天 —— 第一篇日记是第 1 天。一旦定下就不该改，
   * 改了所有天数都会错位。
   */
  readonly startedAt: string
  /** 每篇的元数据（从 txt 重建的缓存，可丢）。 */
  readonly entries: Readonly<Record<string, DiaryIndexEntry>>
}

const EMPTY_INDEX: DiaryIndex = { startedAt: '', entries: {} }

/** 日期格式校验。 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export interface DiaryStore {
  /** 根目录（排障用）。 */
  root(): string
  /** 起始日；还没写过返回空串。 */
  startedAt(): Promise<string>
  /** 设定起始日（第一次写日记时自动调）。 */
  begin(startedAt: string): Promise<void>
  /** 读某天的正文；没有返回 `undefined`。 */
  read(date: string): Promise<string | undefined>
  /** 写某天。生成操作使用 exclusive，保护同时创建的日记。 */
  write(entry: DiaryEntry, options?: { readonly exclusive?: boolean }): Promise<DiaryEntry>
  /** 列出所有有日记的日期（新的在前）。 */
  list(): Promise<readonly string[]>
  /** 某个月的日期列表（`2026-11`）。 */
  listMonth(month: string): Promise<readonly string[]>
  /** 索引快照（面板显示天数与天气用）。 */
  index(): Promise<DiaryIndex>
}

/**
 * 建一个日记仓库。
 *
 * ## 为什么按人设分目录（2026-11-09）
 *
 * 原来所有日记平铺在 `data/diary/`。问题在换人设时才暴露：
 * 新角色会读到林晚写的「修复室今天没什么活」—— **她记得别人的人生**。
 *
 * 那是真实使用场景（用户明确说「要考虑真实使用场景更换人设世界观的需要」），
 * 不是边界情况。所以目录改成：
 * ```
 * data/diary/<personaId>/2026-11-08.txt
 * data/diary/<personaId>/index.json
 * ```
 *
 * 换人设 → 换目录 → 旧日记完整保留、互不干扰；换回去 → 一切照旧。
 */
export function createDiaryStore(
  dataDir: string,
  personaId?: string,
  onSaved?: (date: string, text: string) => void,
): DiaryStore {
  /*
   * `personaId` 省略时退回旧的平铺结构 —— 兼容已有数据和测试。
   * 正常装配一定会传（`index.ts` 传当前角色 id）。
   */
  const safeId = typeof personaId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(personaId) ? personaId : ''
  const dir = safeId.length > 0 ? join(dataDir, 'diary', safeId) : join(dataDir, 'diary')
  const indexPath = join(dir, 'index.json')

  const ensureDir = async (): Promise<void> => {
    await mkdir(dir, { recursive: true })
  }

  const readIndex = async (): Promise<DiaryIndex> => {
    try {
      const raw = JSON.parse(await readFile(indexPath, 'utf8')) as unknown
      if (typeof raw !== 'object' || raw === null) return EMPTY_INDEX
      const record = raw as Record<string, unknown>
      const startedAt = typeof record['startedAt'] === 'string' ? record['startedAt'] : ''
      const entriesRaw = record['entries']
      const entries: Record<string, DiaryIndexEntry> = {}
      if (typeof entriesRaw === 'object' && entriesRaw !== null && !Array.isArray(entriesRaw)) {
        for (const [date, value] of Object.entries(entriesRaw as Record<string, unknown>)) {
          if (!DATE_PATTERN.test(date)) continue
          if (typeof value !== 'object' || value === null) continue
          const item = value as Record<string, unknown>
          const dayNumber = typeof item['dayNumber'] === 'number' ? item['dayNumber'] : 0
          const weather = typeof item['weather'] === 'string' ? item['weather'] : ''
          /* 旧索引没有 writtenAt：缺省就是旧格式，不补空串 */
          const writtenAt = isWrittenAt(item['writtenAt']) ? item['writtenAt'] : undefined
          entries[date] = { dayNumber, weather, ...(writtenAt === undefined ? {} : { writtenAt }) }
        }
      }
      return { startedAt, entries }
    } catch {
      return EMPTY_INDEX
    }
  }

  const writeIndex = async (index: DiaryIndex): Promise<void> => {
    await ensureDir()
    await writeFile(indexPath, JSON.stringify(index, null, 2) + '\n', 'utf8')
  }

  /** 从目录里扫出所有 `YYYY-MM-DD.txt`。 */
  const scan = async (): Promise<readonly string[]> => {
    try {
      const files = await readdir(dir)
      return files
        .filter((name) => name.endsWith('.txt'))
        .map((name) => name.slice(0, -4))
        .filter((date) => DATE_PATTERN.test(date))
        .sort()
        .reverse()
    } catch {
      return []
    }
  }

  return {
    root: () => dir,

    async startedAt() {
      return (await readIndex()).startedAt
    },

    async begin(startedAt) {
      if (!DATE_PATTERN.test(startedAt)) throw new Error(`起始日格式不对：${startedAt}`)
      const index = await readIndex()
      /* 已经定过就不改 —— 改了所有天数都会错位 */
      if (index.startedAt.length > 0) return
      await writeIndex({ ...index, startedAt })
    },

    async read(date) {
      if (!DATE_PATTERN.test(date)) return undefined
      try {
        return await readFile(join(dir, `${date}.txt`), 'utf8')
      } catch {
        return undefined
      }
    },

    async write(entry, options) {
      if (!DATE_PATTERN.test(entry.date)) throw new Error(`日期格式不对：${entry.date}`)
      await ensureDir()

      /* 硬截断兜底 —— 提示词里写了 400 字，但模型不一定听话 */
      const bounded: DiaryEntry = {
        ...entry,
        body: truncateDiary(entry.body),
      }

      const bytes = Buffer.from(renderDiary(bounded), 'utf8')
      await writeFile(join(dir, `${bounded.date}.txt`), bytes, {
        flag: options?.exclusive ? 'wx' : 'w',
      })
      if (onSaved !== undefined) {
        try {
          // 按 read 的方式解码，硬截断切开代理对时也与 txt 一致。
          void Promise.resolve(onSaved(bounded.date, bytes.toString('utf8'))).catch(() => {})
        } catch { /* 副本同步失败不影响已写入的日记和后续索引更新。 */ }
      }

      /* 索引里只存推不出来的东西；天数和天气也能从 txt parse，这里顺手记一份 */
      const index = await readIndex()
      const writtenAt = isWrittenAt(bounded.writtenAt) ? bounded.writtenAt : undefined
      const entries = {
        ...index.entries,
        [bounded.date]: {
          dayNumber: bounded.dayNumber,
          weather: bounded.weather,
          ...(writtenAt === undefined ? {} : { writtenAt }),
        },
      }
      await writeIndex({
        startedAt: index.startedAt.length > 0 ? index.startedAt : bounded.date,
        entries,
      })

      return bounded
    },

    list: scan,

    async listMonth(month) {
      const all = await scan()
      return all.filter((date) => date.startsWith(`${month}-`))
    },

    index: readIndex,
  }
}

/**
 * 从 txt 重建索引（索引丢了时用）。
 *
 * 这是 `index.json` 可丢的依据 —— 天数、天气、写作时间都在抬头行里。
 */
export async function rebuildIndex(dir: string, personaId?: string): Promise<DiaryIndex> {
  const actual = typeof personaId === 'string' && personaId.length > 0 ? join(dir, personaId) : dir
  const entries: Record<string, DiaryIndexEntry> = {}
  let earliest = ''
  let files: string[]
  try {
    files = await readdir(actual)
  } catch {
    return EMPTY_INDEX
  }

  for (const name of files) {
    if (!name.endsWith('.txt')) continue
    const date = name.slice(0, -4)
    if (!DATE_PATTERN.test(date)) continue
    let text: string
    try {
      text = await readFile(join(actual, name), 'utf8')
    } catch {
      continue
    }
    const head = parseDiaryHead(text)
    if (head.dayNumber === undefined) continue
    entries[date] = {
      dayNumber: head.dayNumber,
      weather: head.weather ?? '',
      ...(head.writtenAt === undefined ? {} : { writtenAt: head.writtenAt }),
    }
    if (earliest.length === 0 || date < earliest) earliest = date
  }

  return { startedAt: earliest, entries }
}
