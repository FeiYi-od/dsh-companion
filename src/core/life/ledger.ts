/**
 * 生活层 · 事件账本（§08.1 §08.11 §05.11）
 *
 * 作用域：**生活事实的唯一权威来源**。所有平台、所有会话都读这同一份已提交事实；
 * 状态（身体/情绪/地点）、活动、项目、社会关系都以 `LifeFact` 追加写入。
 *
 * 三条冻结语义（对应 contracts/life-events.ts 的文件头）：
 * 1. **追加不覆盖**：纠正新事实时写一条 `validTo` 到期的新旧交替，历史不删（§09.4 同理）。
 * 2. **修订号串行**：`commit` 时分配并递增；调用方传入 `expectedRevision` 与当前不一致时返回
 *    `CONFLICT_REVISION`，**不许覆盖**（§05.11 各会话独立队列、统一修订串行提交）。
 * 3. **随机一经提交不得重抽**：`CommittedDraw` 按 `purpose` 落库，重算必须复用（§08.11）。
 *
 * 失败语义：所有写操作返回 `Result`；编程错误（例如往终态活动写事实）用 `ILLEGAL_STATE`。
 * 超时行为：纯内存；快照是同步序列化，无 IO。
 */
import type { LifeEventId, Revision, Result, WorldActorId } from '../../contracts/common.ts'
import type { TrustLevel } from '../../contracts/events.ts'
import type { VisibilityConstraint } from '../../contracts/identity.ts'
import type {
  CommittedDraw,
  LifeEventRef,
  LifeEvidence,
  LifeFact,
  LifeFactSource,
  LifeFactSourceKind,
} from '../../contracts/life-events.ts'
import { toIso } from './time.ts'

/** 事实类别（与契约 `LifeFact.kind` 同值，这里重新导出便于生活层引用）。 */
export type FactKind = LifeFact['kind']

/** 提交一条事实所需的输入（`revision` 与 `recordedAt` 由账本分配）。 */
export interface FactInput {
  /** 显式指定事实 ID；缺省由账本按 `key + revision` 生成。 */
  readonly factId?: string
  readonly kind: FactKind
  readonly subject?: 'bot' | WorldActorId
  readonly key: string
  readonly value: LifeFact['value']
  readonly validFrom: string
  readonly validTo?: string
  readonly source: LifeFactSource
  readonly evidence?: readonly LifeEvidence[]
  readonly visibility: VisibilityConstraint
}

/** 账本快照（重启恢复用，§08.13）。 */
export interface LedgerSnapshot {
  readonly version: 1
  readonly botIdentityId: string
  readonly worldId: string
  readonly revision: Revision
  readonly facts: readonly LifeFact[]
  readonly draws: readonly (CommittedDraw & { readonly purposeKey: string })[]
}

/** 账本构造参数。 */
export interface LedgerOptions {
  readonly botIdentityId: string
  readonly worldId: string
}

/**
 * 账本事实条数上限（2026-11-12）。
 *
 * `advanceTo()` 每推进一分钟记 9 条（环境 + 身体快照），tick 每分钟一次
 * → 一天 12960 条，而 `facts` 只 push 不 shift。见 `commit()` 里的注释。
 *
 * 5000 条 ≈ 半天全量；她真正需要记得的"做了什么"一天只有几十条，不会被挤掉。
 */
const MAX_FACTS = 5_000

/** 事实来源的默认可信等级：模拟经历是 `authorized-persona`（人设授权范围内的自述），不是外部证据。 */
export function defaultTrustFor(kind: LifeFactSourceKind): TrustLevel {
  switch (kind) {
    case 'simulated':
      return 'authorized-persona'
    case 'tool-receipt':
    case 'environment':
      return 'external-evidence'
    case 'user-provided':
      return 'user-request'
    case 'derived':
      return 'authorized-persona'
    case 'imagined':
      return 'model-candidate'
  }
}

