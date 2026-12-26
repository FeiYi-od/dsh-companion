import type { LanguageKind } from '../../contracts/providers/language-learning.ts'
import type { NovelChapter, NovelReadingRun } from './novel-reader.ts'
import type { UnderstoodVideo } from './video-understanding.ts'
import type { createLanguageLearning, Audience } from './language-learning.ts'

type Learner = ReturnType<typeof createLanguageLearning>
type Hint = ReturnType<Learner['suggest']>
type Turn = { audience: Audience; hint?: Hint; turn: number }
export interface LanguageInput {
  text: string
  event: string
  messageId?: string
  quoteId?: string
  quotedText?: string
  speaker: string
  at: number
  // Only documents explicitly attributed to the owner or transcribed dialogue bubbles.
  pages?: readonly { name: string; kind: string; content?: string }[]
}
function boundedSet<T>(items: Map<string, T>, key: string, value: T) {
  if (items.size >= 300) items.delete(items.keys().next().value!)
  items.set(key, value)
}
export function createLanguageInputs(learner: Learner, identity: () => string, warn: () => void) {
  const pending = new Map<string, (turn: number) => void>()
  const turns = new Map<string, Turn>()
  const attempt = (fn: () => void) => { try { fn() } catch { warn() } }

  function onReading() {
    if (!learner.active('book')) return () => {}
    const token = learner.ticket()
    return (run: NovelReadingRun, chapters: readonly NovelChapter[], last: boolean) => {
      if (run.identity !== identity() || !learner.current(token)) return
      for (const chapter of chapters) {
        const kind = /漫画|条漫/u.test(run.bookTitle) ? 'comic' : 'book'
        const final = last && chapter === chapters.at(-1)
        const complete = /(?:全文完|全书完|正文完结|大结局|全文结束)[】）)]?\s*$/u.test(chapter.content.trim()) ||
          /[【(（\[](?:已完结|全本|完结)[】)）\]]/u.test(run.bookTitle)
        const serial = /连载|未完待续|待续/u.test(run.bookTitle + chapter.content.slice(-80))
        const parts = chapter.content.slice(0, 9000).match(/[\s\S]{1,1500}/gu) ?? []
        parts.forEach((text, n) => learner.observe({
          kind, key: run.bookId, title: run.bookTitle, private: run.sourceLabel === '本地 TXT', event: String(chapter.index) + '/' + n, text,
          ...(final && n === parts.length - 1 && (complete || serial) ? { end: serial ? 'serial' : 'finished' } : {}),
        }, token))
      }
    }
  }
  function onWatching() {
    if (!learner.active('video')) return () => {}
    const token = learner.ticket()
    return (item: UnderstoodVideo, page: number, total: number) => {
      if (!item.bvid || !item.recordedToHistory || !item.subtitleUsed || !item.transcript || !learner.current(token)) return
      const parts = item.transcript.slice(0, 24000).match(/[\s\S]{1,600}/gu) ?? []
      const serial = /连载|更新中|未完待续/u.test(item.title)
      parts.forEach((text, n) => learner.observe({
        kind: 'video', key: item.bvid!, title: item.title, event: String(item.cid ?? page) + '/' + n,
        text: text.replace(/\[[0-9:.,\s-]+\]/gu, '\n'),
        ...(n === parts.length - 1 && page >= total ? { end: serial ? 'serial' : 'finished' } : {}),
      }, token))
    }
  }
  function prepare(session: string, id: string, audience: Audience, samples: readonly LanguageInput[], signal?: AbortSignal) {
    if (!learner.enabled() || signal?.aborted || !samples.length) return
    const token = learner.ticket()
    boundedSet(pending, JSON.stringify([session, id]), turn => {
      if (!learner.current(token) || signal?.aborted) return
      const eligible = samples.filter(s => Number.isFinite(s.at) && s.at >= learner.since(audience.kind))
      if (!eligible.length) return
      for (const sample of eligible) {
        const recall = JSON.stringify([audience.key, sample.speaker, sample.messageId ?? sample.event])
        const add = (kind: LanguageKind, key: string, event: string, text: string, title?: string) => {
          if (!text.trim() || !learner.active(kind) || sample.at < learner.since(kind)) return
          learner.observe({ kind, key, event, text, title, recall, private: kind === 'comic', speaker: sample.speaker }, token)
        }
        add(audience.kind, audience.key, sample.event, sample.text)
        if (audience.kind !== 'owner') continue
        for (const [i, page] of (sample.pages ?? []).entries()) {
          if (!page.content) continue
          const event = sample.event + ':page:' + i
          if (page.kind === '文档' && /我写的|我的(?:稿|文章|小说|作品|作文)|我的原创/u.test(sample.text) && page.content.length >= 100)
            add('owner', audience.key, event, page.content)
          if (page.kind !== '图片' || !/漫画|条漫/u.test(sample.text)) continue
          const lines = Array.from(page.content.matchAll(/^(?:气泡|对白|对话框)\s*\d*\s*[:：]\s*[「“"]?([^”」"\n]{2,120})/gmu), m => m[1])
          const title = /《([^》]{1,36})》/u.exec(sample.text)?.[1] ?? '漫画片段'
          if (lines.length) add('comic', audience.key + (title === '漫画片段' ? sample.event : title), event, lines.join('\n'), title)
        }
      }
      const question = eligible.map(s => s.text).join('\n')
      boundedSet(turns, session, { audience, turn, hint: learner.suggest(audience, question) })
    })
  }
  return {
    onReading, onWatching, prepare,
    recall(notice: { conversation: string; senderId: string; messageId: string }) {
      attempt(() => learner.retract(JSON.stringify([notice.conversation, notice.senderId, notice.messageId])))
    },
    claim(session: string, id: string, turn: number) {
      const key = JSON.stringify([session, id])
      const accept = pending.get(key)
      pending.delete(key)
      turns.delete(session)
      if (accept) attempt(() => accept(turn))
    },
    discard(session: string, id: string) { pending.delete(JSON.stringify([session, id])) },
    hint(session: string) {
      const hint = turns.get(session)?.hint
      return hint && learner.enabled() && learner.current(hint) ? hint.text : ''
    },
    capture(session: string, n?: number) {
      const t = turns.get(session)
      if (!t || (n !== undefined && n !== t.turn)) return
      turns.delete(session)
      return (reply: string) => attempt(() => learner.delivered(t.audience, t.hint, reply))
    },
    finish(session: string) { turns.delete(session) },
    reset() { pending.clear(); turns.clear() },
  }
}
