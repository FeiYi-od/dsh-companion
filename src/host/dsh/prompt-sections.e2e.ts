/**
 * 回归断言（**先写判据，后写装配**）：Prompt 段注册（M1-I / task-26）
 *
 * 本文件是判据清单，不是"跑通就行"的脚本。四条断言对应 Lead 提的验收点：
 *   A 槽位顺序与 dev-life 声明一致（顺序变动即失败）
 *   B `stablePrefixChars` 在"内容变化但结构不变"时保持不变
 *   C 其他插件的 section 在装配后仍然存在（含它们自己追加的 section）
 *   D 缺内容时 section 数量不减少（占位生效，不让整段前移）
 *
 * 运行：
 *   & $node src/host/dsh/prompt-sections.e2e.ts
 *
 * 退出码：任一断言失败 → 1。
 */
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'

import { PROMPT_SECTION_IDS, placeholderSection } from '../../core/life/prompt/assemble.ts'
import { SECTION_SLOTS } from '../../core/life/prompt/types.ts'
import type { PromptSectionDraft, SectionSlot } from '../../core/life/prompt/types.ts'
import { COMPANION_SLOT_ORDER, registerCompanionPromptSections } from './prompt-sections.ts'
import type { CompanionPromptContent } from './prompt-sections.ts'

function line(title: string): void {
  console.log(`\n${'='.repeat(74)}\n${title}\n${'='.repeat(74)}`)
}

/** 用 dev-life 的占位块为底，只替换正文——保持字段形状完全一致。 */
function draft(slot: SectionSlot, body: string): PromptSectionDraft {
  const sectionId = COMPANION_SLOT_ORDER.indexOf(slot) >= 0
    ? PROMPT_SECTION_IDS[COMPANION_SLOT_ORDER.indexOf(slot)]
    : `fixture.${slot}`
  const base = placeholderSection(slot, sectionId as string, slot)
  return { ...base, body, usedChars: body.length }
}

function fullContent(tag: string): CompanionPromptContent {
  return {
    persona: draft('persona', `人格正文-${tag}`),
    toolProtocol: draft('toolProtocol', `工具协议正文-${tag}`),
    lifeState: draft('lifeState', `生活状态-${tag}`),
    recentExperience: draft('recentExperience', `近期经历-${tag}`),
    memoryRecall: draft('memoryRecall', `记忆召回-${tag}`),
  }
}

const ctx = new Context()
const prompt = new SystemPrompt(ctx, {})
const disposers: (() => void)[] = []

// 外部插件：一个前置 section + 一个在 assemble 里追加 section 的监听器（验证"别家贡献不被抹掉"）。
disposers.push(ctx.systemPrompt.section({ name: 'other.plugin.header', order: -50, text: 'OTHER HEADER' }))
disposers.push(
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next()
    // 别家插件的合法写法：包裹 next() 后追加自己的贡献（不是替换掉整个 assembly）
    return { ...result, sections: [...result.sections, { name: 'other.plugin.appended', text: 'OTHER APPENDED' }] }
  }),
)

let content: CompanionPromptContent = fullContent('v1')
const registered = registerCompanionPromptSections(ctx, {
  resolve: () => content,
  strategy: 'cache-first',
})
disposers.push(() => registered.dispose())

line('装配前：注册的槽位与顺序')
console.log('  dev-life 声明顺序:', JSON.stringify(SECTION_SLOTS))
console.log('  本层注册顺序:', JSON.stringify(registered.orders))

// ---------------------------------------------------------------------------
// A：槽位顺序与 dev-life 声明一致
// ---------------------------------------------------------------------------
line('A｜槽位顺序与 dev-life 声明一致（顺序变动即失败）')
const expectedOrders = COMPANION_SLOT_ORDER.map((slot) => SECTION_SLOTS[slot])
assert.deepEqual([...registered.orders], expectedOrders, 'A 期望注册顺序 === SECTION_SLOTS 声明顺序')
assert.deepEqual([...registered.orders], [10, 20, 30, 40, 50], 'A 期望顺序就是 10/20/30/40/50')

const assembly1 = await ctx.systemPrompt.assemble()
const companionNames = assembly1.sections
  .map((section) => section.name)
  .filter((name) => (PROMPT_SECTION_IDS as readonly string[]).includes(name))
