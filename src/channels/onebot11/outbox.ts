/**
 * 出站 outbox 与回执（§04.8；契约 `OutboundIntent` / `OutboundReceipt` / `OutboundState`）。
 *
 * 核心不变量（这几条是评审重点，改代码前先读）：
 *
 * 1. **`uncertain` 是一等状态，且必须能被外部读到。** 它不会"一闪而过"：记录留在 outbox 里，
 *    `list()` / `unresolved()` / `subscribe()` 都能看到，直到显式 `resolveUncertain()` 给出结论。
 * 2. **`uncertain` 期间 `canRetry()` 恒为 false。** 超时之后盲目重发会产生重复消息，
 *    §04.8 明令禁止；恢复只能靠"核对"（查询/人工/幂等旁路）。
 * 3. **`ok-but-empty` 不算成功。** 端点返回 `retcode === 0` 但 `data` 为空时（疑似占位实现，
 *    见 `scripts/probe-onebot.md`），我们拿不到 `message_id`，无法证明消息真的发出去了
 *    → 落 `uncertain` + `uncertaintyReason: 'no-envelope'`，而不是 `acked`。
 * 4. **明确没发出才算 failed。** `ECONNREFUSED` 这类"请求未送达"是 failed；连接中断/超时是 uncertain。
 *
 * 幂等：同一 `intentKey` 重复入队只保留一条记录，重复入队返回 false（不新增 attempts）。
 */

import type { IsoTime } from '../../contracts/common.ts';
import type { EndpointId } from '../../contracts/common.ts';
import type { TransportRole } from '../../contracts/endpoints.ts';
import type { Platform } from '../../contracts/identity.ts';
import type { OutboundIntent, OutboundReceipt, OutboundState } from '../../contracts/events.ts';
import type { EndpointActionOutcome } from './transport/transport.ts';
import {
  OUTBOX_RECORD_VERSION,
  createMemoryOutboxStore,
  type OutboxRecord,
  type OutboxStore,
} from './outbox-store.ts';

export type UncertaintyReason = NonNullable<OutboundReceipt['uncertaintyReason']>;

export interface OutboxEntry {
  readonly intent: OutboundIntent;
  readonly receipt: OutboundReceipt;
  /** 是否已终态（acked / failed 且不可再变）。`uncertain` 不是终态。 */
  readonly terminal: boolean;
  /** 是否来自持久化恢复（重启前留下的记录）。恢复的 `queued` 可以续发，`uncertain` 永不自动重发。 */
  readonly restored?: boolean;
  /** 主动分享短预览（重启恢复后供面板「分享记录」展示）。 */
  readonly preview?: string;
}

export interface OutboxOptions {
  readonly endpointId?: EndpointId;
  readonly transportRole?: TransportRole;
  readonly now?: () => number;
  /** 实际发送实现（通常由端点适配器提供：transport HTTP action 或 provider.send）。 */
  readonly send: (intent: OutboundIntent) => Promise<EndpointActionOutcome>;
  /** 容量上限（保留最近 N 条，默认 1000）。 */
  readonly capacity?: number;
  /** send 抛异常时的兜底分类（默认按 connection-lost 处理）。 */
  readonly onSendError?: (error: unknown, intent: OutboundIntent) => UncertaintyReason;
  /**
   * 持久化后端。省略时用内存实现（**仅测试/禁用持久化时**）——生产必须传 JSONL store，
   * 否则 `uncertain` 会随重启消失（lead 的硬要求）。
   */
  readonly store?: OutboxStore;
  /** 落盘失败回调：不许静默，诊断页要能看到"outbox 未能落盘"。 */
  readonly onPersistError?: (error: unknown, record: OutboxRecord) => void;
  /**
   * 端点 → 平台的反查源（`endpoint-registry`）。回执上没有 `platform` 字段（契约如此），
   * 所以按平台过滤出站记录只能靠注册表反查 —— 这是 `OutboundReceiptFilter.platform` 的唯一实现路径。
   */
  readonly registry?: { readonly platformOf: (endpointId: string) => Platform | undefined };
}

