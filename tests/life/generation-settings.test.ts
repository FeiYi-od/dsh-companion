import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BROWSE_PLATFORM_KEYS,
  DEFAULT_LEISURE_WEIGHTS,
  DEFAULT_LIFE_SCHEDULE_SETTINGS,
  EXTENDED_LEISURE_DEFAULTS,
  parseLifeScheduleSettings,
  resolveLeisureWeights,
} from '../../src/core/life/generation-settings.ts'

/** 一份合法的全开设置。 */
function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rhythm: 'balanced',
    sensoryDetails: true,
    enableStudy: true,
    enableWorldEvents: true,
    ...overrides,
  }
}

/* ── 默认值 ─────────────────────────────────────────────────────────────── */

test('默认设置：balanced，三个 true', () => {
  assert.deepEqual(DEFAULT_LIFE_SCHEDULE_SETTINGS, {
    rhythm: 'balanced',
    sensoryDetails: true,
    enableStudy: true,
    enableWorldEvents: true,
  })
})

test('默认设置能被解析器原样接受（可持久化往返）', () => {
  assert.deepEqual(
    parseLifeScheduleSettings(DEFAULT_LIFE_SCHEDULE_SETTINGS),
    DEFAULT_LIFE_SCHEDULE_SETTINGS,
  )
  assert.deepEqual(
    parseLifeScheduleSettings(JSON.parse(JSON.stringify(DEFAULT_LIFE_SCHEDULE_SETTINGS)) as unknown),
    DEFAULT_LIFE_SCHEDULE_SETTINGS,
  )
})

test('返回值是新的普通对象，不是默认常量本身', () => {
  const parsed = parseLifeScheduleSettings(DEFAULT_LIFE_SCHEDULE_SETTINGS)
  assert.ok(parsed)
  assert.notEqual(parsed, DEFAULT_LIFE_SCHEDULE_SETTINGS)
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype)
})

/* ── 合法输入 ───────────────────────────────────────────────────────────── */

test('三种节奏都接受', () => {
  for (const rhythm of ['relaxed', 'balanced', 'rich']) {
    assert.deepEqual(parseLifeScheduleSettings(valid({ rhythm })), {
      rhythm,
      sensoryDetails: true,
      enableStudy: true,
      enableWorldEvents: true,
    })
  }
})

test('三个开关全关也接受', () => {
  assert.deepEqual(
    parseLifeScheduleSettings({
      rhythm: 'relaxed',
      sensoryDetails: false,
      enableStudy: false,
      enableWorldEvents: false,
    }),
    { rhythm: 'relaxed', sensoryDetails: false, enableStudy: false, enableWorldEvents: false },
  )
})

test('三个开关各自单独为 false 都接受', () => {
  assert.equal(parseLifeScheduleSettings(valid({ sensoryDetails: false }))?.sensoryDetails, false)
  assert.equal(parseLifeScheduleSettings(valid({ enableStudy: false }))?.enableStudy, false)
  assert.equal(parseLifeScheduleSettings(valid({ enableWorldEvents: false }))?.enableWorldEvents, false)
  assert.equal(parseLifeScheduleSettings(valid({ rhythm: 'rich' }))?.rhythm, 'rich')
})

test('B 站浏览默认关闭，接受新旧设置并拒绝错型和继承的开关', () => {
  assert.notEqual(DEFAULT_LIFE_SCHEDULE_SETTINGS.enableBilibiliBrowsing, true)
  assert.deepEqual(parseLifeScheduleSettings(valid()), DEFAULT_LIFE_SCHEDULE_SETTINGS)
  for (const enabled of [false, true]) {
    const selection = valid({ enableBilibiliBrowsing: enabled })
    assert.deepEqual(parseLifeScheduleSettings(selection), selection)
  }
  assert.equal(parseLifeScheduleSettings(valid({ enableBilibiliBrowsing: 'true' })), undefined)
  assert.equal(parseLifeScheduleSettings(valid({ enableBilibiliBrowsing: undefined })), undefined)
  const inherited = Object.assign(Object.create({ enableBilibiliBrowsing: true }), valid())
  assert.deepEqual(parseLifeScheduleSettings(inherited), DEFAULT_LIFE_SCHEDULE_SETTINGS)
})

test('旧设置继续往返，未配置休息活动时使用偏向 B 站和新闻的默认权重', () => {
  const old = valid({ rhythm: 'relaxed', enableBilibiliBrowsing: false })
  const parsed = parseLifeScheduleSettings(old)
  assert.deepEqual(parsed, old)
  assert.deepEqual(parsed?.leisureWeights ?? DEFAULT_LEISURE_WEIGHTS, {
    bilibili: 7, news: 6, offline: 3,
  })
})

test('休息活动权重保留 0 到 10 的整数，允许全部关闭', () => {
  for (const leisureWeights of [{ bilibili: 10, news: 0, offline: 4 }, { bilibili: 0, news: 0, offline: 0 }]) {
    const settings = valid({ leisureWeights, enableBilibiliBrowsing: true })
    const parsed = parseLifeScheduleSettings(JSON.parse(JSON.stringify(settings)))
    assert.deepEqual(parsed, settings)
    assert.notEqual(parseLifeScheduleSettings(settings)?.leisureWeights, leisureWeights)
  }
})

