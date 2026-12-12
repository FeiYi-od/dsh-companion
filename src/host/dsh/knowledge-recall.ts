/**
 * 知识库 · 运行时召回（把四层接到真实对话上）。
 *
 * ## 为什么需要这一层
 *
 * `knowledge-chunk` / `retrieve` / `trigger` / `inject` 四个纯函数层已经能跑了，
 * 但它们在面板里只能"手动点一下"。要让知识库在真实对话里生效，必须解决
 * **三个宿主约束**：
 *
 * ```
 * ① `systemPrompt.section()` 的 provider 是**同步**的
 *    → 不能在 resolve 里读盘或 await
 *    → 段必须先算好：chunks 常驻内存，检索是纯函数，所以同步可行
 *
 * ② `AssembleContext` 里**没有用户消息**（只有 scope / signal）
 *    → 判定「这轮要不要查」需要那句话
 *    → 只能从 `session/event` 的 `user/message` 事件里先捕获，按 session 存快照
 *
 * ③ 用户消息来源有三种：真人 / `agent.inject()` / goal 续轮
 *    → 只有真人那种该触发知识库检索
 *    → 靠 `source.kind` 区分（注入是插件自己塞的，去查书没有意义）
 * ```
 *
 * ## 数据流
 *
 * ```
 * session/event(user/message)   → 记下该 session 最近一句人话
 * system-prompt/assemble        → 同步：判定 → 检索 → 注入 → 拼进 memoryRecall 段
 * （异步，不阻塞）                → 写回执
 * ```
 *
 * ## 回执为什么要异步
 *
 * 注入必须同步完成（宿主签名限制），但写盘不必 —— 让它在 `queueMicrotask` 里
 * 落地，失败只记日志。**回执是观测手段，不该成为回复链路的故障点。**
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

import { chunkDocument, type KnowledgeChunk } from '../../core/knowledge/knowledge-chunk.ts'
import { bigramJaccard, plainChunkText } from '../../core/knowledge/knowledge-display.ts'
import {
  retrieveKnowledge, type KnowledgeHit, type RetrieveContext, type RetrieveOptions, type RetrieveResult,
} from '../../core/knowledge/knowledge-retrieve.ts'
import { buildVocabulary, judgeKnowledgeTrigger, type TriggerVerdict } from '../../core/knowledge/knowledge-trigger.ts'
import { injectKnowledgeDual, injectKnowledgeDualV2 } from '../../core/knowledge/knowledge-inject.ts'
import { isExperientialDoc, knowledgeMemorySummary, mountDocument, type FullTextOptions, type KnowledgeDocRecord, type KnowledgeStore } from './knowledge-store.ts'

/** 一个 session 最近一句真人消息。 */
interface SessionSnapshot {
  readonly text: string
  readonly atMs: number
  active: boolean
  lastSearch?: { readonly query: string; readonly atMs: number; readonly version: number; readonly scope: string; readonly outcome: RecallOutcome }
  outcome?: { readonly version: number; readonly scope: string; readonly value: RecallOutcome }
}

/** 召回结果：注入文本 + 本次判定的完整痕迹（供观测）。 */
export interface RecallOutcome {
  readonly text: string
  readonly verdict: TriggerVerdict
  readonly result: RetrieveResult | undefined
  readonly latencyMs: number
}

export interface KnowledgeRecallOptions {
  readonly store: KnowledgeStore
  /** 人设里的知识缺口（`knowledgeBoundary.unknown`）。 */
  readonly personaGaps?: () => readonly string[]
  /** undefined inherits all documents; an empty list suppresses recall. */
  readonly docIdsForSession?: (sessionId: string) => readonly string[] | undefined
  readonly log?: (level: 'info' | 'warn', message: string) => void
  /**
   * 本次真正注入的文档 ID（2026-12 · A1a）。
   *
   * 在 `queueMicrotask` 里异步回调，失败只记日志 —— 召回统计不该阻塞回复。
   */
  readonly onInjected?: (docIds: readonly string[]) => void
}

