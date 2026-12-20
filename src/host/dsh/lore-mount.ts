/**
 * 常识包自动挂载（Lore Pack Auto-Mount）。
 *
 * ## 为什么要在启动时挂
 *
 * 常识包是**世界的底噪** —— 她不可能"按需下载"自己世界的常识。
 * 所以启动时一次性把该有的包挂进知识库，之后走正常的检索管道。
 *
 * ## 每条常识 = 一个 doc
 *
 * 现有 `importKnowledgeText` 是"一篇文档 → 切段"。常识包相反：
 * 每条本来就是一件独立的小知识（"明矾防墨晕但让纸酸化"），
 * **切开就散了**。所以每条直接当一个 doc 写进去，不切。
 *
 * 代价：doc 数量多（47 条就是 47 个 doc）。但检索是按 chunk 算分的，
 * 每条一个 doc 反而更精确 —— 不会把"糨糊配方"和"节气"混在同一段里。
 *
 * ## 幂等
 *
 * docId 用 `pack_<packId>-NN`，重复挂载会覆盖同一条，不会越挂越多。
 *
 * ## 必须走 `mountDocument`，不能只用 `writeChunks`
 *
 * 第一版就是这么错的：`writeChunks` 只写 chunks 文件、不写 `docs.json` 索引，
 * 而 `refresh()` 是从索引读的 —— 于是日志显示"挂了 14 条"，
 * 知识库却仍然只有 1 份文档。
 */

import { createHash } from 'node:crypto'

import { chunkDocument } from '../../core/knowledge/knowledge-chunk.ts'
import { normalizeGenre } from '../../core/knowledge/genre.ts'
import { lorePackOf, lorePacksForGenre } from '../../core/knowledge/packs/index.ts'
import { packToDocuments } from '../../core/knowledge/lore-pack.ts'

/**
 * 挂载函数签名（可注入，便于测试不建真实目录）。
 *
 * **不带 `store` 参数** —— store 由调用方闭包进去。
 * 带着会让类型逆变：`mountDocument` 要求 `store: KnowledgeStore`，
 * 而这里若声明 `store: unknown`（更宽），就赋不过去。
 * 闭包掉之后签名只剩"要写什么"，两边都对得上。
 */
export type LoreDocMounter = (
  input: {
    readonly docId: string
    readonly title: string
    readonly source: string
    readonly kind: 'text'
    readonly text: string
    /** 知识等级（2026-11-09）：内置常识包一律是 `world`。 */
    readonly tier?: 'world' | 'skill' | 'misc'
    /** 谁加的：内置常识由系统挂载。 */
    readonly addedBy?: 'user' | 'system' | 'bot'
  },
  chunk: (input: { readonly docId: string; readonly text: string }) => readonly unknown[],
) => Promise<unknown>

export interface MountResult {
  readonly mounted: readonly string[]
  readonly skipped: readonly string[]
  readonly docs: number
  readonly chars: number
}

/**
 * 把指定的常识包挂进知识库。
 *
 * `packIds` 为空时**按题材自动选** —— 这是启动路径用的。
 * 给了就只用给的（面板上手选时用）。
 */
export async function mountLorePacks(
  input: {
    readonly genre?: unknown
    readonly packIds?: readonly string[]
  },
  mount: LoreDocMounter,
): Promise<MountResult> {
  const genre = normalizeGenre(input.genre)
  const packs =
    input.packIds !== undefined && input.packIds.length > 0
      ? input.packIds
          .map((id) => lorePackOf(id))
          .filter((pack): pack is NonNullable<ReturnType<typeof lorePackOf>> => pack !== undefined)
      : lorePacksForGenre(genre)

  const mounted: string[] = []
  const skipped: string[] = []
  let docs = 0
  let chars = 0

  for (const pack of packs) {
    const documents = packToDocuments(pack)
    if (documents.length === 0) {
      skipped.push(pack.id)
      continue
    }

    for (const doc of documents) {
      /*
       * 正文带上触发词。
       *
       * `chunkDocument` 会从正文里自动提取触发词，但它靠分词和停用词表 ——
       * 我们手写的那 314 个触发词比它自动提的准得多（覆盖同义词与口语说法）。
       * 写进正文让两套都生效，比只靠自动提取稳。
       */
      const text = `${doc.text}\n（关键词：${doc.triggers.join('、')}）`
      await mount(
        {
          docId: doc.docId,
          title: doc.title,
          /* source 用人能读懂的前缀，面板的文档列表里能看出这是内置常识 */
          source: `内置常识 · ${pack.title}`,
          kind: 'text',
          text,
          /*
           * 内置常识包一律是「世界观常识」（2026-11-09）。
           *
           * 用户原话：「基本世界观用黑色书本（比如现代常识、未来常识、
           * 西幻常识、仙侠常识这种），这种是不能更改（弃用）只能随着
           * 世界观更换而更换」。常识包正是这种东西 —— 由 `planPacks`
           * 按题材自动选，用户不该能逐本弃用。
           */
          tier: 'world' as const,
          addedBy: 'system' as const,
        },
        (chunkInput) => chunkDocument(chunkInput),
      )
      docs += 1
      chars += text.length
    }
    mounted.push(pack.id)
  }

  return { mounted, skipped, docs, chars }
}

