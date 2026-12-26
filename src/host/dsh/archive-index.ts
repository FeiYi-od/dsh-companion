import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { ownerRecallEvent } from './owner-continuity.ts'
import type { RecallEvent, TopicQuery } from './continuity-types.ts'
import type { ArchiveOverview } from './growth-types.ts'
import { archiveSources, archiveTerms, isDayOverview, privateEvent } from './topic-recall.ts'
import { safeForPrivateContext } from '../../core/memory/pipeline.ts'

const DAY = 86_400_000
type Row = Record<string,unknown>
export type ArchiveReader = (row:Row)=>RecallEvent|undefined
export type MemoryCard = {
  id:number; kind:number; origin:number; day:number; at:number; recalled:number; times:number;
  channel:string; role:string; affinity:number; hint:string; turn:string
}
export type SearchPlan = {query:TopicQuery;cards:MemoryCard[]; days:number[]; overview:boolean; terms:string[]}
export const dateOf = (day:number)=>new Date(day*DAY).toISOString().slice(0,10)
const brief = (s:string,n:number)=>Array.from(s).slice(0,n).join('')
const marks = (n:number)=>Array.from({length:n},()=>'?').join(',')
const daySort = (b:MemoryCard,a:MemoryCard)=>a.affinity-b.affinity||a.at-b.at
function hintOf(e:RecallEvent) {
  const text=(e.source||e.text).replace(/\s+/gu,' ').trim()
  const label=e.role==='user'?'主人提到':e.role==='assistant'?'聊到':'分享了'
  // Extractive, local-only. Store the short topic cue separately from searchable terms.
  const heading=text.match(/《[^《》]{2,35}》/u)?.[0]
  const line=heading || text.split(/[。！？!?\n]/u).filter(x=>x.length>3).sort((a,b)=>b.length-a.length)[0] || text
  return label+'「'+brief(line,34)+(Array.from(line).length>34?'…':'')+'」'
}
function card(row:Row):MemoryCard {
  return {id:Number(row.id),kind:Number(row.kind),origin:Number(row.origin),day:Number(row.day),
    at:Number(row.at_ms),channel:String(row.channel),role:String(row.role),turn:String(row.turn_id||''),
    hint:String(row.hint),recalled:Number(row.last_access),times:Number(row.n_access),affinity:Number(row.score??0)}
}

/** SQLite posting lists point to local days and their compact cues. The only reads
 * of historical conversation bodies during search are primary-key lookups on selected days.
 * Derived rows are invalidated within the same transaction as a withdrawal or unlink. */
