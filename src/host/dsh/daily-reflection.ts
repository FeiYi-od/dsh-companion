import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

type Role = 'user' | 'assistant' | 'share' | 'failure'
type Event = { persona: string; scope: string; at: number; id: string; role: Role; text: string }
type Tick = {
  persona: string; scope: string; at: number; day: string
  openTopics: readonly { kind: string; text: string; status: string }[]
  generate?: (prompt: string) => Promise<string>
}
type Reflection = {
  day: string; summary: string; findings: string[]; guidance: string[]
  active: boolean; source: 'model' | 'rules'
}

const DAY = 86_400_000
const HISTORY = 30
const MAX_FOCUS = 2
const tips = {
  delivery: '涉及发送结果时先核对回执，未确认就说明不确定，避免重复补发。',
  repeat: '先看最近说过的内容，重复处只补充新信息。',
  pace: '主动分享留些间隔，等对方回应再续聊，不催回复。',
  brief: '先简短回答当前问题，按对方需要再展开。',
  ask: '一次只问一个必要的问题，给对方留出回应空间。',
  topic: '先回应当前内容，再判断是否适合接回未完话题。不要催促或假定已经完成。',
}
type Focus = keyof typeof tips
const isFocus = (value: unknown): value is Focus => typeof value === 'string' && Object.hasOwn(tips, value)
const owner = (persona: string, scope: string) => scope === 'owner' && typeof persona === 'string'
  && !!persona.trim() && !persona.includes('\0')
const validTime = (at: number) => Number.isSafeInteger(at) && at >= 0 && at < Date.UTC(9999, 11, 31)
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const normalized = (s: string) => s.slice(0, 4096).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{C}]/gu, '')

function pending(topics: Tick['openTopics']) {
  const keys = new Set<string>()
  for (const { kind, text, status } of topics) {
    if (!/^(open|pending|active|waiting|unresolved|in_progress|deferred|promised|未完成|待跟进)$/iu.test(status)) continue
    const body = normalized(text)
    if (body) keys.add(hash(JSON.stringify([kind, body])))
  }
  return { count: keys.size, key: keys.size ? hash([...keys].sort().join('')) : '' }
}

type Signal = { role: Role; at_ms: number; fingerprint: string; lengthy: number; questions: number; shorter: number }
function measure(events: Signal[]) {
  const m = { user: 0, assistant: 0, share: 0, failure: 0, repeats: 0, bursts: 0, long: 0, stacked: 0, shorter: 0 }
  const sent = new Set<string>()
  let shares = 0
  let afterReply = false
  for (const e of events) {
    m[e.role]++
    if (e.role === 'user') {
      if (afterReply) m.shorter += e.shorter
      shares = 0
      afterReply = false
    } else if (e.role === 'assistant' || e.role === 'share') {
      if (e.fingerprint && sent.has(e.fingerprint)) m.repeats++
      sent.add(e.fingerprint)
      if (e.role === 'share') {
        if (++shares === 2) m.bursts++
      } else {
        m.long += e.lengthy
        m.stacked += e.questions
        afterReply = true
      }
    }
  }
  return m
}
type Metrics = ReturnType<typeof measure>

function analyze(m: Metrics, open: number, newTopic: boolean) {
  const findings: string[] = []
  const candidates: Focus[] = []
  if (m.failure) {
    findings.push(`有 ${m.failure} 次失败记录，不能据此认定已送达。`)
    candidates.push('delivery')
  }
  if (m.repeats) {
    findings.push(`发出的内容有 ${m.repeats} 次与当日早先的内容重复。`)
    candidates.push('repeat')
  }
  if (m.bursts) {
    findings.push(`有 ${m.bursts} 段连续分享，中间没有主人来信。`)
    candidates.push('pace')
  }
  if (m.long || m.shorter) {
    findings.push(`长回复 ${m.long} 条，回复后出现简短表达请求 ${m.shorter} 次。`)
    if (m.shorter || m.long >= 2) candidates.push('brief')
  }
  if (m.stacked) {
    findings.push(`有 ${m.stacked} 条回复包含多个问句。`)
    candidates.push('ask')
  }
  if (open) {
    findings.push(`复盘时仍有 ${open} 个未完成话题。`)
    if (newTopic) candidates.push('topic')
  }
  return { findings, candidates }
}

