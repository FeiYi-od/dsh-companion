import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Plan, Task } from './commitment-types.ts'

const TABLE = 'companion_commitment_tasks'
const SEEN = 'companion_commitment_sources'
const ACTIVE = "status IN ('pending','running','waiting','deferred')"
const SCHEDULED = "status IN ('pending','deferred')"
const NEXT = "CASE WHEN result = '' THEN dueAt ELSE reportAt END"
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const clean = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ')
const validTime = (n: number) => Number.isSafeInteger(n) && n >= 0

function planKey(plan: Plan) {
  // Route and source describe where the request came from, not what was promised.
  return hash(JSON.stringify([plan.kind, clean(plan.title), plan.dueAt, plan.reportAt,
    clean(plan.prerequisite), plan.target?.trim() || '', plan.episode ?? null]))
}

function readTask(row: Record<string, unknown>): Task {
  return {
    id: String(row.id), persona: String(row.persona), source: String(row.source), route: String(row.route),
    deliveryKey: String(row.deliveryKey), revision: Number(row.revision), status: row.status as Task['status'],
    title: String(row.title), kind: row.kind as Task['kind'], prerequisite: String(row.prerequisite),
    dueAt: Number(row.dueAt), reportAt: Number(row.reportAt), createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt), attempts: Number(row.attempts), reason: String(row.reason),
    evidence: String(row.evidence), result: String(row.result),
    ...(row.target == null ? {} : { target: String(row.target) }),
    ...(row.episode == null ? {} : { episode: Number(row.episode) }),
    ...(row.sentAt == null ? {} : { sentAt: Number(row.sentAt) }),
  }
}

export function createCommitmentStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      id TEXT PRIMARY KEY, persona TEXT NOT NULL, source TEXT NOT NULL, route TEXT NOT NULL,
      deliveryKey TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
        ('pending','running','waiting','completed','deferred','cancelled','failed')),
      planKey TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, prerequisite TEXT NOT NULL,
      target TEXT, episode INTEGER, dueAt INTEGER NOT NULL, reportAt INTEGER NOT NULL,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, sentAt INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '',
      UNIQUE(persona, source)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS commitment_active_plan ON ${TABLE}(persona, planKey) WHERE ${ACTIVE};
    CREATE INDEX IF NOT EXISTS commitment_due ON ${TABLE}(persona, (${NEXT}), createdAt) WHERE ${SCHEDULED};
    CREATE INDEX IF NOT EXISTS commitment_running ON ${TABLE}(persona, updatedAt) WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS commitment_list ON ${TABLE}(persona, (${ACTIVE}) DESC, updatedAt DESC);
    CREATE TABLE IF NOT EXISTS ${SEEN} (
      persona TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(persona, digest)
    ) WITHOUT ROWID;
  `)

  function atomic<T>(write: () => T): T {
    db.exec('SAVEPOINT commitment_write')
    try {
      const result = write()
      db.exec('RELEASE commitment_write')
      return result
    } catch (error) {
      db.exec('ROLLBACK TO commitment_write; RELEASE commitment_write')
      throw error
    }
  }

  // A consumed source stays consumed even if its plan was a duplicate or was withdrawn.
  const consume = db.prepare(`INSERT OR IGNORE INTO ${SEEN}(persona, digest) VALUES (?, ?)`)
  const insert = db.prepare(`INSERT INTO ${TABLE}
    (id, persona, source, route, deliveryKey, planKey, title, kind, prerequisite, target, episode,
     dueAt, reportAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(persona, planKey) WHERE ${ACTIVE} DO NOTHING RETURNING *`)
  const lookup = db.prepare(`SELECT * FROM ${TABLE} WHERE persona = ? AND id = ?`)
  const page = db.prepare(`SELECT * FROM ${TABLE} WHERE persona = ?
    ORDER BY (${ACTIVE}) DESC, updatedAt DESC, rowid DESC LIMIT 200`)
  const ready = db.prepare(`SELECT * FROM ${TABLE} WHERE persona = ? AND ${SCHEDULED} AND ${NEXT} <= ?
    ORDER BY ${NEXT}, createdAt, rowid LIMIT 10`)
  const executing = db.prepare(`SELECT * FROM ${TABLE} WHERE persona = ? AND status = 'running'
    ORDER BY updatedAt, rowid`)
  const revise = db.prepare(`UPDATE OR IGNORE ${TABLE} SET
    revision = revision + 1, updatedAt = ?, status = ?, planKey = ?, title = ?, kind = ?, prerequisite = ?,
    target = ?, episode = ?, dueAt = ?, reportAt = ?, attempts = ?, reason = ?, evidence = ?, result = ?,
    sentAt = ?, deliveryKey = ?
    WHERE persona = ? AND id = ? AND revision = ? AND status NOT IN ('completed','cancelled')
    RETURNING *`)

  function add(persona: string, source: string, route: string, plan: Plan, at: number): Task | undefined {
    if (!persona.trim() || !source.trim() || !plan.title.trim() ||
        !validTime(at) || !validTime(plan.dueAt) || !validTime(plan.reportAt)) return
    return atomic(() => {
      if (!consume.run(persona, hash(source)).changes) return
      // The panel can see the task id. Keep the persisted delivery key independent of it.
      const row = insert.get(randomUUID(), persona, source, route, `commitment:${randomUUID()}`, planKey(plan),
        plan.title, plan.kind, plan.prerequisite, plan.target || null, plan.episode ?? null,
        plan.dueAt, plan.reportAt, at, at)
      return row && readTask(row)
    })
  }

  function get(persona: string, id: string): Task | undefined {
    const row = lookup.get(persona, id)
    return row && readTask(row)
  }

  function update(task: Task, changes: Partial<Task>, at: number): Task | undefined {
    const current = get(task.persona, task.id)
    if (!current || current.revision !== task.revision || !validTime(at)) return
    if (current.status === 'completed' || current.status === 'cancelled') return
    const status = changes.status ?? current.status
    if (current.status === 'failed' && !['pending', 'deferred', 'cancelled'].includes(status)) return
    // Only the persisted snapshot supplies identity, origin and version. Preserve intentional '' resets.
    const next = { ...current, ...changes }
    if (!next.title.trim() || !validTime(next.dueAt) || !validTime(next.reportAt)) return
    const row = revise.get(at, status, planKey(next), next.title, next.kind, next.prerequisite,
      next.target || null, next.episode ?? null, next.dueAt, next.reportAt, next.attempts,
      next.reason, next.evidence, next.result, next.sentAt ?? null, next.deliveryKey || current.deliveryKey,
      current.persona, current.id, current.revision)
    return row && readTask(row)
  }

  function forget(persona: string, source: string): void {
    atomic(() => {
      consume.run(persona, hash(source))
      db.prepare(`DELETE FROM ${TABLE} WHERE persona = ? AND source = ?`).run(persona, source)
    })
  }

  function clear(persona?: string): void {
    atomic(() => {
      for (const table of [TABLE, SEEN]) {
        if (persona === undefined) db.exec(`DELETE FROM ${table}`)
        else db.prepare(`DELETE FROM ${table} WHERE persona = ?`).run(persona)
      }
    })
  }

  return {
    add, get, update, forget, clear,
    list: (persona: string): Task[] => page.all(persona).map(readTask),
    due: (persona: string, at: number): Task[] => ready.all(persona, at).map(readTask),
    running: (persona: string): Task[] => executing.all(persona).map(readTask),
  }
}
