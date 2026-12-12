import type { DatabaseSync } from 'node:sqlite'
import { DEFAULT_LIFE_SCHEDULE_SETTINGS, parseLifeScheduleSettings, type LifeScheduleSettings } from '../../core/life/generation-settings.ts'

export function createLifeScheduleSettingsStore(db: DatabaseSync) {
  db.exec(`create table if not exists companion_life_schedule_settings (
    identity text not null, effective_date text not null, body text not null,
    primary key (identity, effective_date)
  );
  create table if not exists companion_life_schedule_cutover (
    persona_hash text primary key, activated_at integer not null
  );`)
  const read = db.prepare(`select body from companion_life_schedule_settings
    where identity = ? and effective_date <= ? order by effective_date desc limit 1`)
  const save = db.prepare(`insert into companion_life_schedule_settings(identity, effective_date, body) values (?, ?, ?)
    on conflict(identity, effective_date) do update set body=excluded.body`)
  const readCutover = db.prepare('select activated_at from companion_life_schedule_cutover where persona_hash = ?')
  const recordCutover = db.prepare('insert or ignore into companion_life_schedule_cutover(persona_hash, activated_at) values (?, ?)')

  return {
    readAt(identity: string, date: string): LifeScheduleSettings {
      const row = read.get(identity, date)
      if (typeof row?.body === 'string') {
        try { return parseLifeScheduleSettings(JSON.parse(row.body)) ?? DEFAULT_LIFE_SCHEDULE_SETTINGS } catch { /* A damaged revision uses baseline settings. */ }
      }
      return DEFAULT_LIFE_SCHEDULE_SETTINGS
    },
    save(identity: string, date: string, settings: LifeScheduleSettings): LifeScheduleSettings {
      save.run(identity, date, JSON.stringify(settings))
      return settings
    },
    readCutover(personaHash: string): number | undefined {
      const at = readCutover.get(personaHash)?.activated_at
      return typeof at === 'number' ? at : undefined
    },
    recordCutover(personaHash: string, at: number): void {
      recordCutover.run(personaHash, at)
    },
  }
}