// 只核对建议生效后的可观察信号。没有可比较的收发时不把沉默当作改善。
function evaluate(focus: Focus[], m: Metrics, open: number, before: number) {
  const signals: Record<Focus, [string, number, number]> = {
    delivery: ['失败', m.failure + m.assistant + m.share, m.failure],
    repeat: ['重复发送', m.assistant + m.share - 1, m.repeats],
    pace: ['连续分享', m.share, m.bursts],
    brief: ['长回复或简短表达请求', m.assistant, m.long + m.shorter],
    ask: ['一条回复中多个问句', m.assistant, m.stacked],
    topic: ['未完成话题', 0, 0],
  }
  return focus.map(code => {
    if (code === 'topic') return `上次调整后，未完成话题数从 ${before} 变为 ${open}，仅比较数量。`
    const [label, samples, hits] = signals[code]
    return `上次调整后「${label}」${samples <= 0 ? '样本不足' : hits ? `仍出现 ${hits} 次` : '暂未再出现'}。`
  })
}

// 模型只看到数字和本地词表，只能给已有证据的候选项排序。任何自由文本整包丢弃。
async function select(generate: NonNullable<Tick['generate']>, metrics: Metrics, open: number, candidates: Focus[]) {
  const prompt = [
    '根据下列私聊统计，选择最有依据的一到两项临时沟通调整，按优先级排序。',
    '只返回 JSON 对象，唯一字段 focus 为候选键的数组，不要解释、添加建议或推测主人的态度。',
    JSON.stringify({ metrics, open, choices: Object.fromEntries(candidates.map(key => [key, tips[key]])) }),
  ].join('\n')
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const raw = await Promise.race([generate(prompt), new Promise<string>(resolve => {
      timeout = setTimeout(() => resolve(''), 15_000)
    })])
    if (typeof raw !== 'string' || raw.length > 512) return
    const result: unknown = JSON.parse(raw)
    if (!result || typeof result !== 'object' || !('focus' in result) || Object.keys(result).length !== 1) return
    const keys: unknown = result.focus
    if (Array.isArray(keys) && keys.length >= 1 && keys.length <= MAX_FOCUS && new Set(keys).size === keys.length
      && keys.every((key): key is Focus => isFocus(key) && candidates.includes(key))) return keys
  } catch {
    // 规则版已先落盘。模型不可用或格式错误均不影响下一次日切。
  } finally {
    clearTimeout(timeout)
  }
}

type Row = {
  day: string; created_ms: number; expires_ms: number; summary: string; findings: string
  evaluation: string; focus: string; source: Reflection['source']; dismissed: number; open_count: number
}
const codes = (row: Row) => row.focus.split(',').filter(isFocus).slice(0, MAX_FOCUS)
const active = (row: Row, at: number) => !row.dismissed && row.created_ms <= at && at < row.expires_ms && codes(row).length > 0

