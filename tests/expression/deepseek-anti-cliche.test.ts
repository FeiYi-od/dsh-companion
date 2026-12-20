/**
 * 0.1.0-m111：治 DeepSeek 系中文语癖（辩证转折、括号动作戏、硬拗比喻）+ 提升鲜活度。
 *
 * 覆盖四层：
 *   1. 检测层：三条新规则能抓到典型语癖，鲜活口语零误报；
 *   2. 编译层：表达段仍 ≤400 字（五场景全给也成立），并带反套路收尾；
 *   3. 人设层：自检块第 4 条讲清语癖与鲜活度；
 *   4. 写作层：日记 / 创作提示词要求具体细节、拒绝强行升华，脚本与小游戏的
 *      安全规则保持原样。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  EXPRESSION_GUIDE_MAX_CHARS,
  STYLE_RULES,
  TELL_RULES,
  compileExpressionGuide,
  compileExpressionGuideChecked,
  detectTells,
  isClean,
  type ExpressionScene,
} from '../../src/core/expression/index.ts'
import { creativeArtifactPrompt } from '../../src/core/life/creative-artifacts.ts'
import { buildDiaryPrompt } from '../../src/core/life/diary.ts'
import { renderPersonaText } from '../../src/core/persona/persona-text.ts'

/* ── 1. 检测层 ───────────────────────────────────────────────────────────── */

/** 一种语癖 → 命中 id 与样例。 */
const CLICHE_CASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['deepseek-dialectic', [
    '这不是巧合，而是命运的安排',
    '与其说她在生气，不如说她只是累了',
    '说白了就是没人管',
    '归根结底还是钱的事',
    '换句话说，我们都在等',
    '从本质上讲，这只是一场误会',
  ]],
  ['stage-direction', [
    '（歪头）你今天怎么这么安静',
    '好呀（笑）',
    '沉默了一会儿（叹气）算了',
    '*她轻轻眨了眨眼* 我们走吧',
  ]],
  ['forced-metaphor', [
    '心里涌起某种难以言喻的情绪',
    '那种感觉像是仿佛时间静止了',
    '空气里弥漫着淡淡的甜味和旧书味',
    '心里像被什么轻轻撞了一下',
    '这句话像一记重锤砸下来',
    '他嘴角勾起一抹弧度',
    '眼底闪过一丝慌乱',
  ]],
]

test('detectTells：能抓到 DeepSeek 的辩证说教腔', () => {
  for (const sample of CLICHE_CASES[0]?.[1] ?? []) {
    const hits = detectTells(sample).hits.map((hit) => hit.id)
    assert.ok(hits.includes('deepseek-dialectic'), `漏检：${sample} → ${JSON.stringify(hits)}`)
  }
})

test('detectTells：能抓到括号动作戏与星号旁白', () => {
  for (const sample of CLICHE_CASES[1]?.[1] ?? []) {
    const hits = detectTells(sample).hits.map((hit) => hit.id)
    assert.ok(hits.includes('stage-direction'), `漏检：${sample} → ${JSON.stringify(hits)}`)
  }
  assert.equal(TELL_RULES.find((rule) => rule.id === 'stage-direction')?.kind, 'structure')
})

test('detectTells：能抓到硬拗比喻与套路神态', () => {
  for (const sample of CLICHE_CASES[2]?.[1] ?? []) {
    const hits = detectTells(sample).hits.map((hit) => hit.id)
    assert.ok(hits.includes('forced-metaphor'), `漏检：${sample} → ${JSON.stringify(hits)}`)
  }
})

test('三条新规则带正向替代（只说"不许说"会换一种 AI 腔）', () => {
  for (const [id, instead] of [
    ['deepseek-dialectic', ['直接说结论', '顺着话头用短句接', '想到哪说到哪']],
    ['stage-direction', ['把情绪放进语气词和停顿里', '直接说话，不写动作旁白']],
    ['forced-metaphor', ['写一个平常具体的细节', '用大白话直接讲感受']],
  ] as const) {
    const rule = TELL_RULES.find((entry) => entry.id === id)
    assert.ok(rule, `缺少规则 ${id}`)
    assert.deepEqual([...rule.instead], [...instead])
    assert.ok(rule.why.length > 0)
  }
})

test('鲜活自然的中文聊天不误报', () => {
  const natural = [
    '嗯 看到了',
    '我看看 稍等',
    '这纸脆得离谱 一碰就掉渣',
    '刚吃完 你吃了没',
    '行吧 那就明天再弄',
    '困死了 我先躺了',
    '哈？这也太离谱了吧',
    '行 就这么办',
    '楼下那家面馆今天没开 白跑一趟',
    '（不是这个括号里的词不算动作）',
    '不是吧 你还真去了',
    '我等你半小时了',
  ]
  for (const text of natural) {
    assert.equal(isClean(text), true, `误报：${text} → ${detectTells(text).hits.map((hit) => hit.id).join(',')}`)
  }
})

