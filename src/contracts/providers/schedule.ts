/**
 * 公共契约 · ScheduleProvider（§03.2 §08.8 §08.22）
 *
 * 作用域：定时触发与"主动唤醒"的唯一调度入口。多个调度源（dsh-proactive 类插件、
 * 内置 heartbeat、面板手动触发）必须收敛到这里，避免重复唤醒（§08.22、§03.5 主动唤醒所有权）。
 *
 * 失败语义：`register()` 冲突（同 `triggerKey`）返回 `ALREADY_EXISTS`，不静默覆盖；
 * 错过触发（进程停机期间到期）必须由 `listDue()` 交给调用方决定补发还是跳过（§08.23），
 * 不允许调度器自行补发一堆积压消息。
 *
 * 超时行为：`register()`/`cancel()` 默认 1s；`listDue()` 默认 500ms。到期回调的执行超时由
 * 调用方负责——调度器**不**在自己的线程里等待业务处理完成。
 */
import type { CallOptions, IsoTime, Result } from '../common.ts'
import type { ProviderAvailability, ProviderDescriptor } from './base.ts'

/**
 * 触发器种类。
 *
 * 语义：`cron`/`interval` 是规则时间；`one-shot` 是单次；`event-anchored` 由生活事件锚定
 * （例如"活动结束后 30 分钟"），必须携带可信绑定与授权来源（§06.12 主动行为防劫持）。
 */
export type TriggerKind = 'cron' | 'interval' | 'one-shot' | 'event-anchored'

/**
 * 触发定义。
 *
 * 作用域：一次注册的调度项。
 * 失败语义：`owner` 与 `purpose` 必填——没有它们就无法做 §03.5 的所有权与预算归属判定。
 */
export interface TriggerSpec {
  /** 幂等键：同一逻辑任务重复注册必须得到同一 `triggerKey`。 */
  readonly triggerKey: string
  readonly kind: TriggerKind
  /** 负责模块（例如 `'proactive'`、`'life-offline-advance'`）。 */
  readonly owner: string
  /** 用途说明（审计与面板展示）。 */
  readonly purpose: string
  /** 触发时间表达式（cron 或 ISO 时间，视 `kind` 而定）。 */
  readonly expression?: string
  /** 间隔毫秒（`kind === 'interval'`）。 */
  readonly everyMs?: number
  /** 时区（默认跟随宿主本地时区；时区变化必须可被感知，§08.23）。 */
  readonly timezone?: string
  /** 该触发所属的 Bot 身份（主动性必须绑定单一身份）。 */
  readonly botIdentityId?: string
}

/** 一次到期。 */
/** 一次到期。作用域：`listDue()` 返回项；`missed` 表示停机期间错过，补发前由调用方判定（§08.23）。失败语义：不自动补发。超时行为：不适用（纯形状）。 */
export interface DueTrigger {
  readonly triggerKey: string
  readonly dueAt: IsoTime
  /** 是否为停机期间错过的（补发前必须由调用方判定）。 */
  readonly missed: boolean
}

/**
 * 调度 Provider。
 *
 * 作用域：主动消息、离线补算、定期维护的唯一注册点。
 */
export interface ScheduleProvider {
  /** 静态描述；不得失败。 */
  describe(): ProviderDescriptor

  /** 可用性快照（只读）；不得失败。 */
  availability(options?: CallOptions): Promise<Result<ProviderAvailability>>

  /**
   * 注册触发。
   *
   * 失败语义：重复 `triggerKey` → `ALREADY_EXISTS`；表达式非法 → `INVALID_ARGUMENT`。
   * 超时行为：默认 1s。
   */
  register(spec: TriggerSpec, options?: CallOptions): Promise<Result<{ readonly triggerKey: string }>>

  /**
   * 取消触发。
   *
   * 失败语义：不存在返回 `NOT_FOUND`；已取消视为幂等成功。
   * 超时行为：默认 1s。
   */
  cancel(triggerKey: string, options?: CallOptions): Promise<Result<{ readonly cancelled: boolean }>>

  /**
   * 取出已到期的触发（不自动补发）。
   *
   * 失败语义：查询失败返回 `UNAVAILABLE`，不返回空数组冒充"没有到期项"。
   * 超时行为：默认 500ms。
   */
  listDue(now: IsoTime, options?: CallOptions): Promise<Result<readonly DueTrigger[]>>
}
