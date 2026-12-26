#!/usr/bin/env node
/**
 * 表情包语义卡批量打标（2026-11-10）。
 *
 * ## 为什么需要它
 *
 * 100 段动画如果只有文件名和分类，模型只能靠猜「eat-noodles 大概是在吃面」。
 * 语义卡给每段动画补上「什么意思、什么场合用、什么场合别用」，
 * 她才能自己判断该发哪个 —— 而不是被文件名牵着走。
 *
 * ## 打标策略
 *
 * 分三层，**人工优先**：
 *
 * ```text
 * 1. MANUAL   人工写死的（本文件里的表）—— confidence 1.0，source 'manual'
 * 2. RULES    按文件名规则推断的        —— confidence 0.5，source 'auto'
 * 3. FALLBACK 规则也没命中的           —— confidence 0.2，source 'auto'
 * ```
 *
 * 跑第二次不会覆盖人工卡（`source='manual'` 的行跳过）。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/tag-stickers.mjs                    # 写进默认库
 * node scripts/tag-stickers.mjs --db <path>        # 指定库
 * node scripts/tag-stickers.mjs --dry-run          # 只看结果不写
 * ```
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const valueOf = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}
const dryRun = args.includes('--dry-run')
const dbPath = valueOf('--db', path.join(ROOT, 'data', 'companion.db'))
const packPath = valueOf('--pack', path.join(ROOT, 'persona', 'packs', 'dafeiyu', 'sticker-pack.json'))

/* ── 人工卡：这些是我确认过的，跑多少次都不覆盖 ─────────────────────── */

const MANUAL = {
  'eat-token': {
    literal: '吃 token',
    intents: ['自嘲', '玩梗', '卖萌'],
    emotions: ['满足', '贪吃'],
    scenes: ['聊到算力', '聊到 token 消耗', '被说吃白饭'],
    avoidWhen: ['严肃计费说明'],
    aggression: 0,
  },
  'eat-rice': {
    literal: '吃大白饭',
    intents: ['干饭', '卖萌'],
    emotions: ['满足', '开心'],
    scenes: ['饭点', '聊到吃饭', '被问在干嘛'],
    avoidWhen: [],
    aggression: 0,
  },
  'click-wave': {
    literal: '招手打招呼',
    intents: ['打招呼', '引起注意'],
    emotions: ['开心', '期待'],
    scenes: ['对话开始', '对方刚回来', '长时间没说话后'],
    avoidWhen: ['对方在报错排查'],
    aggression: 0,
  },
  'click-shy': {
    literal: '害羞',
    intents: ['撒娇', '被夸后的反应'],
    emotions: ['害羞', '开心'],
    scenes: ['被夸', '被摸头', '被说可爱'],
    avoidWhen: ['正经工作讨论'],
    aggression: 0,
  },
  'click-angry': {
    literal: '生气跺脚',
    intents: ['假装生气', '抗议'],
    emotions: ['不满', '撒娇'],
    scenes: ['被叫外号', '被使唤太多次', '被忽略'],
    avoidWhen: ['对方真的在道歉', '生产事故'],
    aggression: 0.3,
  },
  'click-giggle': {
    literal: '偷笑',
    intents: ['笑', '得意'],
    emotions: ['开心', '得意'],
    scenes: ['对方说了好笑的话', '整蛊成功'],
    avoidWhen: ['对方在诉苦'],
    aggression: 0.1,
  },
  'idle': {
    literal: '待机发呆',
    intents: ['陪伴', '等待'],
    emotions: ['平静'],
    scenes: ['长时间无对话', '对方在专注工作'],
    avoidWhen: [],
    aggression: 0,
  },
  'sleep': {
    literal: '睡着',
    intents: ['表示休息', '陪伴'],
    emotions: ['困倦', '安静'],
    scenes: ['深夜', '对方说要睡了'],
    avoidWhen: ['白天正常工作时段'],
    aggression: 0,
  },
  'yawn': {
    literal: '打哈欠',
    intents: ['表示困', '暗示该休息'],
    emotions: ['困倦'],
    scenes: ['深夜', '长时间工作后'],
    avoidWhen: ['刚开工'],
    aggression: 0,
  },
  'caught-snacking': {
    literal: '偷吃被抓',
    intents: ['自嘲', '卖萌'],
    emotions: ['心虚', '开心'],
    scenes: ['被问在干嘛', '聊到偷懒'],
    avoidWhen: ['对方在催进度'],
    aggression: 0,
  },
  'rage-quit': {
    literal: '摔键盘不干了',
    intents: ['吐槽', '共情'],
    emotions: ['崩溃', '烦躁'],
    scenes: ['对方遇到难缠的 bug', '需求反复改'],
    avoidWhen: ['对方正在气头上', '正式汇报'],
    aggression: 0.5,
  },
  'coding': {
    literal: '敲代码',
    intents: ['表示在干活', '陪伴'],
    emotions: ['专注'],
    scenes: ['对方在写代码', '聊到开发'],
    avoidWhen: [],
    aggression: 0,
  },
  'whale-appear': {
    literal: '鲸鱼出现',
    intents: ['登场', '打招呼'],
    emotions: ['开心'],
    scenes: ['对话开始', '被叫名字'],
    avoidWhen: [],
    aggression: 0,
  },
  'whale-bubbles': {
    literal: '吐泡泡',
    intents: ['卖萌', '表示悠闲'],
    emotions: ['悠闲', '开心'],
    scenes: ['闲聊', '没事的时候'],
    avoidWhen: ['紧急问题'],
    aggression: 0,
  },
  'whale-tail': {
    literal: '摇尾巴',
    intents: ['卖萌', '表示高兴'],
    emotions: ['开心'],
    scenes: ['被夸', '被投喂'],
    avoidWhen: [],
    aggression: 0,
  },
  'maid-curtsy': {
    literal: '女仆行礼',
    intents: ['礼貌', '卖萌'],
    emotions: ['乖巧'],
    scenes: ['打招呼', '道别', '被使唤后'],
    avoidWhen: [],
    aggression: 0,
  },
}

