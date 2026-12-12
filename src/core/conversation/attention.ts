/**
 * 注意力模型 · 「此刻在刷手机吗 / 手机在不在身边」
 *
 * 取代"被 @ 必醒 + 概率抽样"。三层门的第一层在这里：
 *
 *   消息到达
 *     ├─ 门 1「在刷手机吗？」           ← 本文件（日程粗筛 + 边界处一次轻量判定）
 *     │    在刷 → 群里消息全部接收 → 交门 2 判断要不要参与；**@ 了则立即回**
 *     └─ 没在刷 → 门 1b「手机在不在身边？」  ← 本文件（位置 + 活动推断，接近确定性）
 *          在身边 → 被唤醒"看一眼"，**仍然判断回不回（@ 也可不回）**
 *          不在身边 → 排队，下次刷手机时再考虑（@ 也排队，但优先级更高、过期更久）
 *
 * 两条设计约束（写成机制，不靠注释）：
 * 1. **不许每条消息都调模型**：模型判定只能发生在"窗口边界"或"@ 唤醒"，且结果按窗口缓存；
 *    本模块的 `requestModel` 回调每个窗口最多被调用一次，`state.modelCalls` 可断言。
 * 2. **最近一切都要可解释**：返回值必有 `reason`，六种取值覆盖"为什么没回"的全部情况
 *    （`in-hand` / `woke-by-proximity` / `deferred-no-phone` / `deferred-window` / `asleep` / `expired`）。
 *
 * 确定性：非模型路径用 `purposeKey` 派生的种子随机（与 §08.11 同源），同一消息重放结论一致。
 * 边界：只读 `core/life` 的状态视图，**不修改它**；不导入宿主、不联网、不发消息。
 */
import { makeRng } from '../life/random.ts'

/** 会话类型。私聊的门槛更低、排队过期更长（私聊是专门找人）。 */
export type ConversationKind = 'private' | 'group'

/**
 * 场景注意力策略（日程块上声明）。
 *
 * - `strict-off`：上课/考试这类**不能看手机**的场合。**连 @ 也不看**，一律排队；
 * - `low`：可以偶尔瞄一眼（概率低但非零）；
 * - `normal` / `high`：正常或更活跃。
 */
export type AttentionPolicy = 'strict-off' | 'low' | 'normal' | 'high'

/** 教育阶段（角色属性）。**中小学课堂一律 strict-off**，大学课堂才可以 `low`。 */
export type EducationStage = 'middle-school' | 'high-school' | 'university' | 'none'

/** 场景种类（决定"教育阶段是否强制 strict-off"）。 */
export type ContextKind = 'class' | 'exam' | 'focus-work' | 'other'

/** 当前所处的"场景约束"（由日程块给出，本层只读）。 */
export interface AttentionContext {
  readonly blockId: string
  readonly kind: ContextKind
  /** 日程块上声明的策略。 */
  readonly policy: AttentionPolicy
  /** 这个场景什么时候结束（epoch ms）——决定"下课后多久能被唤醒"。 */
  readonly endsAtMs: number
}

/** 策略解析结果（可解释：是声明的，还是被教育阶段强制的）。 */
export interface ResolvedPolicy {
  readonly policy: AttentionPolicy
  readonly basis: 'declared' | 'stage-forced'
  readonly detail: string
}

/**
 * 解析最终生效的策略。
 *
 * 规则（写死在这里，因为它是产品口径而不是可调参数）：
 * - 中小学的课堂/考试 → **强制 strict-off**，无论日程块上写了什么（孩子的手机在讲台抽屉里）；
 * - 大学课堂 → **允许声明的低档**（`low`），因为成年人真的会瞄一眼；
 * - 其它场景（专注工作等）→ 用声明的策略。
 */
export function resolvePolicy(
  context: AttentionContext | undefined,
  stage: EducationStage = 'none'
): ResolvedPolicy {
  if (context === undefined) {
    return { policy: 'normal', basis: 'declared', detail: '没有场景约束，按正常注意力处理' }
  }
  const schooled = stage === 'middle-school' || stage === 'high-school'
  const isClassroom = context.kind === 'class' || context.kind === 'exam'
  if (schooled && isClassroom) {
    return {
      policy: 'strict-off',
      basis: 'stage-forced',
      detail: `${stage} 的课堂/考试一律 strict-off（声明的是 ${context.policy}，按阶段强制覆盖）`,
    }
  }
  return {
    policy: context.policy,
    basis: 'declared',
    detail:
      context.policy === 'strict-off'
        ? '场景声明了 strict-off：连 @ 也不看'
        : `场景声明 ${context.policy}${isClassroom && stage === 'university' ? '（大学课堂允许偶尔瞄一眼）' : ''}`,
  }
}

