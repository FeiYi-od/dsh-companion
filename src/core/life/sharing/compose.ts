/**
 * 分享层 · 生成流程（§08.16 §08.18 §08.19 §08.20）
 *
 * 五步流水线，每步都可能**拦住**这次分享（宁可不说，也不说错）：
 *   选事件 → 核对时间/状态/来源 → 按关系与平台调表达 → 受众与隐私检查 → 产出投递意图
 *
 * 本层**不调用模型、不发送消息**：
 * - 表达是"由事实拼出来的草稿"，agent 层可以改写语气，但**事实内核不可变**；
 * - 投递由通道层执行，这里只产出 `ShareRecord.delivery.intentKey`（§08.16 第 5 步）。
 *
 * 失败语义：返回 `Result`，有明确错误码（`STALE_MATERIAL` / `UNVERIFIED_MATERIAL` /
 * `PRIVACY_BLOCKED` / `NO_MATERIAL` / `UNKNOWN_AUDIENCE`）。
 * 超时行为：纯计算。
 */
import type { Result } from '../../../contracts/common.ts'
import type { LifeFact, ShareMaterial, ShareRecord } from '../../../contracts/life-events.ts'
import { isStale, isVerified, pickMaterials } from './materials.ts'

/** 分享草稿（投递前）。 */
export interface ShareDraft {
  readonly draftId: string
  readonly intentKey: string
  /** 受众。 */
  readonly audience: {
    readonly contactId?: string
    readonly conversationId: string
    readonly scope: string
    readonly role: string
    readonly platform: string
  }
  readonly materialIds: readonly string[]
  /** 实际要发出去的文字（按平台与关系裁剪过）。 */
  readonly expression: string
  /** 每条素材的视角，必须一致地区分 planned / done / imagined。 */
  readonly aspects: readonly ShareMaterial['aspect'][]
  readonly createdAt: string
}

/** 角色卡里分享需要的那部分（避免整个 character 传进来）。 */
export interface SharePersonaSlice {
  readonly tiers: ReadonlyMap<
    string,
    {
      readonly openness: number
      readonly lifeDisclosure: string
      readonly topicsOffLimits: readonly string[]
      readonly visibleScopes: readonly string[]
    }
  >
  /** `expression.messageShape.chunksPerTurn` 等，用于按平台切分。 */
  readonly expression: unknown
}

/** 流水线输入。 */
export interface ComposeInput {
  readonly materials: readonly ShareMaterial[]
  readonly facts: readonly LifeFact[]
  readonly persona: SharePersonaSlice
  readonly viewer: {
    readonly role: string
    readonly contactId?: string
    readonly conversationId: string
    readonly platform: string
  }
  readonly nowMs: number
  /** 一次分享最多带几条素材。 */
  readonly maxMaterials?: number
  /** 单条消息字数上限（按平台给）。 */
  readonly maxChars?: number
}

/** 各平台的字数上限（保守值，通道层可以再收紧）。 */
const PLATFORM_MAX_CHARS: Readonly<Record<string, number>> = {
  'qq-napcat': 220,
  'qq-snowluma': 220,
  wechat: 180,
  bilibili: 120,
}

function fail(code: string, message: string): Result<never> {
  return { ok: false, error: { code: code as never, message, retryable: false } }
}

/**
 * 生成一条分享草稿。
 *
 * 隐私检查是**硬门**：命中所属受众的 `topicsOffLimits` 就整条拦下，不"模糊化后照发"。
 */
export function composeShare(input: ComposeInput): Result<ShareDraft> {
  const tier = input.persona.tiers.get(input.viewer.role)
  if (!tier) return fail('UNAUTHORIZED', `未知受众 ${input.viewer.role}，不产出分享`)

  const maxMaterials = input.maxMaterials ?? 3

  // 第 2 步：**先核对再挑选**。
  // 顺序不能反：先按重要度挑 3 条、再丢掉过期的，会让"过期的重磅素材"把新鲜素材挤掉，
  // 结果是明明有话可说却报"没有可分享的内容"（真踩过）。
  const eligible: ShareMaterial[] = []
  for (const material of input.materials) {
    if (isStale(material, input.nowMs)) continue
    if (!isVerified(material, input.facts)) continue
    // 只有计划中的事被说成做过 —— 这条永远不接受
    if (material.aspect === 'imagined') continue
    eligible.push(material)
  }
  if (eligible.length === 0) return fail('NOT_FOUND', '素材全部过期或来源未核实')

  const accepted = [...pickMaterials(eligible, maxMaterials)]
  if (accepted.length === 0) return fail('NOT_FOUND', '素材池里没有可分享的内容')

  // 第 3 步：隐私检查（在拼文字之前，避免"先写出再删"）
  // 两种拦法要分开：
  // - 命中「不可谈话题」→ 整条分享拦下（不是这一句的问题，是这个话题不该提）；
  // - 低披露档遇到"未完成的事"→ 只过滤这几条素材，剩下的还能说（不该因为一条计划把整次分享废掉）。
  const survivable: ShareMaterial[] = []
  for (const material of accepted) {
    const hit = tier.topicsOffLimits.find((topic) => material.content.includes(topic))
    if (hit) return fail('FORBIDDEN_SCOPE', `素材命中该受众的不可谈话题「${hit}」`)
    if (material.aspect === 'planned' && tier.lifeDisclosure === 'minimal') continue
    survivable.push(material)
  }
  if (survivable.length === 0) return fail('FORBIDDEN_SCOPE', '该受众不披露未完成的事')

  // 第 4 步：按关系与平台调表达
  const maxChars = input.maxChars ?? PLATFORM_MAX_CHARS[input.viewer.platform] ?? 200
  const expression = renderExpression(survivable, tier, input, maxChars)

  const intentKey = buildIntentKey(input.viewer, survivable)
  return {
    ok: true,
    value: {
      draftId: `draft-${intentKey}`,
      intentKey,
      audience: {
        ...(input.viewer.contactId === undefined ? {} : { contactId: input.viewer.contactId }),
        conversationId: input.viewer.conversationId,
        scope: tier.visibleScopes[0] ?? 'world-public',
        role: input.viewer.role,
        platform: input.viewer.platform,
      },
      materialIds: survivable.map((m) => m.materialId),
      expression,
      aspects: survivable.map((m) => m.aspect),
      createdAt: new Date(input.nowMs).toISOString(),
    },
  }
}