/** 仅用于已核验的主人私聊。day 为角色今天，复盘按已结束的角色日归档。 */
export function createDailyReflection(db: DatabaseSync, offsetMinutes = 480) {
  const offset = (Number.isInteger(offsetMinutes) && Math.abs(offsetMinutes) <= 14 * 60 ? offsetMinutes : 480) * 60_000
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_reflection_event (
      persona TEXT NOT NULL, id TEXT NOT NULL, day TEXT NOT NULL, at_ms INTEGER NOT NULL,
      role TEXT NOT NULL, fingerprint TEXT NOT NULL, lengthy INTEGER NOT NULL, questions INTEGER NOT NULL,
      shorter INTEGER NOT NULL, PRIMARY KEY (persona, id)
    );
    CREATE INDEX IF NOT EXISTS companion_reflection_time ON companion_reflection_event(persona, day, at_ms);
    CREATE TABLE IF NOT EXISTS companion_daily_reflection (
      persona TEXT NOT NULL, day TEXT NOT NULL, token TEXT NOT NULL, created_ms INTEGER NOT NULL,
      expires_ms INTEGER NOT NULL, summary TEXT NOT NULL, findings TEXT NOT NULL, evaluation TEXT NOT NULL,
      focus TEXT NOT NULL, source TEXT NOT NULL, dismissed INTEGER NOT NULL, open_count INTEGER NOT NULL,
      evaluated_day TEXT NOT NULL,
      PRIMARY KEY (persona, day)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS companion_reflection_clock (
      persona TEXT PRIMARY KEY, day TEXT NOT NULL, topics TEXT NOT NULL, suggested TEXT NOT NULL
    ) WITHOUT ROWID;
  `)
  const insert = db.prepare('INSERT OR IGNORE INTO companion_reflection_event VALUES (?,?,?,?,?,?,?,?,?)')
  const clock = db.prepare('SELECT * FROM companion_reflection_clock WHERE persona=?')
  const saveClock = db.prepare(`INSERT OR REPLACE INTO companion_reflection_clock VALUES (?,?,?,?)`)
  const events = db.prepare(`SELECT role,at_ms,fingerprint,lengthy,questions,shorter FROM companion_reflection_event
    WHERE persona=? AND day=? AND role<>'' ORDER BY at_ms,rowid`)
  const unreviewed = db.prepare(`SELECT 1 WHERE
    NOT EXISTS (SELECT 1 FROM companion_daily_reflection WHERE persona=? AND day=?) AND
    EXISTS (SELECT 1 FROM companion_reflection_event WHERE persona=? AND day=? AND role<>'')`)
  const latest = db.prepare('SELECT * FROM companion_daily_reflection WHERE persona=? ORDER BY day DESC LIMIT 1')
  const save = db.prepare(`INSERT OR IGNORE INTO companion_daily_reflection VALUES (?,?,?,?,?,?,?,?,?,'rules',0,?,?)`)
  const update = db.prepare(`UPDATE companion_daily_reflection SET focus=?,source='model'
    WHERE persona=? AND day=? AND token=? AND dismissed=0
      AND NOT EXISTS (SELECT 1 FROM companion_daily_reflection WHERE persona=? AND day>?)`)

  function record({ persona, scope, id, at, role, text }: Event): void {
    if (!owner(persona, scope) || !validTime(at) || typeof id !== 'string' || !id.trim()
      || !['user', 'assistant', 'share', 'failure'].includes(role) || typeof text !== 'string') return
    if (role !== 'failure' && !text.trim()) return
    const body = role === 'assistant' || role === 'share' ? normalized(text) : ''
    insert.run(persona, hash(id), date(at + offset), at, role, body.length >= 6 ? hash(body) : '',
      Number(role === 'assistant' && text.trim().length >= 300),
      Number(role === 'assistant' && /[?？][^?？]+[?？]/u.test(text.slice(0, 4096).replace(/\s+/gu, ''))),
      Number(role === 'user' && /^(?:请|可以|能不能)?(?:简短点|简洁点|说短点|太长了|别说这么多|少说点)/u.test(text.trim())))
  }

  function atomic(fn: () => void) {
    db.exec('SAVEPOINT daily_reflection')
    try {
      fn()
      db.exec('RELEASE daily_reflection')
    } catch (error) {
      db.exec('ROLLBACK TO daily_reflection; RELEASE daily_reflection')
      throw error
    }
  }

  async function tick({ persona, scope, at, day, openTopics, generate }: Tick): Promise<void> {
    if (!owner(persona, scope) || !validTime(at) || date(at + offset) !== day) return
    const last = clock.get(persona)
    if (last && String(last.day) > day) return
    const topics = pending(openTopics)
    const midnight = Date.parse(day + 'T00:00:00Z')
    const yesterday = date(midnight - DAY)
    // 首次日切没有证据时，允许迟到的昨日回执触发一次复盘。
    if (last?.day === day && !unreviewed.get(persona, yesterday, persona, yesterday)) {
      if (last.topics !== topics.key) saveClock.run(persona, day, topics.key, topics.key ? String(last.suggested) : '')
      return
    }
    let job: { token: string; metrics: Metrics; candidates: Focus[] } | undefined
    atomic(() => {
      const floor = date(midnight - HISTORY * DAY)
      db.prepare("UPDATE companion_reflection_event SET day=? WHERE persona=? AND day=''").run(day, persona)
      db.prepare('DELETE FROM companion_reflection_event WHERE persona=? AND day<?').run(persona, floor)
      db.prepare('DELETE FROM companion_daily_reflection WHERE persona=? AND day<?').run(persona, floor)
      let suggested = topics.key ? String(last?.suggested ?? '') : ''
      // 离线补记最近一周有事实的日期。过往日期只归档，不调用模型、不补发行为建议。
      const days = db.prepare(`SELECT DISTINCT day FROM companion_reflection_event
        WHERE persona=? AND day>=? AND day<? AND role<>'' ORDER BY day`)
        .all(persona, date(midnight - 7 * DAY), yesterday).map(r => String(r.day))
      const prior = latest.get(persona) as unknown as Row | undefined
      for (const key of [...days, yesterday]) {
        if (prior && prior.day >= key) continue
        const current = key === yesterday
        const rows = events.all(persona, key) as unknown as Signal[]
        const open = current ? topics.count : 0
        const newTopic = open > 0 && topics.key !== suggested
        const previous = current && prior && active(prior, at) ? prior : undefined
        const standing = newTopic && last?.day === yesterday && last.topics === topics.key
        const changed = previous && codes(previous).includes('topic') && previous.open_count !== open
        if (!rows.length && !standing && !changed) continue
        const metrics = measure(rows)
        const { findings, candidates } = analyze(metrics, open, newTopic)
        const summary = `主人来信 ${metrics.user} 条，回复 ${metrics.assistant} 条，主动分享 ${metrics.share} 条，失败 ${metrics.failure} 次。`
        const evaluation = previous
          ? evaluate(codes(previous), measure(rows.filter(e => e.at_ms >= previous.created_ms)), open, previous.open_count)
          : []
        const token = randomUUID()
        const focus = current ? candidates.slice(0, MAX_FOCUS) : []
        const expires = current ? midnight - offset + 2 * DAY : at
        if (!save.run(persona, key, token, at, expires, summary,
          findings.join('\n'), evaluation.join('\n'), focus.join(','), open, previous?.day ?? '').changes) continue
        if (newTopic) suggested = topics.key
        if (current && candidates.length) job = { token, metrics, candidates }
      }
      saveClock.run(persona, day, topics.key, suggested)
    })
    if (!job || !generate) return
    const focus = await select(generate, job.metrics, topics.count, job.candidates)
    if (focus && db.isOpen) update.run(focus.join(','), persona, yesterday, job.token, persona, yesterday)
  }

  function context(persona: string, scope: string, at: number, superseded: readonly string[] = []): string {
    if (!owner(persona, scope) || !validTime(at)) return ''
    const row = latest.get(persona) as unknown as Row | undefined
    if (!row || !active(row, at)) return ''
    const applicable = codes(row).filter(key => !superseded.includes(key))
    return applicable.length ? '【近期私聊复盘】仅作临时表达参考，遵守原有权限和当前明确意愿。\n' + applicable.map(key => tips[key]).join('\n') : ''
  }

  function list(persona: string, scope: string, at: number): Reflection[] {
    if (!owner(persona, scope) || !validTime(at)) return []
    const rows = db.prepare('SELECT * FROM companion_daily_reflection WHERE persona=? ORDER BY day DESC LIMIT ?')
      .all(persona, HISTORY) as unknown as Row[]
    return rows.flatMap((row, i) => !row.summary || row.created_ms > at ? [] : [{
      day: row.day, summary: row.summary, findings: [row.findings, row.evaluation].join('\n').split('\n').filter(Boolean),
      guidance: codes(row).map(key => tips[key]), active: i === 0 && active(row, at), source: row.source,
    }])
  }

  function dismiss(persona: string, scope: string, day: string): boolean {
    if (!owner(persona, scope)) return false
    return !!db.prepare('UPDATE companion_daily_reflection SET dismissed=1 WHERE persona=? AND day=? AND dismissed=0')
      .run(persona, day).changes
  }

  function forget(persona: string, scope: string, id: string): boolean {
    if (!owner(persona, scope) || typeof id !== 'string' || !id.trim()) return false
    let found = false
    atomic(() => {
      // 仅保留去重墓碑。整日复盘失效，防止重放、旧建议回弹和延迟模型回写。
      const removed = db.prepare(`UPDATE companion_reflection_event SET role='',at_ms=0,fingerprint='',lengthy=0,
        questions=0,shorter=0 WHERE persona=? AND id=? AND role<>'' RETURNING day`).get(persona, hash(id))
      if (!removed) {
        // 撤回可能早于回执。首次日切前没有角色时钟，留到 tick 再确定清理日期。
        insert.run(persona, hash(id), String(clock.get(persona)?.day ?? ''), 0, '', '', 0, 0, 0)
        return
      }
      found = true
      const key = String(removed.day)
      db.prepare(`UPDATE companion_daily_reflection SET summary='',findings='',evaluation='',focus='',
        dismissed=1,open_count=0 WHERE persona=? AND day=?`).run(persona, key)
      db.prepare("UPDATE companion_daily_reflection SET evaluation='',evaluated_day='' WHERE persona=? AND evaluated_day=?")
        .run(persona, key)
    })
    return found
  }

  function clear(persona: string, scope: string): void {
    if (!owner(persona, scope)) return
    atomic(() => {
      db.prepare('DELETE FROM companion_reflection_event WHERE persona=?').run(persona)
      db.prepare('DELETE FROM companion_daily_reflection WHERE persona=?').run(persona)
      db.prepare('DELETE FROM companion_reflection_clock WHERE persona=?').run(persona)
    })
  }

  return { record, tick, context, list, dismiss, clear, forget }
}
