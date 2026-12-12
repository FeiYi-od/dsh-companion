/**
 * 宿主适配 · Prompt 段注册（M1-I / task-26，§02.8）
 *
 * 作用域：把领域层（dev-life 的五槽位、dev-memory 的召回片段）产出的内容**注册**进宿主 system
 * prompt，并维持 `cache-first` 的 KV 前缀稳定。
 *
 * 四条边界（冻结，写错会伤到别人）：
 * 1. **只做注册与顺序，不重排、不改写、不裁剪**：每个槽位的正文原样交给宿主；正文由领域层决定，
 *    本层只回答"这段叫什么、排第几、内容是什么"。裁剪/舍位规则属于领域层（`src/core/life/prompt`）。
 * 2. **无内容用占位，不跳过**：五个槽位恒定注册。少一个 section 会让整段前移、KV 前缀全废——
 *    这也是 `stablePrefixChars` 存在的理由（把代价变成可观测量）。
 * 3. **协作式装配**：`system-prompt/assemble` 是 **waterfall**，正确做法是**先 `next()` 再包裹**
 *    （只做只读观测），**绝不能**返回自己拼的 assembly——那会把别家插件的 section、
 *    PTC 模式与结构化输出协议一起抹掉。
 * 4. **作用域化**：正文通过 `text: (AssembleContext) => string` 求值，因此不同 session 可以拿到
 *    不同内容（例如各联系人的 `memoryRecall` 段不同），而人格与生活段共享同一份注册。
 *
 * 失败语义：注册重复 `sectionId` 由宿主抛错（编程错误，不吞）；`resolve()` 抛错时该槽位回落到
 * 占位正文并记 `faults`，**不影响其它槽位**，也不抛给宿主装配流程。
 *
 * 超时行为：`resolve()` 必须是**同步**的（宿主 section provider 签名就是同步）。
 * 需要异步召回的场景应在回合 pre-step 阶段把结果算好、放进快照，再由本层读取；本层不做异步等待。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'

import { PROMPT_SECTION_IDS, assemblePromptSections, placeholderSection } from '../../core/life/prompt/assemble.ts'
import type { AssemblyStrategy, AssembleInput } from '../../core/life/prompt/assemble.ts'
import { SECTION_SLOTS } from '../../core/life/prompt/types.ts'
import type { PromptSectionDraft, SectionSlot } from '../../core/life/prompt/types.ts'

/**
 * 槽位的**声明顺序**（与 dev-life 的 `SECTION_SLOTS` 一一对应）。
 *
 * 顺序冻结：`persona(10) → toolProtocol(20) → lifeState(30) → recentExperience(40) → memoryRecall(50)`。
 * `cache-first` 策略下稳定段（persona、toolProtocol）整体前置，volatile 段全部压尾。
 */
export const COMPANION_SLOT_ORDER: readonly SectionSlot[] = [
  'persona',
  'toolProtocol',
  'lifeState',
  'recentExperience',
  'memoryRecall',
] as const

/** 槽位 → 宿主 section 名（`sectionId`）。用 dev-life 的清单按位对应，避免两边各写一份。 */
const SLOT_TO_SECTION_ID: Readonly<Record<SectionSlot, string>> = (() => {
  if (PROMPT_SECTION_IDS.length !== COMPANION_SLOT_ORDER.length) {
    throw new Error(
      `槽位数量与 section id 清单不一致：${COMPANION_SLOT_ORDER.length} vs ${PROMPT_SECTION_IDS.length}（dev-life 改了清单需同步）`,
    )
  }
  const map = {} as Record<SectionSlot, string>
  COMPANION_SLOT_ORDER.forEach((slot, index) => {
    map[slot] = PROMPT_SECTION_IDS[index] as string
  })
  return map
})()

/**
 * 领域层给的内容（可只给一部分）。
 *
 * 语义：`persona` / `toolProtocol` / `memoryRecall` 缺失时由占位块补齐；`lifeState` /
 * `recentExperience` 虽然必填，本层也允许缺省并补占位——**宁可显式占位，也不让槽位消失**。
 */
