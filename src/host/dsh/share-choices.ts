import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import type { ProactiveCandidate } from '../../core/proactive/policy.ts'

type Choice = 'defer' | 'hold' | 'skip'
const DAY = 86_400_000

/** Persist a choice, never a draft or link. Every later opportunity must pass current checks again. */
export function createShareChoices(db: DatabaseSync, identity: () => string) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_share_choice (identity TEXT NOT NULL, ref TEXT NOT NULL, action TEXT NOT NULL, context TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(identity,ref)) WITHOUT ROWID')
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  const ref = (item: ProactiveCandidate) => digest(item.dedupeKey.replace(/^share:discovery:\d{4}-\d\d-\d\d:/u, 'video:'))
  const pick = db.prepare('SELECT action,context FROM companion_share_choice WHERE identity=? AND ref=? AND expires>?')
  const upsert = db.prepare('INSERT OR REPLACE INTO companion_share_choice VALUES (?,?,?,?,?)')
  const erase = db.prepare('DELETE FROM companion_share_choice WHERE identity=? AND ref=?')
  return {
    remember(item: ProactiveCandidate, action: Choice, context: string, at: number) {
      db.prepare('DELETE FROM companion_share_choice WHERE expires<=?').run(at)
      upsert.run(identity(),ref(item),action,digest(context),at + (action === 'skip' ? 7 : 1) * DAY)
    },
    reason(item: ProactiveCandidate, at: number, context: string, inChat = false): string {
      const row = pick.get(identity(),ref(item),at)
      if (!row) return ''
      if (row.action === 'skip') return '她决定不分享这条内容'
      if (inChat) return ''
      if (row.action === 'defer') return '等聊到相关话题时再提'
      return row.context === digest(context) ? '先留着，等对话或状态有变化再考虑' : ''
    },
    sent(item: ProactiveCandidate) { erase.run(identity(),ref(item)) },
    waiting(at: number) {
      const row = db.prepare("SELECT action FROM companion_share_choice WHERE identity=? AND expires>? AND action!='skip' ORDER BY expires DESC,ref LIMIT 1").get(identity(),at)
      if (row) return row.action === 'defer' ? '等聊到相关话题时再提' : '先留着，等对话或状态有变化再考虑'
      return undefined
    },
    pending(at: number) {
      return Number(db.prepare("SELECT count(*) AS n FROM companion_share_choice WHERE identity=? AND action!='skip' AND expires>?").get(identity(),at)?.n ?? 0)
    },
    clear() { db.exec('DELETE FROM companion_share_choice') },
  }
}
