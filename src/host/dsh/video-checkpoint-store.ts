import type { DatabaseSync } from 'node:sqlite'

// Durable bookkeeping for continuous video playback. Only clip-level metadata
// (segment boundaries, duration, title, model notes) is stored here. No media
// bytes, no player URL and no page-selected path ever reach this table.
export interface VideoCheckpointKey {
  identity:string
  sourceKey:string
  page:number
  modelKey:string
}
export interface SavedVideoSegment {
  segmentIndex:number
  start:number
  end:number
  duration:number
  audio:boolean
  title:string
  note:string
}
export interface SavedVideoPrefix {
  title:string
  duration:number
  audio:boolean
  end:number
  segments:SavedVideoSegment[]
  /** Valid answers beyond a hole. These do not count towards end or progress. */
  later?:SavedVideoSegment[]
}
export interface LoadPrefixOptions {
  /** Duration of the clip being played now. A larger drift invalidates the prefix. */
  duration?:number
  now?:number
  ttlMs?:number
}
export interface VideoCheckpointStore {
  loadPrefix(key:VideoCheckpointKey,options?:LoadPrefixOptions):SavedVideoPrefix|undefined
  saveSegment(key:VideoCheckpointKey,segment:SavedVideoSegment,now?:number):void
  clearVideo(key:VideoCheckpointKey):void
  pruneExpired(now?:number,ttlMs?:number):number
}
export interface SeriesAutoContinueTracker {
  countForDay(identity:string,day?:string):number
  canEnqueue(identity:string,day?:string):boolean
  recordEnqueued(identity:string,day?:string):number
}

export const VIDEO_CHECKPOINT_TTL_MS=7*24*60*60*1000
const DURATION_TOLERANCE=1.5
const MAX_DURATION=7200

// Segment metadata is only usable while it still describes the same video at the
// same position, so everything is validated against the first accepted segment.
function seconds(value:unknown,min:number,max:number) {
  return typeof value==='number' && Number.isFinite(value) && value>=min && value<=max
}
function normalizeNote(value:string) {
  return value.trim()
}

