/** Parsed exclusively from the authenticated, current owner message. */
export interface OwnerIntent {
  readonly browse?: true
  readonly send?: { readonly platform: 'qq' | 'bilibili'; readonly kind: 'group' | 'private'; readonly target: string; readonly text: string }
  readonly work?: { readonly text: string; readonly sessionId?: string; readonly workspaceId?: string }
  readonly repair?: { readonly target?: 'snapshot' | 'clock' }
  readonly media?: { readonly kind: 'sendImage' | 'sendFile'; readonly source: string }
}

const SEND = /^(?:\/发送|请发送|发送|发给)[ \t]*(QQ群|QQ好友|B站私信)[ \t]+([^\r\n：:]+)[：:][ \t]*([\s\S]+)$/iu
const WORK = /^(?:\/dsh[ \t]+|DSH工作[：:][ \t]*|(?:请)?在[ \t]*DSH[ \t]+)([\s\S]+)$/iu
const WORK_TARGET = /^(续接|工作区)[ \t]+([^\s：:]{1,256})[：:][ \t]*([\s\S]+)$/u
const REPAIR = /^(?:\/修复|(?:请)?(?:帮我)?修复)(?:[ \t]*(日志快照|生活时钟|运行故障))?[。！!]?$|^(?:请)?(?:帮我)?(?:检查|查看|排查)[^\r\n]{0,140}(?:，|,|；|;)(?:发现|如有|如果有)?(?:可恢复的?)?(?:故障|问题)?(?:就|后|请)?修复(?:并(?:复查|核对(?:结果)?))?[。！!]?$/u
const MEDIA = /^\/(发送图片|发送文件)[ \t]+([^\r\n]+)$/u
const BROWSER = /^(?:\/(?:browser|浏览器)(?=[\s：:]|$)|(?:请\s*)?(?:帮我\s*|替我\s*)?(?:用|使用|打开)\s*(?:DSH\s*)?(?:内置\s*)?浏览器)/iu

/*
 * 自然语言的宿主级请求（m110）。
 *
 * ## 为什么必须认
 *
 * 原来只认 `/dsh `、`DSH工作：`、`在DSH ` 三个前缀。主人用自然的口气说
 * 「你把每天的 NAS 日报在 QQ 推送给我吧」，解析结果是 `{}` —— 工作工具判定
 * "本轮没有主人指令"，于是她只能答"请你自己去面板改"。可她这句话意思清楚得不能再清楚。
 *
 * ## 为什么是"动词 + 对象"两道门
 *
 * 只认动词会把「你记得吃点什么」当成活儿；只有名词又把「今天吃什么」也算上。
 * 两道门同时满足才认，能挡住闲聊与只读查询（「看看之前的对话」两个门都不满足）。
 *
 * ## 为什么还要退一步
 *
 * 「帮我改一下」这种**不带任何名词**的祈使句，在真实聊天里同样是在派活，
 * 所以 `WORK_IMPERATIVE` 单独认它 —— 但**必须带 `帮我` / `请你` 这类呼语**，
 * 否则光一个"改"字会吃掉「我把饭改了」这种日常叙述。
 */
const WORK_VERB = /帮我|请你|你帮我|你把|给我|替我|修改|更改|调整|设置|配置|新增|创建|新建|添加|删除|删掉|取消|关闭|开启|启用|执行|运行|部署|重启|排查|修复|重跑|重试|推送|推送到|推给我|发给我|改到|指到|改成|指向|换成|定时|每天|每日|每周|每月/iu
const WORK_TOPIC = /日报|周报|月报|定时|任务|计划|调度|脚本|推送|目标|通道|渠道|配置|宿主|DSH|NAS|服务|进程|插件|日志|文件|代码|仓库|备份|命令|cron|schedule|script|webhook/iu
/** 直接派活：呼语 + 动作。中间允许「帮我把…」「请你给我…」这类插入语。 */
const WORK_IMPERATIVE = /(?:帮我|请你|替我|你帮我|给我)[ \t]*(?:把|将|改|修改|改一下|调一下|调整|写|做|新增|添加|创建|新建|删除|删掉|去掉|取消|关闭|开启|启用|设置|配置|跑|执行|运行|部署|重启|推送|推送到|发送|发给|换成|改成|指到|改到|查一下[^\r\n]{0,20}日志)/u

function naturalLanguageWork(text: string): string | undefined {
  // 只取第一句：主人一次说一大段，也不能把后面"今天好累"也算成指令的一部分。
  const first = text.split(/[\r\n]+/u)[0] ?? text
  if (WORK_IMPERATIVE.test(first)) return text
  return WORK_VERB.test(first) && WORK_TOPIC.test(first) ? text : undefined
}

export function parseOwnerIntent(raw: string): OwnerIntent {
  const text = raw.trim()
  if (text.length === 0 || text.length > 8000) return {}
  if (BROWSER.test(text)) return { browse: true }
  const send = SEND.exec(text)
  if (send?.[1] && send[2] && send[3]) {
    const channel = send[1].toUpperCase()
    const platform = channel === 'B站私信' ? 'bilibili' : 'qq'
    const target = send[2].trim()
    const body = send[3].trim()
    if (body && (platform === 'bilibili' ? target.length > 0 : /^[1-9]\d{4,15}$/u.test(target))) {
      return { send: { platform, kind: channel === 'QQ群' ? 'group' : 'private', target, text: body } }
    }
  }
  const work = WORK.exec(text)?.[1]?.trim()
  if (work) {
    const target = WORK_TARGET.exec(work)
    const id = target?.[2]
    const task = target?.[3]?.trim()
    if (target && id && task) {
      return { work: { text: task, ...(target[1] === '续接' ? { sessionId: id } : { workspaceId: id }) } }
    }
    return { work: { text: work } }
  }
  const repair = REPAIR.exec(text)
  if (repair) {
    const target = repair[1] === '日志快照' ? 'snapshot' : repair[1] === '生活时钟' ? 'clock' : undefined
    return { repair: target === undefined ? {} : { target } }
  }
  const file = MEDIA.exec(text)
  if (file?.[2]?.trim()) return { media: { kind: file[1] === '发送图片' ? 'sendImage' : 'sendFile', source: file[2].trim() } }
  /*
   * 自然语言排在显式指令之后：「发送 QQ群 …」这类解析失败时不能因为含"发送/推送"
   * 就退化成一次任意宿主操作。
   */
  const natural = naturalLanguageWork(text)
  if (natural !== undefined) return { work: { text: natural } }
  return {}
}
