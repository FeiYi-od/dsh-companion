/**
 * 常识包的重挂协调（2026-11-09）。
 *
 * ## 解决什么问题
 *
 * 用户要求：「用不到的预设知识就隐藏起来，世界观或者人设需要再出现」。
 *
 * `planPacks` 早就做了匹配（题材 + 领域标签 + 职业爱好），但它**只在启动时跑一次**。
 * 于是：
 * ```
 * 世界观从「现代」改成「西幻」  → 西幻包不会出现，现代包还赖着
 * 职业从「古籍修复师」改成「程序员」→ 修复包不动，编程包不来
 * ```
 * 面板上改完世界观，书架纹丝不动 —— 那就不叫"跟着走"了。
 *
 * ## 怎么解决
 *
 * 每世界观 / 人设保存后调一次 `remount`：
 * ```
 * ① 重新 planPacks      算出"现在应该有哪些包"
 * ② 挂上缺的            上一轮没有、这次有了
 * ③ 卸掉多的            上一轮有、这次没了 —— 这就是"用不到的隐藏起来"
 * ```
 *
 * 第 ③ 步是关键。只挂不卸的话，用户换个世界观试试，书架上会越堆越多，
 * 最后十六个包全在里面 —— 那"隐藏"就没意义了。
 *
 * ## 为什么记住上一轮的 plan
 *
 * 因为"该卸哪些"只能靠比对得出。也可以按 `docId.startsWith('pack_')` 反查
 * 所有已挂的包再和 plan 求差，但那样会把「用户手动点开过但 plan 里没有」
 * 的包也卸掉。记住上一轮 plan 是最小惊讶的做法 —— 只撤自己挂的。
 */

import type { KnowledgeStore } from './knowledge-store.ts'

import { planPacks } from './lore-mount.ts'

/** 重挂需要的输入。 */
export interface RemountInput {
  /** 世界观对象（整份 worldbook）。 */
  readonly worldbook: unknown
  /** 领域标签（来自人设/世界观的兴趣领域）。 */
  readonly domainTags: readonly string[]
  /** 职业与爱好的可读文本。 */
  readonly personaTerms: readonly string[]
}

/** 一次重挂的结果。 */
export interface RemountResult {
  /** 这一轮规划出来的包。 */
  readonly planned: readonly string[]
  /** 新挂上的。 */
  readonly added: readonly string[]
  /** 卸掉的。 */
  readonly removed: readonly string[]
}

export interface LoreRemounter {
  /**
   * 重新规划并同步知识库。
   *
   * 返回"加了什么、减了什么" —— 面板上可以据此提示用户
   * 「换了世界观，她的常识书也换了三本」。
   */
  remount(input: RemountInput): Promise<RemountResult>
  /**
   * 播种「当前挂着的包」（2026-11-09）。
   *
   * 启动时调：从知识库里读出现有的 `pack_*` 文档 id。
   * 不调的话 `previous` 是空的，第一次 remount 只会"挂新的"，
   * **不会卸旧的** —— 换了世界之后旧世界的常识书会一直留在架上。
   */
  seed(packIds: readonly string[]): void
  /** 当前挂着的包（调试/展示用）。 */
  current(): readonly string[]
}

export interface LoreRemounterDeps {
  readonly store: KnowledgeStore
  /** 挂载函数（通常是 `mountDocument` 的包装）。 */
  readonly mount: (input: {
    readonly docId: string
    readonly title: string
    readonly source: string
    readonly kind: 'text'
    readonly text: string
    readonly tier?: 'world' | 'skill' | 'misc'
    readonly addedBy?: 'user' | 'system' | 'bot'
  }) => Promise<unknown>
  /** 刷新内存缓存（挂完必须调，否则检索读不到）。 */
  readonly refresh: () => Promise<void>
  readonly log?: (message: string) => void
  /** 规划函数（测试时可替换）。 */
  readonly plan?: (input: RemountInput) => readonly string[]
}

export function createLoreRemounter(deps: LoreRemounterDeps): LoreRemounter {
  /** 上一轮规划出来的包 id —— 只用来算"该卸哪些"。 */
  let previous: readonly string[] = []

  return {
    seed(packIds) {
      previous = [...packIds]
    },
    current: () => previous,
    async remount(input) {
      const plan = (deps.plan ?? ((value: RemountInput) => planPacks(value)))(input)
      const plannedSet = new Set(plan)
      const previousSet = new Set(previous)

      const added = plan.filter((id) => !previousSet.has(id))
      const removed = previous.filter((id) => !plannedSet.has(id))

      /* 先挂后卸：万一中途失败，宁可多留一本也不要少 */
      if (plan.length > 0) {
        const { mountLorePacks } = await import('./lore-mount.ts')
        await mountLorePacks({ packIds: plan }, deps.mount)
      }

      for (const docId of removed) {
        try {
          await deps.store.removeDoc(docId)
        } catch (error: unknown) {
          /*
           * 卸载失败不阻断 —— 最坏情况是书架上多一本用不上的，
           * 比"整个重挂流程崩掉、新的也挂不上"轻得多。
           */
          deps.log?.(`常识包卸载失败（${docId}）：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      if (added.length > 0 || removed.length > 0) {
        await deps.refresh()
        deps.log?.(
          `常识包已按当前设定重排：+${String(added.length)} / -${String(removed.length)}（现 ${String(plan.length)} 个）`,
        )
      }

      previous = plan
      return { planned: plan, added, removed }
    },
  }
}
