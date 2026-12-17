import type { StarEdge, StarNode } from './star-canvas.ts'

const filler = new Set('主人 用户 角色 提到 询问 表示 说过 觉得 自己 对话 消息 今天 昨天 刚刚 这个 那个 什么 还是 还有 已经 比较 可以 怎么 需要 喜欢 现在 时候 一下 之前 知道 确认 记得 进行 要求 希望 一个 没有 如果 因为 所以 我们 你们 他们 关于 收到 回复 分享 最近 一直 继续 想要 正在 平台'.split(' '))
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : undefined
const subjects:readonly [string,RegExp][]=[
  ['视听作品',/剧集|动漫|动画|电影|视频|追剧|番剧|纪录片|第.{1,3}集/u],
  ['阅读写作',/小说|漫画|阅读|写作|章节|书籍|书架|作者|书名/u],
  ['游戏',/游戏|联机|关卡|组队|通关|开黑/u],
  ['饮食',/餐厅|咖啡|早餐|晚饭|早饭|晚餐|奶茶|午饭|火锅|美食|蛋糕/u],
  ['作息',/熬夜|失眠|睡眠|起床|睡觉|晚安|早安|午睡/u],
  ['音乐',/音乐|歌曲|听歌|唱歌|歌手|专辑/u],
  ['旅行',/旅游|旅行|行程|度假|出游|景点|酒店/u],
  ['陪伴空间',/插件|面板|接入|智能体|星图|记忆图谱|部署/u],
]
function terms(text:string) {
  const subject=subjects.find(([,pattern])=>pattern.test(text))
  const clean = text.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+|\d{5,}/gu,' ')
  const words = segmenter ? Array.from(segmenter.segment(clean),s=>s.segment) : clean.match(/[\p{L}\d]{2,8}/gu) ?? []
  const keys=[...new Set(words.filter(word=>/^[\p{L}][\p{L}\d]{1,15}$/u.test(word) && !filler.has(word)))]
  return subject?[...keys,subject[0]]:keys
}

export interface OrbitTopic {
  id:string
  label:string
  items:StarNode[]
  basis:'记录关联'|'相同关键词'|'话题归类'|'独立记忆'
}

// Local presentation only. Never persist inferred topics as memory links.
export function groupTopics(nodes:readonly StarNode[], edges:readonly StarEdge[]):OrbitTopic[] {
  const memories = nodes.filter(n=>n.kind==='memory')
  const parent=new Map(memories.map(n=>[n.id,n.id]))
  const root=(id:string)=>{
    let key=id
    while(parent.get(key)!==key)key=parent.get(key)!
    parent.set(id,key)
    return key
  }
  // 同日或同会话只说明时间接近。只有双方共有的主题词才从这类边获得额外权重。
  const nearby = new Map<string,Set<string>>()
  const remember = (a:string,b:string) => {
    const peers=nearby.get(a)??new Set<string>()
    peers.add(b)
    nearby.set(a,peers)
  }
  for(const e of edges){
    if(!parent.has(e.from)||!parent.has(e.to))continue
    if(e.relation==='same-day'||e.relation==='same-session'){
      remember(e.from,e.to)
      remember(e.to,e.from)
    }else parent.set(root(e.to),root(e.from))
  }
  const components=new Map<string,StarNode[]>()
  const words=new Map<string,string[]>()
  const freq=new Map<string,number>()
  for(const m of memories){
    const key=root(m.id)
    const group=components.get(key)??[]
    group.push(m)
    components.set(key,group)
    const tokens=terms(m.label)
    words.set(m.id,tokens)
    for(const word of tokens)freq.set(word,(freq.get(word)??0)+1)
  }
  const groups=new Map<string,OrbitTopic>()
  for(const [key,items] of components){
    const linked=items.length>1
    const local=new Map<string,number>()
    for(const m of items)for(const w of words.get(m.id)??[])local.set(w,(local.get(w)??0)+1)
    const shared = new Set<string>()
    for(const m of items)for(const peer of nearby.get(m.id)??[]){
      for(const key of words.get(peer)??[])if(local.has(key))shared.add(key)
    }
    const score=(w:string)=> (local.get(w)??0)*100 + (shared.has(w)?12:0) + Math.min(8,freq.get(w)??0)+w.length*0.8
    const common=[...local.keys()].filter(w=>(freq.get(w)??0)>1 && (freq.get(w)??0)<=Math.max(8,memories.length*0.4))
      .sort((a,b)=>score(b)-score(a)||a.localeCompare(b))[0]
    const id=linked||!common?'id:'+key:'word:'+common
    const group=groups.get(id)??{id,label:common??items[0]!.label.slice(0,12),basis:linked?'记录关联':common?subjects.some(([tag])=>tag===common)?'话题归类':'相同关键词':'独立记忆',items:[]}
    group.items.push(...items)
    groups.set(id,group)
  }
  return [...groups.values()].sort((a,b)=>b.items.length-a.items.length)
}