/** 出站记录过滤器（与面板 `OutboundReceiptFilter` 对齐）。 */
export interface OutboundReceiptFilterInput {
  readonly platform?: Platform;
  readonly endpointId?: string;
  readonly state?: OutboundState;
}

export interface OutboxStats {
  readonly total: number;
  readonly queued: number;
  readonly sending: number;
  readonly acked: number;
  readonly failed: number;
  readonly uncertain: number;
  /** 启动时从持久化恢复的记录数。 */
  readonly restored: number;
  /** 落盘失败次数（大于 0 说明持久化不可靠，能力要降级）。 */
  readonly persistErrors: number;
  /** 持久化位置（`:memory:` 表示未持久化）。 */
  readonly store: string;
}

export interface Outbox {
  /** 入队（幂等）。返回是否新入队。 */
  enqueue(intent: OutboundIntent): { readonly accepted: boolean; readonly state: OutboundState };
  /** 发送一条（按 intentKey）。 */
  dispatch(intentKey: string): Promise<OutboundReceipt>;
  /** 发送全部 queued。 */
  dispatchQueued(canDispatch?: (intent: OutboundIntent) => boolean): Promise<readonly OutboundReceipt[]>;
  get(intentKey: string): OutboxEntry | undefined;
  list(): readonly OutboxEntry[];
  /** 诊断页专用：所有未决（`uncertain`）的出站记录；可按平台/端点过滤。 */
  unresolved(filter?: OutboundReceiptFilterInput): readonly OutboxEntry[];
  stats(): OutboxStats;
  /** `uncertain` 是否还能重试（答案恒为 false，直到核对完成）。 */
  canRetry(intentKey: string): boolean;
  /** 核对完成后回填结论：uncertain → acked / failed。返回是否命中未决记录。 */
  resolveUncertain(intentKey: string, state: 'acked' | 'failed', note?: string): boolean;
  subscribe(listener: (receipt: OutboundReceipt) => void): () => void;
}

function toIso(ms: number): IsoTime {
  return new Date(ms).toISOString();
}

/**
 * 传输结果 → 出站状态的唯一映射（写死，别在各处再判一遍）。
 */
export function mapOutcomeToState(outcome: EndpointActionOutcome): {
  readonly state: OutboundState;
  readonly uncertaintyReason?: UncertaintyReason;
} {
  switch (outcome.kind) {
    case 'ok':
      // 只有拿到非空 data（发送类 action 通常是 {message_id}）才算 acked
      return { state: 'acked' };
    case 'ok-but-empty':
      return { state: 'uncertain', uncertaintyReason: 'no-envelope' };
    case 'failed':
      // 明确失败：请求要么没发出（unreachable），要么端点明确拒绝（鉴权/业务/5xx/非法 action）
      return { state: 'failed' };
    case 'uncertain':
      switch (outcome.uncertainReason) {
        case 'timeout':
          return { state: 'uncertain', uncertaintyReason: 'timeout' };
        case 'connection-reset':
          return { state: 'uncertain', uncertaintyReason: 'connection-lost' };
        case 'bad-envelope':
          return { state: 'uncertain', uncertaintyReason: 'no-envelope' };
        default:
          return { state: 'uncertain', uncertaintyReason: 'unknown' };
      }
    default:
      return { state: 'uncertain', uncertaintyReason: 'unknown' };
  }
}

