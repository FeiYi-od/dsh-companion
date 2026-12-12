/**
 * 知识等级（2026-11-09）。
 *
 * ## 三种等级，对应三种「记不记得住」
 *
 * ```
 * world  黑  基本世界观   现代常识 / 未来常识 / 西幻常识 / 仙侠常识
 * skill  红  人物知识     程序员的编程知识 / 考古学家的考古学知识
 * misc   绿  闲杂知识     读过的一本书、追过的一部番
 * ```
 *
 * ## 为什么要分级
 *
 * 用户的原话：「一个现代的程序员可能突然忘记 C 语言怎么写（红色），
 * 或者忘记自己阅读过的一本书或者番剧的内容（绿色），但一定记得
 * 现代社会的常识（黑色）」。
 *
 * 这是**遗忘曲线的现实版本**：人会忘掉技能细节、忘掉读过的闲书，
 * 但「红灯停绿灯行」「外卖要点配送费」这种世界常识不会忘。
 * 所以检索时三者的权重必须不同 —— 否则角色会把「看过一部骨科番」
 * 和「知道地铁要安检」记得一样牢，那就不像人了。
 *
 * ## 可变性
 *
 * ```
 * world  不可弃用、不可删除   只能随世界观（worldbook）更换而整批替换
 * skill  不可单独弃用        只能随人设（occupation / interests）变更而调整
 * misc   可弃用、可删除      用户随时能关掉或删掉
 * ```
 *
 * 这条规则是用户明确指定的，也是「基座 → 衍生」这个总设计的延伸：
 * 世界观和人设是**基座**，由人填；知识是**衍生**，跟着基座走。
 *
 * ## 谁能写
 *
 * ```
 * 用户      三种都能加（自己上传时选类型）
 * Bot       只能加 skill / misc，且不能删任何东西
 * 系统      按世界观 / 人设自动挂 world 与 skill
 * ```
 *
 * Bot 自愿往红绿里加东西、但从不删除 —— 那是「自我学习」该有的样子：
 * 学到新东西可以收，但不能把学过的抹掉。删是人的权力。
 */

/** 知识等级。 */
export const KNOWLEDGE_TIERS = ['world', 'skill', 'misc'] as const
export type KnowledgeTier = (typeof KNOWLEDGE_TIERS)[number]

/** 等级的展示信息。 */
export const TIER_META: Readonly<
  Record<
    KnowledgeTier,
    {
      /** 中文名。 */
      readonly label: string
      /** 一句话说明它是干什么的。 */
      readonly purpose: string
      /** 检索权重倍数（world 最高）。 */
      readonly weight: number
      /** 能不能被用户弃用。 */
      readonly canDisable: boolean
      /** 能不能被删除。 */
      readonly canDelete: boolean
      /** Bot 能不能自己往里加。 */
      readonly botCanAdd: boolean
    }
  >
> = {
  world: {
    label: '世界观常识',
    purpose: '这个世界的规矩 —— 红灯停、地铁要安检、外卖有配送费。她一定记得。',
    /*
     * 权重 1.0 是基准。world 不额外加权，而是**别人的衰减比它快** ——
     * 这样"忘记技能但记得常识"是自然结果，不是靠硬编码优先级。
     */
    weight: 1,
    canDisable: false,
    canDelete: false,
    botCanAdd: false,
  },
  skill: {
    label: '人物知识',
    purpose: '她靠这个吃饭的手艺 —— 补纸怎么选、代码怎么写。会忘细节，但底子在。',
    weight: 0.72,
    canDisable: false,
    canDelete: false,
    botCanAdd: true,
  },
  misc: {
    label: '闲杂知识',
    purpose: '她读过、看过、听过的东西 —— 会记混，也会忘干净。',
    weight: 0.45,
    canDisable: true,
    canDelete: true,
    botCanAdd: true,
  },
}

/** 宽松校验：认不出的给 `misc`（最安全 —— 至少可删可弃用）。 */
export function normalizeTier(value: unknown): KnowledgeTier {
  return value === 'world' || value === 'skill' || value === 'misc' ? value : 'misc'
}

/**
 * 判断某个操作是否被允许。
 *
 * 返回 `undefined` 表示允许；返回字符串是拒绝原因（直接显示给用户）。
 */
export function rejectReason(
  tier: KnowledgeTier,
  action: 'disable' | 'delete' | 'bot-add',
): string | undefined {
  const meta = TIER_META[tier]
  if (action === 'disable') {
    return meta.canDisable ? undefined : `${meta.label}不能单独弃用 —— 它跟着${tier === 'world' ? '世界观' : '人设'}走，改了那边这里才会变。`
  }
  if (action === 'delete') {
    return meta.canDelete ? undefined : `${meta.label}不能删除 —— 它跟着${tier === 'world' ? '世界观' : '人设'}走。`
  }
  return meta.botCanAdd ? undefined : `${meta.label}只能由系统按世界观挂载，她自己不能往里加。`
}

/**
 * 检索时的等级加权。
 *
 * 为什么不直接做「world 优先」的排序：那样会让 world 永远霸占预算，
 * skill 和 misc 一条都挤不进去（和 `PORTRAIT_BUDGET` 死锁是同一个毛病）。
 *
 * 所以用**乘法衰减**而不是排序：world 满分，skill 打七折，misc 打四五折。
 * 一条高相关的 misc 仍然能压过一条低相关的 skill，但同等相关时
 * world 一定在前面。这才是"忘记细节但记得常识"的正确模拟。
 */
export function tierFactor(tier: KnowledgeTier): number {
  return TIER_META[tier].weight
}

/** 三种等级的中文名（给面板显示）。 */
export function tierLabel(tier: KnowledgeTier): string {
  return TIER_META[tier].label
}

/**
 * 猜一份知识的等级（用户上传时给个默认建议）。
 *
 * 只做很粗的判断 —— 真正该是什么等级只有用户知道。
 * 猜错的代价是他改一下下拉，猜对的收益是他不用想。
 */
export function guessTier(title: string, source?: string): KnowledgeTier {
  const haystack = `${title} ${source ?? ''}`.toLowerCase()

  /* 世界观类：时代、社会、地理、规矩 */
  if (/常识|世界观|时代|社会|地理|风物|民俗|城市|国家|历史|设定|world|setting|lore/.test(haystack)) {
    return 'world'
  }
  /* 技能类：职业、学科、手艺 */
  if (/手册|指南|教程|规范|技术|知识|原理|修复|编程|考古|医|法|操作|manual|guide|tutorial|handbook|reference/.test(haystack)) {
    return 'skill'
  }
  return 'misc'
}