test('拒绝不完整、有额外字段和错型的休息活动权重', () => {
  const inherited = Object.assign(Object.create({ offline: 3 }), { bilibili: 7, news: 6 })
  for (const leisureWeights of [
    null, undefined, [7, 6, 3], {}, inherited,
    { bilibili: 7, news: 6 },
    { ...DEFAULT_LEISURE_WEIGHTS, other: 3 },
    { ...DEFAULT_LEISURE_WEIGHTS, news: '6' },
    { ...DEFAULT_LEISURE_WEIGHTS, news: Number.NaN },
    { ...DEFAULT_LEISURE_WEIGHTS, news: -1 },
    { ...DEFAULT_LEISURE_WEIGHTS, news: 11 },
    { ...DEFAULT_LEISURE_WEIGHTS, news: 1.5 },
  ]) {
    assert.equal(parseLifeScheduleSettings(valid({ leisureWeights })), undefined)
  }
})

test('字段顺序不影响结果', () => {
  const parsed = parseLifeScheduleSettings({
    enableWorldEvents: false,
    rhythm: 'rich',
    enableStudy: true,
    sensoryDetails: false,
  })
  assert.deepEqual(parsed, {
    rhythm: 'rich',
    sensoryDetails: false,
    enableStudy: true,
    enableWorldEvents: false,
  })
})

test('返回对象不含额外属性、可 JSON 往返', () => {
  const parsed = parseLifeScheduleSettings(valid({ rhythm: 'rich' }))
  assert.ok(parsed)
  assert.deepEqual(Object.keys(parsed).sort(), [
    'enableStudy',
    'enableWorldEvents',
    'rhythm',
    'sensoryDetails',
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)) as unknown, parsed)
})

/* ── null / 数组 / 非对象 ───────────────────────────────────────────────── */

test('拒绝 null 与 undefined', () => {
  assert.equal(parseLifeScheduleSettings(null), undefined)
  assert.equal(parseLifeScheduleSettings(undefined), undefined)
})

test('拒绝数组（即使是"看起来像"设置的数组）', () => {
  assert.equal(parseLifeScheduleSettings([]), undefined)
  assert.equal(parseLifeScheduleSettings(['balanced', true, true, true]), undefined)
  assert.equal(parseLifeScheduleSettings(Object.assign([], valid())), undefined)
})

test('拒绝原始值', () => {
  for (const value of ['balanced', '', 0, 1, true, false, Symbol('x')]) {
    assert.equal(parseLifeScheduleSettings(value), undefined, String(value))
  }
})

test('拒绝 Date / Map / Set', () => {
  assert.equal(parseLifeScheduleSettings(new Date()), undefined)
  assert.equal(parseLifeScheduleSettings(new Map(Object.entries(valid()))), undefined)
  assert.equal(parseLifeScheduleSettings(new Set(['balanced'])), undefined)
})

/* ── 非法 rhythm ────────────────────────────────────────────────────────── */

test('拒绝非法 rhythm', () => {
  for (const rhythm of ['', 'Balanced', 'BALANCED', 'slow', 'busy', ' relaxed', 'balanced ']) {
    assert.equal(parseLifeScheduleSettings(valid({ rhythm })), undefined, rhythm)
  }
})

test('拒绝错型的 rhythm', () => {
  for (const rhythm of [null, undefined, 0, 1, true, ['balanced'], { value: 'balanced' }]) {
    assert.equal(parseLifeScheduleSettings(valid({ rhythm })), undefined, String(rhythm))
  }
})

/* ── 错型开关 ───────────────────────────────────────────────────────────── */

test('拒绝错型的布尔开关', () => {
  for (const key of ['sensoryDetails', 'enableStudy', 'enableWorldEvents']) {
    for (const bad of ['true', 'false', 0, 1, null, undefined, {}, [], Number.NaN]) {
      assert.equal(parseLifeScheduleSettings(valid({ [key]: bad })), undefined, `${key}=${String(bad)}`)
    }
  }
})

/* ── 不完全输入 ─────────────────────────────────────────────────────────── */

test('拒绝缺字段：每个字段单独缺失', () => {
  for (const key of ['rhythm', 'sensoryDetails', 'enableStudy', 'enableWorldEvents']) {
    const input = valid()
    delete input[key]
    assert.equal(parseLifeScheduleSettings(input), undefined, `缺 ${key}`)
  }
})

test('拒绝空对象', () => {
  assert.equal(parseLifeScheduleSettings({}), undefined)
})

test('拒绝部分字段', () => {
  assert.equal(parseLifeScheduleSettings({ rhythm: 'balanced' }), undefined)
  assert.equal(parseLifeScheduleSettings({ rhythm: 'balanced', sensoryDetails: true }), undefined)
  assert.equal(
    parseLifeScheduleSettings({ rhythm: 'balanced', sensoryDetails: true, enableStudy: true }),
    undefined,
  )
})

/* ── 额外字段 ───────────────────────────────────────────────────────────── */

