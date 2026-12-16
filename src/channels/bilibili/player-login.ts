import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

interface LoginState { loggedIn:boolean; uid?:string }
interface PlayerContext {
  addCookies(entries:ReadonlyArray<{name:string;value:string;url:string;httpOnly:boolean;secure:boolean;sameSite:'Lax'}>):Promise<void>
}

// Only for the Bilibili player's disposable, read-only browser context.
// The generic browser, public HTTP API and conversation tools never receive a login.
export async function bindPlayerLogin(context:PlayerContext, state:()=>LoginState|undefined,
  store=join(homedir(),'.dsh-channel-bilibili','data','bilibili-auth.json')) {
  const current=state()
  if (!current?.loggedIn || !current.uid || !/^[1-9]\d{0,18}$/u.test(current.uid) ||
    !process.getuid || process.getuid()===0 || !constants.O_NOFOLLOW) return
  const uid=current.uid
  const active=()=>{const status=state();return status?.loggedIn===true && status.uid===uid}
  const file=await open(store,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>undefined)
  if(!file)return
  let session=''
  try {
    const stat=await file.stat()
    if(!stat.isFile() || stat.uid!==process.getuid() || stat.mode&0o077 || stat.size>32768)return
    const row=JSON.parse(await file.readFile('utf8')) as {uid?:string;cookie?:string}
    if(row.uid!==uid || typeof row.cookie!=='string')return
    const read=(name:string)=>row.cookie!.split(';').map(e=>e.trim()).find(e=>e.startsWith(name+'='))?.slice(name.length+1)
    if(read('DedeUserID')!==uid)return
    session=read('SESSDATA')??''
  } catch {return}
  finally {await file.close()}
  if(!/^[\x21-\x7e]{8,4096}$/u.test(session) || !active())return
  // Host-only HTTPS cookies. Exclude CSRF, refresh tokens and device identifiers.
  await context.addCookies(['https://www.bilibili.com/','https://api.bilibili.com/'].flatMap(url=>
    [{name:'DedeUserID',value:uid},{name:'SESSDATA',value:session}].map(entry=>({
      ...entry,url,secure:true,httpOnly:true,sameSite:'Lax' as const,
    }))))
  return active
}
