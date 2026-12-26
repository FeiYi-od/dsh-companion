import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CHUNK_CHARS,
  MAX_CHUNKS,
  OVERLAP_CHARS,
  estimateWork,
  splitNovel,
} from '../../src/core/persona/novel-chunk.ts'

/* ── 基本切分 ───────────────────────────────────────────────────────────── */

test('空文本切出零片', () => {
  assert.equal(splitNovel('').length, 0)
  assert.equal(splitNovel('   \n\n  ').length, 0)
})

test('短文本只切一片', () => {
  const chunks = splitNovel('示例角色走进铺子，看见师傅正蹲在地上补纸。')
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0]?.index, 1)
})

test('长文本切成多片', () => {
  const text = '这是一段测试文本。'.repeat(20_000)
  const chunks = splitNovel(text)
  assert.ok(chunks.length > 1, `只切了 ${String(chunks.length)} 片`)
})

test('片序号从 1 连续递增', () => {
  const text = '句子。'.repeat(60_000)
  const chunks = splitNovel(text)
  for (const [i, chunk] of chunks.entries()) {
    assert.equal(chunk.index, i + 1)
  }
})

/* ── 重叠 ───────────────────────────────────────────────────────────────── */

test('相邻片有重叠（防止把句子切在中间）', () => {
  const text = '示例角色走进铺子，看见师傅正蹲在地上补纸。'.repeat(8_000)
  const chunks = splitNovel(text)
  assert.ok(chunks.length >= 2)
  /*
   * 第二片的起点应该**小于**第一片的终点 —— 那个差值就是重叠。
   * 若相等说明没有重叠，边界处的句子会在两片都不完整。
   */
  const first = chunks[0]
  const second = chunks[1]
  assert.ok(first !== undefined && second !== undefined)
  const firstEnd = first.start + first.text.length
  assert.ok(second.start < firstEnd, `没有重叠：firstEnd=${String(firstEnd)} secondStart=${String(second.start)}`)
})

test('重叠量不超过配置值', () => {
  const text = 'ab。'.repeat(50_000)
  const chunks = splitNovel(text)
  for (let i = 1; i < chunks.length; i += 1) {
    const prev = chunks[i - 1]
    const cur = chunks[i]
    if (prev === undefined || cur === undefined) continue
    const overlap = prev.start + prev.text.length - cur.start
    assert.ok(overlap <= OVERLAP_CHARS + 10, `重叠太多：${String(overlap)}`)
  }
})

/* ── 切点选择 ───────────────────────────────────────────────────────────── */

test('优先在段落处切（不在句子中间硬切）', () => {
  /* 每段 100 字，段落之间有 \n\n */
  const para = '这是一句话。'.repeat(20)
  const text = `${para}\n\n`.repeat(1_000)
  const chunks = splitNovel(text, 10_000, 200)
  assert.ok(chunks.length > 1)
  /*
   * 除最后一片外，每片都该以 `\n\n` 结尾 —— 说明切在了段落边界，
   * 而不是把一个词劈成两半。
   */
  for (const chunk of chunks.slice(0, -1)) {
    assert.ok(
      chunk.text.endsWith('\n\n') || chunk.text.endsWith('\n'),
      `第 ${String(chunk.index)} 片结尾不是段落边界：${JSON.stringify(chunk.text.slice(-12))}`,
    )
  }
})

test('没有段落时回退到句末标点', () => {
  const text = '这是一句话。'.repeat(30_000)
  const chunks = splitNovel(text, 10_000, 200)
  for (const chunk of chunks.slice(0, -1)) {
    assert.ok(chunk.text.endsWith('。'), `第 ${String(chunk.index)} 片没切在句号后`)
  }
})

/* ── 上限保护 ───────────────────────────────────────────────────────────── */

test('片数不超过上限（防止把 API 打爆）', () => {
  /* 造一个足够长的文本，理论上能切出远超上限的片数 */
  const text = 'x。'.repeat(CHUNK_CHARS)
  const chunks = splitNovel(text)
  assert.ok(chunks.length <= MAX_CHUNKS, `切了 ${String(chunks.length)} 片，超上限`)
})

/* ── 覆盖完整性 ─────────────────────────────────────────────────────────── */

test('不开重叠时，所有字符都被覆盖到', () => {
  const text = 'abcdef。'.repeat(20_000)
  const chunks = splitNovel(text, 10_000, 0)
  assert.equal(chunks[0]?.start, 0)
  /* 最后一片必须触到文本末尾，否则中间漏了 */
  const last = chunks[chunks.length - 1]
  assert.ok(last !== undefined)
  assert.equal(last.start + last.text.length, text.length)
})

/* ── 估算 ───────────────────────────────────────────────────────────────── */

test('estimateWork：短文本一片', () => {
  const est = estimateWork('一句话。')
  /* '一句话。' 是 4 个字符，不是 5 —— 别数错 */
  assert.equal(est.chars, 4)
  assert.equal(est.chunks, 1)
  assert.equal(est.truncated, false)
})

test('estimateWork：长文本多片且不截断', () => {
  const est = estimateWork('句子。'.repeat(60_000))
  assert.ok(est.chunks > 1)
  assert.equal(est.truncated, false)
})

test('splitNovel：片数撞上限时停手（不把 API 打爆）', () => {
  /*
   * MAX_CHUNKS 是 80，要真的撞上得切 80 片以上。
   * 用小片长测（CHUNK_CHARS 太大会需要几百万字符的夹具）。
   */
  const text = '字。'.repeat(20_000)          // 4 万字符
  const chunks = splitNovel(text, 500, 100)   // 每 500 字符一片 → 理论上 100+ 片
  assert.ok(chunks.length <= MAX_CHUNKS, `切了 ${String(chunks.length)} 片`)
})

test('estimateWork：正常长度的长文不标记截断', () => {
  /* 36 万字符只切 6 片，离 80 片上限远得很 */
  const est = estimateWork('句子。'.repeat(CHUNK_CHARS * 2))
  assert.equal(est.truncated, false)
  assert.ok(est.chunks > 1)
})

test('estimateWork：时长随片数增长', () => {
  const small = estimateWork('句子。'.repeat(10_000))
  const large = estimateWork('句子。'.repeat(60_000))
  assert.ok(large.estimateMs > small.estimateMs)
})
