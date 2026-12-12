/**
 * MBTI 与大五人格的双向映射（2026-11-09）。
 *
 * ## 为什么这两个字段该联动
 *
 * 它们是**同一件事的两种表示**，不是两个独立设定：
 * ```
 * MBTI 的 E/I  ≈ 大五的外倾性
 * MBTI 的 S/N  ≈ 大五的开放性
 * MBTI 的 T/F  ≈ 大五的宜人性
 * MBTI 的 J/P  ≈ 大五的尽责性
 * 神经质      —— MBTI 没有对应维度（这是两套模型的结构差异，不是遗漏）
 * ```
 * 让人填两遍等于让人维护两处一致 —— 改了一处忘了另一处，面板上就出现
 * 「INTP 但外倾性 85」这种自相矛盾的画像。
 *
 * ## 双向各自的语义
 *
 * ```
 * MBTI → 大五   点一下，五个滑杆被写成该型的典型值（"套用预设"）
 * 大五 → MBTI   滑杆一动，按四字母阈值重新判定（"这就是你的选择"）
 * ```
 *
 * 反推**不写神经质** —— 那四个字母里没有它的位置，硬写等于凭空发明数据。
 *
 * ## 为什么预设值不是精确等式
 *
 * MBTI 的 E 是二分的（要么 E 要么 I），大五的外倾性是连续的。文献里的
 * 相关性大约在 0.6-0.75 —— 有强相关但不是同一个量。所以预设值取的是
 * **该型的典型倾向**，不是"数学换算结果"。用户套完预设再微调滑杆，
 * MBTI 会跟着变 —— 这是对的行为：以滑杆为准。
 */

import type { BigFive, MbtiType } from './schema-v2.ts'

/**
 * 16 型的典型大五取值。
 *
 * 依据是 MBTI 与大五相关性的公开研究（外倾性/开放性相关性最强，
 * 宜人性与 T/F、尽责性与 J/P 中等相关）。数值是**倾向**不是精确值 ——
 * 同一个 INFP 里开放性 70 和 90 都合理。
 *
 * ## 一个刻意的取舍：S 型的开放性被压低
 *
 * 研究里 S/N 与开放性的相关性其实没有 E/I 与外倾性那么强 —— ISFP / ESFP
 * 这类艺术型 S 在现实中的开放性可以很高。但这里仍然压在 50 以下，因为
 * **「套预设后反推必须回到原来的型」是这套联动的硬要求**：
 * 如果 ISFP 的开放性设为 62，用户点完 ISFP 后滑杆一反推会显示成 INFP，
 * 联动立刻自相矛盾，比学术上精确几个点糟糕得多。
 *
 * 想要高开放性的 ISFP，用户自己把滑杆拖上去就行 —— 那时 MBTI 变成 INFP
 * 也是对的：**以滑杆为准**。
 */
