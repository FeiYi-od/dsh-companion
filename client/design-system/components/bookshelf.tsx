/**
 * 书架（2026-11-09 三色版）。
 *
 * ## 颜色 = 可遗忘程度
 *
 * 用户指定三种等级三种颜色：
 * ```
 * 黑  world  基本世界观   现代/未来/西幻/仙侠常识 —— 永远记得
 * 红  skill  人物知识     程序员的编程知识、考古学家的考古学知识 —— 会忘细节
 * 绿  misc   闲杂知识     读过的一本书、追过的一部番 —— 会忘干净
 * ```
 * 这不是装饰。她在检索时对三者有不同权重（`knowledge-tier.ts` 的
 * `tierFactor`：1.0 / 0.72 / 0.45），所以书架上的颜色**就是**她记得多牢。
 *
 * ## 为什么高度统一了
 *
 * 上一版按字数开根号算高度（76-156px），想表达"厚度"。
 * 但用户要的是「不同字数的书本高度一致，只在下方标字数区分」——
 * 因为混着高度和颜色两套编码，反而看不出重点：**等级比字数重要**。
 * 现在所有书一样高，字数只写在底部，颜色承担全部语义。
 */

import { useMemo, type JSX } from 'react'

import { type KnowledgeTier, TIER_META } from '../../../src/core/knowledge/knowledge-tier.ts'

export interface ShelfBook {
  readonly docId: string
  readonly title: string
  readonly charCount: number
  readonly chunkCount: number
  readonly enabled: boolean
  /** 知识等级（2026-11-09）。缺省按 `misc` 处理。 */
  readonly tier?: KnowledgeTier
  readonly kind?: string
  readonly source?: string
}

export interface BookshelfProps {
  readonly books: readonly ShelfBook[]
  readonly onSelect?: (docId: string) => void
  readonly selectedId?: string
}

/** 字数缩写：12345 → 1.2万。 */
function humanChars(count: number): string {
  if (count >= 10_000) {
    const wan = count / 10_000
    return wan >= 10 ? `${String(Math.round(wan))}万` : `${wan.toFixed(1)}万`
  }
  return String(count)
}

/** 统一书脊高度 —— 所有书一样高，等级靠颜色区分。 */
const SPINE_HEIGHT = 136

/** 等级排序权重：黑（世界观）→ 红（人物）→ 绿（闲杂）。 */
const TIER_ORDER: Readonly<Record<KnowledgeTier, number>> = {
  world: 0,
  skill: 1,
  misc: 2,
}

export function Bookshelf(props: BookshelfProps): JSX.Element {
  /*
   * 排序（2026-11-09）。
   *
   * 用户要求：「黑色放最前面，然后红色，最后绿色，加入新知识就重新排序」。
   *
   * 用 `useMemo` 依赖 `props.books` 而不是排序一次就固定 —— 挂载新文档后
   * `docs` 数组会换一个新引用，这里就会重排。同等级内保持后端给的顺序
   * （后端按 addedAt 排，所以新加的在后），不做二次排序。
   */
  const books = useMemo(
    () =>
      [...props.books].sort(
        (a, b) => TIER_ORDER[a.tier ?? 'misc'] - TIER_ORDER[b.tier ?? 'misc'],
      ),
    [props.books],
  )

  if (books.length === 0) {
    return <p className="dshc-shelf__empty">书架是空的。上传一份文件，或者从常识包里挑几个装上。</p>
  }

  return (
    <div className="dshc-shelf" role="list">
      {books.map((book) => {
        const tier: KnowledgeTier = book.tier ?? 'misc'
        const meta = TIER_META[tier]
        const selected = props.selectedId === book.docId
        return (
          <button
            key={book.docId}
            type="button"
            role="listitem"
            className="dshc-shelf__book"
            data-tier={tier}
            data-selected={selected ? 'true' : 'false'}
            data-disabled={book.enabled ? 'false' : 'true'}
            style={{ blockSize: `${String(SPINE_HEIGHT)}px` }}
            title={`${book.title}\n${meta.label} · ${meta.purpose}\n${String(book.charCount)} 字 · ${String(book.chunkCount)} 段${book.enabled ? '' : '（已停用）'}`}
            onClick={() => props.onSelect?.(book.docId)}
          >
            {/* 顶部色带：三种等级三种颜色，是她"记得多牢"的唯一可视编码 */}
            <span className="dshc-shelf__accent" aria-hidden="true" />
            {/* 竖排书名 */}
            <span className="dshc-shelf__title">{book.title}</span>
            {/* 底部：字数 + 等级缩写 */}
            <span className="dshc-shelf__meta">
              <span className="dshc-shelf__chars">{humanChars(book.charCount)}字</span>
              <span className="dshc-shelf__tier-dot" aria-label={meta.label} />
            </span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * 等级图例（2026-11-09）。
 *
 * 三种颜色不能没有说明 —— 第一次看到书架的人会问「为什么有黑有红有绿」。
 * 图例直接把「颜色 = 忘不忘得掉」这件事写在书下面。
 */
export function ShelfLegend(): JSX.Element {
  return (
    <div className="dshc-shelf-legend">
      {(['world', 'skill', 'misc'] as const).map((tier) => (
        <span key={tier} className="dshc-shelf-legend__item">
          <span className="dshc-shelf-legend__swatch" data-tier={tier} aria-hidden="true" />
          {TIER_META[tier].label}
          <span style={{ opacity: 0.7 }}>· {TIER_META[tier].purpose.split(' —— ')[0]}</span>
        </span>
      ))}
    </div>
  )
}