export interface CompanionPromptContent {
  readonly persona?: PromptSectionDraft
  readonly toolProtocol?: PromptSectionDraft
  readonly lifeState?: PromptSectionDraft
  readonly recentExperience?: PromptSectionDraft
  readonly memoryRecall?: PromptSectionDraft
}

/** 注册选项。 */
export interface CompanionPromptSectionsOptions {
  /**
   * 按装配上下文取内容（**同步**）。
   *
   * 失败语义：抛错 → 该槽位回落到占位并记 `faults`；不抛给宿主。
   */
  readonly resolve: (context: AssembleContext) => CompanionPromptContent | undefined
  /** 仅向可信会话贡献内容；其他会话不注入占位或角色提示。 */
  readonly isApplicable?: (context: AssembleContext) => boolean
  /** 顺序策略，默认 `cache-first`（稳定段前置，KV 前缀最长）。 */
  readonly strategy?: AssemblyStrategy
  /**
   * 表达段正文（口癖抑制指南）。给出则注册一个额外的稳定 section `expression-guide`，
   * order 取 `persona` 槽位值——**必须放稳定段**，否则会打碎 cache-first 前缀。
   *
   * 失败语义：抛错 → 该段回空串并记 `faults`，不影响其它槽位。
   */
  readonly expressionGuide?: () => string
}

/** 最近一次装配的观测结果（只读，供面板与测试）。 */
export interface PromptAssemblyObservation {
  /** 本层注册的 section 名（按装配顺序）。 */
  readonly names: readonly string[]
  /** 本层注册的 section 在装配结果里缺失的名字（正常情况下为空）。 */
  readonly missing: readonly string[]
  /** 稳定前缀字符数（只由稳定段决定）。 */
  readonly stablePrefixChars: number
  /** volatile 段字符数。 */
  readonly volatileChars: number
  /** 装配时的策略。 */
  readonly strategy: AssemblyStrategy
}

/** 注册句柄。 */
export interface CompanionPromptSections {
  /** 注册的 section 名（顺序与 `COMPANION_SLOT_ORDER` 一致）。 */
  readonly names: readonly string[]
  /** 注册的 order 值（顺序与 `COMPANION_SLOT_ORDER` 一致）。 */
  readonly orders: readonly number[]
  /** 最近一次装配观测到的稳定前缀字符数。 */
  stablePrefixChars(): number
  /** 最近一次装配观测（未装配过时为 `undefined`）。 */
  lastAssembly(): PromptAssemblyObservation | undefined
  /** 取值故障（resolve 抛错的槽位）。 */
  faults(): readonly { readonly sectionId: string; readonly message: string }[]
  /** 摘除五个 section 与 assemble 监听器（幂等）。 */
  dispose(): void
}

/** 占位正文统一用词：非空，保证 section 永远有内容可渲染。 */
const PLACEHOLDER_TITLE: Readonly<Record<SectionSlot, string>> = {
  persona: '人设',
  toolProtocol: '工具协议',
  lifeState: '生活状态',
  recentExperience: '近期经历',
  memoryRecall: '记忆召回',
}

/**
 * 注册五个槽位。
 *
 * @param ctx 宿主上下文（需 `systemPrompt` 服务）
 * @param options 内容解析器与策略
 *
 * 失败语义：`resolve` 抛错被隔离到该槽位（记 fault + 用占位）；section 重复注册由宿主抛错。
 * 超时行为：全部同步，不引入定时器。
 */