export function createVideoCheckpointStore(db:DatabaseSync):VideoCheckpointStore {
  db.exec(`CREATE TABLE IF NOT EXISTS companion_video_checkpoints (
    identity TEXT NOT NULL,
    source_key TEXT NOT NULL,
    page INTEGER NOT NULL,
    model_key TEXT NOT NULL,
    segment_index INTEGER NOT NULL,
    title TEXT NOT NULL,
    start_sec REAL NOT NULL,
    end_sec REAL NOT NULL,
    duration REAL NOT NULL,
    audio INTEGER NOT NULL,
    note TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (identity, source_key, page, model_key, segment_index)
  ) WITHOUT ROWID`)
  const select=db.prepare(`SELECT segment_index, title, start_sec, end_sec, duration, audio, note, updated_at
    FROM companion_video_checkpoints
    WHERE identity=? AND source_key=? AND page=? AND model_key=?
    ORDER BY segment_index`)
  const upsert=db.prepare(`INSERT INTO companion_video_checkpoints
    (identity, source_key, page, model_key, segment_index, title, start_sec, end_sec, duration, audio, note, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(identity, source_key, page, model_key, segment_index) DO UPDATE SET
      title=excluded.title, start_sec=excluded.start_sec, end_sec=excluded.end_sec,
      duration=excluded.duration, audio=excluded.audio, note=excluded.note, updated_at=excluded.updated_at`)
  const drop=db.prepare(`DELETE FROM companion_video_checkpoints
    WHERE identity=? AND source_key=? AND page=? AND model_key=?`)
  const dropExpired=db.prepare('DELETE FROM companion_video_checkpoints WHERE updated_at < ?')

  const loadPrefix=(key:VideoCheckpointKey,options?:LoadPrefixOptions):SavedVideoPrefix|undefined=>{
    const now=options?.now ?? Date.now()
    const ttl=options?.ttlMs ?? VIDEO_CHECKPOINT_TTL_MS
    const expected=options?.duration
    const rows=select.all(key.identity,key.sourceKey,key.page,key.modelKey) as Record<string,unknown>[]
    const segments:SavedVideoSegment[]=[]
    const later:SavedVideoSegment[]=[]
    let end=0
    let first:SavedVideoSegment|undefined
    for(const row of rows) {
      const index=Number(row.segment_index)
      if(!Number.isInteger(index) || index<0 || index>=400)continue
      const updated=Number(row.updated_at)
      if(!Number.isFinite(updated) || now-updated>ttl)continue
      const duration=Number(row.duration)
      if(!seconds(duration,1,MAX_DURATION))continue
      if(seconds(expected,1,MAX_DURATION) && Math.abs(duration-expected!)>DURATION_TOLERANCE)continue
      if(first && Math.abs(duration-first.duration)>DURATION_TOLERANCE)continue
      const start=Number(row.start_sec)
      const stop=Number(row.end_sec)
      if(!seconds(start,0,MAX_DURATION) || !Number.isFinite(stop) || stop<=start || stop>duration+0.1)continue
      if(index===0 && start>0.05)continue
      const note=typeof row.note==='string'?row.note:''
      if(!normalizeNote(note))continue
      const title=typeof row.title==='string'?row.title:''
      if(first && title!==first.title)continue
      const segment:SavedVideoSegment={segmentIndex:index,start,end:stop,duration,audio:Boolean(row.audio),title,note}
      first??=segment
      if(index!==segments.length || start>end+0.05 || stop<=end){
        later.push(segment)
        continue
      }
      segments.push(segment)
      end=stop
    }
    if(!first)return undefined
    return {
      title:first.title,
      duration:first.duration,
      audio:segments.length>0 && segments.every(segment=>segment.audio),
      end,
      segments,
      ...(later.length?{later}:{}),
    }
  }

  const saveSegment=(key:VideoCheckpointKey,segment:SavedVideoSegment,now?:number)=>{
    if(!seconds(segment.start,0,MAX_DURATION) || !seconds(segment.end,0,MAX_DURATION) ||
      !seconds(segment.duration,1,MAX_DURATION) || !Number.isInteger(segment.segmentIndex) || segment.segmentIndex<0 ||
      !Number.isFinite(now ?? Date.now()))throw new RangeError('video checkpoint segment out of range')
    upsert.run(key.identity,key.sourceKey,key.page,key.modelKey,segment.segmentIndex,
      typeof segment.title==='string'?segment.title.slice(0,180):'',
      segment.start,segment.end,segment.duration,segment.audio?1:0,
      typeof segment.note==='string'?segment.note:'',now ?? Date.now())
  }

  const clearVideo=(key:VideoCheckpointKey)=>{
    drop.run(key.identity,key.sourceKey,key.page,key.modelKey)
  }

  const pruneExpired=(now?:number,ttlMs?:number)=>{
    const cutoff=(now ?? Date.now())-(ttlMs ?? VIDEO_CHECKPOINT_TTL_MS)
    const result=dropExpired.run(cutoff)
    return Number(result.changes ?? 0)
  }

  return {loadPrefix,saveSegment,clearVideo,pruneExpired}
}

// Local calendar day. Auto-continue is a per-day budget, so the day boundary is
// the local midnight of the machine that is watching.
export function localDay(at:Date|number=new Date()) {
  const date=at instanceof Date?at:new Date(at)
  const month=`${date.getMonth()+1}`.padStart(2,'0')
  const day=`${date.getDate()}`.padStart(2,'0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function createSeriesAutoContinueTracker(db:DatabaseSync,maxPerDay=3):SeriesAutoContinueTracker {
  const limit=Number.isFinite(maxPerDay)?Math.min(99,Math.max(0,Math.floor(maxPerDay))):3
  db.exec(`CREATE TABLE IF NOT EXISTS companion_series_auto_continue (
    identity TEXT NOT NULL,
    day TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (identity, day)
  ) WITHOUT ROWID`)
  const select=db.prepare('SELECT count FROM companion_series_auto_continue WHERE identity=? AND day=?')
  const increment=db.prepare(`INSERT INTO companion_series_auto_continue (identity, day, count) VALUES (?,?,1)
    ON CONFLICT (identity, day) DO UPDATE SET count = count + 1 RETURNING count`)

  const countForDay=(identity:string,day:string=localDay())=>{
    const row=select.get(identity,day) as {count?:unknown}|undefined
    const count=Number(row?.count)
    return Number.isFinite(count) && count>0?Math.floor(count):0
  }
  const canEnqueue=(identity:string,day:string=localDay())=>countForDay(identity,day)<limit
  const recordEnqueued=(identity:string,day:string=localDay())=>{
    const row=increment.get(identity,day) as {count?:unknown}|undefined
    const count=Number(row?.count)
    return Number.isFinite(count) && count>0?Math.floor(count):1
  }
  return {countForDay,canEnqueue,recordEnqueued}
}