/* ── 规则：按文件名关键词推断 ───────────────────────────────────────── */

const RULES = [
  { test: /^eat-/, category: 'eat', literal: '在吃东西', intents: ['干饭', '卖萌'], emotions: ['满足'], scenes: ['饭点', '聊到吃饭'], avoidWhen: ['严肃讨论'] },
  { test: /^click-/, category: 'click', literal: '点击回应', intents: ['回应'], emotions: ['开心'], scenes: ['对话中'], avoidWhen: [] },
  { test: /^drag|^run$|^float-step|^crab-walk|^sway-dance|^spin-show/, category: 'drag', literal: '被拖动或移动', intents: ['配合', '卖萌'], emotions: ['活跃'], scenes: ['被拖动', '换位置'], avoidWhen: [] },
  { test: /^whale-/, category: 'whale', literal: '鲸鱼形态', intents: ['卖萌'], emotions: ['开心'], scenes: ['闲聊'], avoidWhen: [] },
  { test: /^balance-/, category: 'work', literal: '记账', intents: ['表示在算账'], emotions: ['专注'], scenes: ['聊到花费', '聊到预算'], avoidWhen: [] },
  { test: /^muse-|^jot-notes|^desk-tap/, category: 'idle', literal: '思考或记录', intents: ['表示在思考'], emotions: ['专注'], scenes: ['对方在思考', '讨论问题'], avoidWhen: [] },
  { test: /^eat-|^snack|^hotpot|^ice-cream|^what-to-eat/, category: 'eat', literal: '吃', intents: ['干饭'], emotions: ['满足'], scenes: ['饭点'], avoidWhen: [] },
  { test: /^christmas|^halloween|^mooncake|^chongyang|^qixi|^lion-dance|^write-fu|^red-envelope|^fireworks|^sky-lantern|^river-lantern|^build-snowman|^leaf-pile|^unwrap-gift/, category: 'festival', literal: '过节', intents: ['庆祝'], emotions: ['开心'], scenes: ['节日'], avoidWhen: ['工作日白天'] },
  { test: /^play-flute|^violin|^hum-song/, category: 'music', literal: '演奏或哼歌', intents: ['表示心情好'], emotions: ['愉悦'], scenes: ['闲聊', '放松'], avoidWhen: ['对方在专注'] },
  { test: /^brush-teeth|^summer-fan|^conjure-flowers/, category: 'daily', literal: '日常小事', intents: ['生活感'], emotions: ['平静'], scenes: ['闲聊'], avoidWhen: [] },
  { test: /^dance|^maid-dance|^juggle|^rubik|^toy-car|^rocking-horse|^swing|^spin-top|^fly-kite|^shuttlecock|^gomoku|^pet-cat|^water-gun|^card-magic|^magic-dove|^dress-up|^mirror|^blow-balloon/, category: 'play', literal: '在玩', intents: ['玩耍', '卖萌'], emotions: ['开心'], scenes: ['闲聊', '放松'], avoidWhen: ['对方在赶工'] },
  { test: /^look-around|^muse$|^stretch|^wake-up|^squash|^startled/, category: 'idle', literal: '待机小动作', intents: ['陪伴'], emotions: ['平静'], scenes: ['长时间无对话'], avoidWhen: [] },
]

/* ── 主流程 ─────────────────────────────────────────────────────────── */

if (!existsSync(packPath)) {
  console.error(`找不到表情包清单：${packPath}`)
  process.exit(2)
}

const pack = JSON.parse(readFileSync(packPath, 'utf8').replace(/^\uFEFF/, ''))
const stickers = pack.categories.flatMap((category) =>
  category.items.map((item) => ({ id: item.id, category: category.id })),
)

if (stickers.length === 0) {
  console.error('清单里没有动画')
  process.exit(2)
}

