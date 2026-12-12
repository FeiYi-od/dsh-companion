/**
 * 人设/世界观切换时的数据迁移（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「更换人设和世界观时，对记忆和日程等进行初始化，初始化前要弹出询问
 * 要不要保存数据，支持记忆导出」
 *
 * ## 这件事为什么必须谨慎
 *
 * 换人设是**不可逆的记忆丢失**：新角色不该继承旧角色的记忆，但如果直接清空，
 * 用户那个经营了几个月的角色就永远回不来了。
 *
 * 所以流程必须是：
 * ```
 * ① 先看有什么        统计当前记忆/日记/日程有多少
 * ② 问要不要保存      有数据就弹确认，没数据直接过
 * ③ 保存就导出        写到 data/exports/<时间戳>-<personaId>/
 * ④ 再初始化          记忆归档、日记留在原目录（按人设分着）、生活快照重置
 * ```
 *
 * 第 ③ 步是保险 —— **导出失败就不许继续**。宁可让用户多点一次，
 * 也不要出现"数据没了但备份也没成"。
 *
 * ## 什么该初始化，什么不该
 *
 * ```
 * 初始化（属于那个角色）    记忆、生活快照（日程/身体/项目）
 * 保留原处（按人设隔离）    日记（已经分目录了，不删）
 * 完全不动（属于用户）      知识库、平台绑定、外观、API 配置
 * ```
 *
 * 日记不删是因为它已经是 `<personaId>/` 分好的 —— 换回去还能读，
 * 而记忆必须归档到别处，否则新人设会读到旧人设的记忆。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 一次切换前的数据盘点。 */
export interface SwitchInventory {
  /** 当前人设 id。 */
  readonly personaId: string
  /** 当前世界 id。 */
  readonly worldId: string
  /** 记忆条数。 */
  readonly memoryCount: number
  /** 日记篇数。 */
  readonly diaryCount: number
  /** 生活快照是否存在。 */
  readonly hasLifeSnapshot: boolean
  /** 是否值得询问（有记忆或日记就该问）。 */
  readonly worthAsking: boolean
}

/** 导出结果。 */
export interface ExportResult {
  /** 导出目录（绝对路径）。 */
  readonly dir: string
  /** 写了哪些文件。 */
  readonly files: readonly string[]
  /** 总字节数。 */
  readonly bytes: number
}

/** 一条要导出的记忆（面板/DB 给的形状宽松处理）。 */
export interface ExportableMemory {
  readonly memoryId: string
  readonly scope?: string
  readonly kind?: string
  readonly content?: string
  readonly occurredAt?: string
  readonly importance?: number
  readonly status?: string
}

/**
 * 生成导出目录名。
 *
 * `20261109-104500-example-character` —— 时间在前，排序就是时间序；
 * 人设 id 在后，一眼看出是哪个角色。
 */
export function exportDirName(atIso: string, personaId: string): string {
  const safe = /^[A-Za-z0-9_-]{1,64}$/.test(personaId) ? personaId : 'unknown'
  const digits = atIso.replace(/[-:T.]/g, '').slice(0, 14)
  return `${digits.length >= 14 ? digits : atIso.replace(/\D/g, '').slice(0, 14)}-${safe}`
}

/**
 * 把记忆渲染成 Markdown。
 *
 * 为什么同时给 JSON 和 Markdown：
 * ```
 * JSON      给程序读（回填、迁移、分析）
 * Markdown  给人读（用户想看一眼"她都记住了什么"）
 * ```
 * 只给一种都不够。
 */
