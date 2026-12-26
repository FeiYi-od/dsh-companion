import { useState, type JSX, type ReactNode } from 'react'
import { CHUNK_CHARS, MAX_CHUNKS, OVERLAP_CHARS } from '../../src/core/persona/novel-chunk.ts'

interface Guide {
  intro: string
  alt: string
  draw: () => JSX.Element
  steps: readonly ReactNode[]
  note?: ReactNode
}

// 图中控件只作示意，操作方式也在正文中给出。
const ink = 'var(--dshc-fg-1)'
const muted = 'var(--dshc-fg-2)'
const link = 'var(--dshc-fg-link)'
const paper = 'var(--dshc-bg-raised)'
const surface = 'var(--dshc-g3-fill)'
const edge = 'var(--dshc-bd-1)'
const tint = 'var(--dshc-bg-selected)'
const blue = 'var(--dshc-viz-series-1)'
const mint = 'var(--dshc-viz-series-2)'
const gold = 'var(--dshc-cw-400)'
const violet = 'var(--dshc-viz-series-4)'
const coral = 'var(--dshc-cd-400)'

function box(x: number, y: number, width: number, height: number, fill = surface, radius = 10, stroke = edge) {
  return <rect x={x} y={y} width={width} height={height} rx={radius} fill={fill} stroke={stroke} />
}

function label(x: number, y: number, text: string, fill = ink, center = false, size = 13) {
  return <text x={x} y={y} fill={fill} fontSize={size} dominantBaseline="central" textAnchor={center ? 'middle' : 'start'}>{text}</text>
}

function line(d: string, stroke = muted, width = 1.7, fill = 'none') {
  return <path d={d} stroke={stroke} strokeWidth={width} fill={fill} />
}

function dot(cx: number, cy: number, r: number, fill = blue) {
  return <circle cx={cx} cy={cy} r={r} fill={fill} />
}

function pill(x: number, y: number, width: number, text: string, selected = false) {
  return <>
    {box(x, y, width, 26, selected ? link : paper, 9, selected ? link : edge)}
    {label(x + width / 2, y + 13, text, selected ? 'var(--dshc-fg-inverse)' : ink, true)}
  </>
}

function select(x: number, y: number, width: number, value: string) {
  return <>
    {box(x, y, width, 26, paper, 7)}
    {label(x + 9, y + 13, value)}
    {line(`M${x + width - 21} ${y + 11}l4 4 4-4`)}
  </>
}

function track(x: number, y: number, width: number, value: number, color = blue) {
  return <>
    {box(x, y, width, 6, edge, 3, 'none')}
    {box(x, y, width * value, 6, color, 3, 'none')}
  </>
}

function pointer(x: number, y: number) {
  return <g transform={`translate(${x} ${y})`}>
    <circle r="8" fill="none" stroke={blue} strokeOpacity=".6" />
    {dot(0, 0, 3, blue)}
    {line('M0 0 4 20l5-5 5 8 4-3-5-8 7-2Z', paper, 2, ink)}
  </g>
}

function check(x: number, y: number, color = mint) {
  return <g transform={`translate(${x} ${y})`}>
    {dot(0, 0, 8, color)}
    {line('M-4 0l3 3 5-6', 'var(--dshc-cn-0)', 2)}
  </g>
}

function search(x: number, y: number, width: number, text: string) {
  return <g transform={`translate(${x} ${y})`}>
    {box(0, 0, width, 26, paper, 8)}
    <circle cx="14" cy="12" r="5" stroke={link} strokeWidth="1.7" fill="none" />
    {line('M18 16l4 4', link)}
    {label(29, 13, text, muted)}
  </g>
}

function documentIcon(x: number, y: number, color = blue) {
  return <g transform={`translate(${x} ${y})`}>
    {line('M0 4Q0 0 4 0H19L29 10V34Q29 38 25 38H4Q0 38 0 34Z', color, 1.5, paper)}
    {line('M19 0V10H29M6 16H22M6 22H22M6 28H16', color)}
  </g>
}

function portrait(x: number, y: number, color = blue) {
  return <g transform={`translate(${x} ${y})`}>
    {dot(0, 0, 19, tint)}
    {dot(0, -5, 6, color)}
    {line('M-12 11C-10-1 10-1 12 11Q0 21-12 11Z', color, 1, color)}
  </g>
}

function toggle(x: number, y: number, on: boolean) {
  return <>
    {box(x, y, 34, 18, on ? link : edge, 9, 'none')}
    {dot(x + (on ? 25 : 9), y + 9, 6, paper)}
  </>
}

