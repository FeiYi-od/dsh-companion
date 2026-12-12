/**
 * 分享层 · 追问链（§08.16 §08.17 §09.16）
 *
 * lead 点的关键要求：**每一条分享记录都必须能反查到完整链条**
 *
 *   分享记录 → 素材 → 账本事实 → 活动 → 日程块 → 未闭合线头 → 当前卡点
 *
 * 缺了这一条链，"同一天各平台叙述不矛盾"就只能靠模型自觉。所以这里把它做成**机械可查**的：
 * 给定 shareId，返回链上每一环的实际对象；任一环断掉都如实报告（`broken`），不猜、不补。
 *
 * 失败语义：链断点进 `broken` 数组，`ok` 为 `false` 但**仍然返回已解析到的部分**——
 * 面板要能展示"断在哪一环"，而不是只弹一个错误。
 * 超时行为：纯计算。
 */
import type { LifeFact, ShareMaterial, ShareRecord } from '../../../contracts/life-events.ts'
import type { ProjectState } from '../projects.ts'
import type { ScheduleBlock } from '../schedule.ts'

/** 追问链的一次解析结果。 */
export interface ShareChain {
  readonly shareId: string
  readonly materialIds: readonly string[]
  /** 素材（可能是空：素材池重建过）。 */
  readonly materials: readonly ShareMaterial[]
  /** 素材指向的账本事实。 */
  readonly facts: readonly LifeFact[]
  /** 活动 ID（引擎里活动 ID 与日程块 ID 同源）。 */
  readonly activityIds: readonly string[]
  /** 日程块。 */
  readonly blocks: readonly ScheduleBlock[]
  /** 关联的未闭合线头项目。 */
  readonly loops: readonly ProjectState[]
  /** 断掉的环节（人类可读）。 */
  readonly broken: readonly string[]
  /** 链是否完整。 */
  readonly ok: boolean
}

/** 链条解析输入。 */
export interface TraceInput {
  readonly share: ShareRecord
  /** 全部素材（分享时用过的那一版，或重建的素材池）。 */
  readonly materials: readonly ShareMaterial[]
  readonly facts: readonly LifeFact[]
  readonly projects: readonly ProjectState[]
  readonly scheduleBlocks: readonly ScheduleBlock[]
}

/**
 * 解析一条分享记录的完整链条。
 *
 * 解析顺序：素材 → 事实 → 活动 → 日程块 → 线头。每一环找不到就记进 `broken` 并继续往下，
 * 这样面板能一次看全"断了几处"。
 */
export function traceShareChain(input: TraceInput): ShareChain {
  const broken: string[] = []

  const materials = input.share.materialIds
    .map((materialId) => input.materials.find((m) => m.materialId === materialId))
    .filter((m): m is ShareMaterial => m !== undefined)
  if (materials.length !== input.share.materialIds.length) {
    broken.push(`分享引用了 ${input.share.materialIds.length - materials.length} 条已不存在的素材`)
  }
  if (materials.length === 0) broken.push('没有任何素材可解析：分享成了无源之水')

  const factIds = new Set<string>()
  for (const material of materials) {
    if (material.factId !== undefined) factIds.add(material.factId)
    for (const ref of material.evidence) {
      if (ref.kind === 'life-event') factIds.add(ref.refId)
    }
  }
  const facts = input.facts.filter((f) => factIds.has(f.factId))
  if (facts.length === 0 && materials.length > 0) {
    broken.push('素材没有任何账本事实支撑（§08.19 违规：不能凭空声称做过）')
  }

  const activityIds = new Set<string>()
  for (const material of materials) {
    if (material.activityId !== undefined) activityIds.add(material.activityId)
  }
  for (const fact of facts) {
    if (fact.key.startsWith('activity.') && fact.key.endsWith('.state')) {
      activityIds.add(fact.key.slice('activity.'.length, -'.state'.length))
    }
  }
  if (activityIds.size === 0 && materials.some((m) => m.aspect === 'done')) {
    broken.push('"已完成"的素材没有对应的活动记录')
  }

  const blocks = input.scheduleBlocks.filter((block) => activityIds.has(block.blockId))
  if (blocks.length === 0 && activityIds.size > 0) {
    // 计划外的活动本来就允许不挂日程块，记成提示而不是断裂
    broken.push(`活动 ${[...activityIds].join('、')} 没有挂到日程块（计划外活动）`)
  }

  const loops = input.projects.filter(
    (project) =>
      project.projectId.startsWith('loop-') &&
      (project.milestones.some((milestone) => blocks.some((b) => b.blockId.includes(milestone.id.replace(/^ms-/, '')))) ||
        project.blockers.some((blocker) => materials.some((m) => m.content.includes(blocker.slice(0, 6)))))
  )

  const resolvedOk =
    materials.length > 0 &&
    (facts.length > 0 || materials.every((m) => m.aspect !== 'done')) &&
    (activityIds.size > 0 || materials.every((m) => m.aspect !== 'done'))

  return {
    shareId: input.share.shareId,
    materialIds: input.share.materialIds,
    materials,
    facts,
    activityIds: [...activityIds],
    blocks,
    loops,
    broken,
    ok: resolvedOk,
  }
}

