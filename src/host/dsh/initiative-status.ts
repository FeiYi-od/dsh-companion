import type { DatabaseSync } from 'node:sqlite'
import { digest } from '../../core/proactive/owner-topics.ts'
import { initiativeLabels } from '../../core/proactive/initiative.ts'
import type { InitiativePurpose } from '../../core/proactive/policy.ts'

export function summarizeRound(purposes: ReadonlyMap<string, InitiativePurpose>, excluded: readonly {reason:string}[]) {
  const breakdown: Record<string,number> = Object.fromEntries(Object.values(initiativeLabels).map(label=>[label,0]))
  for (const purpose of purposes.values()) {
    const name=initiativeLabels[purpose]
    breakdown[name]=(breakdown[name]??0)+1
  }
  const blocks: Record<string,number> = {}
  for (const {reason} of excluded) blocks[reason]=(blocks[reason]??0)+1
  return {candidates:purposes.size,breakdown,blocks}
}
type Round = ReturnType<typeof summarizeRound>

// Only fixed policy labels and totals, never chat, source URLs, drafts or IDs.
export function createInitiativeStatus(db:DatabaseSync,identity:()=>string) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_initiative_status (scope TEXT PRIMARY KEY, at INTEGER, reason TEXT, summary TEXT)')
  const latest = db.prepare('SELECT at,reason,summary FROM companion_initiative_status WHERE scope=?')
  const save = db.prepare('INSERT OR REPLACE INTO companion_initiative_status VALUES (?,?,?,?)')
  const sent = db.prepare("SELECT max(at_ms) AS at FROM companion_share_feedback WHERE scope=? AND kind IN ('share','part','revisit') AND at_ms<=?")
  const scope=()=>digest(identity())
  return {
    note(at:number,reason:string,round?:Round) {
      const key=scope(), prev=latest.get(key)
      const summary=round ? JSON.stringify(round) : String(prev?.summary??'{}')
      if (prev?.reason!==reason || prev.summary!==summary) save.run(key,at,reason,summary)
    },
    read(at:number) {
      const key=scope(), row=latest.get(key), last=sent.get(key,at)?.at
      let round:Partial<Round>={}
      if (row) try { round=JSON.parse(String(row.summary)) as Round } catch { /* Keep the time and reason. */ }
      return {...round, ...(typeof last==='number'?{lastSentAt:last}:{}),
        ...(row?{lastDecision:{at:Number(row.at),reason:String(row.reason)}}:{})}
    },
    clear(){db.exec('DELETE FROM companion_initiative_status')},
  }
}