export function createArchiveIndex(db:DatabaseSync, offsetMinutes:number) {
  const offset=(Number.isInteger(offsetMinutes)&&Math.abs(offsetMinutes)<=840?offsetMinutes:480)*60000
  const dayOf=(ms:number)=>Math.floor((ms+offset)/DAY)
  function write<T>(f:()=>T) {
    db.exec('SAVEPOINT archive_change')
    try {const result=f();db.exec('RELEASE archive_change');return result}
    catch(error){db.exec('ROLLBACK TO archive_change; RELEASE archive_change');throw error}
  }
  const origins=['companion_owner_recall','companion_archive_share']
  write(()=>{
    db.exec(`
      CREATE TABLE IF NOT EXISTS companion_archive_state(id INTEGER PRIMARY KEY, zone INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS companion_archive_queue(
        kind INTEGER NOT NULL,origin INTEGER NOT NULL,identity TEXT NOT NULL,PRIMARY KEY(kind,origin));
      CREATE INDEX IF NOT EXISTS archive_queue_owner ON companion_archive_queue(identity);
      CREATE TABLE IF NOT EXISTS companion_archive_day(
        id INTEGER PRIMARY KEY,identity TEXT NOT NULL,day INTEGER NOT NULL,n INTEGER NOT NULL DEFAULT 0,
        summary TEXT, UNIQUE(identity,day));
      CREATE INDEX IF NOT EXISTS archive_unfinished ON companion_archive_day(identity,day) WHERE summary IS NULL;
      CREATE TABLE IF NOT EXISTS companion_archive_card(
        id INTEGER PRIMARY KEY AUTOINCREMENT,bucket INTEGER NOT NULL,kind INTEGER NOT NULL,origin INTEGER NOT NULL,
        at_ms INTEGER NOT NULL,role TEXT NOT NULL,channel TEXT NOT NULL,turn_id TEXT,hint TEXT NOT NULL,
        last_access INTEGER NOT NULL DEFAULT 0,n_access INTEGER NOT NULL DEFAULT 0,UNIQUE(kind,origin));
      CREATE INDEX IF NOT EXISTS archive_card_bucket ON companion_archive_card(bucket,at_ms);
      CREATE INDEX IF NOT EXISTS archive_card_turn ON companion_archive_card(turn_id) WHERE turn_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS companion_archive_term(
        term TEXT NOT NULL,bucket INTEGER NOT NULL,card INTEGER NOT NULL,
        PRIMARY KEY(term,bucket,card)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS archive_term_card ON companion_archive_term(card);
    `)
    const previous=db.prepare('SELECT zone FROM companion_archive_state WHERE id=1').get()
    const rebuild=previous?.zone!==offset
    if(rebuild) {
      db.exec('DELETE FROM companion_archive_queue; DELETE FROM companion_archive_term; DELETE FROM companion_archive_card; DELETE FROM companion_archive_day')
      db.prepare('INSERT OR REPLACE INTO companion_archive_state VALUES(1,?)').run(offset)
    }
    origins.forEach((table,kind)=>{
      const remove=`
        DELETE FROM companion_archive_queue WHERE kind=${kind} AND origin=old.rowid;
        DELETE FROM companion_archive_term WHERE card=(SELECT id FROM companion_archive_card WHERE kind=${kind} AND origin=old.rowid);
        DELETE FROM companion_archive_day WHERE n=1 AND id=(SELECT bucket FROM companion_archive_card WHERE kind=${kind} AND origin=old.rowid);
        UPDATE companion_archive_day SET n=n-1,summary=NULL WHERE id=(SELECT bucket FROM companion_archive_card WHERE kind=${kind} AND origin=old.rowid);
        DELETE FROM companion_archive_card WHERE kind=${kind} AND origin=old.rowid;`
      const insert=`INSERT OR IGNORE INTO companion_archive_queue VALUES(${kind},new.rowid,new.identity);`
      db.exec(`CREATE TRIGGER IF NOT EXISTS archive_add_${kind} AFTER INSERT ON ${table} BEGIN ${insert} END;
        CREATE TRIGGER IF NOT EXISTS archive_delete_${kind} AFTER DELETE ON ${table} BEGIN ${remove} END;
        CREATE TRIGGER IF NOT EXISTS archive_update_${kind} AFTER UPDATE ON ${table} BEGIN ${remove} ${insert} END;`)
      if(rebuild)db.exec(`INSERT OR IGNORE INTO companion_archive_queue SELECT ${kind},rowid,identity FROM ${table}`)
    })
  })
  const read=origins.map(table=>db.prepare(`SELECT * FROM ${table} WHERE rowid=? AND identity=?`))
  // A clock correction may temporarily put a receipt in the future. Leave it in
  // the queue without starving eligible rows behind it or spinning on a full batch.
  const queued=db.prepare(`SELECT kind,origin FROM companion_archive_queue q WHERE identity=? AND
    (CASE kind WHEN 0 THEN (SELECT at_ms FROM companion_owner_recall WHERE rowid=q.origin)
     ELSE (SELECT at_ms FROM companion_archive_share WHERE rowid=q.origin) END)<=? ORDER BY q.rowid LIMIT ?`)
  const ack=db.prepare('DELETE FROM companion_archive_queue WHERE kind=? AND origin=?')
  const addDay=db.prepare(`INSERT INTO companion_archive_day(identity,day,n) VALUES(?,?,1)
    ON CONFLICT(identity,day) DO UPDATE SET n=n+1,summary=NULL RETURNING id`)
  const addCard=db.prepare(`INSERT INTO companion_archive_card(bucket,kind,origin,at_ms,role,channel,turn_id,hint)
    VALUES(?,?,?,?,?,?,?,?)`)
  const addTerm=db.prepare('INSERT OR IGNORE INTO companion_archive_term VALUES(?,?,?)')
  function resolve(identity:string,kind:number,origin:number,at:number,share:ArchiveReader) {
    const row=read[kind]?.get(origin,identity)
    if(!row||Number(row.at_ms)>at)return
    const event=kind===0?ownerRecallEvent(row,at):share(row)
    if(event&&event.text&&safeForPrivateContext(event.text)&&(!event.source||safeForPrivateContext(event.source)))return privateEvent(event)
  }
  function flush(identity:string,at:number,share:ArchiveReader,limit=128) {
    if(!identity||!db.isOpen)return 0
    return write(()=>{
      const backlog=queued.all(identity,at,limit)
      for(const row of backlog) {
        const k=Number(row.kind),id=Number(row.origin)
        const event=resolve(identity,k,id,at,share)
        if(event) {
          const bucket=Number(addDay.get(identity,dayOf(event.at))!.id)
          const slot=addCard.run(bucket,k,id,event.at,event.role,event.platform,event.turn??null,hintOf(event)).lastInsertRowid
          for(const term of new Set(archiveTerms(event.text+' '+(event.source||''))))addTerm.run(term,bucket,slot)
          for(const source of archiveSources(event))addTerm.run(':source:'+source,bucket,slot)
        }
        ack.run(k,id)
      }
      return backlog.length
    })
  }
  const stats=db.prepare('SELECT count(*) AS days,coalesce(sum(n),0) AS events,min(day) AS first,max(day) AS last FROM companion_archive_day WHERE identity=? AND day<=?')
  const unfinished=db.prepare('SELECT * FROM companion_archive_day WHERE identity=? AND day<? AND summary IS NULL ORDER BY day DESC LIMIT ?')
  const recent=db.prepare('SELECT * FROM companion_archive_day WHERE identity=? AND day<=? ORDER BY day DESC LIMIT 7')
  const updateSummary=db.prepare('UPDATE companion_archive_day SET summary=? WHERE id=?')
  const byDay=db.prepare(`SELECT c.*,d.day FROM companion_archive_card c JOIN companion_archive_day d ON d.id=c.bucket
    WHERE c.bucket=? AND c.at_ms>=? AND c.at_ms<? ORDER BY c.at_ms DESC LIMIT 16`)
  // Sample each part of the day instead of letting a burst of late-night messages replace the whole day.
  function summarize(row:Row) {
    const day=Number(row.day),start=day*DAY-offset
    const picks:MemoryCard[]=[]
    const seen=new Set<string>()
    for(let i=0;i<6;i++){
      const candidates=byDay.all(Number(row.id),start+i*DAY/6,start+(i+1)*DAY/6).map(card)
      const best=candidates.filter(c=>!seen.has(c.hint)).sort((a,b)=>weight(b)-weight(a))
      const pick=best[0]
      if(pick){seen.add(pick.hint);picks.push(pick)}
    }
    function weight(c:MemoryCard){return c.hint.length+(c.role==='user'?10:0)+(c.hint.includes('《')?22:0)}
    if(picks.length<3)for(const c of byDay.all(Number(row.id),start,start+DAY).map(card)){
      if(picks.length>=3)break
      if(!seen.has(c.hint)){picks.push(c);seen.add(c.hint)}
    }
    const list=picks.sort((a,b)=>a.at-b.at).map(c=>[c.id,c.hint])
    updateSummary.run(JSON.stringify(list),Number(row.id))
    return list
  }
  function finish(identity:string,at:number,limit=12) {
    if(!db.isOpen||!identity)return 0
    return write(()=>{
      const rows=unfinished.all(identity,dayOf(at),limit)
      for(const row of rows)summarize(row)
      return rows.length
    })
  }
  const proof=db.prepare('SELECT kind,origin FROM companion_archive_card WHERE id=? AND bucket=?')
  function overview(identity:string,at:number,share:ArchiveReader):ArchiveOverview {
    const today=dayOf(at), total=stats.get(identity,today)!
    const result:ArchiveOverview={days:Number(total.days),events:Number(total.events),recent:[]}
    if(!total.days)return result
    result.earliest=dateOf(Number(total.first))
    result.latest=dateOf(Number(total.last))
    for(const row of recent.all(identity,today)){
      const list=row.summary?JSON.parse(String(row.summary)):summarize(row)
      const lines:string[]=[]
      for(const [id,line] of list){
        const ref=proof.get(id,Number(row.id))
        if(ref&&resolve(identity,Number(ref.kind),Number(ref.origin),at,share)&&safeForPrivateContext(line))lines.push(line)
      }
      if(lines.length)result.recent.push({day:dateOf(Number(row.day)),summary:lines.join('。'),count:Number(row.n)})
    }
    return result
  }
  const sqlCache=new Map<string,StatementSync>()
  function prepare(sql:string){
    if(sqlCache.size>=100)sqlCache.clear()
    if(!sqlCache.has(sql))sqlCache.set(sql,db.prepare(sql))
    return sqlCache.get(sql)!
  }
  function plan(identity:string,at:number,query:TopicQuery,quote?:string,exclude:ReadonlySet<string>=new Set()):SearchPlan {
    const terms=[...new Set(archiveTerms(query.text))].slice(0,32)
    if(quote)for(const term of archiveTerms(quote).slice(0,12))if(!terms.includes(term))terms.push(term)
    const start=Math.max(0,query.start??0),end=Math.min(at+1,query.end??at+1)
    const overview=isDayOverview(query)
    const result:SearchPlan={query,terms,cards:[],days:[],overview}
    if(!identity||start>=end||(!terms.length&&!overview&&!query.followup&&!query.explicitTime&&!query.role&&!query.platform))return result
    const filters=['d.identity=?','d.day BETWEEN ? AND ?','c.at_ms>=?','c.at_ms<?']
    const values:SQLInputValue[]=[identity,dayOf(start),dayOf(end-1),start,end]
    if(query.platform){filters.push('c.channel=?');values.push(query.platform)}
    if(query.sourcePlatform){
      filters.push('EXISTS(SELECT 1 FROM companion_archive_term s WHERE s.term=? AND s.bucket=d.id AND s.card=c.id)')
      values.push(':source:'+query.sourcePlatform)
    }
    if(exclude.size){filters.push(`(c.turn_id IS NULL OR c.turn_id NOT IN (${marks(exclude.size)}))`);values.push(...exclude)}
    if(query.role==='user')filters.push("c.role='user'")
    if(overview&&query.role==='share')filters.push("c.role='share'")
    else if(overview&&query.role==='assistant')filters.push("c.role='assistant'")
    else if(query.role==='assistant'||query.role==='share')filters.push("c.role<>'user'")
    const join=terms.length?`JOIN companion_archive_term t ON t.card=c.id AND t.term IN (${marks(terms.length)})`:''
    const base=`FROM companion_archive_day d JOIN companion_archive_card c ON c.bucket=d.id ${join} WHERE ${filters.join(' AND ')}`
    // Determine candidate days from the term index and metadata. No body scan.
    const limit=query.ordinal?64:12
    const range=end-start
    const daysForQuery=()=>{
      if(!terms.length){
        const broad=overview && !query.platform && !query.role && !query.sourcePlatform && range>12*DAY
        // Only scan day IDs for a panoramic view. Load summaries for the sample below.
        const buckets=prepare(`SELECT d.id,d.day FROM companion_archive_day d WHERE ${filters.slice(0,2).join(' AND ')}
          AND EXISTS(SELECT 1 FROM companion_archive_card c WHERE c.bucket=d.id AND ${filters.slice(2).join(' AND ')})
          ORDER BY d.day DESC LIMIT ?`).all(...values,broad?-1:limit)
        if(!broad||buckets.length<=10)return buckets
        return Array.from({length:10},(_,i)=>buckets[Math.round((buckets.length-1)*i/9)]!)
      }
      const sources=range<=14*DAY?base:`FROM companion_archive_term t
        CROSS JOIN companion_archive_day d ON d.id=t.bucket
        CROSS JOIN companion_archive_card c ON c.id=t.card AND c.bucket=d.id
        WHERE t.term IN (${marks(terms.length)}) AND ${filters.join(' AND ')}`
      return prepare(`SELECT d.id,d.day,count(DISTINCT t.term) AS strength ${sources}
        GROUP BY d.id ORDER BY strength DESC,d.day DESC LIMIT ?`).all(...terms,...values,limit)
    }
    const days=daysForQuery()
    if(!days.length)return result
    result.days=days.map(d=>Number(d.day))
    const ids=days.map(d=>Number(d.id))
    // Prefer a representative spread of the selected days for a retrospective.
    // Specific questions use the full day keyword index, even if a topic did not fit its short summary.
    if(overview && !query.role && !query.platform && !query.sourcePlatform){
      const pick=db.prepare(`SELECT c.*,d.day FROM companion_archive_card c JOIN companion_archive_day d ON d.id=c.bucket
        WHERE c.id=? AND c.bucket=? AND c.at_ms>=? AND c.at_ms<?`)
      const summary=prepare('SELECT summary FROM companion_archive_day WHERE id=?')
      const others:MemoryCard[]=[]
      for(const d of days.slice(0,10)){
        const saved=summary.get(Number(d.id))?.summary
        const list=saved?JSON.parse(String(saved)):summarize(d)
        let first=true
        for(const [id] of list){
          const c=pick.get(id,Number(d.id),start,end)
          if(c && !exclude.has(String(c.turn_id))){
            (first?result.cards:others).push(card(c))
            first=false
          }
        }
      }
      result.cards.push(...others)
      if(result.cards.length)return result
    }
    const rows=prepare(`SELECT c.*,d.day,${terms.length?'count(*)':'0'} AS score ${base}
      AND d.id IN (${marks(ids.length)}) GROUP BY c.id ORDER BY score DESC,c.at_ms DESC LIMIT ?`)
      .all(...terms,...values,...ids,query.ordinal?160:64)
    result.cards=rows.map(card).sort(daySort)
    return result
  }
  const current=db.prepare(`SELECT c.kind,c.origin FROM companion_archive_card c JOIN companion_archive_day d
    ON d.id=c.bucket WHERE c.id=? AND d.identity=?`)
  const related=db.prepare(`SELECT c.*,d.day FROM companion_archive_card c JOIN companion_archive_day d ON c.bucket=d.id
    WHERE c.turn_id=? AND d.identity=? AND c.at_ms<=? LIMIT 8`)
  function details(identity:string,at:number,plan:SearchPlan,share:ArchiveReader,limit=24){
    const hits=new Map<number,RecallEvent>()
    function add(c:MemoryCard){
      if(hits.has(c.id)||hits.size>=limit)return
      const row=current.get(c.id,identity)
      if(!row)return
      const event=resolve(identity,Number(row.kind),Number(row.origin),at,share)
      if(event)hits.set(c.id,event)
    }
    const first=plan.cards.slice(0,Math.max(1,Math.floor(limit*.75)))
    for(const c of first)add(c)
    for(const c of first)if(c.turn&&hits.size<limit)
      for(const partner of related.all(c.turn,identity,at).map(card))add(partner)
    for(const c of plan.cards){if(hits.size>=limit)break;add(c)}
    return hits
  }
  const mark=db.prepare(`UPDATE companion_archive_card SET last_access=?,n_access=n_access+1 WHERE id=?
    AND last_access<? AND EXISTS(SELECT 1 FROM companion_archive_day d WHERE d.id=companion_archive_card.bucket AND d.identity=?)`)
  function reinforce(identity:string,ids:Iterable<number>,at:number) {
    if(db.isOpen)write(()=>{for(const id of new Set(ids))mark.run(at,id,at-60_000,identity)})
  }
  return {flush,finish,overview,plan,details,reinforce}
}
export type ArchiveIndex = ReturnType<typeof createArchiveIndex>
