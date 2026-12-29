import type { DatabaseSync } from 'node:sqlite'
import type { OutboxRecord } from '../../channels/onebot11/outbox-store.ts'
import type { ShareFrequency } from '../../contracts/providers/panel-capabilities.ts'
import { safeForPrivateContext } from '../../core/memory/pipeline.ts'
import { declinesShare, digest, duplicateShare, ownerTopics, sharePrint, shareTitle, type OwnerEvidence, type SharePrint } from '../../core/proactive/owner-topics.ts'
import { groundedInitiative } from './proactive-share-composer.ts'
import { adaptiveSharingDesire, DEFAULT_POLICY, scoreProactiveCandidate, type ProactiveCandidate, type ShareFeedback, type SharePersona } from '../../core/proactive/policy.ts'
import type { QueueSnapshot } from '../../core/proactive/queue.ts'
import { extractSharedLinks } from './shared-link-inbox.ts'
import { discoveryLinkId, publicVideoLink } from './discovery-share.ts'
import { purposeOf, isGreetingKey, isDiscoveryKey } from '../../core/proactive/initiative.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
type Target = Pick<ProactiveCandidate, 'platform' | 'conversationId'>
type TopicMatch = { kind: 'continue' | 'revisit' | 'blocked' | 'new'; key?: string; reason?: string; explicit?: boolean }
type Options = {
  now(): number
  day(ms: number): string
  ids(): { personaId: string; worldId: string }
  verified(target: Target): boolean
  feedback?(at: number): ShareFeedback
  match?(title: string, at: number): TopicMatch
  lastChat?(): number
  persona?(): SharePersona
}
type LedgerPrint = SharePrint & { turn?: string; purpose?: string }
type Evaluated = TopicMatch & { print: LedgerPrint; score: number }
type Check = { reason: string; match?: Evaluated }

