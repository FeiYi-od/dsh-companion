// Same-process capability shared by DSH plugins. No public HTTP send route or credential exchange.
export type Site = 'qq'|'wechat'|'bilibili'
export type Scope = 'self'|'selected'|'friends'|'public'
export type Kind = 'post'|'like'|'comment'|'reply'
export type Thread = {type:11|17; oid:string}
export type FeedSummary = {at:number;total:number;words:number;pictures:number;videos:number;other:number;eligible:number}
export type Item = {id:string; author:string; text:string; thread?:Thread; liked?:boolean; replies?:{id:string;author:string;text:string}[]}
export type Submission = {
  key:string; account:string; kind:Kind; scope:Scope; users:string[]; text:string
  id:string; author:string; reply:string; peer:string; thread?:Thread; current:()=>boolean
}
export type Receipt = {state:'sent'|'rejected'|'uncertain'; receipt?:string}
export type SocialPort = {
  probe():Promise<{account:string; issue?:string}>
  inspect?(account:string,includePictures:boolean):Promise<FeedSummary>
  read(account:string,author:string,options?:{includePictures?:boolean;fresh?:boolean}):Promise<Item[]>
  submit(input:Submission):Promise<Receipt>
}
const key=Symbol.for('dsh.companion.social.v1')
function ports(): Map<string,SocialPort> {
  if(!Reflect.has(process,key)) Reflect.set(process,key,new Map<string,SocialPort>())
  return Reflect.get(process,key) as Map<string,SocialPort>
}
export function registerSocial(site:Site,port:number,service:SocialPort){
  const id=site+':'+port
  ports().set(id,service)
  return ()=>{if(ports().get(id)===service)ports().delete(id)}
}
export const resolveSocial=(site:Site,port:number)=>ports().get(site+':'+port)
export const record=(x:unknown):Record<string,unknown>=>typeof x==='object'&&x!==null?x as Record<string,unknown>:{}
export const rows=(x:unknown)=>Array.isArray(x)?x.map(record):[]
export const str=(x:unknown)=>typeof x==='string'?x:typeof x==='number'&&Number.isSafeInteger(x)?String(x):''
export const digits=(x:string)=>/^[1-9]\d{0,19}$/u.test(x)