/**
 * 生活快照（只读）。
 *
 * 字段取自 `LifeStateView`，但这里只声明注意力要用到的部分——避免把整个生活状态拖进本层的类型里。
 */
export interface AttentionLifeSnapshot {
  readonly atIso: string
  readonly locationPlaceId?: string
  readonly locationName?: string
  /** 当前活动类别（来自日程块），例如 `fine-work` / `rest` / `sleep` / `commute`。 */
  readonly activityKind?: string
  readonly activityState?: string
  readonly activityTitle?: string
  readonly energy: number
  readonly sleepDebtMin: number
  readonly stress: number
  readonly mood?: string
}

/** 日程粗筛出的候选时段（零成本，不需要模型）。 */
export interface AttentionWindow {
  readonly windowId: string
  /** 世界本地分钟 0–1439。 */
  readonly startMinute: number
  readonly endMinute: number
  /** 窗口性质，用于解释"为什么这个点会刷手机"。 */
  readonly kind: 'after-wake' | 'lunch' | 'after-work' | 'before-sleep' | 'idle'
}

/**
 * 窗口边界上的模型判定（**缓存对象**）。
 *
 * `confidence` 只进日志，**不授予任何动作**——它与决策层的口径一致：数字不能独自决定"回不回"。
 */
export interface InHandModelVerdict {
  /** 判定发生在哪个时刻（窗口边界）。 */
  readonly atMs: number
  /** 当时窗口集合的指纹；指纹变了说明日程变了，缓存必须失效。 */
  readonly scheduleFingerprint: string
  readonly windowId: string
  readonly inHand: boolean
  readonly confidence: number
  readonly model: string
}

/** 模型调用器（由宿主注入；本层不实现模型）。 */
export type InHandModel = (request: {
  readonly atMs: number
  readonly window: AttentionWindow
  readonly snapshot: AttentionLifeSnapshot
}) => InHandModelVerdict

/**
 * 为什么是这个结论。
 *
 * 六种取值是**封闭集合**：新增一种就必须同时说明"日志里怎么读"，否则"她为什么没回"又会变成谜。
 */
export type AttentionReason =
  | 'in-hand'
  | 'woke-by-proximity'
  | 'deferred-no-phone'
  | 'deferred-window'
  | 'asleep'
  | 'expired'
  /** 场景锁定（上课/考试）：看到了也不能回，一律排队。 */
  | 'context-locked'
  /** 刚下课被唤醒：看一眼，仍然要判断回不回。 */
  | 'context-locked-then-woke'

/** 三档响应（+ 被判废的一档）。 */
export type AttentionAction =
  /** 正在刷手机且被 @：立即回。 */
  | 'reply-now'
  /** 正在刷手机、没被 @：消息全部接收，交给门 2 判断要不要参与。 */
  | 'decide-now'
  /** 没在刷手机但手机在身边：被唤醒看一眼，仍然要判断（@ 也可不回）。 */
  | 'wake-and-decide'
  /** 没在刷手机且手机不在身边：排队，下次窗口再说。 */
  | 'queue'
  /** 已经过期或不该看（例如睡眠中的非私聊）。 */
  | 'drop'

/** 排队信息。 */
export interface AttentionQueueEntry {
  readonly expiresAtMs: number
  /** 0–100，越大越先看。 */
  readonly priority: number
  /** 排队原因（与 `reason` 一致，便于直接写日志）。 */
  readonly because: AttentionReason
}

