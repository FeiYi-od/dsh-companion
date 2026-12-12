/**
 * 生活层 · Prompt 贡献 · 装配（顺序 + KV cache 前缀稳定）
 *
 * 两件事：
 * 1. **固定槽位与顺序**：五个槽位（人格 / 工具协议 / 生活状态 / 近期经历 / 记忆召回）永远都在，
 *    缺内容时用占位块补齐——**绝不因为"这一轮没有内容"就少一个 section**。
 * 少一个 section，拼出来的 prompt 会整体前移，KV cache 前缀全废，长对话成本立刻翻倍。
 * 2. **给出两种顺序**，把取舍摆明：
 *    - `spec`：人格 → 生活状态 → 近期经历 → 记忆召回 → 工具协议（按设计文档的推荐顺序）；
 *    - `cache-first`：人格 → 工具协议 → 生活状态 → 近期经历 → 记忆召回（稳定内容在前，
 *      volatile 内容全部落在尾部，可复用的前缀最长）。
 *    两种都是"固定顺序"，区别只在稳定段有多长；切换必须整体切，不能按轮次挑。
 *
 * 本层只算顺序与稳定性，不拼接、不注册：真正注入由宿主侧按 `sectionId` 注册（§02.8）。
 *
 * 失败语义：不失败；重复 `sectionId` 会被拒绝并抛错（这是编程错误，不是运行时失败）。
 * 超时行为：纯计算。
 */
import type { PromptSectionDraft, SectionSlot } from './types.ts'
import { SECTION_SLOTS, charCount } from './types.ts'

/** 装配策略。 */
export type AssemblyStrategy = 'spec' | 'cache-first'

/** 装配输入：除人格与工具协议外，其余由本层生成。 */
export interface AssembleInput {
  readonly persona?: PromptSectionDraft
  readonly toolProtocol?: PromptSectionDraft
  readonly lifeState: PromptSectionDraft
  readonly recentExperience: PromptSectionDraft
  readonly memoryRecall?: PromptSectionDraft
}

/** 装配结果。 */
export interface AssembledSections {
  readonly sections: readonly PromptSectionDraft[]
  /** 从头开始可以复用的稳定前缀字符数（不含 volatile 段）。 */
  readonly stablePrefixChars: number
  /** 尾部 volatile 段字符数。 */
  readonly volatileChars: number
  readonly strategy: AssemblyStrategy
  /** 给宿主与面板看的说明（为什么这样排）。 */
  readonly note: string
}

/** 占位块：保证槽位永远存在。 */
export function placeholderSection(slot: SectionSlot, sectionId: string, title: string): PromptSectionDraft {
  const body = '（暂无）'
  return {
    sectionId,
    slot,
    order: SECTION_SLOTS[slot],
    title,
    body,
    usedChars: charCount(body),
    budgetChars: 0,
    truncated: false,
    omittedCount: 0,
    volatile: slot === 'lifeState' || slot === 'recentExperience' || slot === 'memoryRecall',
    refs: [],
    sources: [],
    redactions: [],
  }
}

/**
 * 装配并排序。
 *
 * @param input 五块内容（可缺人格/工具协议/记忆召回，缺则占位）
 * @param strategy 顺序策略，默认 `cache-first`（成本优先）
 */
export function assemblePromptSections(
  input: AssembleInput,
  strategy: AssemblyStrategy = 'cache-first'
): AssembledSections {
  const all: PromptSectionDraft[] = [
    input.persona ?? placeholderSection('persona', 'dsh-companion.persona', '人设'),
    input.toolProtocol ?? placeholderSection('toolProtocol', 'dsh-companion.tool-protocol', '工具协议'),
    input.lifeState,
    input.recentExperience,
    input.memoryRecall ?? placeholderSection('memoryRecall', 'dsh-companion.memory-recall', '记忆召回'),
  ]

  // 防呆：同 id 重复注册会让宿主覆盖或报错，这里先拦住
  const ids = new Set<string>()
  for (const section of all) {
    if (ids.has(section.sectionId)) throw new Error(`重复的 sectionId：${section.sectionId}`)
    ids.add(section.sectionId)
  }

  const ordered =
    strategy === 'spec'
      ? [...all].sort((a, b) => a.order - b.order)
      : // cache-first：稳定段（persona, toolProtocol）整体前置，volatile 全部压尾
        [...all].sort((a, b) => {
          const stableA = a.volatile ? 1 : 0
          const stableB = b.volatile ? 1 : 0
          if (stableA !== stableB) return stableA - stableB
          return a.order - b.order
        })

  let stablePrefixChars = 0
  let volatileChars = 0
  let reachedVolatile = false
  for (const section of ordered) {
    if (!section.volatile && !reachedVolatile) stablePrefixChars += charCount(section.body)
    else {
      reachedVolatile = true
      volatileChars += charCount(section.body)
    }
  }

  const note =
    strategy === 'spec'
      ? `按文档推荐顺序放置；稳定前缀仅 ${stablePrefixChars} 字（工具协议在尾部，改了工具集就会击穿前缀）`
      : `稳定内容前置，${stablePrefixChars} 字前缀可跨轮复用；volatile ${volatileChars} 字全部在尾部`

  return { sections: ordered, stablePrefixChars, volatileChars, strategy, note }
}

/**
 * 本层产出的 section id 清单（宿主注册时按这个顺序注册；改动需同步 `SECTION_SLOTS`）。
 */
export const PROMPT_SECTION_IDS = [
  'dsh-companion.persona',
  'dsh-companion.tool-protocol',
  'dsh-companion.life-state',
  'dsh-companion.recent-experience',
  'dsh-companion.memory-recall',
] as const