/** `recall()` 的第二个参数（2026-12 · A1a）：既能是老调用点传的毫秒数，也能是选项对象。 */
export interface RecallOptions {
  /** 当前时间（毫秒）。老调用点的 `recall(session, Date.now())` 仍然有效。 */
  readonly nowMs?: number
  /**
   * 已经通过别的渠道注入过的文本（比如同一轮里前面一段已经贴过的记忆）。
   *
   * 和这些文本高度重复（二元组 Jaccard ≥ 0.6）的命中会被剔掉，
   * 并记进 `result.skipped`，面板上能解释"为什么少了一条"。
   */
  readonly excludeTexts?: readonly string[]
}

/** 判重阈值：字符二元组 Jaccard ≥ 0.6 视为"同一段话换个说法"。 */
const EXCLUDE_SIMILARITY = 0.6

export interface KnowledgeRecall {
  /** 从 `user/message` 事件内容里提取纯文本并记录（只记真人消息）。 */
  observeUserMessage(sessionId: string, content: readonly ContentBlock[], sourceKind: string): void
  finishTurn(sessionId: string): void
  /**
   * 同步召回：给这一轮组装系统提示用。
   *
   * **必须同步**（宿主 section provider 签名就是同步）。内部不读盘、不 await。
   */
  recall(sessionId: string | undefined, options?: RecallOptions | number): RecallOutcome | undefined
  /** 重新加载 chunks（挂载 / 删除 / 启停后用）。 */
  refresh(): Promise<void>
  refreshMemoryStats(): Promise<void>
  /** 当前缓存的段数（面板/排障用）。 */
  stats(): { readonly chunks: number; readonly docs: number; readonly vocabulary: number }
  /**
   * 诊断快照（2026-11-09）。
   *
   * 回答一个只有运行时才能回答的问题：「接线到底通没通」。
   * 光看启动日志只能知道缓存加载了，**看不出这一轮会不会真的注入** ——
   * 而"会话快照有没有、判定结果是什么、注入了多少字"才是关键。
   *
   * 返回最近 N 个会话的快照（含最近一句消息的前 60 字，不返回全文：
   * 这是排障视图，不该把聊天内容整段暴露在诊页面）。
   */
  diagnose(limit?: number): {
    readonly chunks: number
    readonly docs: number
    readonly vocabulary: number
    readonly sessions: readonly {
      readonly sessionId: string
      readonly hasMessage: boolean
      readonly messagePreview: string
      readonly ageMs: number
      readonly lastQuery: string
    }[]
  }
  /** 清空所有 session 快照（测试用）。 */
  reset(): void
}

/** 运行时和面板共用检索与提示词拼装。 */
export function searchKnowledge(input: {
  readonly query: string
  readonly docs: readonly KnowledgeDocRecord[]
  readonly chunks: readonly KnowledgeChunk[]
  readonly options?: RetrieveOptions
  /** 本轮触发方式和记忆强度的计算时间。 */
  readonly context?: RetrieveContext
}) {
  const result = retrieveKnowledge(input)
  /* 和 recall() 保持同一套经验段口令：回复里提到的经历必须走【她经历过的事】。 */
  const experientialDocIds = new Set(input.docs.filter((doc) => isExperientialDoc(doc)).map((doc) => doc.docId))
  return {
    result,
    injected: experientialDocIds.size === 0 ? injectKnowledgeDual(result) : injectKnowledgeDualV2(result, { experientialDocIds }),
  }
}

/**
 * 剔掉「和已注入内容高度重复」的命中（2026-12 · A1a）。
 *
 * 同一轮里前面一段已经贴过的东西，不必在资料段再贴一遍 ——
 * 既浪费预算，也会让她把同一件事说两遍。
 * 被剔掉的记进 `skipped`，面板上能解释"为什么少了一条"。
 */