/**
 * 算"这个包的内容指纹"。
 *
 * 面板上要显示「已挂载 / 内容有更新」—— 靠 id 比不出来（包改了内容 id 不变），
 * 所以要有个内容级指纹。用条目数与正文总长的组合够了：
 * 改一个字不会变，但加了条目或改了一段话就会变。
 */
export function packFingerprint(packId: string): string | undefined {
  const pack = lorePackOf(packId)
  if (pack === undefined) return undefined
  const total = pack.entries.reduce((sum, entry) => sum + entry.body.length, 0)
  return createHash('sha1').update(`${String(pack.entries.length)}:${String(total)}`).digest('hex').slice(0, 8)
}

/**
 * 该挂哪些包。
 *
 * ## 三道来源，任意一条命中就挂
 *
 * ```
 * ① 题材          worldbook.epoch.techLevel → genre → 该题材的包
 * ② 显式标签      character.loreTags → 精确匹配包的 domain
 * ③ 职业与爱好     occupation.title + interests[].name → 关键词匹配 domain
 * ```
 *
 * ③ 是**必须的**：真实数据里 `character.json` 没有 `loreTags` 字段，
 * 而她的职业写着「助理修复师」、爱好写着「古籍修补」—— 那两条比任何标签
 * 都更能说明她该懂古法造纸。只靠 ② 的话这个关键信息就白扔了。
 *
 * （第一版只靠 ①②，导致某些世界仅挂载了基础常识包，
 * 「明矾有什么用」直接 no-signal —— 她的专业厚度一点没进来。）
 */
export function planPacks(input: {
  readonly genre?: unknown
  /**
   * 当前世界 id（2026-11-09）。
   *
   * 有它才能判断「这个包是不是属于这个世界」—— 江南文化包只给
   * `example-world`，换到 `other-world` 就不该挂。
   */
  readonly worldId?: string
  readonly domainTags?: readonly string[]
  /** 职业与爱好的可读文本（`occupation.title` / `interests[].name` 等）。 */
  readonly personaTerms?: readonly string[]
}): readonly string[] {
  const base = lorePacksForGenre(normalizeGenre(input.genre), input.worldId).map((pack) => pack.id)
  const out = [...base]

  /* ② 显式标签：精确匹配 */
  const wanted = new Set(input.domainTags ?? [])

  /*
   * ③ 职业与爱好：把领域名切成词再匹配。
   *
   * 将复合领域名拆分为两字/四字片段后与职业、爱好文本匹配（例如拆词后命中关键词）。
   * 精确匹配整串通常不成立（职业栏很少直接写完整领域名），
   * 这和 `knowledge-trigger.ts` 里的分词匹配策略一致。
   */
  const haystack = (input.personaTerms ?? []).join(' ')
  const termsOf = (domain: string): readonly string[] =>
    domain
      .split(/[与和的／/\s]+/)
      .flatMap((part) => {
        /* 两字以上的中文片段才算词：「材料」太泛，「修复」够具体 */
        const chunks: string[] = []
        for (let size = 4; size >= 2; size -= 2) {
          for (let i = 0; i + size <= part.length; i += 1) chunks.push(part.slice(i, i + size))
        }
        return chunks
      })
      .filter((word) => word.length >= 2)

  if (wanted.size > 0 || haystack.length > 0) {
    for (const id of ['pack_ancient_allusions', 'pack_jiangnan_culture'] as const) {
      if (out.includes(id)) continue
      const pack = lorePackOf(id)
      if (pack === undefined) continue
      const hit = pack.entries.some((entry) => {
        if (entry.domain === undefined) return false
        if (wanted.has(entry.domain)) return true
        /* domain 的任一片段出现在她的职业/爱好里 */
        return termsOf(entry.domain).some((word) => haystack.includes(word))
      })
      if (hit) out.push(id)
    }
  }

  return out
}