const guides: Record<string, Guide> = {
  overview: {
    intro: '从今天的活动、心情和体力，看看她现在过得怎么样。',
    alt: '在当前活动下点查看日程，右侧的鲸鱼可以互动',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {label(27, 35, '当前活动', muted)}
      {label(27, 60, '在窗边读书', ink, false, 17)}
      {label(27, 85, '体力')}
      {track(65, 82, 86, .74, mint)}
      {pill(27, 101, 84, '查看日程', true)}
      {pill(119, 101, 80, '分享记录')}
      <g transform="translate(204 27)">
        {line('M5 50C11 3 78 4 95 47Q102 26 126 28Q124 42 111 48Q123 54 123 67Q105 67 94 57C60 98 2 84 5 50Z', blue, 1, blue)}
        {line('M6 56Q39 84 90 57C63 88 14 87 6 56Z', 'none', 0, 'var(--dshc-ca-100)')}
        {line('M52 54Q72 55 75 78Q53 76 48 64', link, 1, link)}
        {dot(26, 44, 3.8, ink)}{dot(27, 43, 1.3, paper)}
        {line('M43 10Q38-4 28 1M48 10Q53-5 62 1M46 7V-4', mint, 3)}
        {line('M9 92q9 5 18 0t18 0t18 0M88 86q9 5 18 0t18 0', blue, 2)}
      </g>
      {pointer(103, 122)}
    </>,
    steps: [
      '点「查看日程」看接下来的安排，点「分享记录」查她发来的消息。启用地图后还能看她的位置。',
      '在记忆星图点「完整图谱」查看关联，在资源占用点「详细监视」看变化。',
      <>轻点鲸鱼让它巡游，再点让它翻身。拖动让它跟游，停下时长按或聚焦鲸鱼按 <kbd>↑</kbd> 喷水。</>,
    ],
  },
  persona: {
    intro: '从姓名、作息和主业开始，给她的日常安排一个起点。',
    alt: '在性格图旁拖动滑杆，核对后点保存人设',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {label(26, 33, '性格与心理模型')}
      {pill(249, 21, 86, '保存人设', true)}
      {line('M75 49 118 79 102 124 48 124 32 79Z M75 49V91L118 79M102 124L75 91 48 124M32 79L75 91', edge, 1.4)}
      {line('M75 54 107 82 91 111 57 115 49 84Z', blue, 2, tint)}
      {dot(75, 54, 3)}{dot(107, 82, 3)}{dot(91, 111, 3)}{dot(57, 115, 3)}{dot(49, 84, 3)}
      {['开放性', '尽责性', '外倾性'].map((name, i) => <g key={name} transform={`translate(0 ${i * 26})`}>
        {label(143, 65, name)}{track(193, 62, 129, .85 - i * .18)}
        {dot(303 - i * 23, 65, 7, link)}{dot(303 - i * 23, 65, 3, paper)}
      </g>)}
      {pointer(280, 91)}
    </>,
    steps: [
      <>展开档案和职业分组，填作息、身份和上班时段。输入标签后按 <kbd>Enter</kbd> 添加。</>,
      '在「性格与心理模型」选预设，再拖滑杆微调。点「查看名片」核对，离开前点「保存人设」。',
    ],
    note: '日常修改不用初始化。换人设前先导出，初始化会归档记忆并重置生活状态，换好文件后需重启 DSH。',
  },
  worldview: {
    intro: '先定故事的时代和规则，再补足她身边的生活细节。',
    alt: '切换世界题材，核对通讯、货币和天气预设后保存',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {pill(24, 23, 86, '现代都市', true)}{pill(118, 23, 86, '东方仙侠')}
      {line('M24 117H145M30 117V85H51V117M57 117V65H83V117M70 65V57M90 117V79H110V117', blue, 2, tint)}
      {line('M38 93h5m-5 8h5M65 77h10m-10 9h10m-10 9h10M96 87h7m-7 9h7', link, 3)}
      {dot(128, 99, 11, mint)}{line('M128 99v18', mint, 3)}
      {dot(127, 69, 8, gold)}
      {label(160, 68, '通讯')}{label(211, 68, '手机', link)}
      {label(160, 91, '货币')}{label(211, 91, '人民币', link)}
      {label(160, 114, '天气')}{label(211, 114, '现实城市', link)}
      {pill(229, 23, 106, '保存世界观')}{pointer(102, 45)}
    </>,
    steps: [
      '在「世界题材基调」选题材。切换会改动通讯、货币、交通等预设，先核对再微调。',
      '补充区域风貌、天气和社会规则。要解释为什么难以见面，可在跨界通讯里设置阻力，看效果预览。',
      '点「保存世界观」。填写地点动态时要对应已有地点，单填氛围不会新增地图地标。',
    ],
  },
  novel: {
    intro: '此页尚未接入提炼模型，目前只能在本地检查分片。',
    alt: '相邻两片共享黄色部分。选人设并输入示例角色，点检查分片查看哪些片段含角色名',
    draw: () => <>
      {box(12, 12, 179, 124)}
      {documentIcon(25, 21)}
      {label(67, 30, '小说正文')}{label(67, 50, '故事.txt', muted)}
      {box(25, 67, 91, 19, tint, 5, blue)}
      {box(88, 91, 90, 19, tint, 5, mint)}
      {box(88, 67, 28, 43, gold, 4, 'none')}
      {label(35, 76, '第 1 片')}{label(124, 100, '第 2 片')}
      {label(102, 122, '重叠 ' + OVERLAP_CHARS + ' 字符', ink, true)}
      {box(201, 12, 147, 124)}
      {pill(211, 21, 66, '世界观')}{pill(282, 21, 55, '人设', true)}
      {box(211, 54, 126, 25, paper, 6)}{label(220, 66, '示例角色')}{line('M249 60v13', link)}
      {pill(211, 85, 100, '检查分片', true)}
      {check(220, 122)}{label(236, 122, '含角色名', link)}
      {pointer(302, 106)}
    </>,
    steps: [
      '在「小说正文」点「上传文件」，选择 TXT、MD 或 JSON 纯文本，也可直接粘贴。原文只留在内存，离开页面不会保存。',
      '「提炼目标」默认选「世界观」，不用填名字。选「人设」时，按原文填写角色名。检查只匹配输入的名字，显示「未见角色名」时可换别名再查。',
      <>每片最多 <strong>{CHUNK_CHARS / 10000} 万字符</strong>。在末尾 2000 字符内，优先按空行切开，其次是换行和句末标点，都找不到才按长度切。相邻两片重叠 {OVERLAP_CHARS} 字符，保留跨片的情节。</>,
      <>一次最多 <strong>{MAX_CHUNKS} 片</strong>，超出的正文会跳过。看到上限提示，可删去无关章节或分批读入。页面按每片约 25 秒估算分析时间，和本地检查耗时无关。</>,
    ],
    note: '在「提炼预览」点「检查分片」可以逐片核对长度。人设模式还会标记含有角色名的片段，不会写入人设。',
  },
  relation: {
    intro: '关系等级决定好感度上限。每位角色只能有一个主人。',
    alt: '在联系人下选择朋友，进度条显示好感度与上限',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {portrait(45, 46, violet)}{label(76, 35, '联系人')}{label(76, 58, '朋友', link)}
      {line('M173 43C158 30 170 19 178 29C186 19 198 30 183 43L178 47Z', coral, 1, coral)}
      {label(204, 35, '好感度')}{label(272, 35, '56 / 80', link)}
      {track(166, 56, 160, .7, coral)}
      {line('M25 79H335', edge, 1)}
      {['主人', '朋友', '熟人', '陌生人', '拉黑'].map((t, i) => <g key={t}>{pill(24 + i * 63, 91, 59, t, i === 1)}</g>)}
      {pointer(138, 112)}
    </>,
    steps: [
      '列表为空时，先等平台收到消息。找到联系人，核对账号，点对应等级就会保存。',
      '看好感进度条判断是否到顶。朋友、熟人、陌生人的上限分别是 80、55、30。',
    ],
    note: '降级会把超出的好感降到新上限。拉黑会让好感归零，角色也会停止主动联系。',
  },
  growth: {
    intro: '想接着上次的话聊，可以先找交流片段。还需处理的提问、承诺和跟进单独列在未完成事项里。',
    alt: '在最近交流与分享里同时选中 QQ 和微信，按日期找回话题。待处理的事项单独列出。',
    draw: () => <>
      {box(12, 12, 178, 124)}
      {label(24, 30, '最近交流与分享')}
      {pill(23, 44, 40, 'QQ', true)}{pill(68, 44, 47, '微信', true)}
      {select(120, 45, 59, '日期')}{pointer(103, 63)}
      {dot(30, 91, 4, blue)}{label(41, 91, '主人来信')}{line('M105 91h61', edge, 3)}
      {dot(30, 113, 4, mint)}{label(41, 113, '主动分享')}{line('M105 113h43', edge, 3)}
      {box(200, 12, 148, 124)}
      {label(211, 30, '未完成的话题与承诺')}
      {label(211, 60, '提问')}{line('M249 60h79', edge, 3)}
      {label(211, 82, '承诺')}{line('M249 82h61', edge, 3)}
      {check(218, 112)}{label(231, 112, '完成', link)}{pill(273, 99, 60, '忽略')}
    </>,
    steps: [
      '在「个人待办与承诺」按状态筛选任务。比如约好下午看第二集、晚上聊感想，可以分别核对执行时间和反馈时间。时间按页面标注的任务时区显示。',
      '查看前置条件、尝试次数、执行结果和完成依据。看到反馈回执才表示已经反馈。页面定时刷新，也可以点「刷新」立即核对。',
      '点「延期」选择未来一年内更晚的时间。已有结果时只改反馈时间。自动任务等待条件或失败时，先查原因，再点「重试」。',
      '手动任务由主人自行处理并核实，插件不代执行。任务处于「等待条件」时，点「已自行处理」，核对名称后点「确认已处理」。完成依据会显示「主人手动确认已处理」，不会发送反馈或生成送达回执。',
      '进行中的任务只可取消，反馈发送中请等待回执。核对任务名称后再确认，已完成和已取消的任务不能更改。',
      '视频处于「等待条件」且还没有结果时，点「重试」可补填单条 B站或抖音视频链接。若提示「回执未确认」，请先核对是否送达，此时只能取消任务，不能重试或延期。',
      '平台任务只回原已核验的主人私聊。本地会话的任务在「个人待办与承诺」留存结果和本地送达凭据，不跨端发送。',
      '关闭「自动执行」只暂停自动处理，任务仍可查看。关闭「话题跟进」会隐藏个人待办与承诺。涉及发布、付款或账号操作时仍需原有授权和确认。',
      '「长期记忆概览」显示记录总量、活动日和首末日期。最近 7 个有记录的活动日都可以点开查看脱敏摘要。关闭复盘或话题跟进，仍可查看概览。',
      '试着问「去年五月我们聊过哪本小说？」她会先查每日摘要索引，再按需读取匹配日期的相关片段，不会把全部历史放进对话。刚聊过的事通常马上能想起，久远的事可能需要几秒。给出书名、平台或引用原话会有帮助。',
      '在「最近交流与分享」点一个或多个渠道，再选来源和日期，输入关键词。日期按本机时区划分，搜索只匹配可见片段。点「较早」翻页，点「清除筛选」恢复全部。',
      '例如下午在 QQ 聊了小说，晚上用微信接着聊，可以同时选 QQ 和微信，选当天，搜书名。想找她发过的视频，把来源切换到「主动分享」。',
      '在「未完成的话题与承诺」里，处理好后点「完成」，不打算继续就点「忽略」。没有回复的分享只留在交流时间线里，不算待办。关闭「话题跟进」会隐藏交流和待办。',
      '在「每日复盘」选择日期，查看摘要、发现和建议。点「停用这次复盘」可让这次建议停止生效。',
      '「行为调整」显示当前状态和依据，不随复盘日期切换。「观察中」还在收集线索，「试行中」表示正在尝试。之后可能变为「已保留」「已减弱」或「已撤销」。',
      '不希望继续某项调整时，点「撤销」，核对名称后点「确认撤销」。点「取消」保持原样。关闭「每日复盘」会隐藏行为调整。',
      '在「视觉档案」里按人物查看她认得的形象。内置形象仅供查看。',
      '点「添加形象」，选图并填写名字和归属。同一人物换装或换画风时，点名字旁的「添加版本」。可以补充形象特征、关系、作者和画风，再点「保存形象」。',
      '标为「较可能」或「待确认」的图片暂存为候选。点图放大，核对来源后点「确认或纠错」，检查名字、版本和归属，再点「确认归属」存入档案。',
      '已确认的形象可点「纠错」改归属。要撤回一个版本，点「移除」再点「确认移除」。',
    ],
    note: '手动选图会先在本机压缩为 JPEG。开启「联网查找」后，遇到陌生虚构角色时只用公开特征文字检索，不向搜索引擎发送图片或聊天记录。',
  },
  stickers: {
    intro: '查看角色自带表情，管理 QQ 和微信的原生表情收藏。',
    alt: '选择本地表情，填写语义备注，再点上传并同步到原生表情',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {box(24, 24, 91, 99, tint)}
      {dot(69, 63, 28, gold)}
      {line('M53 59q4-8 8 0M77 59q4-8 8 0M60 70q9 12 18 0', 'var(--dshc-cn-850)', 2.6)}
      {dot(51, 68, 4, coral)}{dot(87, 68, 4, coral)}
      {label(69, 107, '开心.gif', link, true)}
      {label(132, 34, '语义备注')}
      {box(132, 49, 201, 28, paper, 7)}{label(143, 63, '收到好消息', muted)}
      {pill(132, 91, 174, '上传并同步到原生表情', true)}{pointer(289, 108)}
    </>,
    steps: [
      '在「人设自带」点「查看表情」，按含义搜索或按分类筛选，点缩略图看动图。大肥鱼自带的表情可在 QQ 聊天中直接选用。微信需要先同步到原生表情库。',
      '已开启双端联动时，在动图详情点「导入原生表情」，确认后会同步到 QQ 和微信。只想添加到一个平台可以「另存 GIF」。也可上传自己的图片，单张不超过 4 MiB。',
      '写一句表情含义，选好是否保留原图，再上传同步。想看已有收藏，可只同步一个平台并按平台筛选。',
    ],
    note: '同步需要相应平台在线。删除时留意「同时删远端」，选中会一并清理平台收藏。',
  },
  storage: {
    intro: '点「自主创作」或「日记」找工作区里的归档，也可以按身份、文件名或路径搜索。',
    alt: '点类别筛选，在文件列表里选中图片并预览',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {box(25, 23, 303, 8, edge, 4, 'none')}
      {box(25, 23, 133, 8, blue, 4, 'none')}{box(161, 23, 49, 8, mint, 3, 'none')}{box(213, 23, 34, 8, violet, 3, 'none')}
      {pill(25, 41, 61, '图片', true)}{pill(93, 41, 61, '文档')}{pill(161, 41, 61, '音频')}
      {box(25, 76, 180, 24, tint, 6, 'none')}
      {label(36, 88, '雨后小街.jpg', link)}{label(36, 115, '山谷.png', muted)}
      {box(237, 42, 95, 82, tint, 8)}{dot(308, 61, 10, gold)}
      {line('M241 112 271 69 305 117H241Z', 'none', 0, blue)}
      {line('M267 117 306 84 328 106V117Z', 'none', 0, mint)}
      {pointer(169, 90)}
    </>,
    steps: [
      '再点已选类别可取消筛选。内置表情请在「表情包」页查看。',
      '点文件预览或下载原件。游戏和脚本只显示源码，不会执行。标有「自动归档」的文件在这里不能删除，普通文件删除后无法恢复。',
      '更换工作区时点「保存路径与配额」。作品和日记会保留源记录，并自动同步到新目录。下载区和工作区共用额度。',
    ],
  },
  'life-calendar': {
    intro: '用日程看她今天在忙什么，也能先预览改变生活节奏后的安排。',
    alt: '从单日或整周切到生成设置，调整生活节奏后预览明天',
    draw: () => <>
      {box(12, 12, 151, 124)}
      {pill(23, 22, 58, '单日', true)}{pill(88, 22, 62, '整周')}
      {line('M73 58V120', edge, 2)}
      {['晨读', '通勤', '上班'].map((name, i) => <g key={name} transform={`translate(0 ${i * 25})`}>
        {label(24, 65, String(i + 7) + ' 时', muted, false, 12)}
        {dot(73, 65, 4, i === 1 ? mint : blue)}{label(87, 65, name)}
      </g>)}
      {box(173, 12, 175, 124)}
      {label(185, 32, '生成设置', link)}{pill(184, 46, 47, '疏朗')}{pill(237, 46, 47, '均衡', true)}{pill(290, 46, 46, '丰盈')}
      {line('M185 82H335', edge, 1)}
      {pill(184, 93, 74, '预览明天', true)}{pill(263, 93, 73, '保存设置')}{pointer(251, 115)}
    </>,
    steps: [
      '用日期两侧的箭头前后翻。切到「整周」后，点「查看当天」回到那天的详细安排。',
      '展开「生成设置」，调节生活节奏、休闲次数和各项比重。关闭项目或把权重调到 0，就不再自动安排这项活动。',
      '点「预览明天」对照原计划，满意再点「保存设置」。按角色所在时区从明天起生效。',
    ],
  },
  'life-projects': {
    intro: '把创作排期、书架进度和学习记录放在一起看。',
    alt: '在读书架显示已读章节，创作计划旁可进入作品页',
    draw: () => <>
      {box(12, 12, 336, 58)}
      {documentIcon(26, 22, violet)}{label(68, 30, '自主创作计划')}{label(68, 52, '下次排期', muted)}
      {pill(231, 27, 98, '查看作品', true)}
      {box(12, 78, 211, 58)}
      <g transform="translate(26 89)">
        {box(0, 4, 10, 32, blue, 2)}{box(12, 0, 9, 36, mint, 2)}
        {line('M29 5l8 30', gold, 8)}{line('M-3 37H46', muted, 2)}
      </g>
      {label(83, 96, '在读书架')}{label(83, 113, '已读 6 / 10 章', muted, false, 12)}
      {track(83, 123, 120, .6, mint)}
      {box(232, 78, 116, 58)}
      {label(244, 96, '自主学习')}{check(252, 118)}{label(266, 118, '已入知识库', link)}
      {pointer(317, 47)}
    </>,
    steps: [
      '点「刷新」查看最新排期。对照书架上的已读章节和总章数，再往下翻可看近期学习笔记的来源。',
      '在日程中选择自动阅读或设置每次章数。预计读完时间会参考每周安排，临时指定的章数仅对本次生效。',
      '启用自主创作扩展后，点「查看作品」进入创作页试写或续写。这里仅展示已有项目，不直接改计划。',
    ],
  },
  diary: {
    intro: '从日期、天气或相伴天数，找回写在那一天的故事。',
    alt: '点日历上有日记的日期，在正文下方翻篇或复制',
    draw: () => <>
      {box(12, 12, 140, 124)}
      {label(31, 33, '‹', link, true, 18)}{label(82, 33, '日历', ink, true)}{label(133, 33, '›', link, true, 18)}
      {Array.from({ length: 21 }, (_, i) => {
        const x = 31 + i % 7 * 17
        const y = 59 + Math.floor(i / 7) * 26
        return <g key={i}>
          {i === 11 && dot(x, y, 11, link)}
          {label(x, y, String(i + 1), i === 11 ? paper : muted, true, 11)}
          {[2, 5, 9, 14, 17].includes(i) && dot(x, y + 10, 2.2, mint)}
        </g>
      })}
      {box(163, 12, 185, 124, paper)}
      {label(180, 33, '第 37 天', link)}
      {dot(308, 31, 8, gold)}{dot(318, 36, 7, 'var(--dshc-ca-200)')}{dot(326, 38, 5, 'var(--dshc-ca-200)')}
      {label(180, 59, '今天雨停得很早。')}
      {line('M180 75H327M180 86H287', edge, 3)}
      {label(181, 112, '上一篇', link)}{pill(244, 99, 89, '复制正文')}
      {pointer(105, 93)}
    </>,
    steps: [
      '在列表里搜日期、天气或「第37天」，也可切到「日历」，点有日记的那天。',
      <>在阅读区按 <kbd>↑</kbd> 或 <kbd>→</kbd> 翻向较新的一篇，按 <kbd>↓</kbd> 或 <kbd>←</kbd> 翻向较早的一篇。输入框里不会翻页。</>,
      '今天有生活记录时，可点「写今天的」。看到「今日已写」就能在当天查看，点「复制正文」留存文字。',
    ],
  },
  'sharing-history': {
    intro: '你想让她看的内容进待看单，她主动发给你的消息记在分享明细里。',
    alt: '拖入链接或粘贴口令，点加入待看单，再查看排队状态',
    draw: () => <>
      {box(12, 12, 336, 124)}
      <rect x="25" y="24" width="309" height="56" fill={tint} rx="9" stroke={blue} strokeDasharray="5 4" />
      {line('M47 54l10-10M45 45l4-4a7 7 0 0 1 10 10l-3 3M58 54l-4 4a7 7 0 0 1-10-10l3-3', link, 2)}
      {label(75, 51, '链接或分享口令', muted)}
      {pill(218, 39, 103, '加入待看单', true)}
      {line('M47 108H293', edge, 2)}
      {dot(47, 108, 7, gold)}{dot(174, 108, 7, blue)}{check(288, 108)}
      {box(61, 96, 82, 24, paper, 6, 'none')}{label(70, 108, '排队等空档')}
      {box(186, 96, 73, 24, paper, 6, 'none')}{label(194, 108, '正在观看')}
      {label(302, 108, '已看')}
      {pointer(311, 61)}
    </>,
    steps: [
      '拖入卡片，或粘贴 B 站、抖音、知乎、公开网页链接或分享口令。可附一句话，再点「加入待看单」。',
      '她会等日程有空再看。清单里若出现「完整观看」或「看下一集」，可以点它继续安排。',
      '没有看完的视频会标明原因。恢复播放时会核对已有片段。遇到平台要求登录或授权，先在连接页处理。',
      '在分享明细按投递状态、话题反馈或类型筛选。「已送达」表示收到送达回执，「已接话」表示聊到了这条分享，「已搁置」表示暂时放下这个话题。',
      '「仅队列模式」表示只在本地排队。旧记录显示「未记录反馈」时，不能判断当时有没有接话。',
    ],
    note: '她会根据近期话题、你的回应和当时的作息决定是否分享。没接话也不用补答，在「通用能力」可以查看当前的分享意愿。',
  },
  'memory-list': {
    intro: '想知道她为什么记得某件事，可以从这条记忆的证据查起。',
    alt: '先按联系人和正文筛选，再点对应行的证据',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {pill(24, 22, 80, '公共记忆')}{pill(110, 22, 54, '主人', true)}{search(174, 22, 161, '雨天')}
      {label(28, 65, '正文', muted)}{label(176, 65, '状态', muted)}{label(247, 65, '操作', muted)}
      {box(23, 78, 313, 24, tint, 5, 'none')}
      {label(29, 90, '雨天喜欢喝热茶')}{dot(176, 90, 4, mint)}{label(188, 90, '有效')}
      {label(243, 90, '证据', link)}{label(294, 90, '置顶', link)}
      {line('M30 117H119M175 117H209M244 117H268M295 117H317', edge, 4)}
      {pointer(276, 95)}
    </>,
    steps: [
      '先选公共记忆、联系人或群聊，再搜正文。找常被提起的事，可按「最常召回」排序。',
      '点「证据」看来源和修改记录。点「置顶」提高被想起的优先级，已归档的条目可点「恢复」。',
      '「含墓碑」开启后只列已删除的记录。找私聊记录时还要选对联系人。',
    ],
  },
  'memory-timeline': {
    intro: '按发生时间往回翻，把现实事件和角色世界里的经历分开看。',
    alt: '点时间轴上的记忆正文，可展开详情和证据',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {line('M72 22V126', edge, 2)}{dot(72, 36, 6, mint)}{dot(72, 92, 6, violet)}
      {label(25, 36, '今天', muted)}{label(23, 92, '05-06', muted)}
      {label(91, 36, '约好周末读书', link)}{label(91, 57, '现实事件', muted, false, 12)}
      {label(91, 92, '修好一本旧书', link)}{label(91, 112, '角色世界经历（模拟）', muted, false, 12)}
      {box(226, 21, 112, 106, paper, 8)}
      {label(238, 39, '记忆详情')}{line('M239 58H319M239 69H300', edge, 4)}
      {label(238, 92, '证据', link)}{line('M239 110H319', edge, 4)}
      {pointer(177, 40)}
    </>,
    steps: [
      '选联系人或群聊，用关键词、类型或状态缩小范围。公共时间线会隐藏私聊内容。',
      '看条目下方的经历标记，点正文核对详情和证据。想看更早的内容，滑到末尾点「加载更多」。',
    ],
  },
  'memory-graph': {
    intro: '在星图里找一条记忆，再沿关联线看看和它有关的事。',
    alt: '从银河系点选星体看详情，也可以改用节点表逐条查看',
    draw: () => <>
      {box(12, 12, 336, 124, 'var(--dshc-starv-bg-2)')}
      {[21, 57, 77, 102, 135, 168, 189, 219, 244].map((x, i) =>
        <g key={x}>{dot(x, 25 + i * 39 % 103, 1.4, 'var(--dshc-starv-dust)')}</g>)}
      <ellipse cx="108" cy="78" rx="87" ry="33" transform="rotate(-20 108 78)" stroke="var(--dshc-starv-nebula-1)" fill="none" strokeWidth="2" />
      {line('M43 95 109 72 76 36M109 72 149 111 188 56 109 72', 'var(--dshc-ca-300)', 1.5)}
      {dot(43, 95, 7, gold)}{dot(76, 36, 5, mint)}{dot(149, 111, 6, coral)}{dot(188, 56, 9, violet)}
      {dot(109, 72, 22, 'var(--dshc-starv-nebula-1)')}{dot(109, 72, 14, 'var(--dshc-ca-300)')}{dot(105, 68, 5, 'var(--dshc-ca-100)')}
      {box(228, 23, 107, 102, paper)}
      {label(242, 42, '星体详情', link)}{label(242, 66, '重要度')}{track(242, 80, 76, .75, violet)}{label(242, 105, '已记录关联')}
      {pointer(118, 79)}
    </>,
    steps: [
      '选「按联系人查看」或「全部记忆」。后者包含当前角色和世界下各联系人与群聊的记忆。',
      '点星体看来源，也可切到「节点表」逐条查找。轨道仅作参照，关联线才表示已记录的关系。',
      <>聚焦银河系画面后用方向键旋转，按 <kbd>+</kbd> <kbd>−</kbd> 缩放。双击或按 <kbd>Home</kbd> 回正，按 <kbd>Esc</kbd> 取消选中。</>,
    ],
  },
  knowledge: {
    intro: '把资料放进知识库，再用一句实际会问的话试试能否查到。',
    alt: '从导入文档到检索测试，检查问题命中了哪些分段',
    draw: () => <>
      {box(12, 12, 132, 124)}
      {documentIcon(36, 31, mint)}{documentIcon(52, 38, violet)}{documentIcon(68, 45)}
      {pill(26, 96, 102, '导入文档')}
      {line('M126 68H165l-7-7m7 7-7 7', link, 2.5)}
      {box(176, 12, 172, 124)}
      {label(190, 32, '检索测试', link)}{search(189, 46, 146, '怎样补纸')}
      {pill(189, 85, 80, '检索资料', true)}
      {check(288, 98)}{label(301, 98, '命中')}
      {pointer(262, 107)}
    </>,
    steps: [
      '在「文档」点「导入文档」，拖入 TXT、Markdown、JSON 或 DOCX，也可粘贴正文。选类别、核对正文，点「导入并建立索引」。',
      '在「检索测试」输入问题，试试「直接检索」和「模拟对话」。对话没查到资料时，先检查文档是否启用、会话范围是否包括它。',
      <>在文档详情点「查看全文」，输入关键词按 <kbd>Enter</kbd> 查找。想暂停使用这份资料，点「停用文档」即可。</>,
    ],
  },
  platforms: {
    intro: '在平台卡片上看连接状态，再按各平台的提示接入账号。',
    alt: '以 B 站为例，点扫码登录，用手机确认后从管理进入详情',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {box(25, 25, 36, 32, tint, 8)}
      {line('M34 26l-4-6M50 26l4-6M35 38v6m15-6v6', blue, 3)}
      {label(75, 39, 'B 站', ink, false, 16)}
      {pill(25, 86, 91, '扫码登录', true)}{pill(124, 86, 62, '管理')}
      {line('M213 32v84', edge, 1)}
      {line('M246 50V37H260M300 37H314V50M314 97V110H300M260 110H246V97', link, 2)}
      {box(264, 45, 32, 57, paper, 6, blue)}
      {check(280, 72)}{line('M276 94H284', muted, 2)}
      {pointer(107, 107)}
    </>,
    steps: [
      '先看卡片状态。遇到限制可展开「原因」。支持扫码的平台点「扫码登录」，用对应应用扫码并在手机上确认。',
      '点「管理」看账号和通道详情。一次只展开一个平台，能用的操作随平台而变。',
      '缺少通道时，到「接入插件商店」刷新清单。支持安装的插件可点「一键安装」，期间服务会短暂重启。',
    ],
  },
  identities: {
    intro: '把自己的不同平台账号绑定为同一位主人，让她跨平台认出你。',
    alt: '先选平台，再输入对应账号并绑定为主人，最后核对状态',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {select(25, 24, 103, 'QQ')}
      {box(25, 59, 103, 26, paper, 7)}{label(36, 72, 'QQ 号', muted)}
      {pill(25, 95, 103, '绑定为主人', true)}
      {line('M164 42H209Q219 42 219 52V96Q219 106 209 106H164M219 74H265', blue, 2)}
      {dot(175, 42, 18, blue)}{label(175, 42, 'QQ', paper, true)}
      {dot(175, 106, 18, mint)}{label(175, 106, '微信', paper, true)}
      {portrait(287, 69)}{check(303, 82)}{label(287, 106, '主人', link, true)}
      {pointer(120, 116)}
    </>,
    steps: [
      '选平台后，按提示填写本人账号。QQ 填 5 至 16 位数字，B 站填数字 UID，微信优先填微信号。抖音要用私信发送方的 UID。',
      '点「绑定为主人」，看核对结果和账号尾号。显示待核验或未核对成功时，刷新再检查。',
    ],
    note: '绑定会让对应私聊共享主人的记忆。发现账号不符时，在联系人中找到对应平台并解绑。',
  },
  integrations: {
    intro: '检查宿主报告了哪些服务，以及它们是否有冲突。',
    alt: '刷新服务状态，按标识查看详情，并对照下方的冲突记录',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {label(26, 34, 'Provider 与运行能力')}{pill(265, 21, 67, '刷新', true)}
      {line('M26 57H334M26 96H334', edge, 1)}
      {label(27, 76, '标识', muted)}{line('M71 76H111', edge, 5)}
      {check(145, 76)}{label(160, 76, '状态')}{label(238, 76, '详细信息', link)}
      {line('M30 120 37 106 44 120Z', gold, 2, gold)}
      {label(54, 113, '冲突')}{line('M104 113H237', edge, 4)}{pointer(314, 39)}
    </>,
    steps: [
      '点「刷新」，按服务标识查看状态和详细信息。再到「冲突」核对涉及哪些服务。',
      '这里仅供查询，不能切换负责处理请求的服务。详情未展开时，可按提示查阅 DSH 日志。',
    ],
  },
  'connection-alerts': {
    intro: '在连接守护里查看哪项功能受影响、后台尝试了什么，以及是否需要你介入。',
    alt: '分别查看平台各项功能的最近状态，展开故障卡里的操作历史，按提示手动登录。',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {label(26, 34, '平台健康矩阵')}
      {['登录', '接收', '发送', '回执', '浏览'].map((name, index) => <g key={name}>
        {label(135 + 42 * index, 34, name, muted, false, 11)}
        {dot(146 + 42 * index, 61, 4, index < 3 ? mint : index === 3 ? blue : edge)}
      </g>)}
      {label(26, 61, 'QQ')}
      {box(26, 84, 308, 40, paper, 9)}
      {label(40, 104, '微信 · 登录失效')}{pill(214, 91, 96, '操作历史', true)}{pointer(304, 109)}
    </>,
    steps: [
      '点「刷新状态」，在「平台健康矩阵」分别查看登录、接收、发送、回执和浏览的最近实际记录。时间按本机时区显示。未知表示暂无确切结果，待确认时先核对原会话，避免重复发送。',
      '模型和沙箱单独显示。查看「故障与恢复」里的受影响功能、复发次数、首次发生时间、最近操作和下次安排。展开「操作历史」核对每次结果。历史遗留单独统计。',
      '「自动重连」只控制后台恢复。自动处理仅限低风险操作。登录或授权失效时，请到「连接」手动登录。遇到平台限制，等限制解除后再检查。',
      '「掉线提醒」控制外部推送。关闭它仍可查看状态，也不影响通过其他在线平台联系主人。测试推送会实际发送一条通知。',
    ],
  },
  'life-creative': {
    intro: '从已有的创作计划里选一项，试写新作或打磨旧稿。',
    alt: '选中作品计划，用继续打磨当前稿保留本期修改方向',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {box(26, 29, 72, 92, violet, 5)}{box(31, 25, 72, 92, paper, 5)}
      {box(36, 21, 72, 92, 'var(--dshc-ca-100)', 5)}
      {line('M47 22V111', blue, 3)}
      {dot(79, 44, 10, gold)}
      {line('M49 83 72 59 106 91V111H49Z', 'none', 0, blue)}
      {line('M65 111 93 76 107 87V111Z', 'none', 0, mint)}
      {label(127, 34, '创作计划')}{label(259, 34, '第 2 期', muted)}
      {track(127, 56, 200, .64, violet)}
      {pill(126, 85, 111, '继续打磨当前稿', true)}{pill(242, 85, 93, '开启新一期')}
      {pointer(231, 106)}
    </>,
    steps: [
      '核对写作模型和单次用量上限。每次可设 4,000 至 256,000 Token，提示词、输出和重试都计入，实际篇幅还受模型限制。',
      '找到计划点「立即创作一期」。已有作品时，选「继续打磨当前稿」修改本期，或选「开启新一期」另写一篇。',
      '切走页面后任务会继续。完成后在作品陈列架点选作品，可复制或下载。失败时查看任务日志。',
      '打开小程序可在离线沙箱试跑并查看输出，运行超时会自动停止。小游戏可直接试玩或重新开始。',
    ],
  },
  'life-map': {
    intro: '在城市里看足迹，在住宅里陪她玩。底图自动匹配，不能手动选图。',
    alt: '城市实线是到访记录，虚线是计划。点今日行程中的一段可定位，切到住宅可互动',
    draw: () => <>
      {box(12, 12, 210, 124)}
      {pill(20, 19, 55, '城市', true)}{pill(80, 19, 55, '住宅')}
      {label(148, 32, '回放足迹', link)}
      {box(20, 52, 193, 76, tint, 6, 'none')}
      {line('M25 88H207M91 56V122M154 57V123', paper, 8)}
      {line('M24 112Q78 78 114 115T208 106', 'var(--dshc-ca-300)', 7)}
      {line('M51 82V66H74V82Z', mint, 1, paper)}
      {line('M46 69 62 56 78 69Z', mint, 2, mint)}
      {line('M63 82V91H123V78', link, 3)}
      <path d="M123 78V91H185V110" stroke={link} strokeWidth="3" strokeDasharray="4 6" fill="none" />
      {dot(185, 110, 6, gold)}
      {line('M123 84Q99 55 123 55Q147 55 123 84Z', paper, 2, blue)}{dot(123, 65, 4, paper)}
      {box(180, 55, 29, 25, paper, 6)}
      {line('M195 60h8v8m0-8-7 7M193 75h-7v-7m0 7 7-7', link)}
      {box(230, 12, 118, 124)}
      {label(246, 31, '今日行程')}
      {line('M248 54V115', edge, 2)}
      {box(237, 72, 102, 25, tint, 6, 'none')}
      {dot(248, 55, 4, mint)}{label(260, 55, '在家')}
      {dot(248, 84, 5)}{label(260, 84, '去书店', link)}
      {dot(248, 114, 4, gold)}{label(260, 114, '散步')}
      {pointer(309, 89)}
    </>,
    steps: [
      '城市里点头像打招呼，点地标看日程。点「今日行程」里的时段定位，再点「跟随角色」返回。实线是到访记录，虚线是计划。点「回放足迹」可逐段看。',
      '城市与住宅按日程收起无关地标。「地名」只影响标注。点「定位下一站」查看接下来的去处，点「回到角色」回到实况。',
      '在桌面群岛点「探索邻岛」，点建筑看路线，或点「沿桥巡游」逛一圈。可暂停、跳到下一岛或随时结束。预览不改日程，也不会联系好友。',
      '她会在对话和自主学习中查阅公开 GitHub 项目。点「仓库足迹」或邻岛上的仓库建筑，可核对搜索、阅读与笔记结果。查看足迹不会触发联网。',
      '天气、光照跟随角色日程。动画开启时可在群岛「喂鱼」。邻岛还能「放纸船」和「观星」，结束观星即恢复当前光照。',
      '想真实聊天，在熟人下方展开「电脑端聊天」，下载并解压助手。Windows 安装 Node.js 22 或更高版本和 Edge 或 Chrome，运行「启动AI拜访.cmd」，把终端配对串贴到本页。请用本机浏览器从可信网络访问面板，按浏览器提示允许访问本地网络。',
      '选官网并在本机允许，按需手动登录。点「让她起草」后核对内容，在电脑端再次确认才会发出。点击「让她接话」会把对方最近的回答交给插件配置的对话模型。关掉助手可终止本次连接。',
      '她在家时切到「住宅」，退出回放或活动预览。点头部或尾巴看反应，横向轻拖、来回划过头顶或长按可摸头。',
      '点「陪她玩」选活动，或点书桌邀请她看书。点「带她走走」再选家具，她会自己走回来。她睡着时可掖被子，委屈时可哄一哄。',
      <>等她站定，用 <kbd>Tab</kbd> 聚焦角色。按 <kbd>Enter</kbd> 或空格打招呼，<kbd>H</kbd> 摸头，<kbd>K</kbd> 敲头，有帮忙选项时按 <kbd>F</kbd> 搭把手。</>,
      <>点双箭头放大并聚焦地图。拖动空白处或用方向键平移，按 <kbd>+</kbd> <kbd>−</kbd> 在 1 至 4 倍间缩放，<kbd>0</kbd> 或 <kbd>Home</kbd> 适应窗口，<kbd>Esc</kbd> 退出。</>,
      '展开「小屋时光」可调私聊联动。开启「互动影响好感」后，反复打扰会扣好感。确认关闭「记住互动」会清除当前角色的互动记录。',
    ],
    note: '匹配失败时会暂用本地结果。点「重试自动匹配」并确认，会把人设摘要、世界观、地点和日程交给模型，消耗模型用量。',
  },
  'life-selfie': {
    intro: '先选自拍、日常穿搭或动态配图，再描述画面中的动作和环境。',
    alt: '将主参考图排在首位，选好用途再生成，预览后下载图片',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {pill(24, 21, 54, '自拍')}{pill(83, 21, 79, '日常穿搭', true)}{pill(167, 21, 78, '动态配图')}
      {box(24, 56, 62, 68, tint, 7, blue)}{portrait(55, 78)}{label(55, 111, '主参考', link, true)}
      {box(96, 56, 42, 42, paper, 7)}
      {line('M108 77h18M117 68v18', link, 2)}
      {pill(151, 89, 91, '生成图片', true)}
      {box(256, 22, 81, 103, tint, 8)}
      {line('M282 45 293 40Q297 51 304 40L315 45 326 71 316 75 311 64V92H282V64L277 75 267 71Z', blue, 1.5, 'var(--dshc-ca-200)')}
      {line('M296 46V92M287 43 283 53 295 59M309 43 310 53 298 59', blue)}
      {label(297, 109, '下载图片', link, true)}
      {pointer(231, 109)}
    </>,
    steps: [
      '写提示词、选画幅。若有「带入地图场景」，点它填入场景后还能修改。',
      '支持参考图时可拖入最多 3 张 JPEG、PNG 或 WebP，用「前移」把主参考排第一。本地处理后单张不超过 360 KiB，合计不超过 1 MiB。',
      '核对模型和本次外发授权，再点「生成图片」。也可复制提示词到网页使用。离开前下载成图，动态草稿需自行导出，不会自动发布。',
    ],
  },
  'life-voice': {
    intro: '在首页调好声音，再分别设置她如何听、如何说。点歌时使用当前声线现场演唱。',
    alt: '调节语速并保存，分别开启 QQ 和微信的听懂语音与自主发语音',
    draw: () => <>
      {box(12, 12, 154, 124)}
      {label(27, 34, '语速')}{label(116, 34, '1.2×', link)}
      {line('M28 63h122', muted, 2)}{line('M28 63h74', link, 3)}
      {box(96, 56, 14, 14, blue, 7, 'none')}
      {pill(31, 90, 113, '保存语速', true)}
      {box(182, 12, 166, 124)}
      {label(197, 34, '私聊语音')}{label(294, 34, 'QQ', link)}
      {label(197, 66, '听懂语音')}{label(197, 102, '自主发语音')}
      {[56,92].map(y=><g key={y}>{box(293,y,38,20,blue,10,'none')}{box(312,y+3,14,14,paper,7,'none')}</g>)}
      {pointer(125, 108)}
    </>,
    steps: [
      '拖动语速并保存，再点「生成并试听」。模型支持的语言显示在语速旁边。',
      '「听懂语音」和「自主发语音」互相独立。可以只听不说，也可以在收到文字时或主动问候时发语音。',
      '打开「识别自检」后，拖入录音或选择文件，点击「开始识别」。聊天时无需打开自检。',
      '「个人声线」可导入 3 至 15 秒授权录音。在支持克隆的服务上检测并启用。更换服务需要重新授权。',
      '打开「歌声工坊」选择乐谱或按歌名试唱。主人私聊点歌需要同时打开「自主发语音」和「现场点歌」。',
    ],
    note: '歌声按谱生成。没有乐谱时，已配置的对话模型可根据歌名临时编谱，可能与原曲不同。可用自备简谱校正。',
  },
  capabilities: {
    intro: '在这里决定是否允许主动消息，查看她现在想不想分享，也可以调整回复和学习方式。',
    alt: '切换主动消息，查看分享意愿，点试算检查当前状态',
    draw: () => <>
      {box(12, 12, 190, 124)}
      {label(25, 31, '自适应分享', link)}
      {label(25, 58, '主动消息')}{toggle(152, 49, true)}
      {label(25, 85, '分享意愿')}
      {box(25, 103, 159, 8, tint, 4, 'none')}{box(25, 103, 101, 8, blue, 4, 'none')}
      {box(211, 12, 137, 124)}
      {line('M226 65h20l8-14 10 26 14-49 12 46 8-18 6 9h29', mint, 2.5)}
      {pill(221, 91, 116, '试算，不发送', true)}{pointer(307, 110)}
    </>,
    steps: [
      '用已验证的管理会话切换开关，等保存提示。关闭「主动消息」后仍会正常回复，日程自主学习和生活插曲的改动次日生效。',
      '在「自适应分享」查看当前分享意愿、变化原因和近期常聊的话题。点「试算，不发送」重新判断此刻是否适合分享。点「分享记录」查看送达和接话情况。',
      '想让她在后台查资料，需同时允许「读取公开网页」和「后台联网学习」。',
      '遇到收发或日程问题，点「开始自检」。有可修复项时再点「修复可恢复项」，也能复制报告核对。',
    ],
    note: '分享次数仅供观察。你追问时可以继续聊，换了话题就先放下。忙碌或休息时暂缓，没有合适内容时也可以整天不发。',
  },
  extensions: {
    intro: '在内置扩展中按需开启创作、地图、自拍或语音。',
    alt: '未安装的扩展点安装，已停用的扩展点启用',
    draw: () => <>
      {box(12, 12, 163, 124)}{box(185, 12, 163, 124)}
      {line('M28 33 43 26 58 33V50L43 57 28 50Z M28 33 43 41 58 33M43 41V57', blue, 2, tint)}
      {label(68, 40, '自主创作')}{label(29, 75, '未安装', muted)}
      {pill(28, 93, 66, '安装')}
      {line('M202 29 211 25 224 31 234 26V52L224 56 211 50 202 55Z M211 25V50M224 31V56', mint, 2, tint)}
      {label(244, 40, '生活地图')}{label(201, 75, '已停用', muted)}
      {pill(201, 93, 63, '启用', true)}{pill(272, 93, 61, '卸载')}{pointer(249, 110)}
    </>,
    steps: [
      '看扩展卡片的状态。未安装就点「安装」，已停用就点「启用」。启用后可从卡片打开，也可在「连接」和「设置」之间找到入口。',
      '想移除扩展，先停用，再点「卸载」和「确认卸载」。已保存的作品、布局或模型配置会保留。',
    ],
    note: '停用自主创作会中止正在生成的任务，想保留本次成果请等任务完成。',
  },
  models: {
    intro: '聊天、写作、识图等用途可以分别选择模型。',
    alt: '先搜索模型，在对应任务的下拉框选择，最后保存模型设置',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {search(26, 23, 169, '搜索模型')}
      {label(27, 70, '聊天回复')}{select(99, 57, 137, '使用默认模型')}
      {label(27, 106, '图片识别')}{select(99, 93, 137, '模型')}
      {line('M249 62v55', edge, 1)}
      {line('M269 75l5 5 5-5', muted)}
      {label(287, 78, '高级', muted)}{label(268, 106, '备用模型', link)}
      {pill(214, 23, 118, '保存模型设置', true)}
      {pointer(319, 43)}
    </>,
    steps: [
      '输入关键词筛选模型，在对应用途下选择。聊天回复和主动分享只支持宿主目录里的模型，图片识别要选能读图片的模型。',
      '需要时展开「高级设置」，每项最多加 8 个备用模型。自定义端点的「测试连接」只检查能否读取模型目录，识图效果还需用图片验证。',
      '点「保存模型设置」。创建或恢复聊天会话时使用新选择，独立写作从下一次写作开始生效。',
    ],
  },
  vpn: {
    intro: '先确定哪些连接要走代理。默认只影响网页生图。',
    alt: '在内置 Clash 里选节点，先测试连接再应用设置',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {pill(24, 23, 65, '直连')}{pill(95, 23, 91, '手动代理')}{pill(192, 23, 141, '内置 Clash', true)}
      {select(24, 61, 126, '代理节点')}
      {line('M150 74H218', edge, 2)}
      {dot(173, 74, 5, mint)}{dot(193, 74, 5, mint)}{dot(213, 74, 5, mint)}
      <circle cx="272" cy="76" r="18" stroke={blue} strokeWidth="1.8" fill={tint} />
      <ellipse cx="272" cy="76" rx="8" ry="18" fill="none" stroke={blue} strokeWidth="1.6" />
      {line('M255 72H289M255 81H289', blue)}
      {pill(24, 98, 100, '测试连接', true)}{pill(137, 98, 100, '应用设置')}
      {pointer(107, 115)}
    </>,
    steps: [
      '选连接方式。手动代理填写 HTTP 或 HTTPS 地址。使用内置 Clash 时，先安装核心、导入配置，再选节点。',
      <>搜索节点时用 <kbd>↑</kbd> <kbd>↓</kbd> 移动，<kbd>Enter</kbd> 选定，<kbd>Esc</kbd> 收起。点「测试连接」看站点结果，核对后点「应用设置」。</>,
    ],
    note: '导入会替换已有配置。应用设置会关闭当前生图浏览器。打开「插件系统代理」还会影响插件内的浏览、阅读和资讯。',
  },
  'token-usage': {
    intro: '看哪些功能花费较多，再核对当前资源占用、排队情况和模型路由。',
    alt: '选统计范围，在模型明细中对比实测和总请求，再展开参考单价',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {select(24, 21, 114, '最近 7 天')}{pill(147, 21, 59, '刷新')}
      {label(24, 65, '实测 / 总请求', muted)}{label(150, 65, '未缓存输入', muted)}{label(231, 65, '输出', muted)}
      {line('M24 78H331', edge, 1)}
      {label(24, 91, '8 / 10')}{label(150, 91, '2,400')}{label(231, 91, '610')}
      {line('M28 111l5 5 5-5', link)}{label(49, 114, '查看参考单价', link)}
      {pointer(119, 38)}
    </>,
    steps: [
      '把「统计范围」切到今日、最近 7 天或最近 30 天，点「刷新」看最新用量。今日按 UTC 划分。',
      '「当前算力」显示刷新时的档位、内存和显存占用，不随统计范围汇总。排队较多时，对比平均等待、执行耗时和失败次数。',
      '「功能用量」按已知费用排序。对照请求次数、输入输出和缓存读写，找出用量较高的功能。当前路由可能与历史实际调用的模型不同。',
      '在「模型明细」对照实测和总请求。有报价时，展开「查看参考单价」分别看输入、输出和缓存的价格。',
    ],
    note: '未上报或未估价不代表免费。金额和缓存命中率只使用已上报的数据，实际费用以账单为准。',
  },
  'resource-monitor': {
    intro: '对比插件和整台设备的占用，判断负载升高发生在哪一边。',
    alt: '打开自动刷新，比较近五分钟插件与宿主机的 CPU 曲线',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {label(27, 34, 'CPU 占用趋势')}{label(124, 34, '近 5 分钟', muted)}
      {pill(236, 21, 96, '自动刷新', true)}
      {line('M27 60H331M27 82H331M27 104H331', edge, 1)}
      {line('M27 89 56 71 85 83 113 63 142 78 171 70 200 76 229 53 256 75 286 69 331 77', mint, 2.5)}
      {line('M27 99 56 94 85 96 113 82 142 94 171 92 200 95 229 75 256 89 286 95 331 89', blue, 2.5)}
      {dot(86, 119, 4)}{label(96, 119, '插件进程')}{dot(190, 119, 4, mint)}{label(200, 119, '宿主机总计')}
      {pointer(319, 43)}
    </>,
    steps: [
      '点「立即刷新」看当前读数。开启自动刷新后，每 5 秒更新一次，再点可暂停。',
      '看近 5 分钟的 CPU 趋势，分清插件进程和宿主机总计。内存图里，堆内存只占进程常驻内存的一部分。',
      '下方明细可查运行时长和数据库大小。显卡显示「未检出」或「无指标」时，不能当成零占用。',
    ],
  },
  appearance: {
    intro: '从场景预览挑一种配色，再把文字调到读起来舒服的大小。',
    alt: '选择场景的明暗预览卡，切换跟随系统并对照字体预览',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {box(24, 25, 104, 96, paper, 8, blue)}
      {box(29, 30, 47, 86, 'var(--dshc-ca-100)', 6, 'none')}
      {box(76, 30, 47, 86, 'var(--dshc-starv-nebula-1)', 6, 'none')}
      {dot(50, 52, 12, gold)}{dot(100, 52, 12, 'var(--dshc-ca-100)')}{dot(105, 47, 11, 'var(--dshc-starv-nebula-1)')}
      {line('M29 96Q55 68 76 92T123 90V111H29Z', 'none', 0, blue)}
      {check(117, 34)}
      {label(144, 34, '明暗模式')}
      {pill(144, 51, 48, '浅色')}{pill(197, 51, 48, '深色')}{pill(250, 51, 83, '跟随系统', true)}
      {label(144, 104, '字', muted, false, 13)}{label(166, 102, '字', link, false, 19)}
      {label(197, 103, '字体预览', ink, false, 15)}
      {pointer(325, 73)}
    </>,
    steps: [
      '点选上方精选的 6 套液态玻璃主题卡片，再选「浅色」「深色」或「跟随系统」。在页面久留时会有优雅的点阵蓝鲸缓缓游过。',
      '在下方切换「字体风格」和「字号大小」，直接看预览框效果。所有改动会自动保存，顶部会提示「已同步到后端」或「仅保存在本机」。',
    ],
    note: '如果觉得画面太花或想省电，直接点「纯净极简」主题，背景只保留极简净底与优雅的点阵游动鲸鱼。',
  },
  'security-diagnostics': {
    intro: '遇到记忆没写入或消息送达情况不明，可以来这里核对记录。',
    alt: '在出站回执勾选仅显示结果待核实，核对通道和尝试次数',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {line('M65 27Q80 38 102 40V68Q102 101 65 118Q28 101 28 68V40Q50 38 65 27Z', blue, 2, tint)}
      {line('M48 70 60 82 83 57', mint, 5)}
      {label(122, 34, '出站回执')}{pill(270, 21, 60, '刷新')}
      {box(123, 55, 16, 16, link, 4, 'none')}{line('M126 63l4 4 6-8', paper, 2)}
      {label(148, 63, '仅显示结果待核实')}
      {line('M123 86H332', edge, 1)}
      {dot(130, 108, 5, gold)}{label(144, 108, '待核实')}{label(241, 108, '尝试次数', muted)}{label(313, 108, '1')}
      {pointer(137, 71)}
    </>,
    steps: [
      '点「刷新」，看「索引健康」的检测时间，再按时间核对「近期拒绝」和「隔离候选」里的原因。',
      '在「出站回执」勾选「仅显示结果待核实」，对照通道、更新时间和尝试次数去平台核实。这里只能查看，且不展示消息正文。',
    ],
    note: '待核实的消息可能已经发出。确认前请勿重复发送。',
  },
  'runtime-logs': {
    intro: '查运行故障用「运行事件」，追踪某条消息用「消息与连接」。',
    alt: '切到消息与连接，点击日志编号只看同一轮消息的处理过程',
    draw: () => <>
      {box(12, 12, 336, 124)}
      {pill(24, 21, 83, '运行事件')}{pill(113, 21, 109, '消息与连接', true)}
      {pill(245, 21, 89, '复制本页')}
      {box(24, 55, 310, 70, 'var(--dshc-starv-bg-2)', 7, 'none')}
      {['来信', '草稿', '已发出'].map((name, i) => <g key={name} transform={`translate(0 ${i * 21})`}>
        {label(39, 69, '# 27', 'var(--dshc-ca-300)')}{dot(100, 69, 3.5, i === 1 ? gold : mint)}
        {label(113, 69, name, 'var(--dshc-cn-0)')}
        {line(i === 1 ? 'M183 69H277' : 'M183 69H309', 'var(--dshc-starv-nebula-1)', 4)}
      </g>)}
      {pointer(71, 73)}
    </>,
    steps: [
      <>选级别和分类，输入内容、组件或错误码，点「搜索」或按 <kbd>Enter</kbd>。想细读旧记录，可关掉自动滚动再翻到「较旧」。</>,
      '查消息时选平台，点编号只看这一轮。需要对照原文时勾选「显示收发正文与引用」，「复制本页」不会带上正文。',
    ],
    note: '「消息与连接」仅主人可见，保留最近 24 小时内最多 500 条事件，正文最多显示 1200 字。',
  },
}