export function createOutbox(options: OutboxOptions): Outbox {
  const now = options.now ?? Date.now;
  const capacity = options.capacity ?? 1000;
  const order: string[] = [];
  const entries = new Map<string, OutboxEntry>();
  const listeners = new Set<(receipt: OutboundReceipt) => void>();

  const notify = (receipt: OutboundReceipt): void => {
    for (const listener of [...listeners]) {
      try {
        listener(receipt);
      } catch {
        // 监听器异常隔离（§03.7）
      }
    }
  };

  const store = options.store ?? createMemoryOutboxStore();
  let appendCount = 0;
  let restoredCount = 0;
  let persistErrors = 0;

  const extractPreview = (intent: OutboundIntent, existing?: string): string | undefined => {
    if (existing !== undefined && existing.trim() !== '') return existing.trim().slice(0, 120);
    if (intent.producedBy !== 'proactive' && !intent.intentKey.startsWith('share:')) return undefined;
    const text = intent.segments
      .map((seg) => {
        if (typeof seg.normalized?.text === 'string' && seg.normalized.text.length > 0) return seg.normalized.text;
        const rawText = seg.raw?.['text'];
        if (typeof rawText === 'string' && rawText.length > 0) return rawText;
        const data = seg.raw?.['data'];
        if (typeof data === 'object' && data !== null && typeof (data as Record<string, unknown>)['text'] === 'string') {
          return String((data as Record<string, unknown>)['text']);
        }
        return '';
      })
      .filter(Boolean)
      .join(' ')
      .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    return text.length > 0 ? text.slice(0, 120) : undefined;
  };

  const toRecord = (entry: OutboxEntry): OutboxRecord => {
    const { intent, receipt } = entry;
    // 只有"还没发出"的记录保留段内容（重启后要能续发）；终态与未决记录只留摘要，
    // 避免把出站正文当诊断日志长期留在盘上（§13.5）。
    const keepPayload = receipt.state === 'queued' || receipt.state === 'sending';
    const preview = extractPreview(intent, entry.preview);
    return {
      v: OUTBOX_RECORD_VERSION,
      intentKey: intent.intentKey,
      state: receipt.state,
      endpointId: receipt.endpointId,
      transportRole: receipt.transportRole,
      platformRetcode: receipt.platformRetcode,
      platformMessage: receipt.platformMessage,
      uncertaintyReason: receipt.uncertaintyReason,
      attempts: receipt.attempts,
      updatedAt: receipt.updatedAt,
      intent: {
        platform: intent.platform,
        conversationId: intent.conversationId,
        targetContactId: intent.targetContactId,
        producedBy: intent.producedBy,
        createdAt: intent.createdAt,
        notBefore: intent.notBefore,
        segmentCount: intent.segments.length,
        ...(preview === undefined ? {} : { preview }),
        replyTo: intent.replyTo,
      },
      payload: keepPayload ? { segments: intent.segments } : undefined,
    };
  };

  const persist = (entry: OutboxEntry): void => {
    const record = toRecord(entry);
    try {
      store.append(record);
      appendCount += 1;
      if (appendCount > capacity * 2) {
        // 行数膨胀到 2 倍容量时压缩一次（低频，不是每写必压缩）
        store.rewrite([...entries.values()].map(toRecord));
        appendCount = 0;
      }
    } catch (error) {
      persistErrors += 1;
      options.onPersistError?.(error, record);
    }
  };

  const recordToReceipt = (record: OutboxRecord): OutboundReceipt => ({
    intentKey: record.intentKey,
    state: record.state,
    endpointId: record.endpointId as OutboundReceipt['endpointId'],
    transportRole: record.transportRole as OutboundReceipt['transportRole'],
    platformRetcode: record.platformRetcode,
    platformMessage: record.platformMessage,
    uncertaintyReason: record.uncertaintyReason as OutboundReceipt['uncertaintyReason'],
    attempts: record.attempts,
    updatedAt: record.updatedAt,
  });

  const recordToIntent = (record: OutboxRecord): OutboundIntent => ({
    intentKey: record.intentKey,
    platform: record.intent.platform as OutboundIntent['platform'],
    conversationId: record.intent.conversationId as OutboundIntent['conversationId'],
    targetContactId: record.intent.targetContactId as OutboundIntent['targetContactId'],
    segments: (record.payload?.segments ?? []) as OutboundIntent['segments'],
    replyTo: record.intent.replyTo as OutboundIntent['replyTo'],
    producedBy: record.intent.producedBy,
    createdAt: record.intent.createdAt,
    notBefore: record.intent.notBefore,
  });

  /** 启动恢复：只重建记录，**绝不发送**（尤其 `uncertain` 必须原样保留，等人工核对）。 */
  const restore = (): void => {
    let read;
    try {
      read = store.readAll();
    } catch (error) {
      persistErrors += 1;
      options.onPersistError?.(error, { v: OUTBOX_RECORD_VERSION, intentKey: '(read-all)', state: 'queued', attempts: 0, updatedAt: toIso(now()), intent: { platform: '', conversationId: '', producedBy: 'outbox', createdAt: toIso(now()), segmentCount: 0 } });
      return;
    }
    const latest = new Map<string, OutboxRecord>();
    for (const record of read.records) latest.set(record.intentKey, record);
    for (const record of latest.values()) {
      if (entries.has(record.intentKey)) continue;
      order.push(record.intentKey);
      entries.set(record.intentKey, {
        intent: recordToIntent(record),
        receipt: recordToReceipt(record),
        terminal: record.state === 'acked' || record.state === 'failed',
        restored: true,
        ...(typeof record.intent.preview === 'string' && record.intent.preview.length > 0 ? { preview: record.intent.preview } : {}),
      });
    }
    while (order.length > capacity) {
      const dropped = order.shift();
      if (dropped !== undefined) entries.delete(dropped);
    }
    restoredCount = latest.size;
  };

  const put = (entry: OutboxEntry): void => {
    const preview = extractPreview(entry.intent, entry.preview);
    const normalized: OutboxEntry = preview === undefined ? entry : { ...entry, preview };
    if (!entries.has(normalized.intent.intentKey)) order.push(normalized.intent.intentKey);
    entries.set(normalized.intent.intentKey, normalized);
    while (order.length > capacity) {
      const dropped = order.shift();
      if (dropped !== undefined) entries.delete(dropped);
    }
    persist(normalized);
    notify(normalized.receipt);
  };

  const makeReceipt = (
    intent: OutboundIntent,
    state: OutboundState,
    input: {
      readonly attempts: number;
      readonly outcome?: EndpointActionOutcome;
      readonly uncertaintyReason?: UncertaintyReason;
      readonly note?: string;
    },
  ): OutboundReceipt => {
    const outcome = input.outcome;
    return {
      intentKey: intent.intentKey,
      state,
      endpointId: options.endpointId,
      transportRole: options.transportRole,
      platformRetcode: outcome?.retcode ?? undefined,
      platformMessage: outcome?.failure?.message ?? input.note,
      uncertaintyReason: input.uncertaintyReason,
      attempts: input.attempts,
      updatedAt: toIso(now()),
    };
  };

  const api: Outbox = {
    enqueue(intent) {
      const existing = entries.get(intent.intentKey);
      if (existing !== undefined) {
        return { accepted: false, state: existing.receipt.state };
      }
      const receipt = makeReceipt(intent, 'queued', { attempts: 0 });
      put({ intent, receipt, terminal: false });
      return { accepted: true, state: 'queued' };
    },

    async dispatch(intentKey) {
      const entry = entries.get(intentKey);
      if (entry === undefined) {
        throw new Error(`未知 intentKey：${intentKey}`);
      }
      if (entry.receipt.state === 'acked' || entry.receipt.state === 'failed') {
        return entry.receipt;
      }
      if (entry.receipt.state === 'uncertain') {
        // 未决记录禁止自动重发（§04.8）
        return entry.receipt;
      }

      const attempts = entry.receipt.attempts + 1;
      put({
        intent: entry.intent,
        receipt: makeReceipt(entry.intent, 'sending', { attempts }),
        terminal: false,
      });

      let outcome: EndpointActionOutcome;
      try {
        outcome = await options.send(entry.intent);
      } catch (error) {
        const reason = options.onSendError?.(error, entry.intent) ?? 'connection-lost';
        const receipt = makeReceipt(entry.intent, 'uncertain', {
          attempts,
          uncertaintyReason: reason,
          note: '发送实现抛异常，结果不确定',
        });
        put({ intent: entry.intent, receipt, terminal: false });
        return receipt;
      }

      const mapped = mapOutcomeToState(outcome);
      const receipt = makeReceipt(entry.intent, mapped.state, {
        attempts,
        outcome,
        uncertaintyReason: mapped.uncertaintyReason,
      });
      put({ intent: entry.intent, receipt, terminal: mapped.state === 'acked' || mapped.state === 'failed' });
      return receipt;
    },

    async dispatchQueued(canDispatch) {
      const queuedKeys = [...entries.values()]
        .filter((entry) => entry.receipt.state === 'queued')
        .map((entry) => entry.intent.intentKey);
      const receipts: OutboundReceipt[] = [];
      for (const key of queuedKeys) {
        const entry = entries.get(key);
        if (entry?.receipt.state !== 'queued' || canDispatch?.(entry.intent) === false) continue;
        receipts.push(await api.dispatch(key));
      }
      return receipts;
    },

    get(intentKey) {
      return entries.get(intentKey);
    },

    list() {
      return [...order].map((key) => entries.get(key)).filter((entry): entry is OutboxEntry => entry !== undefined);
    },

    unresolved(filter) {
      const uncertain = [...entries.values()].filter((entry) => entry.receipt.state === 'uncertain');
      if (filter === undefined) return uncertain;
      if (filter.platform !== undefined && options.registry === undefined) {
        // 明确报错而不是静默返回空：面板会以为"没有未决投递"，而实际可能是没接注册表
        throw new Error('按 platform 过滤未决出站记录需要提供 registry（endpointId → platform 反查）');
      }
      return uncertain.filter((entry) => {
        if (filter.endpointId !== undefined && entry.receipt.endpointId !== filter.endpointId) return false;
        if (filter.platform !== undefined) {
          const endpointId = entry.receipt.endpointId;
          if (endpointId === undefined) return false;
          return options.registry?.platformOf(endpointId) === filter.platform;
        }
        return true;
      });
    },

    stats() {
      const stats = { total: entries.size, queued: 0, sending: 0, acked: 0, failed: 0, uncertain: 0 };
      for (const entry of entries.values()) {
        switch (entry.receipt.state) {
          case 'queued':
            stats.queued += 1;
            break;
          case 'sending':
            stats.sending += 1;
            break;
          case 'acked':
            stats.acked += 1;
            break;
          case 'failed':
            stats.failed += 1;
            break;
          case 'uncertain':
            stats.uncertain += 1;
            break;
        }
      }
      return {
        ...stats,
        restored: restoredCount,
        persistErrors,
        store: store.describe(),
      };
    },

    canRetry(intentKey) {
      const entry = entries.get(intentKey);
      if (entry === undefined) return false;
      // uncertain：禁止自动重试；queued 允许（还没发过）；acked/failed 不重试
      return entry.receipt.state === 'queued';
    },

    resolveUncertain(intentKey, state, note) {
      const entry = entries.get(intentKey);
      if (entry === undefined) return false;
      if (entry.receipt.state !== 'uncertain') return false;
      const receipt: OutboundReceipt = {
        ...entry.receipt,
        state,
        uncertaintyReason: undefined,
        platformMessage: note ?? entry.receipt.platformMessage,
        updatedAt: toIso(now()),
      };
      put({ intent: entry.intent, receipt, terminal: true });
      return true;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  // 先恢复历史记录（不发送、不通知），再返回给调用方
  restore();
  return api;
}
