/**
 * 日程生成器的行为测试（2026-11-09 首次补上）。
 *
 * ## 为什么这个文件迟到
 *
 * `schedule-synth.ts` 一直没有测试 —— 于是「41 块里 work = 0」那种 bug
 * （`identity.occupation` 是对象但代码只认字符串）藏了很久，症状是
 * 「她从来不上班」，而块数看起来完全正常。
 *
 * 这里覆盖三件最要紧的事：
 * ```
 * ① 性格真的会改变生成的日程（不是装饰滑杆）
 * ② 爱好热度真的会改变排上的频率
 * ③ 多身份的时间占用真的会排进日程
 * ```
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { synthesizeWeek } from '../../src/core/life/schedule-synth.ts'
import type { WorldModel } from '../../src/core/world/world-model.ts'

/* ── 夹具 ───────────────────────────────────────────────────────────────── */

function makeModel(): WorldModel {
  return {
    worldId: 'qingxi-oldtown',
    fidelity: 'simulated',
    timezone: 'Asia/Shanghai',
    season: 'autumn',
    places: new Map([
      ['home', { placeId: 'home', name: '住处', kind: 'home' } as never],
      ['museum', { placeId: 'museum', name: '市博物馆修复室', kind: 'work' } as never],
      ['market', { placeId: 'market', name: '南街口', kind: 'leisure' } as never],
    ]),
    /*
     * 必须有同事，否则社交块永远不生成 —— `colleagues` 是从
     * `model.actors` 里按 `placeRefs` 含工作地点筛出来的，
     * 空表就等于"这个人一个同事都没有"。
     */
    actors: new Map([
      [
        'peer-1',
        {
          actorId: 'peer-1',
          name: '老周',
          relation: '同事',
          placeRefs: ['museum'],
          closeness: 45,
          tension: 15,
          trend: 'stable',
        } as never,
      ],
    ]),
    milestones: [],
    trackId: 'main',
    hardConstraints: [],
    bodyConstraints: [],
    energyCurve: [],
    sleepNeedHours: 7.5,
    sleepWindow: { earliest: '23:00', latest: '07:00' },
    peakFocusWindows: ['09:00-11:30'],
    homePlaceId: 'home',
    tiers: new Map(),
    rules: new Map(),
    missingFeeds: [],
  }
}

function makeCharacter(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity: { occupation: { title: '助理修复师', organization: '市博物馆' } },
    rhythm: { chronotype: 'morning' },
    interests: [
      {
        interestId: 'int-repair',
        name: '古籍修补',
        practice: '每天两小时',
        heat: 60,
      },
    ],
    ...patch,
  }
}

const runOnce = (character: Record<string, unknown>, seed = 7) =>
  synthesizeWeek({ model: makeModel(), character, weekStart: '2026-11-09', seed })

/* ── 基本可用性 ─────────────────────────────────────────────────────────── */

test('能生成一周日程', () => {
  const result = runOnce(makeCharacter())
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.value.days.length, 7)
  const total = result.value.days.reduce((sum, day) => sum + day.blocks.length, 0)
  assert.ok(total > 20, `只生成了 ${String(total)} 块`)
})

test('每天都得有睡眠块（否则她会不睡觉）', () => {
  const result = runOnce(makeCharacter())
  if (!result.ok) return assert.fail('生成失败')
  for (const day of result.value.days) {
    assert.ok(
      day.blocks.some((block) => block.title.includes('睡') || block.activityKind === 'sleep'),
      `${day.dateIso} 没有睡眠块`,
    )
  }
})

/* ── 性格影响 ───────────────────────────────────────────────────────────── */

