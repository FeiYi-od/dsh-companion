/**
 * 生活层 · 有界随机（§08.11）
 *
 * 作用域：日常节奏里的少量随机事件（今天补纸成了没有、折页压平了没有）。
 *
 * 核心语义：**随机结果一经提交不得重抽**。实现方式是把 `(purposeKey → CommittedDraw)` 存进账本，
 * 同一个 `purposeKey` 第二次来取时直接返回第一次的结果，而不是重新摇一次。
 * 这样"重算同一个时间段"才能得到同一段历史——否则重启一次就换一个昨天。
 *
 * 失败语义：本模块不失败；`purposeKey` 缺失会让调用方拿到 `undefined`，由引擎报 `INVALID_ARGUMENT`。
 * 超时行为：纯计算。
 */
import type { CommittedDraw } from '../../contracts/life-events.ts'
import type { LifeLedger } from './ledger.ts'

/** 字符串哈希（xmur3），把 `purposeKey` 变成 32 位种子。 */
function xmur3(text: string): number {
  let h = 1779033703 ^ text.length
  for (let index = 0; index < text.length; index += 1) {
    h = Math.imul(h ^ text.charCodeAt(index), 3432918353)
    h = (h << 13) | (h >>> 19)
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507)
  h = Math.imul(h ^ (h >>> 13), 3266489909)
  return (h ^= h >>> 16) >>> 0
}

/** 生成确定性随机源（mulberry32）。 */
export function makeRng(seedText: string): () => number {
  let state = xmur3(seedText)
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 抽取请求。 */
export interface DrawRequest {
  /** 唯一键：同键不重抽（建议 `${activityId}:${purpose}`）。 */
  readonly purposeKey: string
  /** 抽的是什么（审计用）。 */
  readonly purpose: string
  /** 参与种子的文本（一般拼上活动 ID、日期、世界 ID）。 */
  readonly seedText: string
  readonly atIso: string
}

/**
 * 取一次随机结果：已提交则复用，未提交则生成并落账。
 *
 * @returns `{ roll, reused }`；`roll` 在 [0, 1)
 */
export function drawOnce(ledger: LifeLedger, request: DrawRequest): { readonly roll: number; readonly reused: boolean } {
  const existing = ledger.findDraw(request.purposeKey)
  if (existing) return { roll: existing.roll, reused: true }
  const rng = makeRng(`${request.seedText}|${request.purposeKey}`)
  const roll = rng()
  const draw: Omit<CommittedDraw, 'committedAt'> = {
    seed: request.seedText,
    roll,
    purpose: request.purpose,
  }
  const committed = ledger.commitDraw(request.purposeKey, draw, request.atIso)
  return { roll: committed.roll, reused: false }
}

/** 以概率 `successProbability` 判定是否成功，结果同样不可重抽。 */
export function checkSuccess(
  ledger: LifeLedger,
  request: DrawRequest,
  successProbability: number
): { readonly success: boolean; readonly roll: number; readonly reused: boolean } {
  const { roll, reused } = drawOnce(ledger, request)
  return { success: roll < Math.min(1, Math.max(0, successProbability)), roll, reused }
}