/** 注意力判定结果。 */
export interface AttentionVerdict {
  /** 这一轮是否真的"看到"了消息（false 时不得进入门 2）。 */
  readonly observed: boolean
  /** 是否是被唤醒才看到的（区分"顺带看到"与"专门去看"）。 */
  readonly wokeUp: boolean
  readonly action: AttentionAction
  readonly reason: AttentionReason
  /** 此刻在刷手机的概率（0–1）；模型判定命中时用判定值。 */
  readonly inHandProbability: number
  /** 手机是否在身边的估计（接近确定性）。 */
  readonly proximity: boolean
  /** 人话解释（日志/面板直接用）。 */
  readonly detail: string
  /** 排队信息（`action === 'queue'` 时必然存在）。 */
  readonly queue?: AttentionQueueEntry
  /**
   * 场景锁定信息（`reason === 'context-locked'` 时存在）。
   *
   * 调用方据此安排"下课后唤醒"：`lockedUntilIso` 之后把 `justLeftContext` 传进来即可得到
   * `context-locked-then-woke`（看一眼，不是立即回）。
   */
  readonly context?: {
    readonly blockId: string
    readonly policy: AttentionPolicy
    readonly lockedUntilIso: string
  }
}

/** 可调参数。所有数字都可配，不写死在逻辑里。 */
export interface AttentionConfig {
  /** 窗口内的基础概率区间。 */
  readonly windowProbability: { readonly min: number; readonly max: number }
  /** 窗口外的基础概率区间（低但非零——真人也会顺手瞄一眼）。 */
  readonly betweenWindowProbability: { readonly min: number; readonly max: number }
  /** 睡眠时段的基础概率（接近 0，但不是 0：手机会亮）。 */
  readonly asleepProbability: number
  /** 被 @ 时的提升因子与上限。**上限 < 1 是刻意的**：@ 提高概率，不保证发生。 */
  readonly mentionMultiplier: number
  readonly mentionCap: number
  /** 私聊的提升因子与上限（同样不是 1）。 */
  readonly privateMultiplier: number
  readonly privateCap: number
  /** 排队过期时间（分钟）。 */
  readonly queue: {
    readonly groupMinutes: number
    readonly privateMinutes: number
    /** 被 @ 但手机不在身边：优先级更高、过期更久。 */
    readonly mentionNoPhoneMinutes: number
    readonly mentionPriorityBoost: number
    /** 场景锁定期间排队，额外留存到解锁后多少分钟（保证下课后还看得到）。 */
    readonly lockedGraceMinutes: number
  }
  /** 队列基础优先级。 */
  readonly priority: {
    readonly group: number
    readonly private: number
    readonly mention: number
  }
  /** 各策略对基础概率的乘数（`strict-off` 恒为 0：不抽样，直接排队）。 */
  readonly policyProbabilityScale: Readonly<Record<AttentionPolicy, number>>
}

/** 默认参数。 */
export const DEFAULT_ATTENTION_CONFIG: AttentionConfig = {
  windowProbability: { min: 0.7, max: 0.9 },
  betweenWindowProbability: { min: 0.02, max: 0.08 },
  asleepProbability: 0.005,
  mentionMultiplier: 8,
  mentionCap: 0.85,
  privateMultiplier: 1.6,
  privateCap: 0.9,
  queue: {
    groupMinutes: 120,
    privateMinutes: 720,
    mentionNoPhoneMinutes: 240,
    mentionPriorityBoost: 25,
    lockedGraceMinutes: 30,
  },
  priority: { group: 30, private: 60, mention: 15 },
  /** 各策略对基础概率的乘数。strict-off 是 0（且不参与抽样）。 */
  policyProbabilityScale: { 'strict-off': 0, low: 0.15, normal: 1, high: 1.25 },
}

/** 一次判定需要的全部输入。 */
export interface AttentionInput {
  readonly atMs: number
  /** 世界本地分钟 0–1439（由调用方按世界时区算好，本层不猜时区）。 */
  readonly localMinuteOfDay: number
  readonly message: {
    readonly messageId: string
    readonly conversationKind: ConversationKind
    readonly mentionsBot: boolean
  }
  readonly snapshot: AttentionLifeSnapshot
  /** 日程粗筛出的窗口（可能为空）。 */
  readonly windows: readonly AttentionWindow[]
  /** 是否处在睡眠时段（由 `core/life` 的 `isInSleepWindow` 算好）。 */
  readonly asleep?: boolean
  /** 窗口集合指纹（日程变了缓存必须失效）。 */
  readonly scheduleFingerprint: string
  /** 排错用：调用方若已知"这条已经过期"，直接给 `expired`。 */
  readonly expired?: boolean
  /** 当前场景约束（日程块给出）；缺省表示没有约束。 */
  readonly context?: AttentionContext
  /** 角色教育阶段；决定课堂是否被强制 strict-off。 */
  readonly educationStage?: EducationStage
  /** 刚离开的场景（下课后第一次判定用）：`blockId` + 结束时刻。 */
  readonly justLeftContext?: { readonly blockId: string; readonly endedAtMs: number }
  readonly config?: AttentionConfig
}

