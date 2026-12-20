import assert from 'node:assert/strict'
import test from 'node:test'
import { TELL_RULES, countDecorativeEmoji, detectTells } from '../../src/core/expression/anti-tell.ts'
import {
  EXPRESSION_GUIDE_MAX_CHARS,
  compileExpressionGuide,
  compileExpressionGuideChecked,
} from '../../src/core/expression/prompt.ts'
import { DEFAULT_EMOJI_POLICY, emojiPolicyHint } from '../../src/core/expression/style-profile.ts'
import { normalizeSocialReply } from '../../src/core/turn/social-reply.ts'

test('countDecorativeEmoji 正确统计普通与复合 Emoji', () => {
  assert.equal(countDecorativeEmoji('今天天气不错，出门走走'), 0)
  assert.equal(countDecorativeEmoji('版本 1.2.3 #42 *重要*'), 0)
  assert.equal(countDecorativeEmoji('收到 👍'), 1)
  assert.equal(countDecorativeEmoji('早安 😊 祝顺利 ✨🎉'), 3)
  assert.equal(countDecorativeEmoji('一家人 👨‍👩‍👧 出门了'), 1)
  assert.equal(countDecorativeEmoji('挥手 👋🏻 再见'), 1)
  assert.equal(countDecorativeEmoji('红心 ❤️ 闪烁 ✨'), 2)
})

test('TELL_RULES 保留既有 11 条规则顺序并追加 emoji-overuse 与 3 条 DeepSeek 语癖及 2 条捧读/数值规则', () => {
  assert.equal(TELL_RULES.length, 17)
  assert.equal(TELL_RULES[0]?.id, 'summary-opener')
  assert.equal(TELL_RULES[10]?.id, 'too-long')
  const rule = TELL_RULES[11]
  assert.equal(rule?.id, 'emoji-overuse')
  assert.equal(rule?.kind, 'phrase')

  // 0.1.0-m111 & 0.1.0-m154：新规则只追加在末尾，旧规则 id 与顺序不变
  assert.deepEqual(
    TELL_RULES.slice(12).map((entry) => entry.id),
    ['deepseek-dialectic', 'stage-direction', 'forced-metaphor', 'echo-parrot', 'status-narration'],
  )
  assert.equal(TELL_RULES[12]?.kind, 'phrase')
  assert.equal(TELL_RULES[13]?.kind, 'structure')
  assert.equal(TELL_RULES[14]?.kind, 'phrase')
  assert.equal(TELL_RULES[15]?.kind, 'phrase')
  assert.equal(TELL_RULES[16]?.kind, 'phrase')

  // 文本中出现 ≥2 个 emoji（连续或分散）应命中 emoji-overuse
  const consecutive = detectTells('今天超级开心 😊✨')
  assert.ok(consecutive.hits.some((h) => h.id === 'emoji-overuse'))

  const scattered = detectTells('早上好 😊，中午记得吃饭 🎉')
  assert.ok(scattered.hits.some((h) => h.id === 'emoji-overuse'))

  // 单个 emoji 与纯符号短复读不误报
  assert.equal(detectTells('收到 👍').hits.some((h) => h.id === 'emoji-overuse'), false)
  assert.equal(detectTells('刚到家 😊').hits.some((h) => h.id === 'emoji-overuse'), false)
  assert.equal(detectTells('😊😊').hits.some((h) => h.id === 'emoji-overuse'), false)
  assert.equal(detectTells('👍👍').hits.some((h) => h.id === 'emoji-overuse'), false)
  assert.equal(detectTells('👨‍👩‍👧 回家了').hits.some((h) => h.id === 'emoji-overuse'), false)
})

