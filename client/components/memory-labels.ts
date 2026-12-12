/**
 * 记忆状态 / 类型的统一中文文案（B5，2026-12）。
 *
 * 为什么抽出来：列表页把 raw status（`active`）直接渲染给用户，时间线页也一样，
 * 而图谱页早就有一份 `STATUS_LABEL` 汉化 —— 三个页面三套口径，同一个状态在
 * 不同页面上一个叫「active」一个叫「有效」。统一成一份纯映射，纯函数可单测。
 *
 * 约束：**只放文案映射与纯文案拼装，不放任何组件逻辑** —— 它会被 List/Timeline/Graph
 * 三页共同 import，任何 React 依赖都会让单测被迫拖进 jsdom。
 */

/** 七态生命周期（`deleted` 为终点，列表页勾「含墓碑」才可见）。 */
export const MEMORY_STATUS_LABEL: Readonly<Record<string, string>> = {
  active: '有效',
  candidate: '待审核',
  disputed: '有争议',
  archived: '已归档',
  forgotten: '已遗忘',
  merged: '已合并',
  deleted: '已删除',
}

/** 九类记忆类型（与 DDL check 约束、`PIPELINE_KINDS` 一致）。 */
export const MEMORY_KIND_LABEL: Readonly<Record<string, string>> = {
  user_fact: '用户事实',
  preference: '偏好',
  relationship: '关系',
  promise: '承诺',
  shared_experience: '共同经历',
  persona_autobiography: '角色自传',
  life_event: '生活事件',
  world_fact: '世界事实',
  ephemeral_context: '对话原话',
}

/** 状态 → 中文（未知状态原样透出，不吞掉新枚举）。 */
export function memoryStatusName(status: string | undefined): string {
  if (status === undefined || status.length === 0) return '未标注'
  return MEMORY_STATUS_LABEL[status] ?? status
}

/** 类型 → 中文（未知类型原样透出）。 */
export function memoryKindName(kind: string | undefined): string {
  if (kind === undefined || kind.length === 0) return '未分类'
  return MEMORY_KIND_LABEL[kind] ?? kind
}

/*
 * ── 最近召回原因（m108 / GLM #11）──────────────────────────────────────────
 *
 * 契约里没有顶层 `score` / `matchedReason` —— `MemoryDetail.lastRecall` 的形状是
 * `RecallExplanation & { at }`：分数在 `factors.score`，命中词在 `matchedTerms`，
 * 检索路径在 `path`，补充说明在 `notes`。此前列表页抽屉读的全是不存在的字段，
 * 「最近召回原因」于是永远渲染「— · 分数 — · —」。
 */

/** 检索路径（契约 `RecallExplanation.path` 七值）的中文口径。 */
export const RECALL_PATH_LABEL: Readonly<Record<string, string>> = {
  'portrait-always-on': '人设常驻',
  'ephemeral-recent': '近期对话',
  'keyword-fts': '关键词全文检索',
  'fact-key': '事实键命中',
  vector: '向量相似',
  'graph-neighbor': '图谱邻居',
  'budget-fill': '预算补位',
}

/** 检索路径 → 中文（未知枚举原样透出，不吞掉新路径）。 */
export function recallPathLabel(path: string | undefined): string {
  if (path === undefined || path.length === 0) return '—'
  return RECALL_PATH_LABEL[path] ?? path
}

/** 召回分数 → 干净展示：有限数字保留 4 位小数，其余「—」（不拿 0 冒充未知）。 */
export function formatRecallScore(score: unknown): string {
  return typeof score === 'number' && Number.isFinite(score) ? score.toFixed(4) : '—'
}

/** 把 `lastRecall`（防御式：detail 来自未类型化的 API）折成抽屉里的展示行。 */
export function recallReasonLines(lastRecall: unknown): readonly string[] {
  if (typeof lastRecall !== 'object' || lastRecall === null) return []
  const recall = lastRecall as Record<string, unknown>
  const factors =
    typeof recall['factors'] === 'object' && recall['factors'] !== null && !Array.isArray(recall['factors'])
      ? (recall['factors'] as Record<string, unknown>)
      : {}
  const at = typeof recall['at'] === 'string' && recall['at'].length > 0 ? recall['at'] : '—'
  const path = recallPathLabel(typeof recall['path'] === 'string' ? recall['path'] : undefined)
  const terms = Array.isArray(recall['matchedTerms'])
    ? recall['matchedTerms'].filter((term): term is string => typeof term === 'string' && term.trim().length > 0)
    : []
  const notes = Array.isArray(recall['notes'])
    ? recall['notes'].filter((note): note is string => typeof note === 'string' && note.trim().length > 0)
    : []
  const lines: string[] = [`${at} · 路径 ${path} · 分数 ${formatRecallScore(factors['score'])}`]
  if (terms.length > 0) lines.push(`命中词：${terms.join('、')}`)
  if (notes.length > 0) lines.push(`备注：${notes.join('；')}`)
  return lines
}
