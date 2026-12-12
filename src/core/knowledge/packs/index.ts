/**
 * 常识包注册表。
 *
 * `pack_modern_slang` **刻意不在这里** —— 流行梗按月过期，写死在代码里
 * 就等于让她断网。那一个包要等潮流抓取管道（每周抓 → 清洗成 SlangEntry）做完
 * 才有内容，届时从 `dynamic-state.json` 动态加载，不走这个静态表。
 */

import type { LorePack } from '../lore-pack.ts'
import { PACK_ANCIENT_ALLUSIONS } from './ancient-allusions.ts'
import { PACK_MODERN_DAILY } from './modern-daily.ts'
import { PACK_SCIFI_TECH } from './scifi-tech.ts'
import { PACK_WESTERN_MAGIC } from './western-magic.ts'
import { PACK_XIANXIA_SYSTEM } from './xianxia-system.ts'

/** 静态常识包（内置、随代码发布）。 */
export const LORE_PACK_REGISTRY: Readonly<Record<string, LorePack>> = {
  pack_ancient_allusions: PACK_ANCIENT_ALLUSIONS,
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
 * 优先匹配世界 ID；其次匹配题材；未指定两者的包通用。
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