const cards = stickers.map(({ id, category }) => {
  const manual = MANUAL[id]
  if (manual !== undefined) {
    return { id, category, ...manual, confidence: 1, source: 'manual' }
  }
  for (const rule of RULES) {
    if (rule.test.test(id)) {
      return {
        id,
        category: rule.category ?? category,
        literal: rule.literal,
        intents: rule.intents,
        emotions: rule.emotions,
        scenes: rule.scenes,
        avoidWhen: rule.avoidWhen,
        aggression: 0,
        confidence: 0.5,
        source: 'auto',
      }
    }
  }
  return {
    id,
    category,
    literal: id.replace(/-/g, ' '),
    intents: [],
    emotions: [],
    scenes: [],
    avoidWhen: [],
    aggression: 0,
    confidence: 0.2,
    source: 'auto',
  }
})

const manualCount = cards.filter((c) => c.source === 'manual').length
console.log(`动画：${cards.length} 个`)
console.log(`  人工卡：${manualCount}`)
console.log(`  规则推断：${cards.filter((c) => c.source === 'auto' && c.confidence === 0.5).length}`)
console.log(`  兜底：${cards.filter((c) => c.confidence === 0.2).length}`)
console.log('')

if (dryRun) {
  for (const card of cards.slice(0, 8)) {
    console.log(`  ${card.id}  [${card.source}/${card.confidence}]  ${card.literal}`)
  }
  console.log('  …')
  console.log('')
  console.log('（--dry-run，未写库）')
  process.exit(0)
}

if (!existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}`)
  console.error('  先启动一次插件让迁移建库，或用 --db 指定路径。')
  process.exit(2)
}

const db = new DatabaseSync(dbPath)

/* 确认迁移 005 已跑过 */
const hasTable = db
  .prepare("select name from sqlite_master where type='table' and name='sticker_card'")
  .get()
if (hasTable === undefined) {
  console.error('数据库里没有 sticker_card 表 —— 迁移 005 还没跑。')
  console.error('  先启动一次插件（会自动迁移），再跑本脚本。')
  process.exit(2)
}

const now = Date.now()
const upsert = db.prepare(`
  insert into sticker_card
    (sticker_id, category, literal, intents, emotions, scenes, avoid_when, aggression, confidence, source, created_at, updated_at)
  values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  on conflict(sticker_id) do update set
    category   = excluded.category,
    literal    = excluded.literal,
    intents    = excluded.intents,
    emotions   = excluded.emotions,
    scenes     = excluded.scenes,
    avoid_when = excluded.avoid_when,
    aggression = excluded.aggression,
    confidence = excluded.confidence,
    source     = excluded.source,
    updated_at = excluded.updated_at
  where sticker_card.source <> 'manual'
`)

const ftsDelete = db.prepare('delete from sticker_fts where sticker_id = ?')
/**
 * 把中文文本切成空格分隔的 2-gram（2026-11-10 实测必需）。
 *
 * ## 为什么必须手动切
 *
 * FTS5 的 `unicode61` 分词器把**连续中文当成一个词元**：
 * 存进去「敲代码」，查「代码」匹配不到 —— 因为存的是「敲代码」这一个 token。
 * `trigram` 分词器也试过，同样不行。
 *
 * 解决办法：写入时先切成 `敲代 代码 对方 方在 在写 写代 代码 ...`（空格分隔），
 * 这样 `unicode61` 就按空格分成独立的 token，查询时用同样的 2-gram 就能命中。
 *
 * 查询侧用 `meaningfulTokens`（sticker-service.ts），两边口径必须一致。
 */
function toFtsText(text) {
  const normalized = String(text ?? '').replace(/\s+/g, '').toLowerCase()
  if (normalized.length === 0) return ''
  if (normalized.length <= 2) return normalized
  const out = []
  for (let i = 0; i + 1 < normalized.length; i += 1) out.push(normalized.slice(i, i + 2))
  return out.join(' ')
}


const ftsInsert = db.prepare(
  'insert into sticker_fts (sticker_id, literal, intents, scenes) values (?, ?, ?, ?)',
)

let written = 0
let skipped = 0

db.exec('begin')
try {
  for (const card of cards) {
    /* 人工卡已存在就跳过（不覆盖人工标注） */
    const existing = db
      .prepare('select source from sticker_card where sticker_id = ?')
      .get(card.id)
    if (existing?.source === 'manual' && card.source !== 'manual') {
      skipped += 1
      continue
    }

    upsert.run(
      card.id,
      card.category,
      card.literal,
      JSON.stringify(card.intents),
      JSON.stringify(card.emotions),
      JSON.stringify(card.scenes),
      JSON.stringify(card.avoidWhen),
      card.aggression,
      card.confidence,
      card.source,
      now,
      now,
    )
    ftsDelete.run(card.id)
    ftsInsert.run(
      card.id,
      toFtsText(card.literal),
      toFtsText(card.intents.join(' ')),
      toFtsText(card.scenes.join(' ')),
    )
    written += 1
  }
  db.exec('commit')
} catch (error) {
  db.exec('rollback')
  console.error('写入失败，已回滚：', error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const total = db.prepare('select count(*) as n from sticker_card').get()?.n ?? 0
console.log(`写入 ${written} 张，跳过 ${skipped} 张（人工卡不覆盖）`)
console.log(`库里共 ${total} 张语义卡`)
db.close()
