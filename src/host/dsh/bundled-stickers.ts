/** 内置公开动图只读索引。只访问清单和固定编号的文件，不遍历目录或接入个人表情库。 */
import {createHash} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync} from 'node:fs'
import {join} from 'node:path'

export interface Item {
  readonly stickerId:string
  readonly literal:string
  readonly category:string
  readonly scenes:readonly string[]
  readonly aggression:number
  readonly filename:string
}

interface Entry {
  item:Item
  sha256:string
  title:string
  meaning:string
  category:string
  aliases:string[]
  intimate:boolean
}

const maxGif=1024*1024
const validId=/^(?:00[1-9]|0[1-9][0-9]|100)$/u
const normalize=(value:string)=>value.normalize('NFKC').trim().toLowerCase()
const compact=(value:string)=>normalize(value).replace(/[\s\p{P}]+/gu,'')

// 同义词按标题定向补充，不把整个分类的含义传播到每张图。
const synonyms=new Map(Object.entries({
  不服气:'不服 不甘心', 开心:'高兴 快乐 欢乐 好耶 太好了 happy 😄 😊',
  点赞:'赞 赞同 赞美 认同 夸奖 夸夸 点个赞 真棒 太棒了 太强了 厉害 牛 666 nice 👍',
  委屈:'难过 伤心 不开心 哭哭 想哭 呜呜 难受 失落 心情不好 低落 sad 😭', 生气:'气死了 愤怒 恼火 发火 气愤 烦躁 angry 😡',
  无语:'无言 沉默 无奈 没话说 speechless 😑', 困了:'好困 犯困 想睡觉 打瞌睡 瞌睡 睡觉 sleepy 😴',
  谢谢:'感谢 多谢 谢啦 谢谢你 感恩 thanks thx', 收到:'收到啦 收到消息 收悉 好的 ok 了解',
  抱抱:'拥抱 安慰 抱一下 抱一抱 亲密 hug 🫂', 震惊:'惊讶 吃惊 惊呆 吓一跳 哇塞 surprised omg 😱',
  再见:'拜拜 回头见 回见 道别 bye 👋', 喜欢:'喜爱 喜欢你 love', 对不起:'抱歉 道歉 认错 我的错 sorry',
  开饭啦:'吃饭 开饭 饭点', 加油:'鼓励 打气 支持 你可以的 💪', 早安:'早 早呀 早上好 早啊 早晨好 你好 问早 问候 打招呼 嗨 哈喽 morning hello hi',
  晚安:'晚安啦 好梦 睡了 早点睡 睡觉 goodnight', 在吗:'在不在 在嘛 戳一戳', 来了:'我来了 我在 到了',
  等一下:'稍等 等等 等我 稍候 等会儿', 马上到:'快到了 在路上', 没问题:'可以 没事 包在我身上 ok',
  好的:'好 好呀 好嘞 行 可以 同意 ok 行吧 👌', 明白:'知道了 懂了 了解 明白了', 安排了:'安排 搞定 办好了',
  辛苦了:'辛苦啦 慰问 犒劳', 拜托了:'请求 求求了 求助 帮忙',
  笑死:'笑死了 笑疯了 搞笑 好笑 笑喷 笑哭 lol 😂', 哈哈哈:'哈哈 哈哈哈哈 大笑 爆笑 开心 hhh 🤣',
  绷不住了:'忍不住笑 没绷住 憋笑', 离谱:'荒唐 太扯了', 真的假的:'真的吗 真的假的呀 怀疑 难以置信',
  啊这:'尴尬 语塞', 好家伙:'意外 惊叹', 我裂开了:'崩溃 裂开 心态崩了', 麻了:'麻木 心如死灰',
  破防了:'扎心 破防', 红温了:'暴怒 气炸', 那咋了:'那又怎样 回怼', 已老实:'认怂 服了', 求放过:'饶命 放过我',
  我没事:'强颜欢笑 苦笑', 不想说话:'沉默 不想聊', 静静看戏:'看戏 旁观', 吃瓜:'围观 八卦 看热闹', 拿捏了:'拿捏 轻松搞定',
  我懂你:'理解 共鸣 共情', 尊嘟假嘟:'真的假的 撒娇', 你礼貌吗:'没礼貌 怼人', 有被冒犯:'冒犯 不爽',
  大可不必:'拒绝 婉拒 不用了', 退退退:'退散 走开',
  想你了:'想你 思念 想念 好想你', 贴贴:'贴一下 贴一贴 撒娇', 亲亲:'亲吻 飞吻 么么哒 么么 亲一个 kiss 😘',
  爱你:'我爱你 表白 示爱 恋爱 爱意 love ❤️', 摸摸头:'摸头 安慰 安抚', 别难过:'安慰 安抚 别哭 不哭 难过',
  有我在:'陪伴 陪你 安心 支持', 给你花:'送花 鲜花 献花 🌹',
  上班了:'上班 开工 工作 打工', 下班啦:'下班 收工 打卡', 摸鱼中:'摸鱼 偷懒 划水 偷闲', 赶工中:'赶工 加班 忙碌 忙着',
  我尽力了:'尽力 努力过了', 不想上班:'厌班 不想工作', 开会中:'开会 忙线', 我太难了:'太难了 压力大',
  CPU烧了:'思考 烧脑 过载 想不通 think', 救命:'求救 救救我', 让我缓缓:'缓一缓 冷静', 充电中:'休息 歇会 充电',
  干饭人:'干饭 吃饭 美食', 先吃一口:'吃点东西 零食', 咖啡续命:'咖啡 提神', 发工资啦:'发薪 工资到账',
  疑惑:'疑问 困惑 不解 迷惑 不懂 问号 什么情况 confused 🤔', 嫌弃:'鄙视 不喜欢', 紧张:'焦虑 担心 忐忑 慌了',
  期待:'盼望 期待中', 害羞:'羞涩 脸红 不好意思 被夸 被夸了 可爱 腼腆 shy', 偷笑:'窃喜 嘿嘿', 得意:'骄傲 嘚瑟 自豪 smug',
  心累:'心好累 疲惫 好烦', 好累:'累 累了 疲倦 疲劳 累死了 tired', 饿了:'好饿 肚子饿 想吃饭', 撑了:'吃饱了 好撑',
  冻住了:'好冷 冷死了', 热化了:'好热 热死了', 满血复活:'恢复精神 复活', 撤退:'溜了 先走了 告辞',
  确认眼神:'默契 心领神会', 恭喜:'恭喜你 祝贺 庆祝 撒花 🎉', 发财啦:'发财 恭喜发财', 接好运:'好运 祝好运',
  欧气满满:'抽卡 中奖 欧皇', 好运加一:'祝福 祝你好运', 生日快乐:'生日 生快 生日祝福 庆祝生日 🎂', 周末快乐:'周末 放假 休假',
}).map(([title,words])=>[compact(title),words.split(' ')]))

