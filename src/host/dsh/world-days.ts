import type { DatabaseSync } from 'node:sqlite'
import type { LifeEngine } from '../../core/life/engine.ts'
import type { Happening } from '../../core/world/happenings.ts'
import { saveLifeSnapshot } from '../../infrastructure/storage/life-snapshot.ts'

interface DayState {
  readonly plan: readonly Happening[]
  readonly settled: readonly string[]
}

const endOf = (event: Happening): number => Date.parse(event.atIso) + event.minutes * 60_000
const isActiveAt = (event: Happening, atMs: number): boolean => Date.parse(event.atIso) <= atMs && atMs < endOf(event)

export function createWorldDays(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_world_day (
      identity TEXT NOT NULL, day TEXT NOT NULL, plan TEXT NOT NULL, settled TEXT NOT NULL,
      PRIMARY KEY (identity, day)
    ) WITHOUT ROWID
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_world_day_started (
      identity TEXT NOT NULL, day TEXT NOT NULL, happening_id TEXT NOT NULL,
      PRIMARY KEY (identity, day, happening_id)
    ) WITHOUT ROWID
  `)
  const lookup = db.prepare('SELECT plan, settled FROM companion_world_day WHERE identity = ? AND day = ?')
  const write = db.prepare(`
    INSERT INTO companion_world_day (identity, day, plan, settled) VALUES (?, ?, ?, ?)
    ON CONFLICT(identity, day) DO UPDATE SET settled = excluded.settled
  `)
  const recent = db.prepare('SELECT day, plan, settled FROM companion_world_day WHERE identity = ? ORDER BY day DESC LIMIT 10')
  const byDateRange = db.prepare(`SELECT day, plan, settled FROM companion_world_day
    WHERE identity = ? AND day BETWEEN ? AND ? ORDER BY day DESC`)
  const startedRows = db.prepare('SELECT happening_id FROM companion_world_day_started WHERE identity = ? AND day = ?')
  const markStarted = db.prepare('INSERT INTO companion_world_day_started (identity, day, happening_id) VALUES (?, ?, ?)')
  const removeStarted = db.prepare('DELETE FROM companion_world_day_started WHERE identity = ? AND day = ? AND happening_id = ?')
  const startedFor = (identity: string, day: string) => new Set(startedRows.all(identity, day).map((row) => row['happening_id']))
  const read = (row: unknown): DayState => {
    const stored = row as { plan: string; settled: string }
    return { plan: JSON.parse(stored.plan) as Happening[], settled: JSON.parse(stored.settled) as string[] }
  }
  const completedOf = (row: unknown) => {
    const { plan, settled } = read(row)
    const completed = new Set(settled)
    return plan.filter((event) => completed.has(event.happeningId))
  }
  return {
    recent(identity: string) {
      return recent.all(identity).flatMap(completedOf)
    },
    forDateRange(identity: string, from: string, through: string) {
      return byDateRange.all(identity, from, through).flatMap(completedOf)
    },
    plannedForDay(identity: string, day: string): readonly Happening[] {
      const existing = lookup.get(identity, day)
      return existing === undefined ? [] : read(existing).plan
    },
    activeReplyExceptions(identity: string, day: string, atMs: number): readonly Happening[] {
      const existing = lookup.get(identity, day)
      if (existing === undefined) return []
      const started = startedFor(identity, day)
      return read(existing).plan.filter((event) => event.replyException !== undefined
        && started.has(event.happeningId) && isActiveAt(event, atMs))
    },
    settle(input: {
      readonly identity: string
      readonly day: string
      readonly engine: LifeEngine
      readonly personaHash: string
      readonly untilMs: number
      readonly plan: () => readonly Happening[]
    }) {
      const { identity, day, engine, untilMs } = input
      let before: ReturnType<LifeEngine['snapshot']> | undefined
      db.exec('BEGIN IMMEDIATE')
      try {
        const old = lookup.get(identity, day)
        const { plan, settled } = old === undefined ? { plan: input.plan(), settled: [] } : read(old)
        const done = new Set(settled)
        const started = startedFor(identity, day)
        const due = plan.filter((event) => !done.has(event.happeningId) && endOf(event) <= untilMs)
        const opening = plan.filter((event) => event.replyException !== undefined && !done.has(event.happeningId) &&
          !started.has(event.happeningId) && isActiveAt(event, untilMs))
        if (due.length > 0 || opening.length > 0) before = engine.snapshot()
        if (due.length > 0) {
          const result = engine.recordWorldHappenings(due)
          if (!result.ok) throw new Error(result.error.message)
          for (const event of due) {
            done.add(event.happeningId)
            if (started.has(event.happeningId)) removeStarted.run(identity, day, event.happeningId)
          }
        }
        if (opening.length > 0) {
          const result = engine.recordWorldHappenings(opening, 'start')
          if (!result.ok) throw new Error(result.error.message)
          for (const event of opening) markStarted.run(identity, day, event.happeningId)
        }
        if (before !== undefined) saveLifeSnapshot(db, input.personaHash, engine.snapshot())
        if (old === undefined && plan.length > 0 || due.length > 0) {
          write.run(identity, day, JSON.stringify(plan), JSON.stringify([...done]))
        }
        db.exec('COMMIT')
        return due
      } catch (error) {
        db.exec('ROLLBACK')
        if (before !== undefined) engine.restoreSnapshot(before)
        throw error
      }
    },
  }
}
