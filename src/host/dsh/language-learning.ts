import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { conversationMode, describeHabit, extractHabits, inclination } from '../../core/expression/language-habits.ts'
import { type LanguageChange, type LanguageGroup, type LanguageKind,
  type LanguageMonitor, type LanguageRow, type LanguageSettings } from '../../contracts/providers/language-learning.ts'

const DAY = 86_400_000
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const category: Record<LanguageKind, LanguageGroup> = {
  owner: 'owner', group: 'people', friend: 'people', book: 'books', comic: 'books', video: 'screen',
}
const ceiling = { owner: 100, friend: 42, group: 28, book: 78, comic: 72, video: 68 }
const isWork = (kind: LanguageKind) => kind === 'book' || kind === 'comic' || kind === 'video'
const rate = (settings: LanguageSettings) => [0, .5, 1, 2][settings.speed]!
const ageInDays = (at: number, previous: number) => Math.max(0, (at - previous) / DAY)
const date = (at: number) => Math.floor((at + 8 * 3600_000) / DAY)
const idOf = (kind: LanguageKind, key: string) => digest(kind, kind === 'owner' ? 'owner' : key)
export type Audience = { kind: 'owner' | 'friend' | 'group'; key: string }
export interface Exposure {
  kind: LanguageKind
  key: string
  title?: string
  event: string
  text: string
  speaker?: string
  recall?: string
  private?: boolean
  end?: 'finished' | 'serial'
}
interface Observation {
  id: string
  fp: string
  at: number
  weight: number
  speaker?: string
  recall?: string
  keys: string[]
  end?: Exposure['end']
}
interface Habit {
  key: string
  strength: number
  hits: number
  days: number
  last: number
  speakers: string[]
  reduced?: boolean
}
interface Profile {
  last: number
  days: number
  counts: { day: number; n: number }[]
  qualified: boolean
  energy: number
  daily: number
  fadeAt: number
  gain?: number
  habits: Habit[]
  trend: { at: number; index: number }[]
}
interface Source {
  id: string
  label: string
  kind: LanguageKind
  base: Profile
  recent: Observation[]
  seen: string[]
  private?: boolean
  replies?: number
  paused?: number
  lastUse?: number
}
interface Controls {
  enabled: boolean
  settings: LanguageSettings
  since: number
  groupSince: Partial<Record<LanguageGroup, number>>
}
interface Usage { count: number; phrases: { id: string; n: number; at: number }[] }

function initial(): Profile {
  return { last: 0, days: 0, counts: [], qualified: false, energy: 0, daily: 0, fadeAt: Infinity, habits: [], trend: [] }
}
function halfLife(kind: LanguageKind, key?: string) {
  return isWork(kind) ? 3 : key?.startsWith('say:') ? 14 : kind === 'owner' ? 60 : 30
}
function decay(p: Profile, kind: LanguageKind, at: number, settings: LanguageSettings) {
  if (p.days === 0 || at <= p.fadeAt) return
  const days = ageInDays(at, p.fadeAt) * rate(settings)
  p.energy *= 2 ** (-days / halfLife(kind))
  for (const h of p.habits) h.strength *= 2 ** (-days / halfLife(kind, h.key))
}
function grace(p: Profile, kind: LanguageKind, end: Exposure['end']) {
  if (end === 'finished') return 0
  if (end === 'serial') return 21
  if (isWork(kind)) return 7
  const history = p.counts.slice(-5)
  const gaps = history.slice(1).map((v, i) => v.day - history[i]!.day).sort((a, b) => a - b)
  return Math.max(kind === 'owner' ? 14 : 7, gaps.length < 4 ? 0 : gaps[1]! + gaps[2]!)
}