function aggression(text:string){
  if(/辱骂|攻击|嘲讽|鄙视|滚开|闭嘴|骂人/u.test(text))return .85
  if(/嫌弃|你礼貌吗|那咋了|退退退|红温了|挑衅|嘲笑/u.test(text))return .55
  if(/生气|不服气|有被冒犯|大可不必|离谱|质疑/u.test(text))return .3
  return 0
}

function plain(value:unknown,max:number):value is string{
  return typeof value==='string'&&value.length<=max&&!!value.trim()&&!/[\p{Cc}\p{Cf}]/u.test(value)
}

// pnpm 默认以硬链接安装。仅固定摘要的随包清单可以使用此布局，图片仍逐个验签名和 SHA-256。
const publishedCatalog='abffa9ade6c70eeb17aaadc5c9330e1959e9303eb79205f39270bc7f9921b677'
function regular(path:string,max:number,pinned:boolean){
  const file=lstatSync(path)
  return file.isFile()&&(pinned||file.nlink===1)&&file.size>0&&file.size<=max?file:undefined
}

function read(folder:string,name:string,max:number,pinned:boolean){
  if(!lstatSync(folder).isDirectory())return
  const path=join(folder,name)
  const expected=regular(path,max,pinned)
  if(!expected)return
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0))
  try{
    const file=fstatSync(fd)
    if(file.dev!==expected.dev||file.ino!==expected.ino||file.size!==expected.size||file.nlink!==expected.nlink)return
    return readFileSync(fd)
  }finally{closeSync(fd)}
}

function catalog(folder:string,pinned:boolean){
  const entries=new Map<string,Entry>()
  try{
    const data=read(folder,'catalog.json',128*1024,pinned)
    if(!data)return entries
    if(pinned && createHash('sha256').update(data.toString('utf8').replaceAll('\r\n','\n')).digest('hex')!==publishedCatalog)return entries
    const raw=JSON.parse(data.toString('utf8'))
    if(!plain(raw?.source,200)||!plain(raw.revision,80)||!Array.isArray(raw.items)||raw.items.length>100)return entries
    const seen=new Set<string>()
    for(const row of raw.items){
      if(!row||typeof row.id!=='string'||!validId.test(row.id))continue
      const stickerId='fish-'+row.id
      if(seen.has(stickerId)){entries.delete(stickerId);continue}
      seen.add(stickerId)
      if(!plain(row.title,80)||!plain(row.meaning,240)||!plain(row.category,40)||
        typeof row.sha256!=='string'||!/^[0-9a-f]{64}$/iu.test(row.sha256))continue
      const literal=row.title.trim(),meaning=row.meaning.trim(),category=row.category.trim()
      const title=compact(literal)
      const aliases=synonyms.get(title)??[]
      const text=[literal,meaning,category].join(' ')
      const item:Item=Object.freeze({stickerId,literal,category,
        scenes:Object.freeze([...new Set([meaning,...aliases.slice(0,3)])]),
        aggression:aggression(text),filename:row.id+'.gif'})
      entries.set(stickerId,{item,title,meaning:compact(meaning),category:compact(category),aliases,
        sha256:row.sha256.toLowerCase(),intimate:/想你了|贴贴|亲亲|爱你|飞吻|恋爱|表白|亲吻|暧昧/u.test(text)})
    }
  }catch{
    // 公开包可选。缺件、权限不足和 JSON 错误都不能阻断原有贴图流程。
    entries.clear()
  }
  return entries
}

