import { createHash } from 'node:crypto'
import { topicQueries } from './topic-query.ts'
import { recallTopics, renderTopics } from './topic-recall.ts'
import type { RecallEvent, TopicQuery } from './continuity-types.ts'

type Batch = { identity:string; id:string; texts:string[]; quotes:string[]; signal?:AbortSignal }
type Active = { turn:number; batches:Batch[] }
const messageKey = (sid:string, id:string) => JSON.stringify([sid,id])

/** Only original, verified inbox samples enter recall. DSH prompt decoration, page
 * summaries, tool output and out-of-band instructions must not become search terms. */
export function createContinuityTurns(identity:()=>string, now:()=>number, offset:number) {
  const pending = new Map<string,Batch>()
  const active = new Map<string,Active>()
  function enqueue(sid:string, id:string, signal?:AbortSignal) {
    const key = messageKey(sid,id)
    const scope = identity()
    const batch:Batch = {
      identity:scope, id:createHash('sha256').update(JSON.stringify([scope,key])).digest('hex'),
      texts:[], quotes:[], ...(signal ? {signal} : {}),
    }
    if (pending.size >= 500) pending.delete(pending.keys().next().value!)
    pending.set(key,batch)
    return batch
  }
  function claim(sid:string,id:string,turn:number) {
    const key = messageKey(sid,id)
    const batch = pending.get(key)
    pending.delete(key)
    if (active.get(sid)?.turn !== turn) active.delete(sid)
    if (!batch || batch.identity !== identity() || batch.signal?.aborted) return
    const batches = active.get(sid)?.batches ?? []
    if (active.size >= 500) active.delete(active.keys().next().value!)
    active.set(sid,{ turn,batches:[...batches.slice(-19),batch] })
  }
  function current(sid:string, turn?:number) {
    const entry = active.get(sid)
    if (!entry || (turn !== undefined && turn !== entry.turn)) return []
    const scope = identity()
    return entry.batches.filter(b => b.identity === scope && !b.signal?.aborted)
  }
  function query(sid:string) {
    const batches = current(sid)
    const at = now()
    const raw = batches.flatMap(b=>b.texts).join('\n').slice(0,4000)
    const topics = topicQueries(raw,at,offset)
    const targeted = topics.length > 1 || topics.some(t => t.explicitTime || t.followup || t.platform || t.sourcePlatform || t.role)
    const exclude = new Set(batches.map(b=>b.id))
    const quotes = batches.flatMap(b=>b.quotes).map(q=>q.replace(/\s+/gu,'')).filter(q=>q.length >= 4)
    const identityAtClaim=identity()
    const sameTurn=()=>identityAtClaim===identity() && current(sid).length===batches.length &&
      current(sid).every((b,i)=>b===batches[i])
    const signals=batches.flatMap(b=>b.signal?[b.signal]:[])
    return {raw,topics,at,targeted,exclude,quotes,sameTurn,signals}
  }
  return {
    enqueue,claim,query,
    meta(sid:string, turn?:number) {
      const batch = current(sid,turn).at(-1)
      return batch ? { turn:batch.id } : {}
    },
    discard(sid:string,id:string) { pending.delete(messageKey(sid,id)) },
    finish(sid:string) { active.delete(sid) },
    clear() { active.clear(); pending.clear() },
  }
}

export function renderContinuity(
  search:{topics:TopicQuery[];at:number;exclude:Set<string>;quotes:string[]},
  history:RecallEvent[], offset:number,
) {
  const events = history.filter(e => !e.turn || !search.exclude.has(e.turn))
  // A quote can boost an existing, independently verified event, never add evidence.
  for (const quote of search.quotes) {
    const matches = events.filter(e=>e.text.replace(/\s+/gu,'') === quote)
    if (matches.length === 1) events[events.indexOf(matches[0]!)] = {...matches[0]!,quoted:true}
  }
  const hits = recallTopics(events,search.topics,search.at)
  // Keep positions even when the first or middle question has no evidence.
  const ordered = search.topics.map(query=>hits.find(h=>h.query===query) ?? {query,events:[],ambiguous:false})
  const missing = ordered.flatMap((hit,i)=>hit.events.length ? [] : [i+1])
  const rows = renderTopics(ordered,offset)
  const instruction = search.topics.length > 1
    ? '本轮有多个话题，按来信顺序分别回应，保留每个问题的时间、人物和出处。未命中的问题也要回应，缺少依据就简短确认，不能借用另一话题的记录。'
    : ''
  const noEvidence = instruction && missing.length ? '没有找到私聊记录的话题序号为 '+missing.join('、')+'。' : ''
  return [instruction,noEvidence,rows].filter(Boolean).join('\n')
}