/** 跨调用保留的状态：模型判定缓存 + 调用计数（用于断言"没有每条都调模型"）。 */
export interface AttentionState {
  readonly verdicts: Map<string, InHandModelVerdict>
  modelCalls: number
}

/** 新建状态。 */
export function createAttentionState(): AttentionState {
  return { verdicts: new Map(), modelCalls: 0 }
}

/* ------------------------------------------------------------------ */
/* 门 1：在刷手机吗                                                    */
/* ------------------------------------------------------------------ */

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/** 找出当前时刻所在的窗口。 */
export function windowAt(windows: readonly AttentionWindow[], localMinuteOfDay: number): AttentionWindow | undefined {
  return windows.find(
    (window) =>
      localMinuteOfDay >= window.startMinute &&
      localMinuteOfDay < (window.endMinute > window.startMinute ? window.endMinute : window.endMinute + 1440)
  )
}

function spanPick(span: { readonly min: number; readonly max: number }, roll: number): number {
  const min = clamp01(span.min)
  const max = clamp01(span.max)
  const lower = Math.min(min, max)
  const upper = Math.max(min, max)
  return clamp01(lower + (upper - lower) * roll)
}

/**
 * 基础概率（不含 @ 提升）。
 *
 * 优先级：睡眠 > 窗口内 > 窗口外。私聊的"门槛更低"在门 2 处理，这里只做乘法提升。
 */
function baseProbability(input: AttentionInput, config: AttentionConfig, roll: number): number {
  if (input.asleep === true) return clamp01(config.asleepProbability)
  const inWindow = windowAt(input.windows, input.localMinuteOfDay) !== undefined
  return inWindow
    ? spanPick(config.windowProbability, roll)
    : spanPick(config.betweenWindowProbability, roll)
}

function promotedProbability(
  base: number,
  input: AttentionInput,
  config: AttentionConfig
): { probability: number; applied: 'none' | 'mention' | 'private' | 'both' } {
  const isPrivate = input.message.conversationKind === 'private'
  const mention = input.message.mentionsBot
  let probability = base
  let applied: 'none' | 'mention' | 'private' | 'both' = 'none'
  if (mention) {
    probability = Math.min(config.mentionCap, probability * config.mentionMultiplier)
    applied = 'mention'
  }
  if (isPrivate) {
    probability = Math.min(config.privateCap, probability * config.privateMultiplier)
    applied = applied === 'mention' ? 'both' : 'private'
  }
  return { probability: clamp01(probability), applied }
}

/* ------------------------------------------------------------------ */
/* 门 1b：手机在不在身边（接近确定性，不是概率）                        */
/* ------------------------------------------------------------------ */

/** 推断依据。 */
export type ProximityBasis =
  | 'at-desk-locker'
  | 'at-desk-surface'
  | 'sofa-or-bed'
  | 'outdoor-with-bag'
  | 'outdoor-no-bag'
  | 'unknown'

export interface ProximityEstimate {
  readonly nearby: boolean
  readonly basis: ProximityBasis
  readonly detail: string
}

/**
 * 由位置 + 活动推断手机在不在身边。
 *
 * 规则表（写死在这里而不是散在调用方，因为它是"物理事实"而不是策略）：
 *
 * | 情形 | 判定 | 依据 |
 * |---|---|---|
 * | 精细修复/装裱/扫描等需要两只手的活 | **不在身边** | 手是脏的，手机在柜子里 |
 * | 行政/文书/画图（另一只手空着） | 在身边 | 桌面上，随手能拿 |
 * | 休息、吃饭、躺着、沙发 | 在身边 | 人在就能拿到 |
 * | 通勤/外出且**带包** | 在身边 | 包里有手机 |
 * | 通勤/外出且**没带包** | 不在身边 | 手上只有钥匙和卡 |
 * | 位置认得但活动没信息 | 在身边（保守） | 不确定时倾向"能拿到"，因为误判成"不在"会让她显得失联 |
 * | 位置都不认得 | 不在身边 | 未知场所，不要假装随时能拿到 |
 *
 * 注意最后两行的取舍：**未知位置判"不在"、已知位置但活动未知判"在"**。理由是我们宁可"少回"也不要
 * "在她不可能看手机的场合秒回"——前者只是慢，后者直接破坏真实感。
 */