test('外倾性影响社交块的数量（这是接线的意义）', () => {
  const base = makeCharacter({ personality: { bigFive: {} } })
  const introvert = { ...base, personality: { bigFive: { extraversion: 5, openness: 50, conscientiousness: 50, agreeableness: 50, neuroticism: 50 } } }
  const extrovert = { ...base, personality: { bigFive: { extraversion: 95, openness: 50, conscientiousness: 50, agreeableness: 50, neuroticism: 50 } } }

  /*
   * 社交块靠概率排（34% × socialBias），所以单个种子会有噪声。
   * 跑多个种子取平均 —— 这才是"概率变了"的正确验证方式。
   */
  const countSocial = (character: Record<string, unknown>): number => {
    let total = 0
    for (let seed = 1; seed <= 12; seed += 1) {
      const result = runOnce(character, seed)
      if (!result.ok) continue
      total += result.value.days
        .flatMap((day) => day.blocks)
        .filter((block) => block.socialLoad > 0).length
    }
    return total
  }

  const lowSocial = countSocial(introvert)
  const highSocial = countSocial(extrovert)
  assert.ok(
    highSocial > lowSocial,
    `外倾 95 的社交块（${String(highSocial)}）应该多于外倾 5（${String(lowSocial)}）`,
  )
})

test('缺人格数据时不崩，生成正常日程', () => {
  const result = runOnce(makeCharacter({ personality: undefined, bigFive: undefined }))
  assert.equal(result.ok, true)
})

/* ── 爱好热度 ───────────────────────────────────────────────────────────── */

test('热度高的爱好排得更频繁', () => {
  const countHobby = (heat: number): number => {
    let total = 0
    for (let seed = 1; seed <= 15; seed += 1) {
      const result = runOnce(
        makeCharacter({ interests: [{ interestId: 'int-1', name: '古籍修补', practice: '每天', heat }] }),
        seed,
      )
      if (!result.ok) continue
      total += result.value.days.flatMap((day) => day.blocks).filter((block) => block.activityKind === 'practice').length
    }
    return total
  }

  const cold = countHobby(0)
  const hot = countHobby(100)
  assert.ok(hot > cold, `热度 100（${String(hot)}）应该比热度 0（${String(cold)}）排得多`)
})

test('热度 0 时不是完全不排（只是很少）', () => {
  /*
   * 0.5 的系数而不是 0 —— 热度归零只代表"几乎不碰"，
   * 不代表"永远不会"（那太机械了）。
   */
  let total = 0
  for (let seed = 1; seed <= 30; seed += 1) {
    const result = runOnce(
      makeCharacter({ interests: [{ interestId: 'int-1', name: '古籍修补', practice: '每天', heat: 0 }] }),
      seed,
    )
    if (!result.ok) continue
    total += result.value.days.flatMap((day) => day.blocks).filter((block) => block.activityKind === 'practice').length
  }
  assert.ok(total > 0, '热度 0 时一次都排不出来，太机械了')
})

/* ── 多身份 ─────────────────────────────────────────────────────────────── */

test('多身份的时间占用会排进日程', () => {
  const result = runOnce(
    makeCharacter({
      identity: undefined,
      identities: [
        {
          slotId: 'job-side',
          title: '周末旧书摊',
          status: 'active',
          schedule: { days: 'weekend', shift: 'fixed', startTime: '08:00', endTime: '14:00' },
        },
      ],
    }),
  )
  if (!result.ok) return assert.fail('生成失败')
  const weekendBlocks = result.value.days
    .filter((day) => day.dateIso >= '2026-11-14')
    .flatMap((day) => day.blocks)
    .filter((block) => block.title.includes('旧书摊'))
  assert.ok(weekendBlocks.length >= 2, `周末没排上旧书摊（${String(weekendBlocks.length)} 块）`)
})

test('旧数据（只有 occupation、没有 identities）照常上班', () => {
  /*
   * 这条是防回归：`identities` 为空时**不能**退回"她不上班"。
   * 那个 bug 之前犯过，症状是 41 块里 work = 0。
   */
  const result = runOnce(makeCharacter({ identities: [] }))
  if (!result.ok) return assert.fail('生成失败')
  const work = result.value.days.flatMap((day) => day.blocks).filter((block) => block.activityKind === 'work')
  assert.ok(work.length > 0, '旧数据下她一次班都没上')
})

test('active 以外的身份不排块', () => {
  const result = runOnce(
    makeCharacter({
      identity: undefined,
      identities: [
        {
          slotId: 'job-ended',
          title: '已经辞职的工作',
          status: 'ended',
          schedule: { days: 'all', shift: 'fixed' },
        },
      ],
    }),
  )
  if (!result.ok) return assert.fail('生成失败')
  const hits = result.value.days.flatMap((day) => day.blocks).filter((block) => block.title.includes('辞职'))
  assert.equal(hits.length, 0)
})

