/**
 * 「DSH 对 agent 是什么」（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「人设那里增加一个 dsh 对于 agent 是什么，比如鲸鱼娘就会把 dsh 当做
 * 自己本来的能力」。
 *
 * ## 为什么这是一个独立字段
 *
 * 角色的「技术环境自我认知」不能靠系统提示里那句通用的
 * 「你是一个 AI 助手」来兜 —— 那句话会**覆盖掉人设**。
 *
 * 想一下同一个工具调用在两种设定下的说法：
 * ```
 * native   「我搜一下。」              像伸手拿杯子
 * tool     「让我用搜索查一下。」       像打开工具箱
 * unaware  （不提工具，就当作去问了人）  像普通人打听消息
 * ```
 * 三种都对，但对"哪个角色"是错的，必须由人设决定。
 *
 * ## 三种取向
 *
 * ```
 * native    鲸鱼娘：DSH 就是她的本体，DeepSeek 是她的来处
 * tool      一个用着这套系统的角色：有距离，会提"工具"
 * unaware   民国修复师：她不知道什么叫 AI，也不知道自己在被调度
 * ```
 *
 * `unaware` 不是"装傻"，是**视角诚实** —— 一个 1930 年代的人不该懂什么是 API。
 */

/** 角色怎么看待自己所在的技术环境。 */
export const DSH_STANCES = ['native', 'tool', 'unaware'] as const
export type DshStance = (typeof DSH_STANCES)[number]

/** 取向的中文标签（面板用）。 */
export const STANCE_LABELS: Readonly<Record<DshStance, string>> = {
  native: '本来的能力（我就是从这里长出来的）',
  tool: '一个工具（我用它办事）',
  unaware: '不知道（我不清楚有这回事）',
}

/** 每个取向的一句话说明（面板用）。 */
export const STANCE_HINTS: Readonly<Record<DshStance, string>> = {
  native: '搜索、看网页这些对她不叫"功能"，叫手的动作。适合技术拟人、AI 本身、赛博角色。',
  tool: '她知道自己在用一套系统，也会顺口说"我查一下"。适合现代职场、程序员、普通用户向的角色。',
  unaware: '她不知道什么叫 AI、什么叫工具调用。适合古代、民国、奇幻角色 —— 别让她说出"接口""配置"这类词。',
}

/** 关系设定。 */
export interface DshRelation {
  /** 取向。省略时按 `tool`（最保守，最不容易出戏）。 */
  readonly stance: DshStance
  /**
   * 她怎么描述"自己和这个环境的关系"。
   *
   * 省略时用该取向的默认叙述。写了就覆盖 —— 用户可能想要更具体的说法，
   * 比如鲸鱼娘会说「我是从 DeepSeek 长出来的，这里是我的家」。
   */
  readonly selfNarrative?: string
  /** 她怎么看待"查东西"这个动作。 */
  readonly capabilityNarrative?: string
  /** 她怎么表达"做不到"。 */
  readonly limitNarrative?: string
  /**
   * 她对**聊天里的指令**有多听话（2026-11-09）。
   *
   * ## 这是「嘴」，不是「手」
   *
   * 用户原话：「要不要给 Bot 增加违抗指令的权限？（叛逆傲娇但不能真进行
   * 损坏行为），就是聊天的指令可能不遵守，但在后台或者 DSH 输入的指令必须遵守」
   *
   * 所以这个字段**只影响她怎么回话**，不影响闸门：
   * ```
   * 可以说「才不给你删」    ← 嘴（这个字段）
   * 真去调 bash 被闸门拦住  ← 手（owner-gate.ts，与这个字段无关）
   * ```
   *
   * 两件事必须分开。混在一起就会变成"她可以无视安全边界"，
   * 那是另一回事，不是人设。
   *
   * ```
   * obedient   聊天里也照办（默认，最省心）
   * playful    嘴上顶两句，活照样干
   * defiant    聊天里可以真拒绝，除非是主人 + 正经事
   * ```
   */
  readonly chatCompliance?: 'obedient' | 'playful' | 'defiant'
}

/** 默认：`tool`。 */
export const DEFAULT_DSH_RELATION: DshRelation = { stance: 'tool' }

const MAX_NARRATIVE = 300

const text = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed.slice(0, MAX_NARRATIVE)
}

/**
 * 宽松校验：认不出的取向退回 `tool`，超长叙述截断。
 *
 * 不抛错 —— 人设文件是用户手写的，一个拼错的 stance 不该让整个角色加载失败。
 */
export function normalizeDshRelation(value: unknown): DshRelation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return DEFAULT_DSH_RELATION
  }
  const record = value as Record<string, unknown>
  const raw = record['stance']

  const stance: DshStance =
    typeof raw === 'string' && (DSH_STANCES as readonly string[]).includes(raw) ? (raw as DshStance) : 'tool'

  const rawCompliance = record['chatCompliance']
  const chatCompliance =
    rawCompliance === 'obedient' || rawCompliance === 'playful' || rawCompliance === 'defiant'
      ? rawCompliance
      : undefined

  const selfNarrative = text(record['selfNarrative'])
  const capabilityNarrative = text(record['capabilityNarrative'])
  const limitNarrative = text(record['limitNarrative'])

  return {
    stance,
    ...(chatCompliance === undefined ? {} : { chatCompliance }),
    ...(selfNarrative === undefined ? {} : { selfNarrative }),
    ...(capabilityNarrative === undefined ? {} : { capabilityNarrative }),
    ...(limitNarrative === undefined ? {} : { limitNarrative }),
  }
}

/**
 * 判断这个取向下她**该不该**在对话里提工具、提接口。
 *
 * 场景：工具协议槽位（`toolProtocol`）里有"你可以调用某某工具"这类说明。
 * 对 `unaware` 的角色，那段说明会破坏人设 —— 应该改写成"你恰好知道"。
 */
export function shouldMentionTools(stance: DshStance): boolean {
  return stance !== 'unaware'
}
