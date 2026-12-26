import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { mimeFromMagic } from '../../core/media/media-fetch.ts'

export type Photo = { hash:string, mime:string, bytes:Uint8Array }
type Details = { features:string[], relation:string, author:string, style:string }
export type Appearance = Details & {
  id:string, name:string, variant:string, self:boolean, builtin:boolean,
  source:string, status:'confirmed'|'likely'|'pending',
}
type Candidate = { persona:string, until:number, photo:Photo, ref:Appearance }
type Fields = Record<string,unknown>
const MAX_REFS=24

export const clean=(v:unknown,n=30)=>typeof v==='string'?v.trim().replace(/[^\p{L}\p{N}· .（）()_-]/gu,'').slice(0,n):''
export function photoOf(hash:string,bytes:Uint8Array):Photo|undefined {
  const mime=mimeFromMagic(bytes)
  if(!mime?.startsWith('image/')||bytes.byteLength>8*1024*1024)return
  return {hash,mime,bytes}
}

function details(q:Fields,previous?:Details):Details {
  const note=(v:unknown,limit:number)=>typeof v==='string'?v.trim().replace(/[\p{C}<>]/gu,'').slice(0,limit):''
  const tags=typeof q.features==='string'?q.features.split(/[,，、\n]+/u):q.features
  const features=Array.isArray(tags)
    ? [...new Set(tags.slice(0,32).map(tag=>clean(tag,24)).filter(Boolean))].slice(0,12)
    : previous?.features??[]
  return {
    features, relation:note(q.relation??previous?.relation,100),
    author:note(q.author??previous?.author,40), style:note(q.style??previous?.style,40),
  }
}

