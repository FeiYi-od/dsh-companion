/**
 * 会话内有序队列 + 防抖合批（§04.7 乱序 / 防抖合批；§05.11 各会话独立队列）。
 *
 * 为什么要这一层：
 * - 传输不保证跨连接有序，同一会话的两条消息可能后发先到（fixtures 里 C-*-10a/10b 就是这个场景）；
 * - 连续几条短消息应当合批成一轮上下文，而不是每条都触发一次模型调用（防抖 2s，与参考实现一致）。
 *
 * 规则（写死）：
 * 1. **按 `occurredAt` 升序出队**，不是按到达顺序；
 * 2. 到达时间早于"该会话已输出上界"的事件标 `late`（不丢弃、不提前打断当前批），
 *    通过 `onLate` 上报，由上层决定是否把它回填进上下文；
 * 3. 一个会话一个队列，跨会话不排序（§05.11 各会话独立队列，避免群聊阻塞私聊）；
 * 4. 合批窗口到期就 flush，只取前 `maxBatchSize` 条，剩下的继续排队（不死循环）。
 *
 * 失败语义：`onBatch` 抛异常被吞掉并计数，不能因为一个消费者报错把队列卡死（§03.7 异常隔离）。
 */

import type { ConversationId } from '../../contracts/common.ts';
import type { EventEnvelope } from '../../contracts/events.ts';

export interface IngressQueueOptions {
  /** 合批窗口，毫秒。默认 2000。 */
  readonly batchWindowMs?: number;
  /** 单批最多几条。默认 50。 */
  readonly maxBatchSize?: number;
  readonly now?: () => number;
  readonly setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeoutImpl?: (handle: unknown) => void;
  readonly onBatch: (batch: readonly EventEnvelope[]) => void;
  /** 迟到事件回调（lagMs = 已输出上界 - 事件时间）。 */
  readonly onLate?: (envelope: EventEnvelope, lagMs: number) => void;
  /** 批次处理抛错回调（默认静默计数）。 */
  readonly onBatchError?: (error: unknown, batch: readonly EventEnvelope[]) => void;
}

export interface IngressQueueStats {
  readonly conversations: number;
  readonly pending: number;
  readonly late: number;
  readonly flushed: number;
  readonly batchErrors: number;
}

export interface IngressQueue {
  /** 入队；返回是否被判为迟到。 */
  push(envelope: EventEnvelope): { readonly late: boolean };
  /** 立刻 flush 所有会话（停机/测试用）。 */
  flushAll(): void;
  stats(): IngressQueueStats;
  /** 清掉所有定时器（卸载时必须调用，否则残留定时器会被 §14「DSH 生命周期」验收抓出来）。 */
  dispose(): void;
}

interface QueueState {
  readonly items: EventEnvelope[];
  timer: unknown;
}

function toMs(iso: string): number {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : 0;
}

export function createIngressQueue(options: IngressQueueOptions): IngressQueue {
  const batchWindowMs = options.batchWindowMs ?? 2000;
  const maxBatchSize = options.maxBatchSize ?? 50;
  const setTimeoutImpl =
    options.setTimeoutImpl ?? ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown);
  const clearTimeoutImpl = options.clearTimeoutImpl ?? ((handle: unknown) => clearTimeout(handle as never));
  const queues = new Map<ConversationId, QueueState>();
  /**
   * 每个会话"已输出的事件时间上界"。
   *
   * 必须与队列分开保存：队列 flush 完会被删掉（省内存），但上界要留着，
   * 否则下一条迟到事件会被误判成按时到达（fixtures C-10 就是这条）。
   */
  const upperBounds = new Map<ConversationId, number>();
  let lateCount = 0;
  let flushedCount = 0;
  let batchErrors = 0;

  const flushOne = (conversationId: ConversationId, state: QueueState): void => {
    state.timer = null;
    if (state.items.length === 0) {
      queues.delete(conversationId);
      return;
    }
    const batch = state.items.splice(0, maxBatchSize);
    let upper = upperBounds.get(conversationId) ?? 0;
    for (const envelope of batch) upper = Math.max(upper, toMs(envelope.occurredAt));
    upperBounds.set(conversationId, upper);
    flushedCount += 1;

    try {
      options.onBatch(batch);
    } catch (error) {
      batchErrors += 1;
      options.onBatchError?.(error, batch);
    }

    if (state.items.length > 0) {
      state.timer = setTimeoutImpl(() => flushOne(conversationId, state), batchWindowMs);
      return;
    }
    queues.delete(conversationId);
  };

  return {
    push(envelope) {
      const conversationId = envelope.conversationId;
      let state = queues.get(conversationId);
      if (state === undefined) {
        state = { items: [], timer: null };
        queues.set(conversationId, state);
      }

      const at = toMs(envelope.occurredAt);
      const upper = upperBounds.get(conversationId) ?? 0;
      const late = upper > 0 && at < upper;
      if (late) {
        lateCount += 1;
        options.onLate?.(envelope, upper - at);
      }

      // 升序插入（稳定：同时间戳按到达顺序）
      let index = state.items.length;
      for (let i = 0; i < state.items.length; i += 1) {
        const existing = state.items[i];
        if (existing !== undefined && toMs(existing.occurredAt) > at) {
          index = i;
          break;
        }
      }
      state.items.splice(index, 0, envelope);

      if (state.timer === null) {
        const target = state;
        state.timer = setTimeoutImpl(() => flushOne(conversationId, target), batchWindowMs);
      }
      return { late };
    },
    flushAll() {
      for (const [conversationId, state] of [...queues.entries()]) {
        if (state.timer !== null) {
          clearTimeoutImpl(state.timer);
          state.timer = null;
        }
        flushOne(conversationId, state);
        // flushOne 可能因为剩余条目重新安排了定时器；这里强制清掉并继续下一次循环
        const rest = queues.get(conversationId);
        if (rest !== undefined && rest.timer !== null) {
          clearTimeoutImpl(rest.timer);
          rest.timer = null;
          flushOne(conversationId, rest);
        }
      }
    },
    stats() {
      let pending = 0;
      for (const state of queues.values()) pending += state.items.length;
      return {
        conversations: queues.size,
        pending,
        late: lateCount,
        flushed: flushedCount,
        batchErrors,
      };
    },
    dispose() {
      for (const state of queues.values()) {
        if (state.timer !== null) clearTimeoutImpl(state.timer);
        state.timer = null;
      }
      queues.clear();
      upperBounds.clear();
    },
  };
}
