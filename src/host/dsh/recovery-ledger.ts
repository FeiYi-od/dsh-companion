import type { DatabaseSync } from 'node:sqlite'
import type {
  FaultKind, Feature, HealthEvent, HealthPanel, HealthSignal, Incident, IncidentPhase, RecoveryAction, ServiceName,
} from './recovery-types.ts'

const SERVICES = ['qq', 'wechat', 'bilibili', 'zhihu', 'douyin', 'xiaoheihe', 'tieba', 'model', 'sandbox'] satisfies ServiceName[]
const FEATURES = ['login', 'receive', 'send', 'receipt', 'browse', 'model', 'sandbox'] satisfies Feature[]
const KINDS = ['network', 'offline', 'auth', 'limited', 'service', 'model', 'sandbox', 'unknown'] satisfies FaultKind[]
const ACTIONS = ['retry', 'reconnect', 'restart', 'notify', 'fallback', 'retest', 'manual', 'observe'] satisfies RecoveryAction[]
const PHASES = ['observed', 'retrying', 'waiting', 'paused', 'recovered', 'failed'] satisfies IncidentPhase[]
const STATES = ['ok', 'failed', 'unknown', 'pending'] satisfies HealthSignal['state'][]
const HISTORY = 12
const HEARTBEAT_MS = 60_000
const MAX_DATE = 8_640_000_000_000_000
const MAX_COUNT = 2_147_483_647
const INCIDENTS = 'companion_recovery_incidents'
const SIGNALS = 'companion_recovery_signals'
const LEGACY = 'companion_maintenance_incidents'

// SQL literals here come exclusively from the closed vocabularies above.
const choices = (values: readonly string[]) => `('${values.join("','")}')`
const KEYS = `service IN ${choices(SERVICES)} AND feature IN ${choices(FEATURES)}`
const VALID_SIGNAL = `state IN ${choices(STATES)} AND typeof(at) = 'integer' AND at BETWEEN 0 AND ${MAX_DATE}`
const READ_INCIDENT = `SELECT service, feature, first_at, attempts, recurrences, history FROM ${INCIDENTS}
  WHERE ${KEYS} AND typeof(first_at) = 'integer' AND first_at BETWEEN 0 AND ${MAX_DATE}
    AND typeof(attempts) = 'integer' AND attempts BETWEEN 0 AND ${MAX_COUNT}
    AND typeof(recurrences) = 'integer' AND recurrences BETWEEN 0 AND ${MAX_COUNT}
    AND typeof(history) = 'text' AND length(CAST(history AS BLOB)) BETWEEN 2 AND 4096
    AND instr(history, char(0)) = 0`

type Row = Record<string, unknown>
const validTime = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= MAX_DATE
function member<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && values.includes(value as T)
}

// Rebuild the event at both boundaries. Extra adapter fields must never reach JSON or the panel.
function cleanEvent(value: unknown): HealthEvent | undefined {
  if (!value || typeof value !== 'object') return
  const { service, feature, kind, action, phase, at, nextAt } = value as Row
  if (!member(SERVICES, service) || !member(FEATURES, feature) || !member(KINDS, kind) ||
      !member(ACTIONS, action) || !member(PHASES, phase) || !validTime(at)) return
  if (nextAt !== undefined && !validTime(nextAt)) return
  const event: HealthEvent = { service, feature, kind, action, phase, at }
  if (nextAt !== undefined && phase !== 'recovered') event.nextAt = nextAt
  return event
}

function readIncident(row: Row): Incident | undefined {
  if (typeof row.history !== 'string') return
  let items: unknown
  try { items = JSON.parse(row.history) } catch { return }
  if (!Array.isArray(items) || !items.length || items.length > HISTORY) return
  const history: HealthEvent[] = []
  for (const item of items) {
    const event = cleanEvent(item)
    const previous = history.at(-1)
    if (!event || event.service !== row.service || event.feature !== row.feature ||
        event.at < (previous?.at ?? 0) || (previous?.phase === 'recovered' && event.phase === 'recovered')) return
    history.push(event)
  }
  const latest = history.at(-1)!
  const firstAt = Number(row.first_at)
  if (firstAt > latest.at || (latest.phase === 'recovered' && history.length < 2)) return
  return { ...latest, firstAt, attempts: Number(row.attempts), recurrences: Number(row.recurrences), history }
}

function advance(last: Incident | undefined, event: HealthEvent): Incident | undefined {
  const open = last && last.phase !== 'recovered'
  if (event.phase === 'recovered' && !open) return
  if (last) {
    if (event.at < last.at) return
    // Each retrying callback starts an action. Two fallback routes can start in the same millisecond.
    if (event.phase !== 'retrying' && event.at === last.at && event.phase === last.phase && event.kind === last.kind &&
        event.action === last.action && event.nextAt === last.nextAt) return
    // A repeated observation must not undo a pause or a scheduled backoff.
    if (open && event.phase === 'observed' && event.kind === last.kind) return
  }
  const attempts = (open ? last.attempts : 0) + Number(event.phase === 'retrying')
  const recurrences = (last?.recurrences ?? 0) + Number(last?.phase === 'recovered')
  return {
    ...event, firstAt: open ? last.firstAt : event.at,
    attempts: Math.min(MAX_COUNT, attempts), recurrences: Math.min(MAX_COUNT, recurrences),
    history: [...(last?.history ?? []), event].slice(-HISTORY),
  }
}