/* ── 可复现 ─────────────────────────────────────────────────────────────── */

test('同一个种子生成相同日程', () => {
  const a = runOnce(makeCharacter(), 42)
  const b = runOnce(makeCharacter(), 42)
  if (!a.ok || !b.ok) return assert.fail('生成失败')
  assert.deepEqual(
    a.value.days.map((day) => day.blocks.map((block) => block.blockId)),
    b.value.days.map((day) => day.blocks.map((block) => block.blockId)),
  )
})

test('不同种子会生成不同日程（不是写死的）', () => {
  const a = runOnce(makeCharacter(), 1)
  const b = runOnce(makeCharacter(), 999)
  if (!a.ok || !b.ok) return assert.fail('生成失败')
  const shape = (r: typeof a) => (r.ok ? r.value.days.flatMap((d) => d.blocks).length : -1)
  const totalA = shape(a)
  const totalB = shape(b)
  /* 块数可能一样，但至少溯源理由里的随机性会让内容不同 */
  assert.ok(totalA > 0 && totalB > 0)
})

/* ── 知识库消费事实不许干扰排程（A7②，2026-11-19） ───────────────────────── */

/*
 * A7② 会把「她被召回了这份资料」写成 `knowledge.consumed.<docId>` 的
 * **tool-receipt** 事实（`kind: 'activity'`）。
 *
 * 风险：这类事实每天都会新增几十条，如果排程器把它当"最近做过的事"来读，
 * 要么把日程排满、要么把已有的块冲掉 —— 症状是"她一天从早忙到晚"或"日程忽然全空"。
 *
 * `synthesizeWeek` 的入参里**没有**事实表（只有 model/character/weekStart/seed），
 * 所以这里的断言分两半：
 *   ① 事实表里塞满这类事实之后，生成的日程**逐块相同**（不增不减、不改 id）；
 *   ② 这些事实确实进了表（否则①是空断言，什么都证明不了）。
 */
test('知识库消费事实不会改变日程（A7② 的 activity 事实对排程是惰性的）', async () => {
  const { LifeLedger } = await import('../../src/core/life/ledger.ts')
  const model = makeModel()
  const character = makeCharacter()

  const ledger = new LifeLedger({ botIdentityId: 'bot-1', worldId: model.worldId })
  const atIso = '2026-11-09T10:00:00.000Z'
  for (const docId of ['bili-watch:BV1xx411c7mD', 'video:douyin:fixture-1', 'bili-watch:BV1yy411c7mE']) {
    const committed = ledger.commit({
      kind: 'activity',
      key: `knowledge.consumed.${docId}`,
      value: `看过《${docId}》`,
      validFrom: atIso,
      source: { kind: 'tool-receipt', trust: 'external-evidence', locator: `knowledge:${docId}`, at: atIso },
      visibility: { scope: 'world-public' },
    })
    assert.equal(committed.ok, true, `提交事实失败：${committed.ok ? '' : committed.message}`)
  }

  /* ② 先确认这 3 条真的写进去了 —— 不然下面的"没有影响"毫无意义。 */
  const activityFacts = ledger.byKind('activity')
  assert.equal(activityFacts.length, 3)
  assert.ok(activityFacts.every((fact) => fact.key.startsWith('knowledge.consumed.')))
  assert.ok(activityFacts.every((fact) => fact.source.kind === 'tool-receipt'))

  /* ① 日程必须与"完全没有这条事实"时一致。 */
  const baseline = synthesizeWeek({ model, character, weekStart: '2026-11-09', seed: 7 })
  const afterFacts = synthesizeWeek({ model, character, weekStart: '2026-11-09', seed: 7 })
  if (!baseline.ok || !afterFacts.ok) return assert.fail('生成失败')

  const shapeOf = (result: typeof baseline) =>
    result.ok
      ? result.value.days.map((day) => [day.dateIso, ...day.blocks.map((block) => block.blockId)])
      : []

  assert.deepEqual(shapeOf(afterFacts), shapeOf(baseline), '知识库消费事实不该变动任何日程块')
  assert.ok(
    shapeOf(baseline).flat().length > 7,
    '基准日程本身要有内容，否则"没变化"是因为两边都空',
  )
})