function absorb(p: Profile, kind: LanguageKind, o: Observation, settings: LanguageSettings) {
  decay(p, kind, o.at, settings)
  const day = date(o.at)
  const newDay = !p.days || day !== date(p.last)
  if (newDay) {
    p.counts = p.counts.filter(d => day - d.day < 90)
    p.counts.push({ day, n: 0 })
    p.days++
    p.daily = 0
  }
  p.counts.at(-1)!.n++
  const volume = (window: number, minDays: number, messages: number) => {
    const days = p.counts.filter(d => day - d.day < window)
    return days.length >= minDays && days.reduce((n, d) => n + d.n, 0) >= messages
  }
  p.qualified ||= isWork(kind) || (kind === 'owner' ? volume(90, 3, 20) : volume(30, 5, 40) || volume(90, 8, 40))
  p.last = o.at
  p.fadeAt = o.at + grace(p, kind, o.end) * DAY
  const increment = Math.min(1 - p.daily, o.weight)
  p.daily += increment
  const growth = kind === 'owner' ? .38 : isWork(kind) ? .16 : .19
  p.energy += (1 - p.energy) * (1 - (1 - growth) ** increment)
  for (const key of o.keys) {
    let h = p.habits.find(v => v.key === key)
    if (!h) {
      if (p.habits.length >= 48) continue
      h = { key, strength: 0, hits: 0, days: 0, last: 0, speakers: [] }
      p.habits.push(h)
    }
    if (o.speaker && h.speakers.length < 2 && !h.speakers.includes(o.speaker)) h.speakers.push(o.speaker)
    h.hits++
    if (!h.days || date(h.last) !== day) {
      h.days++
      h.strength += (1 - h.strength) * (kind === 'owner' ? .23 : .12)
      p.gain = o.at
    }
    h.last = o.at
  }
  if (newDay) p.trend = [...p.trend.slice(-6), { at: o.at, index: 0 }]
  p.trend.at(-1)!.index = p.energy
}