test('emojiPolicyHint 与 prompt 编译在 400 字预算内包含去 emoji 指引', () => {
  assert.equal(DEFAULT_EMOJI_POLICY, 'restrained')
  assert.match(emojiPolicyHint('strict', true), /原生表情包/)
  assert.equal(emojiPolicyHint('strict', false).includes('原生表情包'), false)
  assert.match(emojiPolicyHint('restrained', true), /少用emoji/)
  assert.match(emojiPolicyHint('natural', true), /偶用即可/)

  const defaultCompiled = compileExpressionGuideChecked()
  assert.equal(defaultCompiled.withinBudget, true)
  assert.ok(defaultCompiled.chars <= EXPRESSION_GUIDE_MAX_CHARS)
  assert.ok(defaultCompiled.text.includes(emojiPolicyHint('restrained', true)))

  for (const policy of ['strict', 'restrained', 'natural'] as const) {
    for (const supportsNativeStickers of [true, false]) {
      const checked = compileExpressionGuideChecked({ emojiPolicy: policy, supportsNativeStickers })
      assert.equal(checked.withinBudget, true)
      assert.ok(checked.chars <= EXPRESSION_GUIDE_MAX_CHARS)
      assert.ok(checked.text.includes(emojiPolicyHint(policy, supportsNativeStickers)))
    }
  }

  const strictNoSticker = compileExpressionGuide({ scene: 'private', emojiPolicy: 'strict', supportsNativeStickers: false })
  assert.ok(strictNoSticker.includes('聊天不用emoji'))
  assert.equal(strictNoSticker.includes('原生表情包'), false)
})

test('normalizeSocialReply 三档策略（strict / restrained / natural）', () => {
  // restrained（含缺省）：剥离高频句尾 AI 味装饰 emoji，保留功能性手势 👍/👌/🙏 与纯符号行
  const restrainedCases: Array<[string, string]> = [
    ['刚到家。 😊', '刚到家'],
    ['太棒了吧！🎉🎊', '太棒了吧！'],
    ['记得早点休息 ❤️✨', '记得早点休息'],
    ['回见啦 👋🏻', '回见啦'],
    ['抱抱你 🤗', '抱抱你'],
    ['有点不好意思 😳', '有点不好意思'],
    ['悄悄告诉你 😉', '悄悄告诉你'],
    ['收到 👍', '收到 👍'],
    ['没问题 👌', '没问题 👌'],
    ['拜托了 🙏', '拜托了 🙏'],
    ['😊😊', '😊😊'],
  ]
  for (const [input, expected] of restrainedCases) {
    assert.equal(normalizeSocialReply(input, 'qq'), expected)
    assert.equal(normalizeSocialReply(input, 'qq', { emojiPolicy: 'restrained' }), expected)
  }

  // strict：剥离散文行内所有装饰性 emoji 并收尾空格，但保留代码块/引用/路径/纯符号行
  assert.equal(normalizeSocialReply('今天 😊 很开心 ✨', 'qq', { emojiPolicy: 'strict' }), '今天 很开心')
  assert.equal(normalizeSocialReply('收到 👍', 'qq', { emojiPolicy: 'strict' }), '收到')
  assert.equal(normalizeSocialReply('刚到家。 😊', 'wechat', { emojiPolicy: 'strict' }), '刚到家')
  assert.equal(normalizeSocialReply('😊😊\n👍', 'qq', { emojiPolicy: 'strict' }), '😊😊\n👍')

  const protectedInput = [
    '> 引用里的表情 😊',
    '```txt',
    'code block 😊',
    '```',
    '查看 https://example.test/a 😊',
    '目录 C:\\test\\app 😊',
    '普通文本行 😊',
  ].join('\n')
  assert.equal(
    normalizeSocialReply(protectedInput, 'qq', { emojiPolicy: 'strict' }),
    [
      '> 引用里的表情 😊',
      '```txt',
      'code block 😊',
      '```',
      '查看 https://example.test/a 😊',
      '目录 C:\\test\\app 😊',
      '普通文本行',
    ].join('\n')
  )

  // natural：保留 emoji
  assert.equal(normalizeSocialReply('刚到家。 😊', 'qq', { emojiPolicy: 'natural' }), '刚到家。 😊')
  assert.equal(normalizeSocialReply('今天 😊 很开心 ✨', 'wechat', { emojiPolicy: 'natural' }), '今天 😊 很开心 ✨')
  assert.equal(normalizeSocialReply('收到 👍', 'qq', { emojiPolicy: 'natural' }), '收到 👍')
})
