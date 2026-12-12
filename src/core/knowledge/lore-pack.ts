/**
 * 题材常识包（Lore Pack）。
 *
 * ## 为什么是「一条一条」而不是「一篇长文」
 *
 * 现有知识库管道吃的是**长文档**（切段 → 检索）。但常识包不一样：
 * 它每一条都是**独立的小知识**（"明矾防墨晕但让纸酸化"），
 * 前后没有叙事连续性 —— 按文档切段会切出半句话。
 *
 * 所以常识包用 `entries`：每条自带 `title` + `body` + `triggers`，
 * 挂载时**每条独立变成一个 doc**，检索就能精确命中。
 *
 * ## 每条内容的标准
 *
 * ```
 * ✗ 泛泛介绍    "古籍修复是一门古老的手艺，需要耐心和细心"
 * ✓ 具体细节    "糨糊里加明矾防墨迹晕染，但明矾会让纸酸化发脆，
 *                所以酸性纸不能用含明矾的糨糊"
 * ```
 * 判断标准很简单：**这句话能不能让角色显得真的干过这行**。
 * 「需要耐心」谁都会说；「酸性纸不能用明矾」只有内行知道。
 *
 * ## 为什么触发词要单独写
 *
 * 正文里可能用「补纸」这个词，但用户说的是「补洞」——
 * 靠正文匹配会漏。所以每条显式声明 `triggers`，
 * 覆盖同义词和口语说法。
 */

import type { Genre } from './genre.ts'

/** 常识包的一个条目。 */
export interface LoreEntry {
  /** 条目标题（会作为知识库文档的标题）。 */
  readonly title: string
  /** 正文。一段话讲清一件事。 */
  readonly body: string
  /**
   * 触发词。用户提到这些词时这条会被检索出来。
   *
   * 写全同义词：正文写「补纸」，触发词要包含「补洞」「补破」「配纸」。
   */
  readonly triggers: readonly string[]
  /**
   * 这条属于哪个细分领域（会拼进 `persona_domain_packs` 的标签）。
   *
   * 例如「古籍装帧」「宣纸品类」—— 面板上会显示成"她熟悉这些领域"。
   */
  readonly domain?: string
}

/** 一个常识包。 */
export interface LorePack {
  readonly id: string
  readonly title: string
  /**
   * 绑定的世界 id（2026-11-09）。
   *
   * 有这个字段的包**只给那个世界挂**。江南老城的水桥台门对
   * `other-world` 来说是错的常识 —— 换个世界就不该出现。
   *
   * **优先级高于 `genre`**：worldId 命中才挂，不看题材。
   */
  readonly worldId?: string
  /** 适用题材。`undefined` 表示跨题材（如江南文化在古风和现代都能用）。 */
  readonly genre?: Genre
  /** 一句话说明这个包给角色什么。 */
  readonly purpose: string
  readonly entries: readonly LoreEntry[]
}

/**
 * 把常识包换成**一份**知识库文档（2026-11-09 改）。
 *
 * ## 为什么从「一条一个 doc」改成「一包一个 doc」
 *
 * 原来的理由是把每条知识独立成 doc，检索能精确命中。但实测下来
 * 书架会变成这样：
 * ```
 * 示例操作手册 / 乌篷船 / 台门是绍兴的字 / 河里能洗东西的 / 屋檐接人挡雨 …
 * ```
 * 27 本一模一样的薄册子 —— 用户的原话是「同类内容放同一本书里啊，
 * 比如互联网梗百科、考古学知识这样」。
 *
 * 合并成一本之后：
 * ```
 * 古籍修复常识     12 条 / 3800 字
 * 江南水乡风物      8 条 / 2100 字
 * ```
 * 一本书 = 一个领域，这才是书架上该有的东西。
 *
 * ## 检索会变差吗
 *
 * 不会。`chunkDocument` 会按 markdown 标题 + 段落切段，
 * 每条知识仍然是一个独立段；`triggers` 合并到 doc 级别后
 * 仍然参与标题路由打分。区别只是**书少了，段没少**。
 */
export function packToDocument(pack: LorePack): {
  readonly docId: string
  readonly title: string
  readonly text: string
  readonly triggers: readonly string[]
  readonly domain?: string
} {
  /*
   * 正文用 markdown 二级标题分条 —— `chunkDocument` 认得 `## `，
   * 会把每条知识切成一个独立的段，而不是让两条知识粘在同一段里。
   */
  const text = pack.entries
    .map((entry) => `## ${entry.title}\n\n${entry.body}`)
    .join('\n\n')

  /* 触发词全包合并去重：一本书一个领域，检索时提到任何一条都能勾出这本书 */
  const triggers = [...new Set(pack.entries.flatMap((entry) => entry.triggers))]

  const domains = packDomains(pack)

  return {
    docId: pack.id,
    title: pack.title,
    text,
    triggers,
    ...(domains.length === 0 ? {} : { domain: domains.join('、') }),
  }
}

/**
 * 兼容旧调用点：返回单元素数组。
 *
 * 保留这个名字是因为 `mountLorePacks` 与几个测试都按数组消费；
 * 改成单个对象要连带改一圈调用点，收益为零。
 */
export function packToDocuments(pack: LorePack): readonly {
  readonly docId: string
  readonly title: string
  readonly text: string
  readonly triggers: readonly string[]
  readonly domain?: string
}[] {
  return [packToDocument(pack)]
}

/** 这个包覆盖的领域标签（去重、去空）。 */
export function packDomains(pack: LorePack): readonly string[] {
  return [...new Set(pack.entries.map((entry) => entry.domain).filter((d): d is string => d !== undefined && d.length > 0))]
}