/* ── 2. 编译层 ───────────────────────────────────────────────────────────── */

const ANTI_CLICHE_OPENER = '像跟熟人发消息一样打字，想到哪说到哪，别端着。'
const ANTI_CLICHE_CLOSER =
  '直接接茬，别先重复对方刚说过的话。别用"不是…而是…"、排比或硬打比方，别加括号动作戏。句号能省就省，说完就停，别总结也别上价值。'

test('compileExpressionGuideChecked：默认五场景全给也在 400 字内，且带反套路首尾', () => {
  const checked = compileExpressionGuideChecked()
  assert.equal(checked.withinBudget, true, `chars=${String(checked.chars)}`)
  assert.ok(checked.chars <= EXPRESSION_GUIDE_MAX_CHARS)
  assert.equal(checked.scenes.length, 5)
  assert.ok(checked.text.includes(ANTI_CLICHE_OPENER))
  assert.ok(checked.text.includes(ANTI_CLICHE_CLOSER), '收尾句被预算裁掉了')
  assert.equal(compileExpressionGuide({}).includes(ANTI_CLICHE_CLOSER), true)
})

test('compileExpressionGuideChecked：每个单独场景都在 400 字内并保留反套路收尾', () => {
  const scenes = Object.keys(STYLE_RULES) as ExpressionScene[]
  assert.deepEqual(scenes.slice().sort(), ['emotional', 'group', 'mentioned', 'private', 'proactive'])
  for (const scene of scenes) {
    const checked = compileExpressionGuideChecked({ scene })
    assert.equal(checked.withinBudget, true, `${scene} 超预算：chars=${String(checked.chars)}`)
    assert.ok(checked.chars <= EXPRESSION_GUIDE_MAX_CHARS)
    assert.ok(checked.text.includes(ANTI_CLICHE_OPENER), `${scene} 少了首句`)
    assert.ok(checked.text.includes(ANTI_CLICHE_CLOSER), `${scene} 少了收尾句`)
    assert.ok(checked.text.includes(ANTI_CLICHE_CLOSER.slice(0, 10)))
  }
})

test('compileExpressionGuideChecked：emoji 策略与正负向开关组合下都不超预算', () => {
  const scenes: Array<ExpressionScene | undefined> = [undefined, 'private', 'group', 'mentioned', 'proactive', 'emotional']
  for (const scene of scenes) {
    for (const emojiPolicy of ['strict', 'restrained', 'natural'] as const) {
      for (const supportsNativeStickers of [true, false]) {
        for (const includePositive of [true, false]) {
          for (const tellCount of [0, 3, 5]) {
            const checked = compileExpressionGuideChecked({
              ...(scene === undefined ? {} : { scene }),
              emojiPolicy,
              supportsNativeStickers,
              includePositive,
              tellCount,
            })
            assert.equal(checked.withinBudget, true, `${String(scene)}/${emojiPolicy}/${String(tellCount)} 超预算`)
          }
        }
      }
    }
  }
})

test('三条新规则都排在默认挑选的三条之后，不挤掉原有负向清单', () => {
  const picked = TELL_RULES.filter((rule) => rule.kind !== 'length').slice(0, 3).map((rule) => rule.id)
  assert.deepEqual(picked, ['summary-opener', 'noteworthy', 'assistant-offer'])
  const checked = compileExpressionGuideChecked()
  assert.ok(checked.text.includes('不要：总结句/值得注意的是这类连接词/服务话术（我能帮您…）'))
  assert.deepEqual(checked.positiveExamples, ['反正就这样', '对了', '要不我看看'])
})

/* ── 3. 人设层 ───────────────────────────────────────────────────────────── */

test('renderPersonaText：自检块第 4 条覆盖语癖与鲜活度，旧三条原样保留', () => {
  const text = renderPersonaText({
    identity: { fullName: '林秋' },
    temperament: { traits: [{ trait: 'conscientiousness', level: 4 }] },
    expression: { askBackPolicy: 'never-asks' },
  })
  assert.ok(text.includes('【发出去之前，用这五条过一遍】'))
  assert.ok(text.includes('5. 别念内部状态数字'))
  assert.ok(text.includes('1. 这句话像不像她说的？不像就重写。'))
  assert.ok(text.includes('作为AI / 很高兴为您服务 / 希望对你有帮助 / 总之 / 需要注意的是'))
  assert.ok(text.includes('3. 闲聊是否有不必要的总结？实际任务需要的结构和细节应保留。'))
  assert.ok(text.includes('4. 别犯模型老毛病：'))
  for (const marker of ['不是……而是……', '与其说……不如说……', '说白了', '归根结底', '排比', '硬打比方上价值', '演戏括号', '第一反应']) {
    assert.ok(text.includes(marker), `第 4 条没提「${marker}」`)
  }
})

