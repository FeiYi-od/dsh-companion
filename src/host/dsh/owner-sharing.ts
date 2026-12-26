import type { DatabaseSync } from 'node:sqlite'
import type { OutboxRecord } from '../../channels/onebot11/outbox-store.ts'
import { DEFAULT_SHARE_FREQUENCY, type ShareFrequency } from '../../contracts/providers/panel-capabilities.ts'
import { safeForPrivateContext } from '../../core/memory/pipeline.ts'
import { digest, duplicateShare, groundedShare, ownerTopics, sharePrint, shareTitle, type OwnerEvidence, type SharePrint } from '../../core/proactive/owner-topics.ts'
import { DEFAULT_POLICY, scoreProactiveCandidate, type ProactiveCandidate } from '../../core/proactive/policy.ts'
import type { QueueSnapshot } from '../../core/proactive/queue.ts'
import { extractSharedLinks } from './shared-link-inbox.ts'
import { discoveryLinkId } from './discovery-share.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
type Target = Pick<ProactiveCandidate, 'platform' | 'conversationId'>
type Options = {
  now(): number
  day(ms: number): string
  ids(): { personaId: string; worldId: string }
  verified(target: Target): boolean
}
type Evaluated = { print: SharePrint; score: number }
type Check = { reason: string; match?: Evaluated }