export function renderMemoryMarkdown(input: {
  readonly personaId: string
  readonly worldId: string
  readonly atIso: string
  readonly memories: readonly ExportableMemory[]
}): string {
  const lines: string[] = [
    `# 记忆导出 · ${input.personaId}`,
    '',
    `- 世界：${input.worldId}`,
    `- 导出时间：${input.atIso}`,
    `- 条数：${String(input.memories.length)}`,
    '',
  ]

  /*
   * 按 kind 分组 —— 用户想回顾时，"她答应过什么"比"按时间排的一堆条目"
   * 有用得多。组内按时间排。
   */
  const groups = new Map<string, ExportableMemory[]>()
  for (const memory of input.memories) {
    const kind = memory.kind ?? 'other'
    const list = groups.get(kind) ?? []
    list.push(memory)
    groups.set(kind, list)
  }

  const KIND_LABEL: Readonly<Record<string, string>> = {
    user_fact: '关于你的事',
    preference: '你的偏好',
    relationship: '关系',
    promise: '承诺',
    shared_experience: '共同经历',
    persona_autobiography: '她自己的过去',
    life_event: '生活里的事',
    world_fact: '世界的规矩',
    ephemeral_context: '一时的事',
  }

  for (const [kind, list] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`## ${KIND_LABEL[kind] ?? kind}（${String(list.length)} 条）`, '')
    const sorted = [...list].sort((a, b) => (a.occurredAt ?? '').localeCompare(b.occurredAt ?? ''))
    for (const memory of sorted) {
      const when = (memory.occurredAt ?? '').slice(0, 10)
      const stars = '★'.repeat(Math.min(5, Math.max(1, memory.importance ?? 3)))
      lines.push(`- ${when.length > 0 ? `\`${when}\` ` : ''}${stars} ${memory.content ?? '（无内容）'}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

/**
 * 把日记打包成一个 Markdown。
 *
 * 日记本身已经是 txt（按人设分目录），但导出时合并成一份更便于归档 ——
 * 用户拿到一个文件就能从头读到尾。
 */
export function renderDiaryMarkdown(input: {
  readonly personaId: string
  readonly atIso: string
  /** `[{ date, text }]`，按日期升序。 */
  readonly entries: readonly { readonly date: string; readonly text: string }[]
}): string {
  const lines: string[] = [
    `# 日记导出 · ${input.personaId}`,
    '',
    `- 导出时间：${input.atIso}`,
    `- 篇数：${String(input.entries.length)}`,
    '',
    '---',
    '',
  ]
  for (const entry of input.entries) {
    lines.push(`## ${entry.date}`, '', entry.text.trim(), '', '---', '')
  }
  return lines.join('\n')
}

/** 导出写入的依赖（便于测试注入假的 fs）。 */
export interface ExportDeps {
  readonly mkdir: (path: string) => void
  readonly writeFile: (path: string, content: string) => void
}

const defaultDeps: ExportDeps = {
  mkdir: (path) => {
    mkdirSync(path, { recursive: true })
  },
  writeFile: (path, content) => {
    writeFileSync(path, content, 'utf8')
  },
}

/**
 * 导出一次完整快照。
 *
 * 目录结构：
 * ```
 * data/exports/20261109104500-example-character/
 *   memories.json      结构化（回填用）
 *   memories.md        按类别分组（人读用）
 *   diary.md           日记合并（人读用）
 *   manifest.json      这次导出的元信息
 * ```
 */
export function exportSnapshot(input: {
  readonly exportsRoot: string
  readonly personaId: string
  readonly worldId: string
  readonly atIso: string
  readonly memories: readonly ExportableMemory[]
  readonly diaryEntries: readonly { readonly date: string; readonly text: string }[]
  readonly deps?: ExportDeps
}): ExportResult {
  const deps = input.deps ?? defaultDeps
  const dir = join(input.exportsRoot, exportDirName(input.atIso, input.personaId))
  deps.mkdir(dir)

  const files: string[] = []
  let bytes = 0

  const put = (name: string, content: string): void => {
    deps.writeFile(join(dir, name), content)
    files.push(name)
    bytes += Buffer.byteLength(content, 'utf8')
  }

  put('memories.json', JSON.stringify({ personaId: input.personaId, worldId: input.worldId, atIso: input.atIso, memories: input.memories }, null, 2) + '\n')
  put('memories.md', renderMemoryMarkdown(input))
  put(
    'diary.md',
    renderDiaryMarkdown({
      personaId: input.personaId,
      atIso: input.atIso,
      entries: input.diaryEntries,
    }),
  )
  put(
    'manifest.json',
    JSON.stringify(
      {
        personaId: input.personaId,
        worldId: input.worldId,
        exportedAt: input.atIso,
        memoryCount: input.memories.length,
        diaryCount: input.diaryEntries.length,
        files,
      },
      null,
      2,
    ) + '\n',
  )

  return { dir, files, bytes }
}