/** Only owner-confirmed images enter the durable table or take part in matching. */
export function createCharacterProfiles(db:DatabaseSync,now:()=>number){
  db.exec('CREATE TABLE IF NOT EXISTS companion_appearance_ref (persona TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,variant TEXT NOT NULL,self INTEGER NOT NULL,image BLOB NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(persona,id),UNIQUE(persona,digest))')
  const columns=db.prepare('PRAGMA table_info(companion_appearance_ref)').all()
  if(!columns.some(c=>c.name==='metadata'))db.exec("ALTER TABLE companion_appearance_ref ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'")
  const candidates=new Map<string,Candidate>()
  const find=db.prepare('SELECT id,name,variant,self,metadata FROM companion_appearance_ref WHERE persona=? AND digest=?')
  const exact=(persona:string,hash:string)=>find.get(persona,hash)
  const confirmed=(persona:string):Appearance[]=>db.prepare(
    'SELECT id,name,variant,self,metadata FROM companion_appearance_ref WHERE persona=? ORDER BY rowid DESC LIMIT 24'
  ).all(persona).map(row=>{
    const meta=JSON.parse(String(row.metadata)) as Fields
    return {
      id:String(row.id),name:String(row.name),variant:String(row.variant),self:!!row.self,builtin:false,
      source:String(meta.source??'主人上传'),status:'confirmed',...details(meta),
    }
  })
  function drafts(persona:string){
    const at=now()
    for(const [id,c] of candidates)if(c.until<=at)candidates.delete(id)
    return [...candidates.values()].filter(c=>c.persona===persona)
  }
  function stage(persona:string,photo:Photo,info:Pick<Appearance,'name'|'variant'|'self'|'features'|'source'|'status'>){
    if(exact(persona,photo.hash))return
    const old=drafts(persona).find(c=>c.photo.hash===photo.hash)
    if(old?.ref.status==='likely'&&info.status==='pending')return
    const id=old?.ref.id??randomUUID()
    // Bounded, process-local review queue. Never persist a search result or an
    // unconfirmed chat image. Expiry and eviction also invalidate the panel ID.
    candidates.delete(id)
    let size=photo.bytes.length
    for(const c of candidates.values())size+=c.photo.bytes.length
    while(candidates.size>=12||size>24*1024*1024){
      const first=candidates.values().next().value!
      size-=first.photo.bytes.length
      candidates.delete(first.ref.id)
    }
    const ref:Appearance={id,builtin:false,author:'',relation:'',style:'',...info}
    candidates.set(id,{persona,photo,ref,until:now()+24*3600_000})
  }
  function portrait(persona:string,id:string){
    const candidate=drafts(persona).find(c=>c.ref.id===id)
    if(candidate)return {mime:candidate.photo.mime,bytes:Buffer.from(candidate.photo.bytes)}
    const item=db.prepare('SELECT image FROM companion_appearance_ref WHERE persona=? AND id=?').get(persona,id)
    if(!(item?.image instanceof Uint8Array))return
    const mime=mimeFromMagic(item.image)
    if(mime?.startsWith('image/'))return {mime,bytes:item.image}
    return
  }
  function save(persona:string,photo:Photo,q:Fields,origin:'upload'|'correction'|'confirm'){
    const name=clean(q.name)
    if(!name||typeof q.self!=='boolean')return '请填写名字并指定角色身份'
    const old=exact(persona,photo.hash)
    if(old&&origin==='upload')return '已经保存过这张参考图'
    const previous=old?JSON.parse(String(old.metadata)) as Fields:undefined
    const draft=drafts(persona).find(c=>c.photo.hash===photo.hash)?.ref
    const variant=clean(q.variant)||clean(old?.variant)||draft?.variant||'默认'
    const source=origin==='upload'?'主人上传':origin==='correction'?'主人纠错'+(draft?' · '+draft.source:''):
      draft?'主人确认 · '+draft.source:previous?.source??'主人确认'
    const fromChat=previous?previous.fromChat===true:origin!=='upload'
    const metadata=JSON.stringify({source,fromChat,...details(q,previous?details(previous):draft)})
    if(old){
      db.prepare('UPDATE companion_appearance_ref SET name=?,variant=?,self=?,metadata=? WHERE persona=? AND id=?')
        .run(name,variant,Number(q.self),metadata,persona,String(old.id))
    }else{
      if(Number(db.prepare('SELECT count(*) AS n FROM companion_appearance_ref WHERE persona=?').get(persona)?.n)>=MAX_REFS)
        return '最多保存 24 张自定义参考图'
      db.prepare('INSERT INTO companion_appearance_ref (persona,id,name,variant,self,image,digest,metadata) VALUES (?,?,?,?,?,?,?,?)')
        .run(persona,draft?.id??randomUUID(),name,variant,Number(q.self),photo.bytes,photo.hash,metadata)
    }
    if(draft)candidates.delete(draft.id)
    return ''
  }
  function confirm(persona:string,q:Fields){
    const draft=drafts(persona).find(c=>c.ref.id===q.id)
    if(draft)return save(persona,draft.photo,q,'confirm')
    if(typeof q.id==='string'){
      const row=db.prepare('SELECT digest,image FROM companion_appearance_ref WHERE persona=? AND id=?').get(persona,q.id)
      const photo=row?.image instanceof Uint8Array&&photoOf(String(row.digest),row.image)
      if(photo)return save(persona,photo,q,'confirm')
    }
    return '当前角色没有这张图，或候选已过期'
  }
  function remove(persona:string,id:string){
    const draft=candidates.get(id)
    if(draft?.persona===persona){
      candidates.delete(id)
      return draft.photo.hash
    }
    const row=db.prepare('DELETE FROM companion_appearance_ref WHERE persona=? AND id=? RETURNING digest').get(persona,id)
    return row?String(row.digest):undefined
  }
  function discard(persona?:string){
    for(const [id,c] of candidates)if(persona===undefined||persona===c.persona)candidates.delete(id)
  }
  return {confirmed,exact,stage,save,confirm,remove,portrait,discard,
    list:(persona:string)=>[...confirmed(persona),...drafts(persona).map(c=>c.ref)],
    clearLearned(persona:string){
      // Reset/unlink clears chat-derived memory, preserving the configured private library.
      db.prepare("DELETE FROM companion_appearance_ref WHERE persona=? AND json_extract(metadata,'$.fromChat')=1").run(persona)
    },
  }
}