/** 把大白话步骤中的「按钮/选项名」自动渲染为醒目胶囊，新手照着点就行。 */
function formatStepContent(step: ReactNode): ReactNode {
  if (typeof step !== 'string') return step
  const parts = step.split(/(「[^」]{1,24}」)/g)
  if (parts.length === 1) return step
  return parts.map((part, idx) =>
    part.startsWith('「') && part.endsWith('」') ? (
      <span key={idx} className="dshc-guide-btn-chip">{part.slice(1, -1)}</span>
    ) : (
      <span key={idx}>{part}</span>
    ),
  )
}

const AI_DEPLOY_PROMPT =
  '请先阅读 dsh-companion 插件根目录下的 AGENT_GUIDE.md（面向 AI 智能体的部署与全功能操作手册），然后帮我一键完成陪伴插件的安装/体检/配置。'

export function PageGuideContent({ page }: { page: string }) {
  const [copied, setCopied] = useState(false)
  const guide = Object.hasOwn(guides, page) ? guides[page] : undefined
  if (!guide) return null

  const copyAiPrompt = () => {
    const text = AI_DEPLOY_PROMPT
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 2200)
      }).catch(() => {})
    }
  }

  return (
    <div className="dshc-guide-content">
      <div className="dshc-guide-tldr">
        <span className="dshc-guide-tldr__badge">一秒看懂 · 这页干嘛用</span>
        <p className="dshc-guide-content__intro">{guide.intro}</p>
      </div>

      <figure className="dshc-guide-figure">
        <div className="dshc-guide-figure__bar">
          <span>图解示范（照着蓝点指针操作）</span>
          <span className="dshc-guide-figure__legend">蓝色高亮 = 可点击入口</span>
        </div>
        <svg className="dshc-guide-content__art" viewBox="0 0 360 148" role="img" aria-label={guide.alt} focusable="false">
          {guide.draw()}
        </svg>
        <figcaption className="dshc-guide-figure__caption">
          {guide.alt}
        </figcaption>
      </figure>

      <div className="dshc-guide-section-title">
        <span>手把手跟着做（一步一步照着点）</span>
      </div>
      <ol className="dshc-guide-content__steps" role="list">
        {guide.steps.map((step, index) => (
          <li key={index}>
            <span aria-hidden="true" className="dshc-guide-content__number">{index + 1}</span>
            <span>{formatStepContent(step)}</span>
          </li>
        ))}
      </ol>

      {page === 'growth' && <>
        <div className="dshc-guide-section-title">六层记忆各自记什么</div>
        <dl className="dshc-guide-content__layers">
          <div><dt>即时上下文</dt><dd>刚刚说到哪儿了。你说“再讲讲第二个”，她可以接着刚才的列表聊。</dd></div>
          <div><dt>短期记忆</dt><dd>最近几小时的交流。晚上可以问“下午你发的那条视频讲了什么”。</dd></div>
          <div><dt>情节记忆</dt><dd>一起经历的事。隔几天再聊小说，可以提书名和上次讨论的结局。</dd></div>
          <div><dt>长期记忆</dt><dd>你的偏好、习惯和关系。比如你喜欢推理小说，但不喜欢提前知道谜底。</dd></div>
          <div><dt>自传记忆</dt><dd>她自己的经历。想知道她读过什么，可以问“你上次读到哪一章了”。</dd></div>
          <div><dt>前瞻记忆</dt><dd>答应以后做的事、提醒和计划。去事项列表核对仍需跟进的承诺。</dd></div>
        </dl>
      </>}

      <div className="dshc-guide-content__note">
        <span className="dshc-guide-content__note-title">新手小贴士 · 放心操作</span>
        <span>{guide.note ?? '本页设置都可以随时修改或重新切换，改错了也不会弄坏已有聊天记忆，放心大胆点。'}</span>
      </div>

      <div className="dshc-guide-ai-box">
        <div className="dshc-guide-ai-box__text">
          <span className="dshc-guide-ai-box__title">不想自己折腾？让 DeepSeek Harness 等 AI 帮你一键搞定</span>
          <span className="dshc-guide-ai-box__desc">
            插件已内置面向 AI 智能体的说明书 <code>AGENT_GUIDE.md</code>，把指令发给 AI 即可自动部署、排错与配置。
          </span>
        </div>
        <button type="button" className="dshc-guide-ai-box__btn" onClick={copyAiPrompt}>
          {copied ? '已复制指令 ✓' : '复制 AI 一键指令'}
        </button>
      </div>
    </div>
  )
}
