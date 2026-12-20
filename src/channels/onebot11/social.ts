import {record, rows, str, type SocialPort} from '../../host/dsh/social-port.ts'

type Endpoint={callAction(name:string,params:Record<string,unknown>):Promise<unknown>}
const origin='https://user.qzone.qq.com'
const base=origin+'/proxy/domain/'
const validQQ=(s:string)=>/^[1-9]\d{4,14}$/u.test(s)
const validPost=(s:string)=>/^[a-zA-Z0-9_-]{1,90}$/u.test(s)

// Scope the OneBot session to the Qzone adapter. Never persist, forward to the model or log it.
export function qqSocial(endpoint:()=>Endpoint|undefined,http:typeof fetch=fetch):SocialPort{
  async function session(){
    const ep=endpoint()
    if(!ep)return
    const login=record(await ep.callAction('get_login_info',{}))
    const uid=str(record(login.data).user_id)
    if(login.kind!=='ok'||!validQQ(uid))return
    const response=record(await ep.callAction('get_cookies',{domain:'qzone.qq.com'}))
    const cookie=str(record(response.data).cookies)
    if(ep!==endpoint()||response.kind!=='ok'||!cookie||/[\r\n]/u.test(cookie))return
    const parts=Object.fromEntries(cookie.split(';').map(t=>t.trim()).filter(t=>t.includes('=')).map(v=>[v.slice(0,v.indexOf('=')),v.slice(v.indexOf('=')+1)]))
    const ids=[parts.p_uin,parts.uin].filter((v):v is string=>!!v)
    const skey=parts.p_skey||parts.skey
    if(!ids.length||ids.some(x=>x.replace(/^o?0*/u,'')!==uid)||!skey)return
    let hash=5381
    for(const c of skey)hash=(hash*33+c.charCodeAt(0))&0x7fffffff
    async function call(path:string,fields:Record<string,string>,write=false){
      const url=new URL(base+path)
      url.searchParams.set('g_tk',String(hash))
      if(!write)for(const [k,v] of Object.entries(fields))url.searchParams.set(k,v)
      const r=await http(url.href,{headers:{cookie,origin,referer:origin+'/'+uid,
        'user-agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'},
        redirect:'error',signal:AbortSignal.timeout(10000),...(write?{method:'POST',body:new URLSearchParams(fields)}:{})})
      if(!r.ok)throw Error('QQ 空间请求失败')
      const text=await r.text()
      const json=text.slice(text.indexOf('{'),text.lastIndexOf('}')+1)
      return record(JSON.parse(json))
    }
    return {uid,call}
  }
  async function list(s:NonNullable<Awaited<ReturnType<typeof session>>>,author:string){
    const r=await s.call('taotao.qq.com/cgi-bin/emotion_cgi_msglist_v6',{uin:author,hostUin:author,pos:'0',num:'6',
      replynum:'10',code_version:'1',format:'json',need_comment:'1',need_private_comment:'0'})
    if(r.code!==0||(!Array.isArray(r.msglist)&&r.total!==0))throw Error()
    return rows(r.msglist).filter(x=>str(x.uin)===author&&validPost(str(x.tid))&&!x.secret).map(x=>({
      id:str(x.tid),author,text:str(x.content),liked:x.islike===1||x.islike===true,
      replies:rows(x.commentlist).filter(c=>!c.private).map(c=>({id:str(c.tid??c.id),author:str(c.uin),text:str(c.content)})),
    }))
  }
  return {
    async probe(){
      const s=await session()
      if(!s)return {account:'',issue:'QQ 空间授权不可用，请检查 OneBot 登录与空间权限'}
      try{await list(s,s.uid)}catch{return {account:'',issue:'QQ 已连接，但空间读取未通过，请检查空间登录或访问权限'}}
      return {account:s.uid}
    },
    async read(account,author){
      const s=await session()
      if(!s||s.uid!==account||!validQQ(author))throw Error()
      return list(s,author)
    },
    async submit(c){
      const s=await session()
      if(!s||s.uid!==c.account||!c.current()||!['self','friends','public'].includes(c.scope)||(c.kind!=='post'&&(!validQQ(c.author)||!validPost(c.id))))return {state:'rejected'}
      const uid=s.uid,ref=origin+'/'+c.author+'/mood/'+c.id
      const path='taotao.qzone.qq.com/cgi-bin/emotion_cgi_'
      const r=c.kind==='post'?await s.call(path+'publish_v6',{
        con:c.text,hostuin:uid,syn_tweet_version:'1',paramstr:'1',feedversion:'1',ver:'1',
        ugc_right:c.scope==='self'?'64':c.scope==='friends'?'4':'1',
        who_can_see:c.scope==='self'?'2':c.scope==='friends'?'1':'0',secret:c.scope==='self'?'1':'0',
        to_sign:'0',code_version:'1',issyncweibo:'0',format:'json',qzreferrer:origin+'/'+uid,
      },true):c.kind==='like'?await s.call('w.qzone.qq.com/cgi-bin/likes/internal_dolike_app',{
        unikey:ref,curkey:ref,appid:'311',opuin:uid,uin:uid,hostuin:c.author,fid:c.id,from:'1',typeid:'0',
        active:'0',fupdate:'1',opr_type:'like',format:'purejson',qzreferrer:ref,
      },true):await s.call(path+'re_feeds',{
        topicId:c.author+'_'+c.id+'__1',uin:uid,hostUin:c.author,feedsType:'100',inCharset:'utf-8',outCharset:'utf-8',
        plat:'qzone',source:'ic',platformid:'50',format:'json',ref:'feeds',content:c.text,private:'0',appid:'311',
        paramstr:'1',isSignIn:'0',qzreferrer:ref,...(c.kind==='reply'?{commentId:c.reply,commentUin:c.peer}:{}),
      },true)
      if(r.code!==0)return {state:typeof r.code==='number'?'rejected':'uncertain'}
      const receipt=c.kind==='post'?str(r.tid??r.t1_tid??record(r.data).tid):c.id
      return validPost(receipt)?{state:'sent',receipt}:{state:'uncertain'}
    },
  }
}