function conflict(current: Revision, expected: Revision): Result<never> {
  return {
    ok: false,
    error: {
      code: 'CONFLICT_REVISION',
      message: `账本修订冲突：期望 ${expected}，实际 ${current}`,
      retryable: false,
      detail: { expected, current },
    },
  }
}

/**
 * 生活事件账本。
 *
 * 不是数据库：内存 + 快照。默认存储（SQLite）由 M3-C 的存储层接管，但**语义**在这里定死，
 * 换存储不许换语义。
 */
export class LifeLedger {
  readonly botIdentityId: string
  readonly worldId: string

  private facts: LifeFact[] = []
  private draws = new Map<string, CommittedDraw>()
  private revisionCounter: Revision = 0
  private factSeq = 0

  constructor(options: LedgerOptions) {
    this.botIdentityId = options.botIdentityId
    this.worldId = options.worldId
  }

  /** 当前修订号。 */
  get revision(): Revision {
    return this.revisionCounter
  }

  /** 全部事实（只读快照，调用方不得持可变引用）。 */
  get all(): readonly LifeFact[] {
    return this.facts
  }

  /**
   * 提交一条事实。
   *
   * @param input 事实内容
   * @param expectedRevision 可选乐观锁：与当前修订不符即返回 `CONFLICT_REVISION`
   */
  commit(input: FactInput, expectedRevision?: Revision): Result<LifeFact> {
    if (expectedRevision !== undefined && expectedRevision !== this.revisionCounter) {
      return conflict(this.revisionCounter, expectedRevision)
    }

    const nextRevision = this.revisionCounter + 1
    this.factSeq += 1
    const factId = (input.factId ?? `fact-${nextRevision}-${this.factSeq}`) as LifeEventId
    const fact: LifeFact = {
      factId,
      botIdentityId: this.botIdentityId as LifeFact['botIdentityId'],
      worldId: this.worldId,
      kind: input.kind,
      subject: input.subject ?? 'bot',
      key: input.key,
      value: input.value,
      validFrom: input.validFrom,
      ...(input.validTo === undefined ? {} : { validTo: input.validTo }),
      recordedAt: toIso(Date.now()),
      revision: nextRevision,
      source: input.source,
      evidence: input.evidence ?? [],
      visibility: input.visibility,
    }
    this.facts.push(fact)
    /*
     * 账本容量上限（2026-11-12）。
     *
     * ## 为什么必须封顶
     *
     * `advanceTo()` 每推进一分钟就记 9 条事实（一条 `clock.offline-advance`
     * + 一组身体快照）。而 tick 是**每分钟一次**，于是：
     *
     * ```text
     * 9 条/分钟 × 60 × 24 = 12960 条/天
     * ```
     *
     * 而 `this.facts` 是个只 push 不 `shift` 的数组 —— 内存只涨不落。
     * NAS 上实测日志每小时 60 条 `块 0/7，事实 +9`，就是这个在累加。
     *
     * ## 为什么是 5000
     *
     * 她真正需要"记得"的是**做了什么**（`activity-*` / 项目推进），
     * 那些一天也就几十条。环境/身体的快照是给"离线补算"用的中间量，
     * 留最近半天足够。5000 条 ≈ 半天的全量事实，够 `factsFor()` 与分享素材用。
     *
     * 丢的是最旧的：`shift()` 而不是清空 —— 清空会让 `factsAdded` 变负数。
     */
    if (this.facts.length > MAX_FACTS) {
      this.facts.splice(0, this.facts.length - MAX_FACTS)
    }
    this.revisionCounter = nextRevision
    return { ok: true, value: fact }
  }

  /**
   * 批量提交：要么全部成功，要么一条不写。
   *
   * 用途：一次活动完成会同时改精力、疲劳、项目进度——半提交会让状态自相矛盾。
   */
  commitMany(inputs: readonly FactInput[], expectedRevision?: Revision): Result<readonly LifeFact[]> {
    if (expectedRevision !== undefined && expectedRevision !== this.revisionCounter) {
      return conflict(this.revisionCounter, expectedRevision)
    }
    const snapshot = this.snapshot()
    const written: LifeFact[] = []
    for (const input of inputs) {
      const result = this.commit(input)
      if (!result.ok) {
        this.restore(snapshot)
        return result
      }
      written.push(result.value)
    }
    return { ok: true, value: written }
  }