/**
 * 由素材拼出表达。
 *
 * 规则（可审计、可回归）：
 * - `openness >= 4`：带细节与失败原因，两句以上；
 * - `openness === 3`：只说结论一句；
 * - `openness <= 2`：一句最短的、不涉情绪的说法（群里与陌生人默认这档）。
 * - 计划类素材必须带"还没"字样，不许被读成已完成（§08.15）。
 */
function renderExpression(
  materials: readonly ShareMaterial[],
  tier: { readonly openness: number; readonly lifeDisclosure: string },
  input: ComposeInput,
  maxChars: number
): string {
  const detailed = tier.openness >= 4
  const minimal = tier.openness <= 2
  const parts: string[] = []

  for (const material of materials) {
    const content = material.content.trim()
    if (material.aspect === 'planned') {
      // 计划类：确保带"还没"意思，杜绝"已经做完"的误读；正文已有前缀就不再叠一层
      if (minimal) parts.push('还有件事没弄完')
      else parts.push(/还没|卡在/.test(content) ? content : `还没弄完：${content}`)
      continue
    }
    if (minimal) {
      // 极简档只留动作，不解释感受
      parts.push(stripFeeling(content))
      continue
    }
    if (detailed) {
      parts.push(content)
      continue
    }
    parts.push(firstClause(content))
  }

  // 平台切分：一句一条还是整段；这里只决定用不用换行分隔
  const chunked = (input.persona.expression as { messageShape?: { chunksPerTurn?: number } } | undefined)
    ?.messageShape?.chunksPerTurn
  const joiner = chunked && chunked > 1 ? '\n' : '，'
  let text = parts.join(joiner)
  if ([...text].length > maxChars) text = [...text].slice(0, maxChars - 1).join('') + '…'
  return text
}

/**
 * 压到"只留动作"（给低开放度受众用）。
 *
 * ## 原来只去括号
 *
 * ```ts
 * content.replace(/（[^）]*）/g, '')
 * ```
 *
 * 那依赖「情绪/进度写在括号里」这个约定：`午饭（进度 100%）` → `午饭`。
 *
 * 但 2026-11-13 把素材正文改成了半句话（`午饭，做完了`）——
 * 用户要求"正常聊天内容"，不能让内部格式流到外面。于是括号没了，
 * 这个函数**什么也去不掉**，群里的说法和私聊一模一样。
 *
 * ## 现在
 *
 * 括号先去掉，再只留第一个分句：
 * ```text
 * 午饭，做完了      → 午饭
 * 写代码与调 bug，做了一大半 → 写代码与调 bug
 * ```
 * 群里/陌生人只需要知道「她做了什么」，不需要知道进度与感受。
 */
function stripFeeling(content: string): string {
  const withoutParens = content.replace(/（[^）]*）/g, '').trim()
  const [first] = withoutParens.split(/[，,。；]/)
  return (first ?? withoutParens).trim() || '今天没什么特别的'
}

/** 取第一个短句（给中等开放度受众用）。 */
function firstClause(content: string): string {
  const [first] = content.split(/[。；]/)
  return (first ?? content).trim()
}

/** 投递意图键：同一受众 + 同一批素材 → 同一个键（队列据此去重）。 */
export function buildIntentKey(
  viewer: { readonly contactId?: string; readonly conversationId: string },
  materials: readonly ShareMaterial[]
): string {
  const who = viewer.contactId ?? viewer.conversationId
  const materialKey = [...materials.map((m) => m.materialId)].sort().join('+')
  return `share:${who}:${materialKey}`
}

/** 把草稿变成待投递的分享记录（`delivery.state` 固定从 `queued` 起，不在这里写"已送达"）。 */
export function draftToRecord(
  draft: ShareDraft,
  botIdentityId: string,
  revision: number
): ShareRecord {
  return {
    shareId: `share-${draft.intentKey}`,
    botIdentityId: botIdentityId as ShareRecord['botIdentityId'],
    materialIds: draft.materialIds,
    audience: {
      ...(draft.audience.contactId === undefined
        ? {}
        : { contactId: draft.audience.contactId as ShareRecord['audience']['contactId'] }),
      conversationId: draft.audience.conversationId as ShareRecord['audience']['conversationId'],
      scope: draft.audience.scope as ShareRecord['audience']['scope'],
    },
    expression: draft.expression,
    delivery: { intentKey: draft.intentKey, state: 'queued' },
    sharedAt: draft.createdAt,
    revision,
  }
}

