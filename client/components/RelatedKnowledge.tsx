/**
 * 「相关知识」只读联想（B9 记忆 → 知识，2026-12）。
 *
 * 记忆抽屉 / 星图节点面板共用：拿记忆正文（或星体标签）去知识库做一次
 * `knowledge/search`（B8 只读端点：不做触发判定、**不追加回执**），把 top3
 * 文档标题 + 类别徽章渲染成可点行，点了跳知识库页。
 *
 * 失败静默：这个区块是"锦上添花"的联想，知识库后端是旧版本（没有 search
 * 端点 → 404）时不该在记忆页上报错，降级成一行说明即可。
 */

import { useEffect, useState } from 'react'
import type { KnowledgeApi, KnowledgeSearchHit } from '../api/knowledge.ts'
import { categoryLabelOf } from '../api/knowledge.ts'
import { Panel } from '../design-system/components/index.ts'

/** 检索词上限：contentFull 可能很长，URL 查询串塞不下也不需要全文。 */
const MAX_QUERY_CHARS = 600

export interface RelatedKnowledgeProps {
  readonly knowledgeApi: KnowledgeApi
  /** 联想源文本（记忆正文 / 星体标签）。 */
  readonly text: string
  /** 面板标题（记忆抽屉「相关知识」/ 星图「查看相关知识」）。 */
  readonly title?: string
  /** 点命中行跳知识库（panel.tsx 传导航回调）；不传则只展示不可点。 */
  readonly onOpenKnowledge?: (opts?: { readonly docId?: string }) => void
}

export function RelatedKnowledge({ knowledgeApi, text, title = '相关知识', onOpenKnowledge }: RelatedKnowledgeProps) {
  const [hits, setHits] = useState<readonly KnowledgeSearchHit[] | undefined>(undefined)

  useEffect(() => {
    const query = text.trim().slice(0, MAX_QUERY_CHARS)
    if (query.length === 0) {
      setHits([])
      return undefined
    }
    let cancelled = false
    const timer = globalThis.setTimeout(() => {
      if (!cancelled) setHits([])
    }, 5_000)
    void knowledgeApi
      .search(query, { topK: 3 })
      .then((result) => {
        if (!cancelled) setHits(result.docs)
      })
      .catch(() => {
        // 旧后端没有 search 端点 / 向量服务离线 / 网络挂了：联想缺席不该打扰记忆页
        if (!cancelled) setHits([])
      })
      .finally(() => {
        globalThis.clearTimeout(timer)
      })
    return () => {
      cancelled = true
      globalThis.clearTimeout(timer)
    }
  }, [knowledgeApi, text])

  return (
    <Panel
      title={title}
      variant="plain"
      subtitle={hits === undefined ? '联想中…' : hits.length > 0 ? `${String(hits.length)} 份` : '无'}
    >
      {hits === undefined ? (
        <p className="dshc-read__meta" role="status">正在从知识库联想相关资料…</p>
      ) : hits.length === 0 ? (
        <p className="dshc-read__meta">知识库里没有和这段记忆相关的资料。</p>
      ) : (
        <ul className="dshc-kb-related">
          {hits.map((hit) => (
            <li key={hit.docId} className="dshc-kb-related__item">
              <span className="dshc-badge dshc-badge--empty">{categoryLabelOf({ category: hit.category, source: '' })}</span>
              {onOpenKnowledge === undefined ? (
                <span className="dshc-kb-related__link" aria-disabled="true">{hit.title}</span>
              ) : (
                <button
                  type="button"
                  className="dshc-kb-related__link"
                  onClick={() => onOpenKnowledge({ docId: hit.docId })}
                  title={`匹配度 ${String(Math.round(hit.hitScore * 100) / 100)}`}
                >
                  {hit.title}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}