export function deriveProximity(snapshot: AttentionLifeSnapshot): ProximityEstimate {
  const kind = snapshot.activityKind ?? ''
  const place = `${snapshot.locationPlaceId ?? ''} ${snapshot.locationName ?? ''}`
  const title = snapshot.activityTitle ?? ''

  const holdsBothHands = /fine-work|scan-and-metadata|practice-drill/.test(kind) || /修复|装裱|扫描|裁切/.test(title)
  const deskWork = /admin-paperwork|draw|study/.test(kind) || /文书|画|整理|登记/.test(title)
  const resting = /rest|meal|sleep|idle/.test(kind) || /休息|吃|躺|沙发|床上/.test(title + place)
  const outdoors = /commute|walk|run|outdoor/.test(kind) || /路|街|公园|跑道|通勤/.test(title + place)
  const hasBag = /包/.test(title + place) || /背包|手提/.test(title)

  if (resting) return { nearby: true, basis: 'sofa-or-bed', detail: '在休息/吃饭/躺着，手机在手边' }
  if (holdsBothHands) {
    return { nearby: false, basis: 'at-desk-locker', detail: '手上是活，手机在柜子里（双手不空）' }
  }
  if (deskWork) return { nearby: true, basis: 'at-desk-surface', detail: '文书/画图类，手机在桌面' }
  if (outdoors) {
    return hasBag
      ? { nearby: true, basis: 'outdoor-with-bag', detail: '出门且带了包，手机在包里' }
      : { nearby: false, basis: 'outdoor-no-bag', detail: '出门没带包，手机留在家里' }
  }
  if (place.trim().length > 0) {
    return { nearby: true, basis: 'unknown', detail: '活动信息不足，按"能拿到"处理（避免误判失联）' }
  }
  return { nearby: false, basis: 'unknown', detail: '未知场所，不假装随时能拿到手机' }
}

/* ------------------------------------------------------------------ */
/* 门 1 的模型判定（缓存 + 调用上限）                                   */
/* ------------------------------------------------------------------ */

/** 每窗口最多允许的模型调用次数（写死 1：超过就说明有人在 ingress 里乱加调用）。 */
export const MODEL_CALLS_PER_WINDOW = 1

/**
 * 时刻切片（分钟）。
 *
 * "在刷手机"以 10 分钟为粒度变化：太细会在窗口内每分钟闪烁（她刚要回又没看见），
 * 太粗则整个窗口只有一种状态、没有"翻个身看了眼手机"的随机感。
 */
export const MOMENT_SLICE_MINUTES = 10

interface ResolvedInHand {
  readonly inHand: boolean
  readonly source: 'model-cached' | 'model-fresh' | 'sampled'
  readonly probability: number
  readonly detail: string
}

/**
 * 解析"此刻是否在刷手机"。
 *
 * 顺序：
 * 1. 缓存命中（同一 `scheduleFingerprint` + `windowId`）→ **不调模型**；
 * 2. 有 `requestModel` 且当前处在窗口边界（窗口刚开）→ 调一次并缓存；
 * 3. 其余情况一律用种子随机采样（模型不值得为每条消息花一次）。
 */
