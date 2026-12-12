/**
 * 公共契约 · PersonaProvider（§03.2 §07）
 *
 * 作用域：读取"唯一活动人设"与世界书切片。首版**只有一个人设**（§07.8：不做多角色运行、
 * 不做会话选角），因此接口里没有"切换/选择"方法——这是有意的，别加。
 *
 * 稳定层 vs 成长层（§07.3 §07.4）必须分开返回：稳定层只能受控修改且有版本与回滚；
 * 成长层由有来源的经历逐步更新。
 *
 * 失败语义：人设未初始化返回 `NOT_FOUND`（不是空字符串）；世界书切片超预算时裁剪并置
 * `truncated: true`，不得静默截断条目中间。
 *
 * 超时行为：`getActivePersona()` 默认 100ms（装配路径）；`assembleWorldbook()` 默认 200ms。
 * 任何一步超时都不得阻塞回复——按"最小人设"降级并在装配日志里记 `degraded`。
 */
import type { CallOptions, ContextBudget, IsoTime, Result, Revision } from '../common.ts'
import type { ProviderAvailability, ProviderDescriptor } from './base.ts'

/**
 * 人设稳定层（受控修改）。
 *
 * 作用域：身份、核心价值观、世界规则。修改必须走管理端鉴权入口并产生版本记录（§06.4）。
 */
export interface PersonaStableLayer {
  readonly personaId: string
  readonly displayName: string
  /** 稳定层版本；每次受控修改递增，可回滚。 */
  readonly version: Revision
  /** 结构化字段（身份/价值观/知识边界/关系边界），保持 JSON 可序列化。 */
  readonly fields: Readonly<Record<string, unknown>>
}

/**
 * 人设成长层（有来源的演进）。
 *
 * 作用域：兴趣变化、情绪、关系进展、习惯与技能。
 * 关键约束：每条成长项都必须带来源引用，否则不得写入（§07.4"由有来源的经历逐步更新"）。
 */
export interface PersonaGrowthLayer {
  readonly personaId: string
  readonly items: readonly {
    readonly key: string
    readonly value: unknown
    /** 变化来源（生活事件/记忆 ID/用户明示），空来源的条目不允许存在。 */
    readonly sources: readonly string[]
    readonly updatedAt: IsoTime
  }[]
  readonly revision: Revision
}

/**
 * 世界书切片条目（§07.5）。
 *
 * 语义：按角色、地点、事件与检索相关度取用；带预算、冲突优先级与过期处理。
 */
export interface WorldbookSlice {
  readonly entries: readonly {
    readonly entryId: string
    readonly title: string
    /** 只在相关时注入的触发词/条件（可选）。 */
    readonly triggers?: readonly string[]
    readonly content: string
    /** 冲突优先级：数值大者优先。 */
    readonly priority: number
    readonly expiresAt?: IsoTime
  }[]
  readonly usedChars: number
  readonly truncated: boolean
}

/**
 * 人设 Provider。
 *
 * 作用域：装配层从这里取"她是谁"，安全层从这里取"人格根规则不可被记忆改写"（§06.11）。
 */
export interface PersonaProvider {
  /** 静态描述；不得失败。 */
  describe(): ProviderDescriptor

  /** 可用性快照（只读）；不得失败。 */
  availability(options?: CallOptions): Promise<Result<ProviderAvailability>>

  /**
   * 取当前活动人设的稳定层。
   *
   * 失败语义：未初始化 → `NOT_FOUND`；存在多个活动人设 → `ILLEGAL_STATE`（一致性故障）。
   * 超时行为：默认 100ms。
   */
  getActivePersona(options?: CallOptions): Promise<Result<PersonaStableLayer>>

  /**
   * 取成长层。
   *
   * 失败语义：无成长数据返回空 `items`（不是错误）。
   * 超时行为：默认 100ms。
   */
  getGrowth(options?: CallOptions): Promise<Result<PersonaGrowthLayer>>

  /**
   * 按预算装配世界书切片。
   *
   * 失败语义：预算非法 → `INVALID_ARGUMENT`；超预算 → 裁剪并置 `truncated`。
   * 超时行为：默认 200ms；超时按"空切片 + degraded"返回，不阻塞回复。
   */
  assembleWorldbook(
    context: { readonly locationKey?: string; readonly eventKeys?: readonly string[]; readonly query?: string },
    budget: ContextBudget,
    options?: CallOptions,
  ): Promise<Result<WorldbookSlice>>
}
