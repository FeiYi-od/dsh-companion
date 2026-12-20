import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import type {ContactStore} from '../../core/identity/contacts.ts'
import {TIER_BASELINE} from '../../core/identity/relation.ts'

/** 按世界、人设和已核验的主账号恢复分值，临时联系人序号不能用作跨重启身份。 */
export function createOwnerBond(db:DatabaseSync,contacts:ContactStore|undefined,identity:()=>string,
  bindings:()=>readonly {platform:string;accountId:string;state:string}[]){
  db.exec(`CREATE TABLE IF NOT EXISTS companion_owner_bond_v1 (
    scope TEXT PRIMARY KEY,score INTEGER NOT NULL CHECK(score BETWEEN 0 AND 100))`)
  const read=db.prepare('SELECT score FROM companion_owner_bond_v1 WHERE scope=?')
  const save=db.prepare('INSERT OR REPLACE INTO companion_owner_bond_v1 VALUES(?,?)')
  let last:string|undefined
  let lastContact:string|undefined
  function sync(){
    const owner=contacts?.owner()
    if(!owner||!contacts)return
    const verified=bindings().filter(item=>item.state==='verified')
    const anchor=verified.find(item=>item.platform==='qq')??verified[0]
    const key=anchor?createHash('sha256').update(JSON.stringify([identity(),anchor.platform,anchor.accountId])).digest('hex'):''
    if(key!==last||owner.contactId!==lastContact){
      const row=key?read.get(key):undefined
      if(row||last!==undefined)contacts.restoreOwnerFavorability?.(row?Number(row.score):TIER_BASELINE.owner)
      last=key
      lastContact=owner.contactId
    }
    if(key)return {key,contactId:owner.contactId}
  }
  function adjust(...args:Parameters<ContactStore['adjustFavorability']>){
    if(!contacts)throw Error('未装配联系人')
    const scope=sync()
    const result=contacts.adjustFavorability(...args)
    if(result.ok&&scope?.contactId===args[0])save.run(scope.key,result.value.contact.favorability??TIER_BASELINE.owner)
    return result
  }
  function home(delta:number,reason:string){
    const scope=sync()
    if(!scope||!Number.isInteger(delta)||delta>1||delta< -2)return 0
    const result=adjust(scope.contactId,delta,{by:'bot',reason})
    return result.ok?result.value.actualDelta:0
  }
  sync()
  return {adjust,home,sync}
}
