/**
 * 记忆组统一统计头条（B1 / P3 #19，2026-12）。
 *
 * 「记忆」区四个页面（列表 / 时间线 / 图谱 / 知识库）此前各看各的数字，
 * 没有一处能同时回答"她记了多少、置顶了几条、知识库存了几份、被想起过几次、
 * 有几份视频总结等着升级"。这条统计头条把 `memory.stats()`（含 v1.2 的
 * `pinned`/`recallTotal`）和 `knowledge.list()` 的 `stats` 汇总拼成一组小卡。
 *
 * ## 视觉：零新语言
 *
 * 全部复用时间线页已有的 `.dshc-kvblocks` + `.dshc-tile`
 * （`data-tone="blue|green|amber|violet|muted"` 自带 forced-colors /
 * reduced-transparency 覆盖），明暗 / Ocean Glass / 减透明三档天然兼容 —— 不新造
 * 一套统计条样式，只在 components.css 给它补了容器布局与可点态两个小类。
 *
 * ## 归并逻辑是纯函数
 *
 * `buildMemoryStatsTiles()` 在 `memory-stats-model.ts`（纯 .ts，无 JSX），
 * 单测直接喂 fixture 断言五格值。**未知项显示「—」而不是 0**：
 * 旧后端不给 `stats`/`pinned` 时，"不知道"和"没有"必须分得清。
 */

import { useEffect, useState } from 'react'
import { Icon } from '../design-system/components/icons.tsx'
import type { MemoryApi, MemoryStatsModel } from '../api/memory.ts'
import { formatMoment, formatRecallAgo, type KnowledgeApi, type KnowledgeDocStats } from '../api/knowledge.ts'
import {
  buildMemoryStatsTiles,
  type KnowledgeFilterKey,
  type MemoryStatsTile,
} from './memory-stats-model.ts'

export { buildMemoryStatsTiles } from './memory-stats-model.ts'
export type { KnowledgeFilterKey, MemoryStatsTile, StatsBadge } from './memory-stats-model.ts'

export interface MemoryStatsBarProps {
  readonly memStats?: MemoryStatsModel
  readonly kbStats?: KnowledgeDocStats
  readonly loading?: boolean
  /** 点「待升级」格跳知识库并预选该 chip；不传则该格退化为普通展示。 */
  readonly onOpenKnowledge?: (opts?: { readonly category?: KnowledgeFilterKey; readonly docId?: string }) => void
}

/**
 * 记忆健康度脉冲条（m152 Lane B，2026-12）。
 *
 * 统计小卡回答的是"她记了多少"，这条细带回答的是**"记忆还活着吗"** ——
 * 近 7 天有没有新记忆、最近一次更新/召回是什么时候、257 条里有多少被想起过。
 * 旧后端不给这些字段时整条**不渲染**（`undefined`），不摆一排「暂无」占位。
 *
 * 视觉纪律：只吃 `--dshc-*` 令牌、零颜色字面量、**零 backdrop-filter**
 * —— 它贴在已经是玻璃的头条下方，再叠一层模糊就是嵌套玻璃。
 */
interface MemoryPulse {
  readonly healthy: boolean
  readonly statusText: string
  readonly lastCreatedText: string
  readonly lastCreatedTitle?: string
  readonly lastRecalledText: string
  readonly lastRecalledTitle?: string
  readonly coverageText: string
}

function pulseTime(iso: string | undefined): { readonly text: string; readonly title?: string } {
  if (iso === undefined || iso.trim().length === 0) return { text: '暂无' }
  const relative = formatRecallAgo(iso)
  const absolute = formatMoment(iso)
  return { text: relative === undefined ? absolute : `${relative}（${absolute}）`, title: absolute }
}