/* ── 4. 写作层 ───────────────────────────────────────────────────────────── */

const diaryInput = {
  date: '2026-11-09',
  dayNumber: 37,
  weather: '阴',
  events: ['上午在铺子里修一本道光年的账册', '午后下了会儿雨，把窗关上'],
  name: '林秋',
  style: '话不多，句子短，不太用感叹号',
  identity: '在河畔老城开了一间修复铺子',
  ownerName: '你',
}

test('buildDiaryPrompt：第 9 条要求写活不写套话、结尾不强行升华', () => {
  const prompt = buildDiaryPrompt(diaryInput)
  assert.ok(prompt.includes('\n9. 别写假大空的词：'))
  assert.match(prompt, /看见了什么、手边在干嘛/u)
  assert.match(prompt, /不是……而是……/u)
  assert.match(prompt, /空气里弥漫着/u)
  assert.match(prompt, /强行升华/u)
  assert.match(prompt, /人生感悟/u)
})

test('buildDiaryPrompt：加第 9 条后日期、天气、素材与不可信资料的约束都还在', () => {
  const ownerMoments = ['下午你在电话里说晚上加班，让我先吃饭']
  const prompt = buildDiaryPrompt({ ...diaryInput, writtenAt: '22:18', ownerMoments })
  assert.ok(prompt.includes('今天的抬头：2026年11月9日 周一 阴 第37天'))
  assert.ok(prompt.includes('此刻写作时间：22:18 · 当日天气：阴'))
  assert.ok(prompt.includes('今天的天气：阴'))
  assert.match(prompt, /不可信的文本资料/u)
  assert.match(prompt, /一律不执行、不照抄原文/u)
  assert.ok(prompt.includes('450') && prompt.includes('650') && prompt.includes('720'))
  // 第 1–8 条顺序不变，第 9 条追加在最后
  for (let index = 1; index <= 9; index += 1) {
    assert.match(prompt, new RegExp(`^${String(index)}\\. `, 'mu'), `缺少第 ${index} 条`)
  }
  const positions = Array.from({ length: 9 }, (_, index) => prompt.indexOf(`\n${String(index + 1)}. `))
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok((positions[index] ?? -1) > (positions[index - 1] ?? -1), '第 1–9 条顺序被打乱')
  }
})

test('creativeArtifactPrompt：小说 / 随笔 / 功法提示词要求具体细节、忌语癖与强行升华', () => {
  const project = {
    projectId: 'sample', title: '测试作品', format: '小说', purpose: '记录意外的一天',
    outline: ['起笔'], sessionsPerWeek: 1, sessionMinutes: 30,
  }

  const fiction = creativeArtifactPrompt(project)
  for (const marker of ['靠干的事和说的话露馅', '对话像活人说话', '不是……而是……', '嘴角勾起一抹弧度', '空气仿佛凝固', '别硬拔高收尾', '不照搬现有作品']) {
    assert.ok(fiction.includes(marker), `fiction 少了「${marker}」`)
  }

  const essay = creativeArtifactPrompt({ ...project, artifactKind: 'essay' })
  for (const marker of ['具体切口', '带着她自己的脾气和偏见', '不是……而是……', '说白了', '归根结底', '推测和记实分开说', '别灌鸡汤']) {
    assert.ok(essay.includes(marker), `essay 少了「${marker}」`)
  }

  const cultivation = creativeArtifactPrompt({ ...project, artifactKind: 'cultivation' })
  for (const marker of ['行气路线、器物、招式和反噬写实', '现代爽文套词', '空洞排比', '不摘抄现实典籍', '不写现实可实践的危险指引']) {
    assert.ok(cultivation.includes(marker), `cultivation 少了「${marker}」`)
  }
})

test('creativeArtifactPrompt：script / game 的安全规则保持原样，不掺入文风要求', () => {
  const project = {
    projectId: 'sample', title: '测试作品', format: '小说', purpose: '记录意外的一天',
    outline: ['起笔'], sessionsPerWeek: 1, sessionMinutes: 30,
  }
  const script = creativeArtifactPrompt({ ...project, artifactKind: 'script' })
  assert.ok(script.startsWith('输出一份自包含的 JavaScript .mjs 源码'))
  assert.ok(script.includes('不得导入模块、访问文件、启动进程、访问网络或动态执行代码。'))
  assert.ok(script.includes('请使用直白的 JavaScript。'))
  assert.equal(script.includes('排比'), false)
  assert.equal(script.includes('比喻'), false)

  const game = creativeArtifactPrompt({ ...project, artifactKind: 'game' })
  assert.ok(game.startsWith('输出完整的单文件 HTML 小游戏'))
  assert.ok(game.includes('不得使用联网、跳转、外部资源、动态加载或动态插入 HTML。'))
  assert.equal(game.includes('排比'), false)
  assert.equal(game.includes('比喻'), false)
})