export const MBTI_PRESETS: Readonly<Record<MbtiType, BigFive>> = {
  INTJ: { openness: 76, conscientiousness: 66, extraversion: 30, agreeableness: 34, neuroticism: 45 },
  INTP: { openness: 82, conscientiousness: 40, extraversion: 30, agreeableness: 40, neuroticism: 50 },
  ENTJ: { openness: 66, conscientiousness: 72, extraversion: 70, agreeableness: 30, neuroticism: 35 },
  ENTP: { openness: 80, conscientiousness: 44, extraversion: 72, agreeableness: 42, neuroticism: 40 },

  INFJ: { openness: 78, conscientiousness: 60, extraversion: 32, agreeableness: 70, neuroticism: 55 },
  INFP: { openness: 82, conscientiousness: 34, extraversion: 30, agreeableness: 72, neuroticism: 58 },
  ENFJ: { openness: 70, conscientiousness: 62, extraversion: 68, agreeableness: 76, neuroticism: 48 },
  ENFP: { openness: 80, conscientiousness: 34, extraversion: 70, agreeableness: 72, neuroticism: 52 },

  ISTJ: { openness: 34, conscientiousness: 78, extraversion: 30, agreeableness: 44, neuroticism: 42 },
  ISFJ: { openness: 38, conscientiousness: 74, extraversion: 32, agreeableness: 72, neuroticism: 50 },
  ESTJ: { openness: 34, conscientiousness: 80, extraversion: 70, agreeableness: 46, neuroticism: 38 },
  ESFJ: { openness: 38, conscientiousness: 72, extraversion: 72, agreeableness: 76, neuroticism: 45 },

  ISTP: { openness: 48, conscientiousness: 44, extraversion: 32, agreeableness: 40, neuroticism: 40 },
  ISFP: { openness: 42, conscientiousness: 36, extraversion: 32, agreeableness: 64, neuroticism: 48 },
  ESTP: { openness: 46, conscientiousness: 40, extraversion: 72, agreeableness: 44, neuroticism: 38 },
  ESFP: { openness: 44, conscientiousness: 34, extraversion: 76, agreeableness: 66, neuroticism: 44 },
}

/**
 * 反推用的阈值。
 *
 * 取 50 中位而不是每个型的中点，是因为**用户看的是滑杆停在哪一边** ——
 * 停在 51 就该算 E，停在 49 就该算 I。用型中点会让"我从 60 拖到 55"
 * 这种微调突然跳出另一个字母，反而不可预期。
 */
const THRESHOLD = 50

/** 大五 → MBTI。只用四个维度，神经质不参与（MBTI 没有它）。 */
export function mbtiFromBigFive(five: BigFive): MbtiType {
  const e = five.extraversion >= THRESHOLD ? 'E' : 'I'
  const n = five.openness >= THRESHOLD ? 'N' : 'S'
  const f = five.agreeableness >= THRESHOLD ? 'F' : 'T'
  const j = five.conscientiousness >= THRESHOLD ? 'J' : 'P'
  return `${e}${n}${f}${j}` as MbtiType
}

/**
 * 套用预设：MBTI → 大五。
 *
 * **保留原来的神经质**。理由：四个字母推不出神经质，如果这里覆盖它，
 * 用户之前手调的情绪敏感度会被一次点选静默抹掉 —— 而那次调整可能是
 * 他唯一表达"她容易被天气影响"的地方。
 */
export function applyMbtiPreset(mbti: MbtiType, current?: BigFive): BigFive {
  const preset = MBTI_PRESETS[mbti]
  return current === undefined ? preset : { ...preset, neuroticism: current.neuroticism }
}

/** 当前的大五取值与该型预设差多少（0-100，用于判断"已微调"）。 */
export function presetDrift(five: BigFive, mbti: MbtiType): number {
  const preset = MBTI_PRESETS[mbti]
  const diffs = [
    Math.abs(five.openness - preset.openness),
    Math.abs(five.conscientiousness - preset.conscientiousness),
    Math.abs(five.extraversion - preset.extraversion),
    Math.abs(five.agreeableness - preset.agreeableness),
  ]
  return Math.round(diffs.reduce((sum, diff) => sum + diff, 0) / diffs.length)
}

/**
 * 这个组合是不是自相矛盾的（例如「INTP 但外倾性 90」）。
 *
 * 只在偏差很大时给一句提示，**不阻止保存** —— 人设是创作，
 * 「一个不像典型 INTP 的 INTP」完全可以是刻意的。
 */
export function isContradictory(five: BigFive): boolean {
  return presetDrift(five, mbtiFromBigFive(five)) > 25
}

/** 四个字母各自对应哪条滑杆（面板上用来做"这一项在变"的提示）。 */
export const MBTI_AXIS_OF: Readonly<Record<'E' | 'N' | 'F' | 'J', keyof BigFive>> = {
  E: 'extraversion',
  N: 'openness',
  F: 'agreeableness',
  J: 'conscientiousness',
}