function buildMemoryPulse(memStats: MemoryStatsModel | undefined): MemoryPulse | undefined {
  if (memStats === undefined) return undefined
  const hasSignal =
    memStats.recent24hCreated !== undefined ||
    memStats.recent7dCreated !== undefined ||
    memStats.recent24hRecalled !== undefined ||
    memStats.lastCreatedAt !== undefined ||
    memStats.lastRecalledAt !== undefined
  if (!hasSignal) return undefined

  const recent7d = memStats.recent7dCreated ?? 0
  const recent24hRecalled = memStats.recent24hRecalled ?? 0
  const hasRecentUpdates = recent7d > 0
  const hasRecentRecalls = recent24hRecalled > 0
  const healthy = hasRecentUpdates || hasRecentRecalls
  const statusText = hasRecentUpdates && hasRecentRecalls
    ? '更新与召回正常'
    : hasRecentRecalls
      ? '近期有召回'
      : hasRecentUpdates
        ? '近期有更新'
        : '近期较安静'
  const total = Object.values(memStats.byStatus).reduce((sum, count) => sum + count, 0)
  const created = pulseTime(memStats.lastCreatedAt)
  const recalled = pulseTime(memStats.lastRecalledAt)
  const distinct = memStats.recalledDistinct
  const clampedDistinct = distinct === undefined ? undefined : (total > 0 ? Math.min(distinct, total) : distinct)
  return {
    healthy,
    statusText,
    lastCreatedText: created.text,
    ...(created.title === undefined ? {} : { lastCreatedTitle: created.title }),
    lastRecalledText: recalled.text,
    ...(recalled.title === undefined ? {} : { lastRecalledTitle: recalled.title }),
    coverageText: clampedDistinct === undefined ? '—' : `${String(clampedDistinct)} / ${String(total)} 条曾被想起`,
  }
}

export function MemoryStatsBar({ memStats, kbStats, loading, onOpenKnowledge }: MemoryStatsBarProps) {
  const tiles: readonly MemoryStatsTile[] = buildMemoryStatsTiles(memStats, kbStats)
  const pulse = buildMemoryPulse(memStats)
  return (
    <div className="dshc-statsbar" role="group" aria-label="记忆与知识库统计" {...(loading === true ? { 'data-dshc-state': 'loading' } : {})}>
      <div className="dshc-kvblocks">
        {tiles.map((tile) => {
          const inner = (
            <>
              <span className="dshc-tile__lead" aria-hidden="true">
                <Icon name={tile.icon} />
              </span>
              <div className="dshc-tile__body">
                <p className="dshc-tile__label">
                  {tile.label}
                  {tile.badges?.map((badge) => (
                    <span key={badge.label} className="dshc-badge dshc-badge--empty">
                      {badge.label} {String(badge.count)}
                    </span>
                  ))}
                </p>
                <p className="dshc-tile__value">{tile.value}</p>
              </div>
              <span className="dshc-tile__enddot" aria-hidden="true" />
            </>
          )
          if (tile.actionable === true) {
            return (
              <button
                key={tile.id}
                type="button"
                className="dshc-tile dshc-tile--action"
                data-tone={tile.tone}
                onClick={() => onOpenKnowledge?.({ category: 'upgradeable' })}
                title="跳到知识库「待升级」筛选"
              >
                {inner}
              </button>
            )
          }
          return (
            <article key={tile.id} className="dshc-tile" data-tone={tile.tone}>
              {inner}
            </article>
          )
        })}
      </div>
      {pulse === undefined ? null : (
        <div className="dshc-memory-pulse" aria-label="记忆健康度">
          <span className="dshc-memory-pulse__item" data-dshc-tone={pulse.healthy ? 'success' : 'neutral'}>
            <span className="dshc-memory-pulse__dot" aria-hidden="true" />
            <span className="dshc-memory-pulse__label">记忆状态</span>
            <span className="dshc-memory-pulse__value">{pulse.statusText}</span>
          </span>
          <span className="dshc-memory-pulse__item" {...(pulse.lastCreatedTitle === undefined ? {} : { title: pulse.lastCreatedTitle })}>
            <span className="dshc-memory-pulse__label">最近更新</span>
            <span className="dshc-memory-pulse__value">{pulse.lastCreatedText}</span>
          </span>
          <span className="dshc-memory-pulse__item" {...(pulse.lastRecalledTitle === undefined ? {} : { title: pulse.lastRecalledTitle })}>
            <span className="dshc-memory-pulse__label">最近召回</span>
            <span className="dshc-memory-pulse__value">{pulse.lastRecalledText}</span>
          </span>
          <span className="dshc-memory-pulse__item">
            <span className="dshc-memory-pulse__label">召回覆盖</span>
            <span className="dshc-memory-pulse__value">{pulse.coverageText}</span>
          </span>
        </div>
      )}
    </div>
  )
}

