/**
 * 常识包注册表。
 *
 * `pack_modern_slang` **刻意不在这里** —— 流行梗按月过期，写死在代码里
 * 就等于让她断网。那一个包要等潮流抓取管道（每周抓 → 清洗成 SlangEntry）做完
 * 才有内容，届时从 `dynamic-state.json` 动态加载，不走这个静态表。
 */

import type { LorePack } from '../lore-pack.ts'
import { PACK_ANCIENT_ALLUSIONS } from './ancient-allusions.ts'
import { PACK_JIANGNAN_CULTURE } from './jiangnan-culture.ts'
import { PACK_MODERN_DAILY } from './modern-daily.ts'
import { PACK_SCIFI_TECH } from './scifi-tech.ts'
import { PACK_WESTERN_MAGIC } from './western-magic.ts'
import { PACK_XIANXIA_SYSTEM } from './xianxia-system.ts'

/** 静态常识包（内置、随代码发布）。 */
export const LORE_PACK_REGISTRY: Readonly<Record<string, LorePack>> = {
  pack_ancient_allusions: PACK_ANCIENT_ALLUSIONS,
  pack_jiangnan_culture: PACK_JIANGNAN_CULTURE,
  pack_xianxia_system: PACK_XIANXIA_SYSTEM,
  pack_western_magic: PACK_WESTERN_MAGIC,
  pack_scifi_tech: PACK_SCIFI_TECH,
  pack_modern_daily: PACK_MODERN_DAILY,
}

/** 拿一个包；没有就是 undefined（调用方决定要不要警告）。 */
export function lorePackOf(id: string): LorePack | undefined {
  return LORE_PACK_REGISTRY[id]
}

/**
 * 按题材能挂哪些包。
 *
 * ## worldId 优先（2026-11-09）
 *
 * 原来这里只按 `genre` 匹配，而 `genre: undefined` 被当成"对所有题材开放"。
 * 结果 `pack_jiangnan_culture`（水乡老城的水桥台门）会挂到任何世界 ——
 * 换成 `deepseek-harbor` 之后，她还在念"乌篷船是以舟为车"。
 *
 * 现在三档：
 * ```
 * 有 worldId  只给那个世界（江南文化 → sample-oldtown）
 * 有 genre    只给那个题材（古风 → ancient，赛博 → scifi）
 * 都没有      真·通用（目前没有这种包）
 * ```
 */
export function lorePacksForGenre(genre: string, worldId?: string): readonly LorePack[] {
  return Object.values(LORE_PACK_REGISTRY).filter((pack) => {
    if (pack.worldId !== undefined) return worldId !== undefined && pack.worldId === worldId
    if (pack.genre !== undefined) return pack.genre === genre
    return true
  })
}

/** 所有包里出现过的领域标签（给面板做"她熟悉这些领域"的下拉）。 */
export function allDomainTags(): readonly string[] {
  const tags = new Set<string>()
  for (const pack of Object.values(LORE_PACK_REGISTRY)) {
    for (const entry of pack.entries) {
      if (entry.domain !== undefined && entry.domain.length > 0) tags.add(entry.domain)
    }
  }
  return [...tags].sort()
}