// Old identifiers are free text. Only known module/code pairs can leave SQLite.
const LEGACY_KNOWN = `(
  (module = 'platform-browse' AND code IN ('PUBLIC_BROWSE_NETWORK','PUBLIC_BROWSE_CHALLENGE','RISK_BLOCKED')) OR
  (module = 'video-pipeline' AND code IN ('VIDEO_INCOMPLETE','VIDEO_TIMEOUT')) OR
  (module IN ('model-endpoint','model-gateway') AND code = 'MODEL_UPSTREAM_503') OR
  (module = 'storage' AND code = 'SQLITE_CORRUPT') OR
  (module = 'clock' AND code = 'CLOCK_DRIFT') OR
  (module = 'sandbox' AND code = 'SANDBOX_PATH_ESCAPE')
)`

function readLegacy(db: DatabaseSync): Pick<HealthPanel, 'legacyOpen' | 'legacy'> {
  const unresolved = "status IN ('open','diagnosed')"
  let legacyOpen = 0
  try {
    legacyOpen = Number(db.prepare(`SELECT count(*) AS n FROM ${LEGACY} WHERE ${unresolved}`).get()?.n ?? 0)
    if (legacyOpen) {
      const rows = db.prepare(`SELECT
        CASE WHEN ${LEGACY_KNOWN} THEN module ELSE 'unknown' END AS module,
        CASE WHEN ${LEGACY_KNOWN} THEN code ELSE 'UNKNOWN' END AS code, count, last_seen_at AS at
        FROM ${LEGACY} WHERE ${unresolved}
          AND typeof(count) = 'integer' AND count BETWEEN 1 AND ${MAX_COUNT}
          AND typeof(last_seen_at) = 'integer' AND last_seen_at BETWEEN 0 AND ${MAX_DATE}
        ORDER BY last_seen_at DESC LIMIT 12`).all()
      return { legacyOpen, legacy: rows.map(r => ({
        module: String(r.module), code: String(r.code), count: Number(r.count), at: Number(r.at),
      })) }
    }
  } catch { /* The old table may be absent or unavailable. Never try to repair it here. */ }
  return { legacyOpen }
}

export function createRecoveryLedger(db: DatabaseSync) {
  let initialized = false
  function ensureTables() {
    if (initialized) return
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${INCIDENTS} (
        service TEXT NOT NULL, feature TEXT NOT NULL, first_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL, recurrences INTEGER NOT NULL, history TEXT NOT NULL,
        PRIMARY KEY(service, feature)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS ${SIGNALS} (
        service TEXT NOT NULL, feature TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY(service, feature)
      ) WITHOUT ROWID;
    `)
    initialized = true
  }
  try { ensureTables() } catch { /* Allow read-only startup and retry initialization on a later write. */ }

  function lookup(service: ServiceName, feature: Feature) {
    const row = db.prepare(`${READ_INCIDENT} AND service = ? AND feature = ?`).get(service, feature)
    return row && readIncident(row)
  }

  function current(service: ServiceName, feature: Feature): Incident | undefined {
    if (!member(SERVICES, service) || !member(FEATURES, feature)) return
    try { return lookup(service, feature) } catch { return }
  }

  function record(input: HealthEvent): void {
    try {
      const event = cleanEvent(input)
      if (!event) return
      ensureTables()
      db.exec('SAVEPOINT recovery_record')
      try {
        const next = advance(lookup(event.service, event.feature), event)
        if (next) {
          db.prepare(`INSERT INTO ${INCIDENTS} (service, feature, first_at, attempts, recurrences, history)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(service, feature) DO UPDATE SET
            first_at = excluded.first_at, attempts = excluded.attempts,
            recurrences = excluded.recurrences, history = excluded.history`)
            .run(next.service, next.feature, next.firstAt, next.attempts, next.recurrences, JSON.stringify(next.history))
        }
        db.exec('RELEASE recovery_record')
      } catch {
        db.exec('ROLLBACK TO recovery_record; RELEASE recovery_record')
      }
    } catch { /* A failed write cannot acknowledge recovery or interrupt the host. */ }
  }

  function signal(input: HealthSignal): void {
    try {
      const { service, feature, state, at } = input
      if (!member(SERVICES, service) || !member(FEATURES, feature) || !member(STATES, state) || !validTime(at)) return
      ensureTables()
      db.prepare(`INSERT INTO ${SIGNALS} (service, feature, state, at) VALUES (?, ?, ?, ?)
        ON CONFLICT(service, feature) DO UPDATE SET state = excluded.state, at = excluded.at
        WHERE NOT (${VALID_SIGNAL}) OR
          (excluded.at >= at AND (excluded.state <> state OR excluded.at - at >= ${HEARTBEAT_MS}))`)
        .run(service, feature, state, at)
    } catch { /* Signals are advisory and never transition an incident. */ }
  }

  function snapshot(): HealthPanel {
    const incidents: Incident[] = []
    const signals: HealthSignal[] = []
    try {
      for (const row of db.prepare(READ_INCIDENT).all()) {
        const incident = readIncident(row)
        if (incident) incidents.push(incident)
      }
      incidents.sort((a, b) => b.at - a.at)
    } catch { /* Keep independent signal and legacy reads available. */ }
    try {
      const rows = db.prepare(`SELECT service, feature, state, at FROM ${SIGNALS}
        WHERE ${KEYS} AND ${VALID_SIGNAL} ORDER BY at DESC`).all()
      for (const { service, feature, state, at } of rows) {
        if (member(SERVICES, service) && member(FEATURES, feature) && member(STATES, state) && validTime(at)) {
          signals.push({ service, feature, state, at })
        }
      }
    } catch { /* No inferred health when this table is unavailable. */ }
    const resolved = incidents.filter(i => i.phase === 'recovered').length
    return { incidents, signals, open: incidents.length - resolved, resolved, ...readLegacy(db) }
  }

  return { record, signal, snapshot, current }
}