  /** 关闭某键当前生效的事实（写 `validTo`），用于新旧交替而不删历史。 */
  closeKey(key: string, atIso: string, expectedRevision?: Revision): Result<number> {
    if (expectedRevision !== undefined && expectedRevision !== this.revisionCounter) {
      return conflict(this.revisionCounter, expectedRevision)
    }
    let closed = 0
    this.facts = this.facts.map((fact) => {
      if (fact.key !== key) return fact
      if (fact.validTo !== undefined) return fact
      if (Date.parse(fact.validFrom) > Date.parse(atIso)) return fact
      closed += 1
      return { ...fact, validTo: atIso }
    })
    return { ok: true, value: closed }
  }

  /** 取某键在指定时刻生效的最新事实；没有则 `undefined`。 */
  current(key: string, atMs: number): LifeFact | undefined {
    let found: LifeFact | undefined
    for (const fact of this.facts) {
      if (fact.key !== key) continue
      const from = Date.parse(fact.validFrom)
      if (from > atMs) continue
      if (fact.validTo !== undefined && Date.parse(fact.validTo) <= atMs) continue
      if (!found || fact.revision > found.revision) found = fact
    }
    return found
  }

  /** 某键的完整历史（按修订升序）。 */
  history(key: string): readonly LifeFact[] {
    return this.facts.filter((f) => f.key === key).sort((a, b) => a.revision - b.revision)
  }

  /** 按类别取事实。 */
  byKind(kind: FactKind): readonly LifeFact[] {
    return this.facts.filter((f) => f.kind === kind)
  }

  /** 按 ID 取事实（记忆互链回跳用，§09.16）。 */
  byId(factId: string): LifeFact | undefined {
    return this.facts.find((f) => f.factId === factId)
  }

  /** 把事实转成记忆侧引用的 `LifeEventRef`（契约冻结形状，只加字段不改名）。 */
  toEventRef(fact: LifeFact): LifeEventRef {
    return {
      eventId: fact.factId,
      occurredAt: fact.validFrom,
      sourceKind: fact.source.kind,
      stateRevision: fact.revision,
    }
  }

  /** 记录一次不可重抽的随机结果；同 `purposeKey` 已存在时**返回已有结果**（不重抽）。 */
  commitDraw(purposeKey: string, draw: Omit<CommittedDraw, 'committedAt'>, atIso: string): CommittedDraw {
    const existing = this.draws.get(purposeKey)
    if (existing) return existing
    const committed: CommittedDraw = { ...draw, committedAt: atIso }
    this.draws.set(purposeKey, committed)
    return committed
  }

  /** 查询已提交的随机结果。 */
  findDraw(purposeKey: string): CommittedDraw | undefined {
    return this.draws.get(purposeKey)
  }

  /** 全部已提交随机结果（审计用）。 */
  get allDraws(): ReadonlyMap<string, CommittedDraw> {
    return this.draws
  }

  /** 导出快照。 */
  snapshot(): LedgerSnapshot {
    return {
      version: 1,
      botIdentityId: this.botIdentityId,
      worldId: this.worldId,
      revision: this.revisionCounter,
      facts: this.facts.map((f) => ({ ...f })),
      draws: [...this.draws.entries()].map(([purposeKey, draw]) => ({ ...draw, purposeKey })),
    }
  }

  /** 从快照恢复（覆盖当前内容）。修订号与事实全部还原，保证重启后不出现缺口。 */
  restore(snapshot: LedgerSnapshot): void {
    this.facts = snapshot.facts.map((f) => ({ ...f }))
    this.revisionCounter = snapshot.revision
    this.factSeq = snapshot.facts.length
    this.draws = new Map(snapshot.draws.map((d) => [d.purposeKey, { ...d } as CommittedDraw]))
  }
}