/** One verified owner per world. Keep the quota independent of the transport and of volatile queue snapshots. */
export function createOwnerSharing(db: DatabaseSync, opt: Options) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_share_frequency (id INTEGER PRIMARY KEY CHECK(id=1), daily INTEGER NOT NULL CHECK(daily BETWEEN 1 AND 2), hours INTEGER NOT NULL CHECK(hours BETWEEN 4 AND 24));' +
    'CREATE TABLE IF NOT EXISTS companion_share_ledger (identity TEXT NOT NULL, intent TEXT NOT NULL, at_ms INTEGER NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(identity,intent));' +
    'CREATE INDEX IF NOT EXISTS companion_share_recent ON companion_share_ledger(identity,at_ms);' +
    'CREATE TABLE IF NOT EXISTS companion_share_link (identity TEXT NOT NULL, queue_id TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY(identity,queue_id));' +
    'CREATE TABLE IF NOT EXISTS companion_share_transition (id INTEGER PRIMARY KEY CHECK(id=1), cutoff INTEGER NOT NULL)')
  const identity = () => JSON.stringify(opt.ids())
  const add = db.prepare('INSERT OR IGNORE INTO companion_share_ledger VALUES (?,?,?,?,?,?)')
  const settings = () => {
    const row = db.prepare('SELECT daily,hours FROM companion_share_frequency WHERE id=1').get()
    return row ? { dailyLimit: Number(row.daily), intervalHours: Number(row.hours) } : DEFAULT_SHARE_FREQUENCY
  }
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
  function save(on: boolean, frequency?: ShareFrequency) {
    atomic(() => {
      db.prepare('INSERT OR REPLACE INTO companion_proactive_share_setting(id,enabled) VALUES (1,?)').run(Number(on))
      if (frequency) db.prepare('INSERT OR REPLACE INTO companion_share_frequency VALUES (1,?,?)').run(frequency.dailyLimit, frequency.intervalHours)
    })
  }

  // Old reflection IDs are sha256("share:" + intentKey). A source row alone means only that a draft existed.
  // Count the latest outbox state once, coalesce matching reflection rows, then use v1 totals only as a floor.
  function upgrade(records: () => readonly OutboxRecord[], snapshot?: QueueSnapshot) {
    const done = db.prepare('SELECT 1 FROM companion_share_transition WHERE id=1')
    if (done.get()) return
    const last = new Map(records().map(row => [row.intentKey, row]))
    atomic(() => {
      if (done.get()) return
      const at = opt.now(), id = identity(), today = opt.day(at)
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
      if (snapshot?.version === 1 && snapshot.dayKey === today) {
        const count = Number(db.prepare('SELECT COUNT(*) AS n FROM companion_share_ledger WHERE identity=? AND day=?').get(id, today)?.n)
        const floor = Math.min(100, Math.max(snapshot.globalCount || 0, snapshot.perContactCount?.find(([key]) => key === 'p-owner')?.[1] ?? 0))
        for (let n = count; n < floor; n++) add.run(id, 'legacy:' + n, snapshot.lastShareAtMs ?? at, today, 'legacy', '{}')
      }
      if (snapshot?.lastShareAtMs && snapshot.lastShareAtMs >= at - 7 * DAY) {
        const latest = db.prepare('SELECT max(at_ms) AS ms FROM companion_share_ledger WHERE identity=?').get(id)?.ms
        if (Number(latest ?? 0) < snapshot.lastShareAtMs) add.run(id, 'legacy:last', snapshot.lastShareAtMs,
          opt.day(snapshot.lastShareAtMs), 'cooldown', '{}')
      }
      db.exec('INSERT INTO companion_share_transition VALUES (1,0)')
    })
  }

  // A watch item tagged "chat" can also originate from the agent's own recommendations.
  // Only a matching link in the verified sender's original message proves who supplied it.
  function noteLinks(text: string, at: number, signal?: AbortSignal) {
    if (signal?.aborted || !/https?:\/\//iu.test(text) ||
        !safeForPrivateContext(text.replace(/https?:\/\/\S+/giu, '')) || /别推|不喜欢|不感兴趣|别发|不要发/u.test(text)) return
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
    const id = identity(), day = opt.day(at), frequency = settings()
    const transition = db.prepare('SELECT cutoff FROM companion_share_transition WHERE id=1').get()
    const since = Number(transition?.cutoff ?? 0)
    const history = db.prepare('SELECT at_ms,day,kind,fingerprint FROM companion_share_ledger WHERE identity=? AND at_ms>=? ORDER BY at_ms DESC')
      .all(id, at - 7 * DAY)
    const fingerprints = history.flatMap(row => row.fingerprint === '{}' ? [] : [{
      print: JSON.parse(String(row.fingerprint)) as SharePrint, sameTopicWindow: at - Number(row.at_ms) < 48 * HOUR,
    }])
    const sent = history.filter(row => row.kind !== 'chat')
    const used = sent.filter(row => row.day === day && row.kind !== 'cooldown').length
    const last = Number(sent[0]?.at_ms ?? -Infinity)
    const answer = Math.max(
      Number(db.prepare("SELECT max(at_ms) AS ms FROM companion_owner_continuity WHERE identity=? AND role='主人' AND at_ms<=?").get(id, at)?.ms ?? 0),
      Number(db.prepare("SELECT max(at_ms) AS ms FROM companion_reflection_event WHERE persona=? AND role='user' AND at_ms<=?").get(id, at)?.ms ?? 0))
    const silent = sent.filter(row => row.kind !== 'cooldown' && Number(row.at_ms) >= answer).length
    const backoff = silent >= 2 ? 48 : silent ? 24 : 0
    const reason = !transition ? '历史额度未核实，暂停分享' : !enabled() ? '主动消息开关已关闭'
      : used >= frequency.dailyLimit ? '本角色今日跨平台额度已用完'
      : at - last < frequency.intervalHours * HOUR ? '距上次主动分享不足 ' + frequency.intervalHours + ' 小时'
      : at - last < backoff * HOUR ? '主人尚未回应，间隔延长至 ' + backoff + ' 小时' : ''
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
      if (related.veto || (!related.rank && !chat)) return { reason: related.reason }
      const print = sharePrint(candidate.dedupeKey, title, related.hits, body)
      for (const row of fingerprints) {
        if (duplicateShare(print, row.print, row.sameTopicWindow))
          return { reason: '近期已聊过同一主题或相似内容' }
      }
      const scored = scoreProactiveCandidate(candidate, used, DEFAULT_POLICY.minScore)
      if (!Number.isFinite(scored.score) || scored.score < scored.threshold ||
          (candidate.shareValue ?? candidate.importance) < 0.55) return { reason: '内容不够具体，暂不分享' }
      return { reason: related.reason, match: { print, score: related.rank + scored.score } }
    }
    return { day, used, ...frequency, reason, check }
  }

  return {
    enabled, save, upgrade, inspect, noteLinks,
    replyTimes(at: number) {
      const id = identity()
      const rows = db.prepare(`WITH owner_input AS (
          SELECT at_ms FROM companion_reflection_event WHERE persona=? AND role='user' AND at_ms BETWEEN ? AND ?
          UNION SELECT at_ms FROM companion_owner_continuity WHERE identity=? AND role='主人' AND at_ms BETWEEN ? AND ?
        ) SELECT l.intent, min(i.at_ms) AS reply_at FROM companion_share_ledger l JOIN owner_input i
          ON i.at_ms>l.at_ms AND i.at_ms<=l.at_ms+?
          WHERE l.identity=? AND l.kind IN ('legacy','send') GROUP BY l.intent`)
        .all(id, at - 8 * DAY, at, id, at - 8 * DAY, at, DAY, id)
      return new Map(rows.map(row => [String(row.intent), Number(row.reply_at)]))
    },
    unlink() { db.prepare('UPDATE companion_share_transition SET cutoff=? WHERE id=1').run(opt.now()) },
    // Never hold a transaction across network or model awaits. An interrupted attempt remains charged.
    reserve(candidate: ProactiveCandidate, body: string, expectedIdentity: string) {
      if (!groundedShare(body, candidate.discoveryText ?? candidate.materialText ?? '')) return false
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