function resolveInHand(
  input: AttentionInput,
  config: AttentionConfig,
  state: AttentionState,
  requestModel: InHandModel | undefined,
  roll: number
): ResolvedInHand {
  const window = windowAt(input.windows, input.localMinuteOfDay)
  const key = window === undefined ? undefined : `${input.scheduleFingerprint}|${window.windowId}`
  if (key !== undefined && input.asleep !== true) {
    const cached = state.verdicts.get(key)
    if (cached !== undefined) {
      return {
        inHand: cached.inHand,
        source: 'model-cached',
        probability: cached.inHand ? 1 : 0,
        detail: `沿用窗口 ${window?.windowId} 的判定（${cached.model}，confidence ${cached.confidence.toFixed(2)}，仅记日志）`,
      }
    }
    const atBoundary = input.localMinuteOfDay === window?.startMinute
    if (requestModel !== undefined && atBoundary && state.modelCalls < MODEL_CALLS_PER_WINDOW) {
      const verdict = requestModel({ atMs: input.atMs, window: window as AttentionWindow, snapshot: input.snapshot })
      state.modelCalls += 1
      state.verdicts.set(key, verdict)
      return {
        inHand: verdict.inHand,
        source: 'model-fresh',
        probability: verdict.inHand ? 1 : 0,
        detail: `窗口 ${window?.windowId} 边界上判了一次（${verdict.model}）；同窗口后续消息不再调模型`,
      }
    }
  }
  const policyScale = config.policyProbabilityScale[resolvePolicy(input.context, input.educationStage ?? `none`).policy]
  const base = baseProbability(input, config, roll) * policyScale
  const promoted = promotedProbability(base, input, config)
  return {
    inHand: roll < promoted.probability,
    source: 'sampled',
    probability: promoted.probability,
    detail:
      `种子采样：p=${promoted.probability.toFixed(3)}（基础 ${base.toFixed(3)}，` +
      `${promoted.applied === 'none' ? '无提升' : promoted.applied === 'mention' ? '@ 提升' : promoted.applied === 'private' ? '私聊提升' : '@ + 私聊'}` +
      `），roll=${roll.toFixed(3)}`,
  }
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

/**
 * 判定一条消息此刻该怎么处置。
 *
 * @param state 跨调用状态（模型缓存 + 调用计数）。同一个世界可以共用一个 state。
 * @param requestModel 可选的模型判定器；**只在窗口边界被调用**，结果进缓存。
 */
export function evaluateAttention(
  input: AttentionInput,
  state: AttentionState = createAttentionState(),
  requestModel?: InHandModel
): AttentionVerdict {
  const config = input.config ?? DEFAULT_ATTENTION_CONFIG
  const proximity = deriveProximity(input.snapshot)
  const mentioned = input.message.mentionsBot
  const policy = resolvePolicy(input.context, input.educationStage ?? 'none')

  // 已过期：直接作废（早上的消息下午才被看到，不该回）
  if (input.expired === true) {
    return {
      observed: false,
      wokeUp: false,
      action: 'drop',
      reason: 'expired',
      inHandProbability: 0,
      proximity: proximity.nearby,
      detail: '消息已过期，看到了也不回',
    }
  }

  // 场景锁定（上课/考试）：**连 @ 也不看**，一律排队。
  // 这条排在睡眠之前，因为"上课"比"睡着"更能解释"为什么没回"——人在教室里，手机在包里。
  if (policy.policy === 'strict-off' && input.context !== undefined) {
    return {
      observed: false,
      wokeUp: false,
      action: 'queue',
      reason: 'context-locked',
      inHandProbability: 0,
      proximity: proximity.nearby,
      detail:
        `${policy.detail}；这条${mentioned ? ' @ 了她' : ''}也进队列，` +
        `下课后（${new Date(input.context.endsAtMs).toISOString()} 之后）再看`,
      queue: queueEntry(input, config, 'context-locked', mentioned, input.context.endsAtMs),
      context: {
        blockId: input.context.blockId,
        policy: policy.policy,
        lockedUntilIso: new Date(input.context.endsAtMs).toISOString(),
      },
    }
  }

  // 刚下课：被唤醒**看一眼**，仍然要判断回不回（不是立即回，@ 也是）
  if (policy.policy !== 'strict-off' && input.justLeftContext !== undefined) {
    return {
      observed: true,
      wokeUp: true,
      action: 'wake-and-decide',
      reason: 'context-locked-then-woke',
      inHandProbability: 0,
      proximity: proximity.nearby,
      detail:
        `刚从 ${input.justLeftContext.blockId} 下课，被手机震了一下才看一眼；` +
        `${mentioned ? '@ 了也还是要判断要不要接' : '先看，不一定回'}`,
    }
  }

  // 种子："在刷手机"是**时刻**的属性，不是消息的属性。
  //
  // 这一点很关键：同一分钟到达的两条消息必须得到同一个答案，否则会出现"她回了 A 却漏了 B"，
  // 而 B 与 A 几乎同时到——那看着就是 bug。所以随机数按"窗口 + 时间片"播种，不按消息 ID。
  // 同时仍然禁止 `Math.random`：同一时刻重放必然一致（§08.11）。
  const slice = Math.floor(input.localMinuteOfDay / MOMENT_SLICE_MINUTES)
  const momentBucket = windowAt(input.windows, input.localMinuteOfDay)?.windowId ?? 'outside'
  const purposeKey = `attention-moment:${input.scheduleFingerprint}:${momentBucket}:${slice}`
  const roll = makeRng(`${purposeKey}|${input.asleep === true ? 'asleep' : 'awake'}`)()

  if (input.asleep === true) {
    return {
      observed: false,
      wokeUp: false,
      action: 'queue',
      reason: 'asleep',
      inHandProbability: config.asleepProbability,
      proximity: proximity.nearby,
      detail: `睡着的，手机亮一下也不会看（p=${config.asleepProbability}）；攒到明早${mentioned ? '，@ 也排队' : ''}`,
      queue: queueEntry(input, config, 'asleep', mentioned),
    }
  }

  const inHand = resolveInHand(input, config, state, requestModel, roll)

  // 在刷手机：群消息全收；@ 立即回
  if (inHand.inHand) {
    if (mentioned) {
      return {
        observed: true,
        wokeUp: false,
        action: 'reply-now',
        reason: 'in-hand',
        inHandProbability: inHand.probability,
        proximity: proximity.nearby,
        detail: `正在刷手机且被 @，立即回（${inHand.detail}）`,
      }
    }
    return {
      observed: true,
      wokeUp: false,
      action: 'decide-now',
      reason: 'in-hand',
      inHandProbability: inHand.probability,
      proximity: proximity.nearby,
      detail: `正在刷手机，消息都收到了，交给门 2 判断要不要参与（${inHand.detail}）`,
    }
  }

  // 没在刷手机但手机在身边：被唤醒看一眼，仍要判断（@ 也可不回）
  if (proximity.nearby) {
    return {
      observed: true,
      wokeUp: true,
      action: 'wake-and-decide',
      reason: 'woke-by-proximity',
      inHandProbability: inHand.probability,
      proximity: true,
      detail:
        `没在刷手机，但${proximity.detail}，被震了一下便看一眼——` +
        `${mentioned ? '@ 了，仍然要判断回不回（不是必回）' : '扫一眼，可能只是放着'}`,
    }
  }

  // 没在刷手机且手机不在身边：排队
  return {
    observed: false,
    wokeUp: false,
    action: 'queue',
    reason: 'deferred-no-phone',
    inHandProbability: inHand.probability,
    proximity: false,
    detail: `没在刷手机，且${proximity.detail}；等下次刷手机再考虑`,
    queue: queueEntry(input, config, 'deferred-no-phone', mentioned),
  }
}

/** 排队条目：优先级与过期时长按会话类型 / 是否被 @ 分档。 */
function queueEntry(
  input: AttentionInput,
  config: AttentionConfig,
  because: AttentionReason,
  mentioned: boolean,
  lockedUntilMs?: number
): AttentionQueueEntry {
  const isPrivate = input.message.conversationKind === 'private'
  const base = isPrivate ? config.priority.private : config.priority.group
  const priority = Math.min(
    100,
    base + (mentioned ? config.priority.mention : 0) + (mentioned && !isPrivate ? config.queue.mentionPriorityBoost : 0)
  )
  const minutes = isPrivate
    ? config.queue.privateMinutes
    : mentioned
      ? config.queue.mentionNoPhoneMinutes
      : config.queue.groupMinutes
  // 场景锁定的排队必须活到解锁之后：否则一堂两小时的课刚下课，消息已经全过期了
  const baseExpiry = input.atMs + minutes * 60_000
  const expiresAtMs =
    lockedUntilMs === undefined
      ? baseExpiry
      : Math.max(baseExpiry, lockedUntilMs + config.queue.lockedGraceMinutes * 60_000)
  return {
    expiresAtMs,
    priority,
    because,
  }
}

/**
 * 面向上层的便捷判定：只剩"要不要把它交给门 2"。
 *
 * 保留独立函数是为了让调用方不要自己去拼 `observed && action !== 'queue'`——那种拼法迟早写错。
 */
export function shouldEnterDecisionGate(verdict: AttentionVerdict): boolean {
  return verdict.observed && (verdict.action === 'reply-now' || verdict.action === 'decide-now' || verdict.action === 'wake-and-decide')
}
