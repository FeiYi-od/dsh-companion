/**
 * 分享候选（task-51 第三部分）
 *
 * 面板上"还没有分享记录"这句话是**不准确的**：它把两件完全不同的事混成了一句——
 *
 * 1. **真的没东西可说**（素材池空、全过期、全被隐私门拦掉）；
 * 2. **有货但没地方发**（没有通道、没有允许的受众、队列没跑）。
 *
 * 前者是"她过得太平淡"，后者是"接线没通"。面板显示第一种，用户就会以为生活引擎没在跑。
 * 所以这里只回答一个问题：**此刻她手上有几件事值得说**，以及**为什么没有**。
 *
 * 本模块只读：输入是账本事实 + 项目线 + 受众，输出候选列表；不发消息、不写队列。
 */
import type { LifeFact, ShareMaterial } from '../../../contracts/life-events.ts'
import type { AudienceRole } from '../../../contracts/identity.ts'
import { isStale, materialsFromFacts } from './materials.ts'

/** 一条可分享候选。 */
export interface ShareCandidateView {
  /** 素材背后的账本事实 ID（面板点开能回查）。 */
  readonly eventId: string
  readonly activityId?: string
  /** 素材种类：做完的事 / 卡住的事 / 环境变化 / 具体细节。 */
  readonly kind: ShareMaterial['kind']
  /** 一句话预览（≤60 字，直接给面板看）。 */
  readonly contentPreview: string
  /** 是不是"值得说"（重要度高、有细节、有后果）。 */
  readonly worthTelling: boolean
  /** 过期时刻（ISO）；过了就不该再说。 */
  readonly expiresAt: string
  /** 重要度/相关度（面板排序用）。 */
  readonly importance: number
  readonly relevance: number
}

/** 没有候选时的原因。 */
export type NoCandidateReason =
  /** 账本里没有任何可做素材的事实（生活还没跑起来）。 */
  | 'no-facts'
  /** 有事实，但都不适合当素材（例如只有身体状态）。 */
  | 'no-material'
  /** 素材全部过期（超过保鲜期）。 */
  | 'all-stale'
  /** 素材全被隐私门拦掉（当前受众不能听）。 */
  | 'blocked-by-privacy'

/** 候选结果。 */
export interface ShareCandidateResult {
  readonly candidates: readonly ShareCandidateView[]
  /** 候选为空时必有：说清是哪一种空。 */
  readonly reason?: NoCandidateReason
  /** 人话说明（面板直接显示这一句）。 */
  readonly detail: string
  /** 统计：便于判断"是素材少还是过滤狠"。 */
  readonly counts: {
    readonly facts: number
    readonly pool: number
    readonly fresh: number
    readonly visible: number
  }
}

/** 预览文本：只做截断，不改写内容。 */
function preview(text: string, limit = 60): string {
  const chars = [...text.trim()]
  if (chars.length <= limit) return chars.join('')
  return chars.slice(0, limit).join('') + '…'
}

/**
 * 列出此刻的分享候选。
 *
 * @param options.viewer 受众（决定隐私门）；缺省按 owner（自己）看全集
 * @param options.maxAgeHours 保鲜期，默认 36 小时（与 `materials.isStale` 同口径）
 */
export function shareCandidates(options: {
  readonly facts: readonly LifeFact[]
  /** 角色卡 `lifeMaterial`（开放线头也是素材来源；缺省只产事实素材）。 */
  readonly lifeMaterial?: unknown
  readonly nowMs: number
  readonly viewer?: { readonly role: AudienceRole; readonly openness?: number }
  readonly maxAgeHours?: number
  /** 每个候选最多给多少条（面板列表长度），默认 10。 */
  readonly limit?: number
}): ShareCandidateResult {
  const limit = options.limit ?? 10
  const pool = materialsFromFacts({
    facts: options.facts,
    nowMs: options.nowMs,
    ...(options.lifeMaterial === undefined ? {} : { lifeMaterial: options.lifeMaterial }),
  })

  const fresh = pool.filter((material) => !isStale(material, options.nowMs, options.maxAgeHours ?? 36))
  // 隐私门：受访客(opennes 低)剔掉失败与私密细节；`topicsOffLimits` 由 compose 负责，
  // 这里只做"能不能公开说"的最小判断，避免候选列表显示她不敢说的话。
  const openness = options.viewer?.openness ?? 5
  // imagined 永远不进候选（与 compose 同口径）；低披露受众再去掉"没做成"的视角
  const visible = fresh.filter(
    (material) => material.aspect !== 'imagined' && (openness >= 3 || material.aspect !== 'planned')
  )

  const candidates: ShareCandidateView[] = visible
    .slice()
    .sort((a, b) => b.importance + b.relevance - (a.importance + a.relevance))
    .slice(0, limit)
    .map((material) => ({
      eventId: String(material.factId ?? material.materialId),
      ...(material.activityId === undefined ? {} : { activityId: String(material.activityId) }),
      kind: material.kind,
      contentPreview: preview(material.content),
      worthTelling: material.importance >= 0.7 && material.relevance >= 0.6,
      expiresAt: new Date(options.nowMs + (options.maxAgeHours ?? 36) * 3_600_000).toISOString(),
      importance: material.importance,
      relevance: material.relevance,
    }))

  const counts = {
    facts: options.facts.length,
    pool: pool.length,
    fresh: fresh.length,
    visible: visible.length,
  }

  if (candidates.length > 0) {
    return {
      candidates,
      detail: `有 ${candidates.length} 件事可以说（其中 ${candidates.filter((entry) => entry.worthTelling).length} 件值得说）`,
      counts,
    }
  }

  const reason: NoCandidateReason =
    options.facts.length === 0
      ? 'no-facts'
      : pool.length === 0
        ? 'no-material'
        : fresh.length === 0
          ? 'all-stale'
          : 'blocked-by-privacy'
  const detail =
    reason === 'no-facts'
      ? '账本里还没有事实——生活引擎没跑起来，不是"没内容可说"'
      : reason === 'no-material'
        ? '有事实但都还不构成可分享的素材（只在推进身体状态）'
        : reason === 'all-stale'
          ? '素材都过期了（保鲜期内没有新的事）'
          : '素材被隐私门拦掉了（当前受众不能听这些）'
  return { candidates: [], reason, detail, counts }
}
