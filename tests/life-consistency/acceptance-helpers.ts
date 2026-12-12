import assert from 'node:assert/strict'

/** 断言上下文：失败时要说明"凭什么"。 */
export interface EvidenceContext {
  /** 断言在验什么（人话）。 */
  readonly what: string
  /** 谁负责这条断言（验收组 / 条目）。 */
  readonly group?: string
  /** 证据：失败时展示的账本事实/约束/配置。 */
  readonly evidence: () => string
}

/** 等值断言，失败时附证据。 */
export function assertWithEvidence<T>(actual: T, expected: T, ctx: EvidenceContext): void {
  try {
    assert.deepEqual(actual, expected)
  } catch {
    throw new Error(
      `[${ctx.group ?? 'M2'}] ${ctx.what}\n` +
        `  期望：${JSON.stringify(expected)}\n` +
        `  实际：${JSON.stringify(actual)}\n` +
        `  依据：${ctx.evidence()}`
    )
  }
}

/** 真值断言，失败时附证据。 */
export function assertTrueWithEvidence(condition: boolean, ctx: EvidenceContext): void {
  if (!condition) {
    throw new Error(`[${ctx.group ?? 'M2'}] ${ctx.what}\n  依据：${ctx.evidence()}`)
  }
}