function dropSimilar(
  searched: { readonly result: RetrieveResult; readonly injected: { readonly text: string; readonly injectedIds: readonly string[] } },
  excludeTexts: readonly string[],
  /**
   * 属于「她经历过的事」的文档。**必须回传给注入层**：
   * 去重只该改变"带哪些段"，不该顺带把经历段整段删掉 ——
   * 那样每个带了 excludeTexts 的普通对话轮次都会少掉【她经历过的事】。
   */
  experientialDocIds?: ReadonlySet<string>,
): { readonly result: RetrieveResult; readonly injected: { readonly text: string; readonly injectedIds: readonly string[] } } {
  const kept: KnowledgeHit[] = []
  const skipped = [...searched.result.skipped]
  for (const hit of searched.result.hits) {
    const plain = plainChunkText(hit.chunk.text)
    if (excludeTexts.some((text) => bigramJaccard(plain, plainChunkText(text)) >= EXCLUDE_SIMILARITY)) {
      skipped.push({ chunkId: hit.chunk.chunkId, why: '与已注入的记忆重复' })
      continue
    }
    kept.push(hit)
  }
  if (kept.length === searched.result.hits.length) return searched
  const result: RetrieveResult = {
    ...searched.result,
    hits: kept,
    totalChars: kept.reduce((sum, hit) => sum + hit.chunk.charCount, 0),
    skipped,
  }
  return {
    result,
    injected: experientialDocIds === undefined || experientialDocIds.size === 0
      ? injectKnowledgeDual(result)
      : injectKnowledgeDualV2(result, { experientialDocIds }),
  }
}

/** Limit both the trigger vocabulary and retrieval corpus to eligible documents. */
export function selectKnowledgeDocuments(
  docs: readonly KnowledgeDocRecord[],
  chunks: readonly KnowledgeChunk[],
  selection?: readonly string[],
) {
  const allowed = selection === undefined ? undefined : new Set(selection)
  const selected = docs.filter((doc) => doc.enabled && (allowed === undefined || allowed.has(doc.docId)))
  const ids = new Set(selected.map(({ docId }) => docId))
  const visibleChunks = chunks.filter((chunk) => ids.has(chunk.docId))
  return { docs: selected, chunks: visibleChunks, vocabulary: buildVocabulary(visibleChunks) }
}

const MAX_SESSION_SNAPSHOTS = 512
const MAX_PENDING_AGE_MS = 15 * 60_000