test('拒绝额外字段（再多一个布尔都不行）', () => {
  assert.equal(parseLifeScheduleSettings(valid({ extra: true })), undefined)
  assert.equal(parseLifeScheduleSettings(valid({ __proto__x: 1 })), undefined)
})

test('拒绝 JSON 里显式的 __proto__ 键（不会被忽略）', () => {
  const input = JSON.parse(
    '{"rhythm":"balanced","sensoryDetails":true,"enableStudy":true,"enableWorldEvents":true,"__proto__":{"polluted":true}}',
  ) as unknown
  assert.equal(parseLifeScheduleSettings(input), undefined)
})

test('不可枚举的额外字段不参与判定，仍按合法处理', () => {
  const input = valid()
  Object.defineProperty(input, 'hidden', { value: 1, enumerable: false })
  assert.deepEqual(parseLifeScheduleSettings(input), DEFAULT_LIFE_SCHEDULE_SETTINGS)
  assert.equal(Object.hasOwn(parseLifeScheduleSettings(input) ?? {}, 'hidden'), false)
})

/* ── 原型链 ─────────────────────────────────────────────────────────────── */

test('拒绝从原型继承全部字段的对象', () => {
  const input: Record<string, unknown> = {}
  Object.setPrototypeOf(input, valid())
  assert.equal(Object.keys(input).length, 0)
  assert.equal(parseLifeScheduleSettings(input), undefined)
})

test('拒绝缺自有字段但原型上有该字段的对象', () => {
  const input = valid()
  delete input.enableStudy
  const proto = { enableStudy: true }
  Object.setPrototypeOf(input, proto)
  assert.equal(parseLifeScheduleSettings(input), undefined)
})

test('不污染默认常量：改返回值不影响常量', () => {
  const parsed = parseLifeScheduleSettings(valid({ rhythm: 'rich', enableStudy: false }))
  assert.ok(parsed)
  assert.notEqual(parsed, DEFAULT_LIFE_SCHEDULE_SETTINGS)
  assert.equal(DEFAULT_LIFE_SCHEDULE_SETTINGS.rhythm, 'balanced')
  assert.equal(DEFAULT_LIFE_SCHEDULE_SETTINGS.enableStudy, true)
})

test('BROWSE_PLATFORM_KEYS 与 douyin/tieba 可选权重及开关校验并保留旧 3 键往返', () => {
  assert.deepEqual(BROWSE_PLATFORM_KEYS, ['bilibili', 'zhihu', 'douyin', 'xiaoheihe', 'tieba'])
  assert.deepEqual(DEFAULT_LEISURE_WEIGHTS, { bilibili: 7, news: 6, offline: 3 })
  assert.deepEqual(EXTENDED_LEISURE_DEFAULTS, {
    bilibili: 7,
    news: 5,
    offline: 3,
    zhihu: 4,
    douyin: 5,
    xiaoheihe: 3,
    tieba: 3,
    novel: 6,
  })
  assert.deepEqual(resolveLeisureWeights({ bilibili: 7, news: 6, offline: 3 }), {
    bilibili: 7,
    news: 6,
    offline: 3,
    zhihu: 4,
    douyin: 5,
    xiaoheihe: 3,
    tieba: 3,
    novel: 6,
  })

  // Legacy 3-key JSON round-trips identically without adding new keys
  const legacyJson = JSON.parse(JSON.stringify(valid({ leisureWeights: { bilibili: 7, news: 6, offline: 3 } }))) as unknown
  const parsedLegacy = parseLifeScheduleSettings(legacyJson)
  assert.deepEqual(Object.keys(parsedLegacy?.leisureWeights ?? {}), ['bilibili', 'news', 'offline'])

  // Valid douyin & tieba toggles and weights round-trip
  const extended = valid({
    enableDouyinBrowsing: true,
    enableTiebaBrowsing: false,
    leisureWeights: { bilibili: 7, news: 5, offline: 3, douyin: 8, tieba: 4 },
  })
  assert.deepEqual(parseLifeScheduleSettings(JSON.parse(JSON.stringify(extended)) as unknown), extended)

  // Reject invalid douyin/tieba toggles and out-of-range weights
  assert.equal(parseLifeScheduleSettings(valid({ enableDouyinBrowsing: 'yes' })), undefined)
  assert.equal(parseLifeScheduleSettings(valid({ enableTiebaBrowsing: 1 })), undefined)
  assert.equal(parseLifeScheduleSettings(valid({ leisureWeights: { ...DEFAULT_LEISURE_WEIGHTS, douyin: -1 } })), undefined)
  assert.equal(parseLifeScheduleSettings(valid({ leisureWeights: { ...DEFAULT_LEISURE_WEIGHTS, tieba: 11 } })), undefined)
  assert.equal(parseLifeScheduleSettings(valid({ leisureWeights: { ...DEFAULT_LEISURE_WEIGHTS, douyin: 2.5 } })), undefined)
  assert.equal(parseLifeScheduleSettings(valid({ leisureWeights: { ...DEFAULT_LEISURE_WEIGHTS, tieba: '3' } })), undefined)
})