export function registerCompanionPromptSections(
  ctx: Context,
  options: CompanionPromptSectionsOptions,
): CompanionPromptSections {
  const strategy: AssemblyStrategy = options.strategy ?? 'cache-first'
  const faults: { sectionId: string; message: string }[] = []
  const names = COMPANION_SLOT_ORDER.map((slot) => SLOT_TO_SECTION_ID[slot])
  const orders = COMPANION_SLOT_ORDER.map((slot) => SECTION_SLOTS[slot])
  const disposers: (() => void)[] = []
  let observation: PromptAssemblyObservation | undefined
  let disposed = false

  /** 把内容补齐成 dev-life 的 `AssembleInput`（缺的用占位，绝不减少槽位）。 */
  const toInput = (content: CompanionPromptContent | undefined): AssembleInput => ({
    ...(content?.persona === undefined ? {} : { persona: content.persona }),
    ...(content?.toolProtocol === undefined ? {} : { toolProtocol: content.toolProtocol }),
    lifeState:
      content?.lifeState ?? placeholderSection('lifeState', SLOT_TO_SECTION_ID.lifeState, PLACEHOLDER_TITLE.lifeState),
    recentExperience:
      content?.recentExperience ??
      placeholderSection('recentExperience', SLOT_TO_SECTION_ID.recentExperience, PLACEHOLDER_TITLE.recentExperience),
    ...(content?.memoryRecall === undefined ? {} : { memoryRecall: content.memoryRecall }),
  })

  /** 取该上下文下五个槽位的最终正文（原样，不改写）。 */
  const draftsFor = (context: AssembleContext): Map<string, PromptSectionDraft> => {
    let content: CompanionPromptContent | undefined
    try {
      content = options.resolve(context)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (faults.length === 0 || faults[faults.length - 1]?.message !== message) {
        faults.push({ sectionId: '*', message })
      }
      content = undefined
    }
    const assembled = assemblePromptSections(toInput(content), strategy)
    const byId = new Map<string, PromptSectionDraft>()
    for (const draft of assembled.sections) byId.set(draft.sectionId, draft)
    return byId
  }

  const placeholderFor = (slot: SectionSlot): PromptSectionDraft =>
    placeholderSection(slot, SLOT_TO_SECTION_ID[slot], PLACEHOLDER_TITLE[slot])

  for (const slot of COMPANION_SLOT_ORDER) {
    const sectionId = SLOT_TO_SECTION_ID[slot]
    disposers.push(
      ctx.systemPrompt.section({
        name: sectionId,
        order: SECTION_SLOTS[slot],
        // 只回正文：排序与拼接由宿主负责，本层不重排、不改写。
        text: (context: AssembleContext) => {
          if (options.isApplicable !== undefined && !options.isApplicable(context)) return ''
          if (disposed) return placeholderFor(slot).body
          const draft = draftsFor(context).get(sectionId)
          return (draft ?? placeholderFor(slot)).body
        },
        // 内容里的 `{{…}}` 属于领域层正文，不要被变量插值二次解释。
        interpolate: false,
      }),
    )
  }

  // 表达段（口癖抑制指南）：`dev-life` 给的槽位常量是 `persona`、section id 是 `expression-guide`。
  // **必须挂在 persona 的 order 上**：放进生活段会把 volatile 内容插进稳定前缀中间，
  // cache-first 的 `stablePrefixChars` 立刻失效（dev-life 特意强调过）。
  if (options.expressionGuide !== undefined) {
    disposers.push(
      ctx.systemPrompt.section({
        name: 'expression-guide',
        order: SECTION_SLOTS.persona,
        text: (context: AssembleContext) => {
          if (options.isApplicable !== undefined && !options.isApplicable(context)) return ''
          if (disposed) return ''
          try {
            return options.expressionGuide?.() ?? ''
          } catch (error) {
            faults.push({ sectionId: 'expression-guide', message: error instanceof Error ? error.message : String(error) })
            return ''
          }
        },
        interpolate: false,
      }),
    )
  }

  // 协作式装配：waterfall 必须**先 next() 再包裹**，只做只读观测，原样返回别人的结果。
  disposers.push(
    ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const result = await next()
      if (disposed) return result
      try {
        const present = new Set(result.sections.map((section) => section.name))
        const missing = names.filter((name) => !present.has(name))
        const byId = draftsFor(context)
        const stablePrefixChars = [...byId.values()]
          .filter((draft) => !draft.volatile)
          .reduce((sum, draft) => sum + draft.body.length, 0)
        const volatileChars = [...byId.values()]
          .filter((draft) => draft.volatile)
          .reduce((sum, draft) => sum + draft.body.length, 0)
        observation = {
          names: result.sections
            .map((section) => section.name)
            .filter((name) => names.includes(name)),
          missing,
          stablePrefixChars,
          volatileChars,
          strategy,
        }
      } catch {
        // 观测失败不影响装配结果：绝不因为"看不了"而改变别人的 prompt。
      }
      return result
    }),
  )

  return {
    names,
    orders,
    stablePrefixChars: () => observation?.stablePrefixChars ?? 0,
    lastAssembly: () => observation,
    faults: () => faults,
    dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of [...disposers].reverse()) dispose()
    },
  }
}