const aliasScore=85
function relevance(entry:Entry,query:string,word:string,romance:boolean){
  const {title,meaning,category,aliases,intimate}=entry
  // “亲密陪伴”还包括安慰朋友。不能因为分类相同就把问候、安慰扩展成亲吻或表白。
  if(intimate&&!romance&&word!==title&&word!==meaning)return 0
  if(normalize(entry.item.literal)===query)return 100
  if(title===word)return 95
  if(meaning===word)return 90
  if(aliases.includes(word))return aliasScore
  if(category===word)return 80
  const mentions=(term:string)=>term.length>1&&!/^[a-z]+$/u.test(term)&&word.includes(term)&&
    !['不','不想','不要','别'].some(prefix=>word.replaceAll('特别','').includes(prefix+term))
  if(mentions(title))return 75
  if(title.includes(word))return 70
  const meaningMatches=meaning.includes(word)&&!meaning.includes('不'+word)
  if(word.length>=3&&meaningMatches)return 65
  if(aliases.some(mentions))return 60
  if(meaningMatches)return 50
  if(mentions(meaning))return 40
  if(intimate&&(word==='情侣'||word==='恋爱'))return 30
  return 0
}

export function createBundledStickers(folder:string,mode:'published'|'local'='local'){
  const pinned=mode==='published'
  const entries=catalog(folder,pinned)
  function pathOf(id:string):string|undefined{
    // Map 仅收录 fish-001 至 fish-100，路径永远从已验证的清单编号构造。
    const entry=entries.get(id)
    if(!entry)return
    try{
      const data=read(folder,entry.item.filename,maxGif,pinned)
      if(!data||!/^GIF8[79]a$/u.test(data.toString('latin1',0,6)))return
      if(createHash('sha256').update(data).digest('hex')===entry.sha256)return join(folder,entry.item.filename)
    }catch{return}
  }

  function all():Item[]{
    // 清点时只检查文件元数据，选中候选和实际取路径时才核验内容。
    const result:Item[]=[]
    try{if(!lstatSync(folder).isDirectory())return []}catch{return []}
    for(const {item} of entries.values()){
      try{
        if(regular(join(folder,item.filename),maxGif,pinned))result.push(item)
      }catch{continue}
    }
    return result
  }

  function search(query:string,limit=6,maxAggression=.35):Item[]{
    if(typeof query!=='string'||!Number.isFinite(limit)||limit<1||
      !Number.isFinite(maxAggression)||maxAggression<0||maxAggression>1)return []
    const text=normalize(query.slice(0,256))
    const word=/^\?+$/u.test(text)?'疑惑':/^!+$/u.test(text)?'震惊':/^\.{2,}$/u.test(text)?'无语':compact(text)
    if(!word)return []
    const romance=/恋爱|情侣|想你|想念|思念|贴贴|贴一贴|贴一下|亲亲|亲吻|亲一个|飞吻|么么|表白|示爱|爱意|爱你|kiss|love|😘|❤/u.test(word)&&
      !/不|(?<!特)别|拒绝|讨厌|反感|禁止|勿|避免|排除|普通朋友/u.test(word)
    const ranked=[]
    for(const entry of entries.values()){
      if(entry.item.aggression>maxAggression)continue
      const score=relevance(entry,text,word,romance)
      if(score)ranked.push({item:entry.item,score})
    }
    ranked.sort((a,b)=>b.score-a.score||a.item.aggression-b.item.aggression)
    const result:Item[]=[]
    let exactMatch=false
    for(const {item,score} of ranked){
      // 按情绪自动选图会从候选中随机抽取。已有可用的精确命中或同义词时，
      // 不再混入只在说明中提到“开心”的“下班啦”“发工资啦”等特定事件。
      if(exactMatch && score<aliasScore)break
      if(!pathOf(item.stickerId))continue
      result.push(item)
      exactMatch=score>=aliasScore
      if(result.length>=Math.floor(limit))break
    }
    return result
  }
  return {all,search,pathOf}
}
