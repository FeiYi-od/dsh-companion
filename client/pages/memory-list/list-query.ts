/**
 * 记忆列表页的查询构造（m108 抽成纯函数）。
 *
 * 为什么单独抽出来：「已删除」chip 必须自动带 `includeDeleted` —— 这条规则
 * 之前埋在组件的 useMemo 里，肉眼看不见也测不到。服务端 `query-service` 对
 * 未带 `includeDeleted`（或非管理员）的查询会追加 `deleted_at is null`，
 * 于是 `status=['deleted']` 恒 0 行 —— chip 点了个寂寞（GLM #11 实锤的那条）。
 * 纯函数 → `tests/visual/api.logic.test.mjs` 直接断言，键再错位立刻红。
 */

export interface MemoryListQueryInput {
  /** 当前状态 chip（七态之一）。 */
  readonly status: string
  /** 类型 chip（空串 = 不筛）。 */
  readonly kind?: string
  /** 「仅看置顶」开关。 */
  readonly pinnedOnly?: boolean
  /** 服务端 FTS 关键词（调用方负责防抖；空串 = 不筛）。 */
  readonly text?: string
  /** 排序（默认 occurred_desc，即"最近发生"）。 */
  readonly sort?: string
  /** 「含墓碑」开关。 */
  readonly includeDeleted?: boolean
}

export function buildMemoryListQuery(input: MemoryListQueryInput): Record<string, unknown> {
  const kind = input.kind ?? ''
  const text = input.text ?? ''
  const sort = input.sort ?? 'occurred_desc'
  /*
   * GLM #11：单独点「已删除」chip 也必须带 includeDeleted —— 否则服务端
   * 恒 0 行（理由见文件头）。「含墓碑」开关本来就把 status 切到 deleted，
   * 两条路在这里汇成同一条查询。
   */
  const wantDeleted = input.includeDeleted === true || input.status === 'deleted'
  return {
    status: [input.status],
    ...(kind.length > 0 ? { kinds: [kind] } : {}),
    ...(input.pinnedOnly === true ? { pinnedOnly: true } : {}),
    ...(text.length > 0 ? { text } : {}),
    ...(sort !== 'occurred_desc' ? { sort } : {}),
    ...(wantDeleted ? { includeDeleted: true } : {}),
  }
}
