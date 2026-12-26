/** 中文短谱，每个汉字对应一个音符，beats 以四分音符为一拍。 */
export interface SingingScore {
  title:string
  lyrics:string
  bpm:number
  notes:{midi:number;beats:number}[]
}

export function scoreSeconds(score:SingingScore){
  return score.notes.reduce((sum,note)=>sum+note.beats,0)*60/score.bpm
}

export function scoreTitle(value:unknown){
  const raw=typeof value==='string'&&value.length<=256?value:''
  const title=raw.trim()
  if(!title||title.length>48||!/[\p{L}\p{N}]/u.test(title)||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}《》<>[\]{}]/u.test(raw.normalize('NFKC')))
    throw Error('曲名须为 1 到 48 个字符，不能包含控制字符或括号标记。')
  return title
}

/** 导入和从磁盘读回时都重新校验，只保留合成所需字段。 */
export function validateScore(raw:unknown):SingingScore{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('乐谱格式无效。')
  const {title,lyrics,bpm,notes}=raw as Record<string,unknown>
  const name=scoreTitle(title)
  if(typeof lyrics!=='string'||lyrics.length>512)throw Error('歌词格式或长度无效。')
  const text=lyrics.replace(/[\p{P}\p{White_Space}]/gu,'')
  if(!/^[\p{Unified_Ideograph}〇]{2,48}$/u.test(text))throw Error('去掉标点和空白后，歌词须为 2 到 48 个汉字。')
  if(typeof bpm!=='number'||!Number.isFinite(bpm)||bpm<50||bpm>180)throw Error('速度须为每分钟 50 到 180 拍。')
  if(!Array.isArray(notes)||notes.length!==Array.from(text).length)throw Error('每个汉字需要恰好一个音符。')
  const score:SingingScore={title:name,lyrics:text,bpm,notes:[]}
  for(const note of notes){
    if(!note||typeof note!=='object'||Array.isArray(note))throw Error('音符格式无效。')
    const {midi,beats}=note
    if(!Number.isInteger(midi)||midi<48||midi>84)throw Error('MIDI 音高须为 48 到 84 的整数。')
    if(typeof beats!=='number'||!Number.isFinite(beats)||beats<.25||beats>4)throw Error('每个音符须为 0.25 到 4 拍。')
    score.notes.push({midi,beats})
  }
  const seconds=scoreSeconds(score)
  if(seconds<1||seconds>48)throw Error('演唱时长须为 1 到 48 秒。')
  return score
}

// 单个数字表示一拍，其余写作 [MIDI 音高, 拍数]。
function melody(title:string,lyrics:string,bpm:number,notes:(number|[number,number])[]){
  return validateScore({title,lyrics,bpm,notes:notes.map(n=>typeof n==='number'?{midi:n,beats:1}:{midi:n[0],beats:n[1]})})
}

/** 随插件提供的乐谱列表。 */
export const builtinScores:SingingScore[]=[
  // Ah ! vous dirai-je, maman
  melody('小星星','一闪一闪亮晶晶，满天都是小星星。',100,[
    60,60,67,67,69,69,[67,2],
    65,65,64,64,62,62,[60,2],
  ]),
  // Frère Jacques
  melody('两只老虎','两只老虎，两只老虎，过山坡，过山坡。一个追着蝴蝶，一个追着白云，笑呵呵，笑呵呵。',112,[
    60,62,64,60,60,62,64,60,
    64,65,[67,2],64,65,[67,2],
    [67,.5],[69,.5],[67,.5],[65,.5],64,60,
    [67,.5],[69,.5],[67,.5],[65,.5],64,60,
    60,55,[60,2],60,55,[60,2],
  ]),
  // Good Morning to All，F 大调，弱起。
  melody('生日快乐','祝你生日快乐，愿你常有欢笑，愿你许下的心愿，明年都能实现。',96,[
    [60,.75],[60,.25],62,60,65,[64,2],
    [60,.75],[60,.25],62,60,67,[65,2],
    [60,.75],[60,.25],72,69,65,64,62,
    [70,.75],[70,.25],69,65,67,[65,2],
  ]),
]