/**
 * 统计条的取数钩子：`memory.stats()` + `knowledge.list()` 各拉一次，失败静默降级。
 *
 * 统计条是**观测视图**：任何一侧挂了都不该把整个页面拖红 —— 显示「—」即可。
 * 外层已有数据时可以经 `memStats` / `kbStats` 传入跳过重复请求（知识库页
 * 本来就要 `list()`，直接把 stats 递过来）。
 *
 * ## m108（GLM #10）：props 递进来的 stats 必须实时镜像
 *
 * `useState(initial)` 只吃首渲染的值 —— 知识库页自己 `list()` 出的 stats 是**后到**的，
 * 之后 toggle / 删除 / 重新总结每次 `reload()` 都会换一份新对象。不跟 props 同步的话，
 * 「待升级」格会永远停在首渲染那份快照（或一直「—」），页面上改了它不跟着动。
 * 所以这里用 `useEffect` 把两侧 props 镜像进内部 state：外层给了就以外层的为准。
 */
export function useMemoryStatsBarData(options: {
  readonly memoryApi?: MemoryApi
  readonly knowledgeApi?: KnowledgeApi
  readonly memStats?: MemoryStatsModel
  readonly kbStats?: KnowledgeDocStats
}): {
  readonly memStats?: MemoryStatsModel
  readonly kbStats?: KnowledgeDocStats
  readonly loading: boolean
} {
  const needMemory = options.memStats === undefined && options.memoryApi !== undefined
  const needKnowledge = options.kbStats === undefined && options.knowledgeApi !== undefined
  const [memStats, setMemStats] = useState<MemoryStatsModel | undefined>(options.memStats)
  const [kbStats, setKbStats] = useState<KnowledgeDocStats | undefined>(options.kbStats)
  const [memPending, setMemPending] = useState(needMemory)
  const [kbPending, setKbPending] = useState(needKnowledge)

  // 外层接管（后到 / 更新）的数据照进来：不镜像 = 统计条停在第一份快照上。
  useEffect(() => {
    setMemStats(options.memStats)
  }, [options.memStats])
  useEffect(() => {
    setKbStats(options.kbStats)
  }, [options.kbStats])

  useEffect(() => {
    if (!needMemory) return
    let cancelled = false
    setMemPending(true)
    void options.memoryApi
      ?.stats()
      .then((value) => {
        if (!cancelled) setMemStats(value)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setMemPending(false)
      })
    return () => {
      cancelled = true
      // 交还名额：要么下一个 effect 跑的时候重新置 true，要么外层已接管（needXxx 翻 false）
      // —— 不在这里归还的话，loading 会永远卡在 true。
      setMemPending(false)
    }
  }, [needMemory, options.memoryApi])

  useEffect(() => {
    if (!needKnowledge) return
    let cancelled = false
    setKbPending(true)
    void options.knowledgeApi
      ?.list()
      .then((value) => {
        if (!cancelled) setKbStats(value.stats)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setKbPending(false)
      })
    return () => {
      cancelled = true
      setKbPending(false)
    }
  }, [needKnowledge, options.knowledgeApi])

  return { memStats, kbStats, loading: memPending || kbPending }
}