console.log(`  装配后本层 section 顺序: ${companionNames.join(' → ')}`)
assert.deepEqual([...companionNames], [...PROMPT_SECTION_IDS], 'A 期望装配顺序与声明一致（cache-first 下稳定段在前）')
const indexOfPersona = assembly1.sections.findIndex((s) => s.name === 'dsh-companion.persona')
const indexOfToolProtocol = assembly1.sections.findIndex((s) => s.name === 'dsh-companion.tool-protocol')
const indexOfLifeState = assembly1.sections.findIndex((s) => s.name === 'dsh-companion.life-state')
console.log(`  cache-first 校验：persona(${indexOfPersona}) < toolProtocol(${indexOfToolProtocol}) < lifeState(${indexOfLifeState})`)
assert.ok(indexOfPersona < indexOfToolProtocol && indexOfToolProtocol < indexOfLifeState, 'A 期望稳定段整体前置')

// ---------------------------------------------------------------------------
// B：stablePrefixChars 在内容变化但结构不变时保持不变
// ---------------------------------------------------------------------------
line('B｜stablePrefixChars：内容变化但结构不变 → 稳定前缀不变')
const stableBefore = registered.stablePrefixChars()
console.log(`  内容 v1 时 stablePrefixChars = ${stableBefore}`)
// 只改 volatile 段（生活状态/近期经历/记忆召回），人格与工具协议保持原样
content = {
  ...fullContent('v1'),
  lifeState: draft('lifeState', '生活状态正文变长了很多很多很多很多很多很多很多'),
  recentExperience: draft('recentExperience', '近期经历正文也变长了很多很多很多很多'),
  memoryRecall: draft('memoryRecall', '记忆召回正文也变长了很多很多很多'),
}
await ctx.systemPrompt.assemble()
const stableAfter = registered.stablePrefixChars()
console.log(`  仅 volatile 段变长后 stablePrefixChars = ${stableAfter}（应不变）`)
assert.equal(stableAfter, stableBefore, 'B 期望 stablePrefixChars 只由稳定段决定')

// 稳定段内容变化 → 稳定前缀必须变（否则说明它在读 volatile 段）
content = {
  ...fullContent('v3'),
  persona: draft('persona', '人格正文-v3-变长'),
}
await ctx.systemPrompt.assemble()
const stableChanged = registered.stablePrefixChars()
console.log(`  人格段变长后 stablePrefixChars = ${stableChanged}`)
assert.ok(stableChanged > stableAfter, 'B 期望稳定段变化时 stablePrefixChars 跟着变')

// ---------------------------------------------------------------------------
// C：其他插件的 section 在装配后仍然存在
// ---------------------------------------------------------------------------
line('C｜其他插件的 section 仍然存在（含 assemble 里追加的那条）')
const allNames = assembly1.sections.map((section) => section.name)
console.log(`  装配结果 section 清单: ${allNames.join(', ')}`)
assert.ok(allNames.includes('other.plugin.header'), 'C 期望别家前置 section 未被抹掉')
assert.ok(allNames.includes('other.plugin.appended'), 'C 期望别家在 assemble 追加的 section 未被抹掉')
assert.equal(registered.lastAssembly()?.missing.length, 0, 'C 期望本层五个 section 都出现在装配结果里')

// ---------------------------------------------------------------------------
// D：缺内容时 section 数量不减少（占位生效）
// ---------------------------------------------------------------------------
line('D｜缺内容（只给两个 volatile 段）→ 本层 section 数量不减少')
const fullCount = assembly1.sections.length
content = {
  lifeState: draft('lifeState', '只有生活状态'),
  recentExperience: draft('recentExperience', '只有近期经历'),
} as CompanionPromptContent
const assembly4 = await ctx.systemPrompt.assemble()
const companionCount4 = assembly4.sections.filter((section) => (PROMPT_SECTION_IDS as readonly string[]).includes(section.name)).length
console.log(`  全量时本层 section = 5；缺内容时本层 section = ${companionCount4}；装配总数 ${fullCount} → ${assembly4.sections.length}`)
assert.equal(companionCount4, 5, 'D 期望缺内容时五个槽位依然都在（占位）')
const personaText = assembly4.sections.find((section) => section.name === 'dsh-companion.persona')?.text ?? ''
console.log(`  缺内容时 persona 段正文 = ${JSON.stringify(personaText)}`)
assert.ok(personaText.length > 0, 'D 期望占位正文非空（空 section 会让整段前移）')

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------
for (const dispose of [...disposers].reverse()) dispose()
void prompt

line('汇总')
console.log('  A 槽位顺序与声明一致:            PASS（10/20/30/40/50，稳定段前置）')
console.log('  B stablePrefixChars 稳定性:      PASS（只由稳定段决定）')
console.log('  C 别家 section 不被抹掉:         PASS（前置 + assemble 追加都在）')
console.log('  D 缺内容时占位生效:              PASS（五个槽位恒定）')