/** One verified owner per persona/world. All verified private transports share the same ledger. */
export function createOwnerSharing(db: DatabaseSync, opt: Options) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_share_ledger (identity TEXT NOT NULL, intent TEXT NOT NULL, at_ms INTEGER NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(identity,intent));' +
    'CREATE INDEX IF NOT EXISTS companion_share_recent ON companion_share_ledger(identity,at_ms);' +
    'CREATE TABLE IF NOT EXISTS companion_share_link (identity TEXT NOT NULL, queue_id TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY(identity,queue_id));' +
    'CREATE TABLE IF NOT EXISTS companion_share_transition (id INTEGER PRIMARY KEY CHECK(id=1), cutoff INTEGER NOT NULL)')
  const identity = () => JSON.stringify(opt.ids())
  const add = db.prepare('INSERT OR IGNORE INTO companion_share_ledger VALUES (?,?,?,?,?,?)')
  // Keep draft revisions local. A preview must never write the database or enter a persisted queue snapshot.
  const drafts = new WeakMap<ProactiveCandidate, { revision: string; kind: TopicMatch['kind']; key?: string }>()
  const enabled = () => db.prepare('SELECT enabled FROM companion_proactive_share_setting WHERE id=1').get()?.enabled !== 0
  function atomic<T>(work: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function save(on: boolean, _frequency?: ShareFrequency) {
    db.prepare('INSERT OR REPLACE INTO companion_proactive_share_setting(id,enabled) VALUES (1,?)').run(Number(on))
  }

  // Old reflection IDs are sha256("share:" + intentKey). A source row alone means only that a draft existed.
  // The queue restores its own dedupe keys. Aggregate counts and old timers provide no topic evidence.
  function upgrade(records: () => readonly OutboxRecord[], _snapshot?: QueueSnapshot) {
    const done = db.prepare('SELECT 1 FROM companion_share_transition WHERE id=1')
    if (done.get()) return
    const last = new Map(records().map(row => [row.intentKey, row]))
    atomic(() => {
      if (done.get()) return
      const at = opt.now(), id = identity()
      const seen = new Set<string>()
      const source = db.prepare('SELECT identity,material FROM companion_share_source WHERE intent=?')
      const events = db.prepare("SELECT id,persona,at_ms FROM companion_reflection_event WHERE role='share' AND at_ms>=?").all(at - 7 * DAY)
      const byKey = new Map(events.map(row => [String(row.id), row]))
      for (const [key, row] of last) {
        if (!row.intent || !['proactive','life-sharing'].includes(row.intent.producedBy) || key.startsWith('conn-alert:') ||
            !['acked', 'uncertain', 'sending'].includes(row.state)) continue
        const hash = digest('share:' + key)
        const event = byKey.get(hash)
        const timestamp = Number(event?.at_ms ?? Date.parse(row.updatedAt || row.intent.createdAt))
        if (!Number.isFinite(timestamp) || timestamp < at - 7 * DAY) continue
        const info = source.get(key)
        const owner = row.intent.targetContactId === 'p-owner' || key.startsWith('share:p-owner:') || opt.verified(row.intent)
        if (!event && !owner) continue
        const persona = String(event?.persona ?? info?.identity ?? id)
        const title = String(info?.material ?? row.intent.preview ?? '')
        const print = sharePrint(key.replace(/^share:[^:]+:/u, 'share:'), title, [], row.intent.preview)
        add.run(persona, key, timestamp, opt.day(timestamp), 'legacy', JSON.stringify(print))
        seen.add(hash)
      }
      for (const row of events) {
        if (!seen.has(String(row.id))) add.run(String(row.persona), 'reflection:' + row.id, Number(row.at_ms),
          opt.day(Number(row.at_ms)), 'legacy', '{}')
      }
      db.exec('INSERT INTO companion_share_transition VALUES (1,0)')
    })
  }

  // A watch item tagged "chat" can also originate from the agent's own recommendations.
  // Only a matching link in the verified sender's original message proves who supplied it.
  function noteLinks(text: string, at: number, signal?: AbortSignal) {
    if (signal?.aborted || !/https?:\/\//iu.test(text) ||
        !safeForPrivateContext(text.replace(/https?:\/\/\S+/giu, '')) || declinesShare(text)) return
    const id = identity()
    const links = extractSharedLinks(text)
    if (!links.length) return
    db.prepare('DELETE FROM companion_share_link WHERE at_ms<?').run(at - 7 * DAY)
    for (const link of links) {
      const item = db.prepare("SELECT queue_id FROM companion_watch_queue WHERE identity=? AND canonical_key=? AND source='chat' ORDER BY created_at DESC LIMIT 1")
        .get(id, link.canonicalKey)
      if (!item) continue
      const key = String(item.queue_id)
      db.prepare('INSERT OR REPLACE INTO companion_share_link VALUES (?,?,?)').run(id, key, at)
      signal?.addEventListener('abort', () => {
        if (db.isOpen) db.prepare('DELETE FROM companion_share_link WHERE identity=? AND queue_id=? AND at_ms=?').run(id, key, at)
      }, { once: true })
    }
  }

  function signals(at: number, id: string, since: number) {
    const { personaId, worldId } = opt.ids()
    const evidence: OwnerEvidence[] = []
    const seen = new Set<string>()
    const append = (text: string, kind: OwnerEvidence['kind'], time: number) => {
      if (!text || !Number.isFinite(time) || time <= since || time > at || seen.has(text) || !safeForPrivateContext(text) ||
          /^(?:【|〔|>|引用|转发|你之前|你刚才|你发的|你说的|系统消息)/u.test(text.trim())) return
      seen.add(text)
      evidence.push({ text, kind, at: time })
    }
    // Only original user snippets. Never match generated traits, agent reactions, knowledge or share history.
    for (const row of db.prepare("SELECT text,at_ms FROM companion_owner_continuity WHERE identity=? AND role='主人' AND at_ms BETWEEN ? AND ? ORDER BY at_ms DESC LIMIT 48")
      .all(id, at - DAY, at)) append(String(row.text), 'chat', Number(row.at_ms))
    for (const row of db.prepare("SELECT topic,created_at FROM companion_platform_focus WHERE identity=? AND source='owner-chat' AND status='active' AND expires_at>? ORDER BY created_at DESC LIMIT 24")
      .all(id, at)) append(String(row.topic), 'interest', Number(row.created_at))
    for (const row of db.prepare("SELECT title,at FROM companion_activity_marks WHERE identity=? AND actor='owner' AND kind IN ('like','save') AND at>=? ORDER BY at DESC LIMIT 40")
      .all(id, new Date(at - 30 * DAY).toISOString())) append(String(row.title), 'interest', Date.parse(String(row.at)))
    const quotes = db.prepare("SELECT e.quote,m.recorded_at,p.platform,p.conversation FROM memory m " +
      "JOIN memory_evidence e ON e.memory_id=m.id JOIN platform_session p ON p.dsh_session_id=e.session_id " +
      "WHERE m.scope='contact_private' AND m.scope_owner_id='p-owner' AND p.contact_id='p-owner' AND p.kind='private' " +
      "AND m.persona_id=? AND m.world_id=? AND m.status='active' AND m.kind IN ('preference','user_fact') " +
      "AND m.archived=0 AND m.deleted_at IS NULL AND m.superseded_by IS NULL AND m.privacy_level=1 " +
      "AND m.source_kind='user_message' AND e.ev_kind='message' AND e.trust_level='user-request' " +
      "AND m.recorded_at BETWEEN ? AND ? AND (m.valid_to IS NULL OR m.valid_to>?) ORDER BY m.recorded_at DESC LIMIT 80")
      .all(personaId, worldId, Math.max(since, at - 90 * DAY), at, at)
    for (const row of quotes) {
      if (opt.verified({ platform: String(row.platform), conversationId: String(row.conversation) }))
        append(String(row.quote ?? ''), 'chat', Number(row.recorded_at))
    }
    const links = db.prepare("SELECT w.url,w.resolved_title FROM companion_share_link l JOIN companion_watch_queue w ON w.queue_id=l.queue_id " +
      "WHERE l.identity=? AND w.identity=l.identity AND l.at_ms BETWEEN ? AND ? AND w.status='watched' AND w.resolved_title IS NOT NULL LIMIT 48")
      .all(id, Math.max(since + 1, at - 7 * DAY), at)
    const titles = new Map(links.map(row => [discoveryLinkId(String(row.url)), String(row.resolved_title).trim().slice(0, 180)]))
    const topics = ownerTopics(evidence)
    return (candidate: Parameters<typeof topics>[0] & { dedupeKey?: string }) => {
      const related = topics(candidate)
      const link = /^share:discovery:\d{4}-\d\d-\d\d:([a-f0-9]{24})$/u.exec(candidate.dedupeKey ?? '')?.[1]
      if (related.veto || !link || !candidate.shareMeta?.title || titles.get(link) !== shareTitle(candidate)) return related
      return { ...related, reason: '匹配主人亲自发来的链接', rank: 4 }
    }
  }

  function inspect(at: number) {
    const id = identity(), day = opt.day(at)
    const transition = db.prepare('SELECT cutoff FROM companion_share_transition WHERE id=1').get()
    const since = Number(transition?.cutoff ?? 0)
    const history = db.prepare('SELECT intent,at_ms,day,kind,fingerprint FROM companion_share_ledger ' +
      'WHERE identity=? AND at_ms BETWEEN ? AND ? ORDER BY at_ms DESC,rowid DESC')
      .all(id, Math.max(since + 1, at - 7 * DAY), at)
    const used = history.filter(row => row.day === day && (row.kind === 'send' || row.kind === 'legacy')).length
    const fingerprints = history.flatMap(row => row.fingerprint === '{}' ? [] : [{
      at: Number(row.at_ms), key:String(row.intent), print: JSON.parse(String(row.fingerprint)) as LedgerPrint,
    }])
    const feedback = opt.feedback?.(at)
    const persona = opt.persona?.()
    const desire = adaptiveSharingDesire(feedback, persona)
    const personalDesire = adaptiveSharingDesire(feedback && {...feedback, pending:0,silent:0,
      warmth:Math.max(.5,feedback.warmth),moodDelta:0,greetingMoodDelta:0}, persona)
    const lastChat = opt.lastChat?.() ?? 0
    const personal = fingerprints.filter(row => row.print.purpose==='life' || /^share:[^:]+:(?:thread|company):/u.test(row.key))
    const lastPersonal = personal[0]?.at ?? 0
    const personalSilent = personal.filter(row => row.at>lastChat && at-row.at<DAY).length
    const discoveredToday = history.some(row => row.day===day && isDiscoveryKey(String(row.intent)) &&
      (row.kind==='send'||row.kind==='legacy'))
    const lastGreeting = fingerprints.find(row => isGreetingKey(row.key))
    const reason = !transition ? '分享历史尚未核实，暂停分享' : !enabled() ? '主动消息开关已关闭'
      : feedback?.busy || feedback?.state === '暂不打扰' ? '主人正在忙或休息，暂不打扰' : ''

    // A competing reservation or a new message invalidates the draft, even at the same millisecond.
    // Incoming messages are never interpreted here as replies or as feedback on unrelated material.
    const turn = digest(JSON.stringify([id, since,
      db.prepare("SELECT max(rowid) AS n FROM companion_owner_continuity WHERE identity=? AND role='主人' AND at_ms<=?").get(id, at)?.n,
      db.prepare("SELECT max(rowid) AS n FROM companion_reflection_event WHERE persona=? AND role='user' AND at_ms<=?").get(id, at)?.n]))
    const revision = JSON.stringify([turn, history[0]?.intent])

    // Only post-upgrade reservations have a turn fingerprint. A recent opening makes another
    // less attractive; a fresh follow-up can go straight through. Never infer mood from this log.
    const recent = fingerprints.find(row => row.print.turn && !isGreetingKey(row.key))
    const recency = recent ? 0.55 * Math.exp(-(at - recent.at) / (HOUR * (1.25 - desire / 100))) : 0
    // One strong reply can stay current across many scheduler ticks. Fade the pressure from
    // a burst of still-pending follow-ups, and clear it immediately when the owner asks again.
    const burst = feedback?.pending ? fingerprints.reduce((sum, row) =>
      !isGreetingKey(row.key) && row.print.turn === turn ? sum + 0.08 * Math.exp(-(at - row.at) / HOUR) : sum, 0) : 0
    const pressure = Math.min(0.4, Math.max(0, feedback?.silent ?? 0) * 0.09 + Math.max(0, feedback?.pending ?? 0) * 0.24)
    let match: ReturnType<typeof ownerTopics> | undefined
    function check(candidate: ProactiveCandidate, body = '', chat = false): Check {
      if (reason && !chat) return { reason }
      if (!opt.verified(candidate)) return { reason: '未核实主人私聊绑定' }
      if (!Number.isFinite(candidate.createdAtMs) || candidate.createdAtMs > at || candidate.createdAtMs <= since ||
          !((candidate.expiresAtMs ?? candidate.createdAtMs + 6 * HOUR) > at)) return { reason: '分享机会已过期' }
      const title = shareTitle(candidate)
      if (!title || !safeForPrivateContext(title) || (body && !safeForPrivateContext(body))) return { reason: '素材不适合私聊分享' }
      match ??= signals(at, id, since)
      const related = match(candidate)
      if (related.veto) return { reason: related.reason }
      const relation = opt.match?.(title, at) ?? { kind: 'new' }
      const purpose = purposeOf(candidate,relation.kind)
      const social = purpose === 'company' || purpose === 'greeting'
      // A recurring greeting is a new opportunity, not a sequel to yesterday's
      // message. Keep explicit preferences, quiet periods and actual body dedup.
      const personalContact = social || purpose==='life' || !!candidate.threadRef
      const topic:TopicMatch = personalContact && !relation.explicit ? {kind:'new'} : relation
      const fallback = purpose==='interest' && !related.rank && !chat && topic.kind==='new'
      if (fallback && !(candidate.dailyDiscovery && isDiscoveryKey(candidate.intentKey) && !discoveredToday &&
          opt.day(candidate.createdAtMs)===day && at-candidate.createdAtMs>=20*60_000)) return { reason: related.reason }
      const print = sharePrint(candidate.dedupeKey, social ? '' : title, personalContact ? [] : related.hits, body, candidate.shareMeta?.publicLink)
      if (fingerprints.some(row => duplicateShare(print, row.print))) return { reason: '近期已分享相同素材或相似内容' }
      if (!chat && candidate.dailyDiscovery && opt.day(candidate.createdAtMs)!==day)
        return { reason:'昨日见闻不跨日补发' }
      if (!chat && topic.kind!=='continue' && lastGreeting && at-lastGreeting.at<12*60_000)
        return { reason:'刚打过招呼，避免连续推送' }
      if (!chat && (purpose==='life'||candidate.threadRef) && lastPersonal && at-lastPersonal<(75+85*Math.min(4,personalSilent))*60_000)
        return {reason:'留些时间再聊下一件生活小事'}
      // Keep independent messages from arriving back-to-back while the owner is away.
      if (!chat && topic.kind!=='continue' && recent && at-recent.at<(recent.at>lastChat ? 50 : 25)*60_000)
        return {reason:'先给上轮分享留些回应空间'}
      if (topic.kind === 'blocked') return { reason: topic.reason || '上次的话题暂时没有新进展' }

      const continuing = topic.kind === 'continue'
      // News specificity (keywords, length, numbers) says nothing about
      // whether a short hello is welcome or an actual life event matters.
      const value = social ? (purpose==='greeting' ? 0.76 : 0.70) :
        purpose==='life' ? Math.max(candidate.importance,candidate.shareValue??0) : candidate.shareValue ?? candidate.importance
      if (!Number.isFinite(value) || value < 0.55 || !Number.isFinite(candidate.relevance))
        return { reason: '内容不够具体，暂不分享' }
      const sharingDesire = chat ? 1 : personalContact ? personalDesire/100 : fallback ? Math.max(.52,desire/100) : continuing ? Math.max(0.65, desire / 100) : desire / 100
      const scored = scoreProactiveCandidate({ ...candidate, shareValue: value, sharingDesire }, DEFAULT_POLICY.minScore)
      const cost = chat || personalContact ? 0 : continuing ? burst : fallback ? Math.min(.06,pressure) : recency + pressure
      if (!Number.isFinite(scored.score) || !Number.isFinite(cost) || scored.score < scored.threshold + cost)
        return { reason: cost ? '先给上轮分享留些回应空间' : '当前分享意愿较低，暂不另开话题' }

      const draft = drafts.get(candidate)
      if (body && draft && (draft.revision !== revision || draft.kind !== topic.kind || draft.key !== topic.key))
        return { reason: '来信、话题或分享记录已变化，放下原候选' }
      if (!chat && !body) drafts.set(candidate, { revision, ...topic })
      const rank = candidate.threadRef ? 2.45 : candidate.care ? 2.35 : purpose==='greeting' ? 2.6 : purpose==='company' ? 1.5 :
        purpose==='life' ? 1.6 - .1*(at-candidate.createdAtMs)/HOUR : fallback ? 1.65 : continuing ? 5 : topic.kind === 'revisit' ? Math.max(related.rank, 3) : related.rank
      return {
        reason: candidate.threadRef ? '她想接着聊之前未说完的话题' : fallback ? '今天还没有分享见闻，挑一个自己觉得有趣的细节' : candidate.care ? '顺着问候轻轻关心一句' : purpose==='greeting' ? '日程里适合打招呼的时刻' : purpose==='company' ? '有阵子没聊，想陪你说说话' :
          purpose==='life' ? '有件亲历的事想跟你说' :
          continuing ? '顺着主人正在聊的话题' : topic.kind === 'revisit' ? '之前聊过的话题有了新内容' : related.reason,
        match: { ...topic, print: { ...print, turn, purpose }, score: rank + scored.score - cost },
      }
    }
    const lastOutbound = history.find(row => !isGreetingKey(String(row.intent)) && (row.kind === 'send' || row.kind === 'legacy'))?.at_ms
    return { day, used, desire, reason, check, lastPersonal, personalSilent, personalDesire, lastOutbound: Number(lastOutbound??0) }
  }

  return {
    enabled, save, upgrade, inspect, noteLinks,
    suppliedLinks(at:number) {
      const rows=db.prepare("SELECT w.url,l.queue_id FROM companion_share_link l JOIN companion_watch_queue w ON w.queue_id=l.queue_id AND w.identity=l.identity " +
        "WHERE l.identity=? AND l.at_ms BETWEEN ? AND ? AND l.at_ms>COALESCE((SELECT cutoff FROM companion_share_transition WHERE id=1),0)")
        .all(identity(),at-7*DAY,at)
      const ids=new Set(rows.map(r=>String(r.queue_id)))
      const videos=new Set(rows.flatMap(r=>publicVideoLink(String(r.url))??[]))
      return (url:string,queueId?:string)=>!!queueId&&ids.has(queueId)||videos.has(publicVideoLink(url)??'')
    },
    unlink() { db.prepare('UPDATE companion_share_transition SET cutoff=? WHERE id=1').run(opt.now()) },
    // Never hold a transaction across network or model awaits. An interrupted attempt remains charged.
    reserve(candidate: ProactiveCandidate, body: string, expectedIdentity: string) {
      if (!groundedInitiative(body, candidate.discoveryText ?? candidate.materialText ?? '', purposeOf(candidate,'new'))) return false
      return atomic(() => {
        const at = opt.now()
        if (expectedIdentity !== identity()) return false
        const view = inspect(at)
        const { match } = view.check(candidate, body)
        if (!match) return false
        db.prepare('DELETE FROM companion_share_ledger WHERE at_ms<?').run(at - 8 * DAY)
        return !!add.run(expectedIdentity, candidate.intentKey, at, view.day, 'send', JSON.stringify(match.print)).changes
      })
    },
    failed(id: string, key: string) {
      db.prepare("DELETE FROM companion_share_ledger WHERE identity=? AND intent=? AND kind='send'").run(id, key)
    },
    mentioned(key: string, title: string, at: number) {
      const cutoff = Number(db.prepare('SELECT cutoff FROM companion_share_transition WHERE id=1').get()?.cutoff ?? 0)
      const { hits } = signals(at, identity(), cutoff)({ materialText: title })
      const print = sharePrint(key, title, hits)
      add.run(identity(), 'chat:' + key, at, opt.day(at), 'chat', JSON.stringify(print))
    },
  }
}