/**
 * 内容源注册点（M2 装配时由一个调用填一次）。
 *
 * 为什么要有它：本层的五个 section 是**全局注册**的（宿主 `PromptSection` 没有 scope 参数），
 * 一旦注册，该 profile 里**每个** agent 的 prompt 都会带上它们。所以在领域层真正产出内容之前
 * **不注册**——避免给所有人塞五个"（暂无）"占位块；有内容源时才装。
 */
let contentSource: ((context: AssembleContext) => CompanionPromptContent | undefined) | undefined

/** 设置内容源（覆盖式；传 `undefined` 清空）。 */
export function setCompanionPromptContentSource(
  source: ((context: AssembleContext) => CompanionPromptContent | undefined) | undefined,
): void {
  contentSource = source
}

/**
 * 条件安装：只有**已配置内容源**时才把五个槽位注册进宿主。
 *
 * 返回 `registered: false` 是正常状态（M2 装配前），不是错误；`reason` 说明缺什么。
 * 失败语义：注册重复 section 名由宿主抛错；内容解析异常按槽位隔离（见 `registerCompanionPromptSections`）。
 */
export function installCompanionPromptSections(
  ctx: Context,
  options: Omit<CompanionPromptSectionsOptions, 'resolve'> = {},
): { readonly registered: boolean; readonly reason?: string; readonly handle?: CompanionPromptSections } {
  if (contentSource === undefined) {
    return { registered: false, reason: 'no-content-source（M2 装配时先调 setCompanionPromptContentSource）' }
  }
  return { registered: true, handle: registerCompanionPromptSections(ctx, { ...options, resolve: contentSource }) }
}

/** 供测试与面板使用的槽位快照（不注册，只计算）。 */
export function previewCompanionSlots(
  content: CompanionPromptContent | undefined,
  strategy: AssemblyStrategy = 'cache-first',
): { readonly names: readonly string[]; readonly orders: readonly number[]; readonly stablePrefixChars: number } {
  const input: AssembleInput = {
    ...(content?.persona === undefined ? {} : { persona: content.persona }),
    ...(content?.toolProtocol === undefined ? {} : { toolProtocol: content.toolProtocol }),
    lifeState:
      content?.lifeState ?? placeholderSection('lifeState', SLOT_TO_SECTION_ID.lifeState, PLACEHOLDER_TITLE.lifeState),
    recentExperience:
      content?.recentExperience ??
      placeholderSection('recentExperience', SLOT_TO_SECTION_ID.recentExperience, PLACEHOLDER_TITLE.recentExperience),
    ...(content?.memoryRecall === undefined ? {} : { memoryRecall: content.memoryRecall }),
  }
  const assembled = assemblePromptSections(input, strategy)
  return {
    names: assembled.sections.map((draft) => draft.sectionId),
    orders: assembled.sections.map((draft) => draft.order),
    stablePrefixChars: assembled.stablePrefixChars,
  }
}
