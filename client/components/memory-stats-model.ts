/**
 * 记忆统计头条的**纯归并模型**（B1 / P3 #19，2026-12）。
 *
 * 为什么单独一个 .ts 文件：`buildMemoryStatsTiles()` 要被
 * `tests/visual/api.logic.test.mjs` 直接 import 断言 —— node 的类型剥离
 * 只认 `.ts`，不认 `.tsx`（JSX 要靠转译）。所以**这里不许出现任何 JSX/React**，
 * 组件壳在 `MemoryStatsBar.tsx` 里，只消费这份模型。
 */

import type { MemoryStatsModel } from '../api/memory.ts'
import { KNOWLEDGE_CATEGORY_LABEL, type KnowledgeDocStats, type KnowledgeFilterKey } from '../api/knowledge.ts'

export type { KnowledgeFilterKey }

/** 统计条上的一个小徽章（知识文档格的类别摘要行）。 */
export interface StatsBadge {
  readonly label: string
  readonly count: number
}

/** 归并出的一格。**纯数据**：组件与单测读同一份形状。 */
export interface MemoryStatsTile {
  readonly id: 'total' | 'active' | 'knowledge' | 'recall' | 'upgradeable'
  /** 复用 `.dshc-tile` 的既有色调。 */
  readonly tone: 'blue' | 'green' | 'amber' | 'violet' | 'muted'
  readonly icon: 'memory' | 'overview' | 'knowledge' | 'sharing' | 'logs'
  readonly label: string
  /** 主数值（已带单位；未知为「—」）。 */
  readonly value: string
  /** 类别小徽章行（知识文档格用）。 */
  readonly badges?: readonly StatsBadge[]
  /** > 0 的待升级格可点击，跳知识库并预选「待升级」。 */
  readonly actionable?: boolean
}

/**
 * 把 `memory.stats()`（含 v1.2 可选 `pinned`/`recallTotal`）与
 * `knowledge.list().stats`（A5 汇总）归并成统计条的五格。
 *
 * 约定：**未知显示「—」而不是 0** —— 旧后端不给 `stats`/`pinned` 时，
 * "不知道"和"没有"必须分得清（契约：未知项应省略而不是填 0）。
 */
export function buildMemoryStatsTiles(
  memStats?: MemoryStatsModel,
  kbStats?: KnowledgeDocStats,
): readonly MemoryStatsTile[] {
  /*
   * 总记忆数：契约没有单独的 total 字段，byStatus 求和是总览页同款口径
   * （删除/归档/合并都在 byStatus 里，勾了「含墓碑」看到的就是全量）。
   */
  const total = Object.values(memStats?.byStatus ?? {}).reduce((sum, count) => sum + count, 0)
  const active = memStats?.byStatus['active'] ?? 0
  const recallTotal = memStats?.recallTotal
  const kbRecallTotal = kbStats?.recallTotal

  const knowledgeBadges: readonly StatsBadge[] = kbStats === undefined ? [] : (
    Object.entries(kbStats.byCategory)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([key, count]) => ({ label: KNOWLEDGE_CATEGORY_LABEL[key] ?? key, count }))
  )

  const upgradeable = kbStats?.upgradeableCount

  return [
    {
      id: 'total',
      tone: 'blue',
      icon: 'memory',
      label: '记忆总数',
      value: memStats === undefined ? '—' : `${String(total)} 条`,
    },
    {
      id: 'active',
      tone: 'green',
      icon: 'overview',
      label: '活跃 / 置顶',
      value: memStats === undefined ? '—' : `${String(active)} 条`,
      ...(memStats?.pinned === undefined ? {} : { badges: [{ label: '置顶', count: memStats.pinned }] }),
    },
    {
      id: 'knowledge',
      tone: 'violet',
      icon: 'knowledge',
      label: '知识文档',
      value: kbStats === undefined ? '—' : `${String(kbStats.totalDocs)} 份`,
      ...(knowledgeBadges.length === 0 ? {} : { badges: knowledgeBadges }),
    },
    {
      id: 'recall',
      tone: 'blue',
      icon: 'sharing',
      label: '召回命中（记忆 + 知识）',
      // 未知侧不冒充 0：两侧都未知显示「—」，只知一侧就只报那一侧
      value: recallTotal === undefined && kbRecallTotal === undefined
        ? '—'
        : `${String((recallTotal ?? 0) + (kbRecallTotal ?? 0))} 次`,
    },
    {
      id: 'upgradeable',
      // 有待升级才亮琥珀色并可点；没有时静音，不给用户一个"点了个寂寞"的按钮
      tone: (upgradeable ?? 0) > 0 ? 'amber' : 'muted',
      icon: 'logs',
      label: '待升级视频总结',
      value: upgradeable === undefined ? '—' : `${String(upgradeable)} 份`,
      ...(kbStats === undefined || kbStats.enabledCount === 0 ? {} : {
        badges: [{ label: '已启用', count: kbStats.enabledCount }],
      }),
      ...(upgradeable !== undefined && upgradeable > 0 ? { actionable: true } : {}),
    },
  ]
}