/**
 * 同一天跨平台叙述一致性（§08.17）。
 *
 * 判定方式不看文字，看**每条分享背后的账本事实**：
 * 同一天、同一联系人的两条分享，如果它们引用的事实在同一时刻给出不同的地点/成果值，就判矛盾。
 * 这样即使表达被 agent 改写得完全不同，事实层面仍能被机械校验。
 */
export interface ConsistencyConflict {
  readonly dateIso: string
  readonly contactKey: string
  readonly shareIds: readonly [string, string]
  readonly factKey: string
  readonly values: readonly [string, string]
}

/** 一致性检查输入。 */
export interface ConsistencyInput {
  readonly shares: readonly ShareRecord[]
  readonly materials: readonly ShareMaterial[]
  readonly facts: readonly LifeFact[]
}

/** 找出同一天跨平台叙述的事实级矛盾。 */
export function checkNarrativeConsistency(input: ConsistencyInput): readonly ConsistencyConflict[] {
  const conflicts: ConsistencyConflict[] = []
  const byDay = new Map<string, { share: ShareRecord; facts: readonly LifeFact[] }[]>()

  for (const share of input.shares) {
    const date = share.sharedAt.slice(0, 10)
    const key = `${date}|${share.audience.contactId ?? share.audience.conversationId}`
    const chain = traceShareChain({
      share,
      materials: input.materials,
      facts: input.facts,
      projects: [],
      scheduleBlocks: [],
    })
    const current = byDay.get(key) ?? []
    current.push({ share, facts: chain.facts })
    byDay.set(key, current)
  }

  for (const [key, entries] of byDay) {
    const [dateIso, contactKey] = key.split('|') as [string, string]
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i]
        const b = entries[j]
        if (!a || !b) continue
        const keys = new Set([...a.facts.map((f) => f.key), ...b.facts.map((f) => f.key)])
        for (const factKey of keys) {
          if (factKey.startsWith('activity.')) continue // 活动状态不同步是正常的（不同活动的不同阶段）
          const valueA = a.facts.filter((f) => f.key === factKey).at(-1)?.value
          const valueB = b.facts.filter((f) => f.key === factKey).at(-1)?.value
          if (valueA === undefined || valueB === undefined) continue
          if (String(valueA) !== String(valueB)) {
            conflicts.push({
              dateIso,
              contactKey,
              shareIds: [a.share.shareId, b.share.shareId],
              factKey,
              values: [String(valueA), String(valueB)],
            })
          }
        }
      }
    }
  }
  return conflicts
}

/** 追问时的三段回答：前因、当前进度、后来结果（§08.17）。 */
export interface ContinuityAnswer {
  readonly shareId: string
  readonly antecedent: string
  readonly currentProgress: string
  readonly afterwards: string
  readonly chainOk: boolean
  readonly brokenReasons: readonly string[]
}

/**
 * 用链条生成"能追问"的三段回答。
 *
 * 三段都只引用链上真实存在的东西；缺失的段落写"账本里没有记录"，**不编**。
 */
export function buildContinuityAnswer(chain: ShareChain): ContinuityAnswer {
  const firstBlock = chain.blocks[0]
  const firstActivityFact = chain.facts.find((f) => f.key.endsWith('.state'))
  const failedFact = chain.facts.find(
    (f) => f.key.startsWith('activity.') && (f.value === 'failed' || f.value === 'cancelled')
  )
  const doneFact = chain.facts.find((f) => f.key.startsWith('activity.') && f.value === 'completed')
  const loop = chain.loops[0]

  const antecedent = firstBlock
    ? `起因：${firstBlock.dateIso} 那一块安排的是「${firstBlock.expectedOutput}」（${firstBlock.startIso} 起）`
    : '起因：这一条没有挂到日程块（计划外的活动），账本里只有活动记录'

  const currentProgress = failedFact
    ? `当前进度：这次没做成，账本记的是 ${String(failedFact.value)}`
    : doneFact
      ? '当前进度：这次完成了（完成不等于完全做完，进度比例记在活动中）'
      : firstActivityFact
        ? `当前进度：${String(firstActivityFact.value)}`
        : '当前进度：账本里没有这条活动的状态记录'

  const afterwards = loop
    ? `后来：还挂在「${loop.title.slice(0, 40)}」这条线上，卡点是「${loop.blockers[0] ?? '未记录'}」`
    : '后来：没有关联到未闭合的线头，这件事就此结束'

  return {
    shareId: chain.shareId,
    antecedent,
    currentProgress,
    afterwards,
    chainOk: chain.ok,
    brokenReasons: chain.broken,
  }
}