/** 从 ContentBlock 数组里拼出纯文本（只要 `type === 'text'` 的块）。 */
export function textOfContent(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string' && text.length > 0) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * 创建召回器。
 *
 * ## 为什么 chunks 要常驻内存
 *
 * 宿主不允许异步 resolve。如果每轮都去读盘，就只能在 resolve 里同步读文件 ——
 * 那是阻塞 IO，几十毫秒的卡顿会直接体现在回复延迟上。
 *
 * chunks 的体积可控（切段后每段 25-800 字，一个中型文档几万字 → 几十到几百 KB），
 * 常驻内存换来的同步检索是值得的。挂载/删除时 `refresh()` 即可。
 */
export function createKnowledgeRecall(options: KnowledgeRecallOptions): KnowledgeRecall {
  const log = options.log ?? (() => undefined)

  /** 段缓存（常驻）。 */
  let chunks: readonly KnowledgeChunk[] = []
  /** 文档元数据缓存。 */
  let docs: readonly KnowledgeDocRecord[] = []
  /** 触发词表（从 chunks 汇总，也常驻）。 */
  let vocabulary: readonly string[] = []
  /** 缓存版本：每次 refresh +1，让 session 快照知道"库变了"。 */
  let version = 0

  /** per-session 快照。 */
  const sessions = new Map<string, SessionSnapshot>()
  const finishTurn = (sessionId: string): void => {
    const snapshot = sessions.get(sessionId)
    if (snapshot !== undefined) {
      snapshot.active = false
      delete snapshot.outcome
    }
  }

  return {
    observeUserMessage(sessionId, content, sourceKind) {
      /*
       * 只记真人消息。
       *
       * `agent.inject()` 塞的是文件变更通知、AGENTS.md、skill 内容、cron 提醒 ——
       * 那些也会走 `user/message` 事件（宿主把它们都投影成 user 角色），
       * 但它们不是"用户说了什么"，拿去判定「要不要查资料」会误触发。
       */
      const text = sourceKind === 'user' ? textOfContent(content) : ''
      if (text.length === 0) {
        finishTurn(sessionId)
        return
      }
      const previous = sessions.get(sessionId)
      sessions.delete(sessionId)
      if (sessions.size >= MAX_SESSION_SNAPSHOTS) {
        const oldest = sessions.keys().next().value
        if (oldest !== undefined) sessions.delete(oldest)
      }
      sessions.set(sessionId, {
        text,
        atMs: Date.now(),
        active: true,
        ...(previous?.lastSearch === undefined ? {} : { lastSearch: previous.lastSearch }),
      })
    },

    finishTurn,

    recall(sessionId, recallOptions) {
      const startedAt = Date.now()
      if (chunks.length === 0) return undefined

      // 老调用点传的是毫秒数，新调用点传选项对象 —— 两种都要认。
      const opts: RecallOptions = typeof recallOptions === 'number' ? { nowMs: recallOptions } : recallOptions ?? {}
      const excludeTexts = (opts.excludeTexts ?? []).filter((text) => text.trim().length > 0)

      const snapshot = sessionId === undefined ? undefined : sessions.get(sessionId)
      /*
       * 没有会话快照（比如系统提示在用户消息之前就被组装了一次）时，
       * **不猜**。宁可这一轮不注入，也不要用上一轮的旧消息去检索 ——
       * 那会把"她答非所问"变成"她答的是上一题的资料"。
       */
      const now = opts.nowMs ?? Date.now()
      if (snapshot === undefined || !snapshot.active || now - snapshot.atMs > MAX_PENDING_AGE_MS) return undefined
      // 宿主会在一次组装中调用多个 section provider，避免后一段看不到同轮引用。
      const selection = sessionId === undefined ? undefined : options.docIdsForSession?.(sessionId)
      const scope = selection === undefined ? '*' : selection.join(',')
      /*
       * 缓存复用（2026-12 · A1a）：带了 excludeTexts 时不走缓存。
       *
       * 缓存里是"这一轮正常召回"的结果，没有做过本轮的去重 ——
       * 直接返回它就等于把要求剔掉的命中又贴了回去。
       */
      if (excludeTexts.length === 0 && snapshot.outcome?.version === version && snapshot.outcome.scope === scope) {
        return snapshot.outcome.value
      }
      const lastSearch = snapshot.lastSearch?.version === version && snapshot.lastSearch.scope === scope ? snapshot.lastSearch : undefined
      const corpus = selection === undefined ? { docs, chunks, vocabulary } : selectKnowledgeDocuments(docs, chunks, selection)
      const verdict = judgeKnowledgeTrigger({
        message: snapshot.text,
        vocabulary: corpus.vocabulary,
        documentTitles: corpus.docs.map((doc) => doc.title),
        enabled: selection === undefined || corpus.docs.length > 0,
        personaGaps: options.personaGaps?.() ?? [],
        ...(lastSearch === undefined ? {} : { lastQuery: lastSearch.query, lastQueryAgeMs: now - lastSearch.atMs }),
      })

      /*
       * 经历段只收「她经历过的事」—— 她自己看过、读过、主动查过的那些。
       * 手册、人物设定、用户上传的资料仍然走普通资料段。
       *
       * 放在 skip 分支之前，是因为复用上一轮结果时也要按同一套口令重新注入；
       * 否则"同一话题的第二次提问"会悄悄丢掉经历段。
       */
      const experientialDocIds = new Set(corpus.docs.filter((doc) => isExperientialDoc(doc)).map((doc) => doc.docId))
      const injectFor = (target: RetrieveResult) => experientialDocIds.size === 0
        ? injectKnowledgeDual(target)
        : injectKnowledgeDualV2(target, { experientialDocIds })

      if (verdict.kind === 'skip') {
        const reused = verdict.reason === 'same-topic' ? lastSearch?.outcome : undefined
        const previous = reused?.result
        // 复用的上一轮结果同样要过本轮的排除规则，不能原样贴回来。
        const filtered = previous === undefined || excludeTexts.length === 0
          ? undefined
          : dropSimilar({ result: previous, injected: injectFor(previous) }, excludeTexts, experientialDocIds)
        const outcome = {
          text: filtered?.injected.text ?? reused?.text ?? '',
          verdict,
          result: filtered?.result ?? previous,
          latencyMs: Date.now() - startedAt,
        }
        if (excludeTexts.length === 0) snapshot.outcome = { version, scope, value: outcome }
        return outcome
      }

      /*
       * 语境一并交给检索（2026-12 · A1a）：
       * 「她想起了什么」和「用户直接问」的排序不该一样。
       */
      const searched = searchKnowledge({
        query: verdict.query,
        chunks: corpus.chunks,
        docs: corpus.docs,
        context: { trigger: verdict.trigger, nowMs: now },
      })
      const { result, injected } = excludeTexts.length === 0
        ? searched
        : dropSimilar(searched, excludeTexts, experientialDocIds)

      const outcome = { text: injected.text, verdict, result, latencyMs: Date.now() - startedAt }
      /*
       * 带了 excludeTexts 的那次结果**不进缓存**：
       * 它是"这一轮额外做了去重"的产物，缓存下来会让下一轮同一句话
       * 莫名其妙少掉几条命中（而那一轮并没有要排除什么）。
       */
      if (excludeTexts.length === 0) snapshot.outcome = { version, scope, value: outcome }
      snapshot.lastSearch = { query: verdict.query, atMs: now, version, scope, outcome }

      /*
       * 用**最终**注入结果的 ids。
       *
       * 之前这里读的是 `searched.injected`（去重/经历段之前的那一份），
       * 于是经历过的事虽然贴进了提示，却不会被记进 onInjected 和回执 ——
       * 面板上「这段资料被用过几次」永远比实际少。
       */
      const injectedIds = injected.injectedIds
      queueMicrotask(() => {
        if (options.onInjected === undefined) return
        try {
          // 注入的是 chunkId（`<docId>-c<n>`），统计要的是 docId。
          const docIds = [...new Set(injectedIds.map((chunkId) => chunkId.replace(/-c\d+$/u, '')))]
            .filter((docId) => docId.length > 0)
          if (docIds.length > 0) options.onInjected(docIds)
        } catch (error: unknown) {
          log('warn', `注入回调失败：${error instanceof Error ? error.message : String(error)}`)
        }
      })

      /*
       * 回执异步落盘。
       *
       * 不 await：注入已经算完，回复不该等一个观测记录写完。
       * 失败只记日志 —— 回执是给人看的，不是给对话用的。
       */
      queueMicrotask(() => {
        void options.store
          .appendReceipt({
            atIso: new Date().toISOString(),
            origin: 'dialogue',
            trigger: verdict.trigger,
            query: verdict.query,
            hits: result.hits.map((hit) => ({
              chunkId: hit.chunk.chunkId,
              score: hit.score,
              chars: hit.chunk.charCount,
              injected: injected.injectedIds.includes(hit.chunk.chunkId),
            })),
            truncated: result.truncated,
            totalChars: result.totalChars,
            latencyMs: Date.now() - startedAt,
            skipped: result.skipped,
          })
          .catch((error: unknown) => {
            log('warn', `回执写入失败：${error instanceof Error ? error.message : String(error)}`)
          })
      })

      return outcome
    },

    async refresh() {
      const { docs: nextDocs, chunks: nextChunks } = await options.store.readSnapshot()
      const selected = selectKnowledgeDocuments(nextDocs, nextChunks)
      docs = selected.docs
      chunks = selected.chunks
      vocabulary = selected.vocabulary
      version += 1
      log('info', `知识库缓存刷新：${String(nextDocs.length)} 份文档 / ${String(nextChunks.length)} 段 / ${String(vocabulary.length)} 个触发词（v${String(version)}）`)
    },

    async refreshMemoryStats() {
      const current = new Map((await options.store.listDocs()).map((doc) => [doc.docId, doc]))
      docs = docs.map((doc) => {
        const stats = current.get(doc.docId)
        return stats === undefined ? doc : { ...doc, recallCount: stats.recallCount ?? 0, ...(stats.lastRecalledAt === undefined ? {} : { lastRecalledAt: stats.lastRecalledAt }) }
      })
    },

    stats() {
      return { chunks: chunks.length, docs: docs.length, vocabulary: vocabulary.length }
    },

    diagnose(limit = 10) {
      const nowMs = Date.now()
      const sessionViews = [...sessions.entries()]
        .sort((a, b) => b[1].atMs - a[1].atMs)
        .slice(0, limit)
        .map(([sessionId, snapshot]) => ({
          sessionId,
          hasMessage: snapshot.text.length > 0,
          messagePreview: snapshot.text.slice(0, 60),
          ageMs: nowMs - snapshot.atMs,
          lastQuery: snapshot.lastSearch?.query ?? '',
        }))
      return { chunks: chunks.length, docs: docs.length, vocabulary: vocabulary.length, sessions: sessionViews }
    },

    reset() {
      sessions.clear()
    },
  }
}

/**
 * 把一段文本挂成知识库文档（导入文档 / 小说提取共用）。
 *
 * 抽出来是因为「挂载」在三个地方都要用：面板上传、导文档、小说提取。
 * 三处各写一遍切段 + 落盘逻辑，迟早会分叉。
 */
export async function importKnowledgeText(
  store: KnowledgeStore,
  input: {
    readonly source: string
    readonly text: string
    readonly title?: string
    readonly note?: string
  },
): Promise<KnowledgeDocRecord> {
  const { createHash } = await import('node:crypto')
  const hash = createHash('sha1').update(input.text).digest('hex').slice(0, 8)
  const docId = `doc-${hash}`
  return mountDocument(store, {
    docId,
    title: input.title ?? input.source.replace(/\.[^.]+$/, ''),
    source: input.source,
    kind: input.source.endsWith('.md') ? 'markdown' : 'text',
    text: input.text,
    ...(input.note === undefined ? {} : { note: input.note }),
  }, chunkDocument)
}

export interface KnowledgeSearchInput extends FullTextOptions {
  readonly docId?: string
  readonly fullText?: boolean
}

export function createKnowledgeSearch(
  store: KnowledgeStore,
  options: { readonly now?: () => number; readonly onRecall?: () => Promise<void> } = {},
) {
  return async (input: KnowledgeSearchInput, docIds?: readonly string[]) => {
    const nowMs = options.now?.() ?? Date.now()
    if (input.docId !== undefined) {
      const docs = await store.listDocs()
      if (!docs.some((doc) => doc.docId === input.docId && doc.enabled && (docIds?.includes(doc.docId) ?? true))) {
        return { ok: false as const, reason: '未找到可召回的资料' }
      }
      const result = await store.readFullText(input.docId, input)
      if (!result.ok) return result
      await store.recordRecall(input.docId, 'deep', nowMs)
      await options.onRecall?.()
      const updated = (await store.listDocs()).find((doc) => doc.docId === input.docId)
      if (updated === undefined) return result
      const { recallCount, lastRecalledAt, memoryStrength } = knowledgeMemorySummary(updated, nowMs)
      return { ...result, recallCount, lastRecalledAt, memoryStrength }
    }

    const query = input.query?.trim()
    if (input.fullText || !query) return { ok: false as const, reason: '请提供检索词，或指定要深入召回的 docId' }
    const snapshot = await store.readSnapshot()
    const { docs, chunks } = selectKnowledgeDocuments(snapshot.docs, snapshot.chunks, docIds)
    const { hits } = retrieveKnowledge({ query, docs, chunks, context: { nowMs }, options: { topK: 6, budgetChars: 1800 } })
    const matched = new Map<string, KnowledgeHit>()
    for (const hit of hits) if (!matched.has(hit.chunk.docId)) matched.set(hit.chunk.docId, hit)
    if (matched.size > 0) {
      await store.bumpDocStats([...matched.keys()], new Date(nowMs).toISOString())
      await options.onRecall?.()
    }
    const updated = new Map((matched.size === 0 ? [] : await store.listDocs()).map((doc) => [doc.docId, doc]))
    return {
      ok: true as const,
      docs: [...matched].flatMap(([docId, hit]) => {
        const doc = updated.get(docId)
        if (!doc?.enabled) return []
        return [{ docId, title: doc.title, source: doc.source, hitScore: hit.score,
          excerpt: plainChunkText(hit.chunk.text), ...knowledgeMemorySummary(doc, nowMs) }]
      }),
    }
  }
}