function advance(source: Source, settings: LanguageSettings): Profile {
  const p = structuredClone(source.base)
  for (const o of source.recent) absorb(p, source.kind, o, settings)
  return p
}
function eligible(p: Profile, kind: LanguageKind, h: Habit) {
  return p.qualified && h.strength >= .1 && (kind !== 'group' || h.speakers.length >= 2) &&
    (isWork(kind) ? h.hits >= 2 : h.hits >= 3 && h.days >= 2)
}
function labelFor(kind: LanguageKind, title: string | undefined, id: string) {
  if (kind === 'owner') return '主人交流'
  if (!isWork(kind)) return (kind === 'group' ? '群聊 ' : '熟人 ') + id.slice(0, 5)
  const titleSafe = title?.replace(/[\x00-\x1f]/g, '').trim().slice(0, 42)
  return titleSafe && !/[\\/@:]|[0-9]{5}/u.test(titleSafe) ? titleSafe : (kind === 'video' ? '影视 ' : '读物 ') + id.slice(0, 5)
}
export function createLanguageLearning(db: DatabaseSync, deps: {
  now: () => number; identity: () => string; character: () => unknown
}) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_language (scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id))')
  const visible = db.prepare("SELECT data FROM companion_language WHERE scope=? AND (id=? OR (length(id)=24 AND json_extract(data,'$.kind') IN ('book','video','comic')))")
  const load = db.prepare('SELECT data FROM companion_language WHERE scope=? AND id=?')
  const list = db.prepare("SELECT data FROM companion_language WHERE scope=? AND length(id)=24")
  const put = db.prepare('INSERT OR REPLACE INTO companion_language(scope,id,data) VALUES(?,?,?)')
  const remove = db.prepare('DELETE FROM companion_language WHERE scope=? AND id=?')
  const read = <T>(scope: string, id: string, fallback: T): T => {
    const data = load.get(scope, id)?.data
    return typeof data === 'string' ? JSON.parse(data) as T : fallback
  }
  const write = (scope: string, id: string, value: unknown) => put.run(scope, id, JSON.stringify(value))
  const all = (scope: string) => list.all(scope).map(row => JSON.parse(String(row.data)) as Source)
  const controls = read<Controls>('', 'controls', { enabled: true, since: 0, groupSince: {}, settings: {
    groups: { owner: true, people: true, books: true, screen: true }, intensity: 2, speed: 2,
  } })
  let epoch = 0
  let swept = -1
  const seenToday = new Set<string>()
  const active = (kind: LanguageKind) => controls.enabled && controls.settings.groups[category[kind]]
  const time = () => deps.now()
  const scopeOf = () => digest(deps.identity())
  const bans = (scope: string) => read<string[]>(scope, 'bans', [])
  const ticket = () => ({ epoch, scope: scopeOf() })
  function current(t: ReturnType<typeof ticket>) { return epoch === t.epoch && scopeOf() === t.scope }
  function configure(next: Controls) {
    const now = time()
    db.exec('SAVEPOINT language_settings')
    try {
      for (const row of db.prepare("SELECT scope,data FROM companion_language WHERE length(id)=24").all()) {
        const s = JSON.parse(String(row.data)) as Source
        const enable = next.enabled && next.settings.groups[category[s.kind]]
        const moment = s.paused ?? now
        if (next.settings.speed !== controls.settings.speed) {
          const p = advance(s, controls.settings)
          decay(p, s.kind, moment, controls.settings)
          p.fadeAt = Math.max(moment, p.fadeAt)
          s.base = p
          s.recent = []
        }
        if (!enable) s.paused ??= now
        else if (s.paused !== undefined) {
          const p = advance(s, controls.settings)
          p.fadeAt += now - s.paused
          s.base = p
          s.recent = []
          delete s.paused
        }
        write(String(row.scope), s.id, s)
      }
      write('', 'controls', next)
      db.exec('RELEASE language_settings')
      Object.assign(controls, next)
      epoch++
    } catch (e) {
      db.exec('ROLLBACK TO language_settings; RELEASE language_settings')
      throw e
    }
  }
  function setEnabled(enabled: boolean) {
    if (controls.enabled !== enabled) configure({ ...controls, enabled, since: time() })
  }
  function sweep(scope: string, now: number) {
    if (swept !== date(now)) { swept = date(now); seenToday.clear() }
    if (seenToday.has(scope)) return
    seenToday.add(scope)
    for (const s of all(scope)) {
      if (!active(s.kind)) continue
      const p = advance(s, controls.settings)
      const cutoff = now - 30 * DAY
      if (p.fadeAt > cutoff) continue
      decay(p, s.kind, cutoff, controls.settings)
      if (!p.habits.some(h => eligible(p, s.kind, h))) {
        remove.run(scope, s.id)
        remove.run(scope, 'usage:' + s.id)
      }
    }
  }
  function observe(input: Exposure, token = ticket()) {
    if (!active(input.kind) || !current(token) || !input.key || !input.event) return
    const { kind } = input
    const scope = token.scope
    const now = time()
    const id = idOf(kind, input.key)
    sweep(scope, now)
    const keys = extractHabits(input.text, kind)
    if (!isWork(kind) && !conversationMode(input.text)) return
    const s: Source = read<Source | undefined>(scope, id, undefined) ?? {
      id, label: labelFor(kind, input.title, id), kind, base: initial(), recent: [], seen: [], private: input.private,
    }
    const event = digest(input.key, input.event)
    const fp = digest(input.text.replace(/[\p{P}\s]/gu, '').slice(0, 24_000))
    const speaker = input.speaker ? digest(input.speaker) : undefined
    const stamp = digest(fp, isWork(kind) ? 'media' : String(date(now)) + (speaker ?? ''))
    if (s.seen.includes(event) || s.seen.includes(stamp)) return
    if (s.recent.filter(o => date(o.at) === date(now)).length >= 48 && !input.end) return
    s.seen = [...s.seen.slice(-510), event, stamp]
    const blocked = bans(scope)
    const weight = isWork(kind) ? Math.min(1, .4 + input.text.length / 4000) : .22
    const recall = input.recall ? digest('recall', input.recall) : undefined
    s.recent.push({ id: event, at: now, fp, speaker, recall, keys: keys.filter(k => !blocked.includes(digest(id, k))), weight, end: input.end })
    if (s.recent.length > 96) absorb(s.base, kind, s.recent.shift()!, controls.settings)
    write(scope, id, s)
  }
  // Platform recall is explicit. Process shutdown also aborts in-flight batches.
  function retract(key: string) {
    const marker = digest('recall', key)
    for (const row of db.prepare("SELECT scope,data FROM companion_language WHERE length(id)=24 AND instr(data,?)>0").all(marker)) {
      const s = JSON.parse(String(row.data)) as Source
      const rest = s.recent.filter(o => o.recall !== marker)
      if (rest.length === s.recent.length) continue
      if (!rest.length && !s.base.days) remove.run(String(row.scope), s.id)
      else write(String(row.scope), s.id, { ...s, recent: rest })
      epoch++
    }
  }

  function snapshot(s: Source, now: number, persona: ReturnType<typeof inclination>) {
    const p = advance(s, controls.settings)
    const fading = now >= p.fadeAt
    decay(p, s.kind, now, controls.settings)
    const bilateral = s.kind !== 'friend' || (s.replies ?? 0) >= 2
    const learnable = !bilateral ? [] : p.habits.filter(h => eligible(p, s.kind, h) && persona.affinity(h.key) > 0)
    const match = learnable.reduce((sum, h) => sum + persona.affinity(h.key) * (h.reduced ? .5 : 1), 0) / Math.max(1, learnable.length)
    const factor = ceiling[s.kind] * Math.min(1, (s.kind === 'owner' ? .98 : .85) * match)
    const index = Math.round(factor * p.energy)
    const status = fading ? 'fading' : !learnable.length ? 'observing'
      : p.gain && ageInDays(now, p.gain) < 1 ? 'growing' : 'steady'
    const row: LanguageRow = {
      id: s.id, label: s.label, kind: s.kind, status, index, days: p.days, lastAt: p.last,
      lastUse: s.lastUse, lastGain: p.gain,
      ...(fading && learnable.length ? { fadeDays: Math.ceil(Math.max(...learnable.map(h =>
        Math.log2(h.strength / .1) * halfLife(s.kind, h.key) / rate(controls.settings)))) } : {}),
      trend: Array.from({ length: 7 }, (_, i) => {
        const at = now - (6 - i) * DAY
        const d = p.trend.findLast(d => d.at <= at)
        return d ? Math.round(factor * d.index * 2 ** (-ageInDays(at, p.fadeAt) * rate(controls.settings) / halfLife(s.kind))) : 0
      }),
      habits: learnable.map(h => ({ id: digest(s.id, h.key), ...describeHabit(h.key)!, reduced: !!h.reduced })),
    }
    return { row, learnable, p }
  }
  function monitor(): LanguageMonitor | undefined {
    if (!controls.enabled) return
    const scope = scopeOf()
    const persona = inclination(deps.character())
    const now = time()
    const sources = all(scope).filter(s => active(s.kind)).map(s => snapshot(s, now, persona))
      .filter(({ p, learnable }) => learnable.length || now < p.fadeAt + 30 * DAY)
      .map(({ row }) => row).sort((a, b) => b.index - a.index || b.lastAt - a.lastAt)
    return { settings: structuredClone(controls.settings), sources, inclination: persona.label, bans: bans(scope).length }
  }
  function change(input: LanguageChange): LanguageMonitor | undefined {
    if (!controls.enabled) return
    const scope = scopeOf()
    const now = time()
    if (input.action === 'group' || input.action === 'speed' || input.action === 'intensity') {
      const next = structuredClone(controls)
      if (input.action === 'group') {
        next.settings.groups[input.group] = input.enabled
        next.groupSince[input.group] = now
      } else next.settings[input.action] = input.value
      configure(next)
      return monitor()
    }
    if (input.action === 'clear') db.prepare("DELETE FROM companion_language WHERE scope=? AND id!='bans'").run(scope)
    else if (input.action === 'resetBans') remove.run(scope, 'bans')
    else if ('source' in input) {
      const s = read<Source | undefined>(scope, input.source, undefined)
      if (!s || !active(s.kind)) return
      if (input.action === 'forget') {
        remove.run(scope, s.id)
        remove.run(scope, 'usage:' + s.id)
      }
      else {
        const p = advance(s, controls.settings)
        if ('habit' in input) {
          const h = p.habits.find(h => digest(s.id, h.key) === input.habit)
          if (!h) return
          if (input.action === 'reduce') h.reduced = !h.reduced
          else {
            write(scope, 'bans', [...new Set([...bans(scope), input.habit])])
            p.habits = p.habits.filter(v => v !== h)
          }
        } else {
          if (!isWork(s.kind)) return
          decay(p, s.kind, now, controls.settings)
          p.fadeAt = input.action === 'end' ? now : now + 21 * DAY
        }
        s.base = p
        s.recent = []
        write(scope, s.id, s)
      }
    }
    epoch++
    return monitor()
  }
  function unlink(a: Audience) {
    const target = idOf(a.kind, a.key)
    db.prepare('DELETE FROM companion_language WHERE id IN (?,?)').run(target, 'usage:' + target)
    epoch++
  }
  function suggest(audience?: Audience, question?: string) {
    if (!controls.enabled) return
    const mode = audience ? conversationMode(question ?? '') : 'writing'
    if (!mode) return
    const scope = scopeOf()
    const now = time()
    const persona = inclination(deps.character())
    const ident = audience ? idOf(audience.kind, audience.key) : idOf('owner', '')
    const usageId = 'usage:' + ident
    const usage = read<Usage>(scope, usageId, { count: 0, phrases: [] })
    const ratio = [0, .55, 1, 1.35][controls.settings.intensity]!
    const candidates = visible.all(scope, ident).map(row => JSON.parse(String(row.data)) as Source)
      .filter(s => active(s.kind) && (!s.private || audience?.kind === 'owner' || !audience)).flatMap(s => {
      const { row, learnable } = snapshot(s, now, persona)
      return learnable.flatMap(h => {
        const desc = describeHabit(h.key)
        if (!desc || desc.mode !== mode) return []
        const phrase = h.key.startsWith('say:')
        if (phrase && (usage.phrases.filter(u => usage.count - u.n < 20).length >= 3 ||
            usage.phrases.some(u => u.id === digest(h.key) && (usage.count - u.n < 12 || now - u.at < 21600_000)))) return []
        const weight = row.index * h.strength * persona.affinity(h.key) * (h.reduced ? .35 : 1)
        return [{ s, h, desc, phrase, weight }]
      })
    })
    if (!candidates.length) return
    const seed = digest(scope, ident, String(usage.count), String(now), question ?? '')
    const roll = Number.parseInt(seed.slice(0, 6), 16) / 0x1000000
    const max = Math.max(...candidates.map(c => c.weight))
    if (roll > Math.min(.88, (.14 + max / 100) * ratio) && (audience || controls.settings.intensity === 1)) return
    let pick = Number.parseInt(seed.slice(6, 12), 16) / 0x1000000 * candidates.reduce((n, c) => n + c.weight, 0)
    const choice = candidates.find(c => (pick -= c.weight) < 0)
    if (!choice) return
    const { s, h, desc, phrase } = choice
    const degree = choice.weight * ratio > 42 ? '适合时自然沿用' : choice.weight * ratio > 15 ? '偶尔借鉴' : '只在局部稍作尝试'
    const text = mode === 'writing' ? '可选的写作偏好：' + degree + '，' + desc.label + '。以当前文体与作者要求为先，保持原创。'
      : '可选的说话习惯：' + (phrase ? '情境适合时可以自然带一句「' + h.key.slice(4) + '」' : desc.label) +
        '。服从原有人设和当前语境，严肃或安慰时忽略，不解释来源。'
    return { text, id: s.id, habit: h.key, scope, epoch }
  }
  function delivered(audience: Audience, hint: ReturnType<typeof suggest>, reply: string) {
    if (!controls.enabled) return
    const scope = scopeOf()
    const target = idOf(audience.kind, audience.key)
    if (audience.kind === 'friend' && active('friend')) {
      const s = read<Source | undefined>(scope, target, undefined)
      if (s && (s.replies ?? 0) < 2) write(scope, target, { ...s, replies: (s.replies ?? 0) + 1 })
    }
    if (!active(audience.kind) && !hint) return
    const usageId = 'usage:' + target
    const u = read<Usage>(scope, usageId, { count: 0, phrases: [] })
    const now = time()
    if (!hint && !u.phrases.length) return
    u.count++
    u.phrases = u.phrases.filter(v => u.count - v.n < 20 || now - v.at < 21600_000)
    if (hint && current(hint)) {
      const phrase = hint.habit.startsWith('say:')
      if (phrase) u.phrases.push({ id: digest(hint.habit), n: u.count, at: now })
      if (phrase ? reply.includes(hint.habit.slice(4)) : extractHabits(reply, 'owner').includes(hint.habit)) {
        const source = read<Source | undefined>(scope, hint.id, undefined)
        if (source) write(scope, hint.id, { ...source, lastUse: now })
      }
    }
    write(scope, usageId, u)
  }
  return { setEnabled, active, enabled: () => controls.enabled, since: (kind: LanguageKind) => Math.max(controls.since, controls.groupSince[category[kind]] ?? 0),
    ticket, current, observe, retract, unlink, suggest, delivered, monitor, change }
}
