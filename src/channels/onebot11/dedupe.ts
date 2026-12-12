/**
 * 幂等键去重窗口（§04.7 去重）。
 *
 * 为什么必须有这一层：NapCat/SnowLuma 都可能把同一事件投递多次（多适配器同时在线、WS 重连重放、
 * HTTP 上报重试）。契约要求"同一 `dedupeKey` 的重复投递必须被幂等吸收"（不重复回复、不重复写记忆），
 * 而去重键由通道层给出、跨模块稳定（见 `event-parser.ts` 的键构成）。
 *
 * 语义：
 * - 首次出现 → `accepted: true`；
 * - 窗口内再次出现 → `accepted: false` 并给出首次时间与重复次数（诊断页要显示"这条被判重了几次"）；
 * - 超过 `ttlMs` 后允许再次接受（**不是永远记住**：NapCat 的 message_id 会因 LRU 重用场景变化，
 *   长期表会无限增长；窗口长度应与"重连/重放的最坏间隔"匹配，默认 10 分钟）。
 *
 * 失败语义：不抛异常；容量满时按插入顺序淘汰最旧键并计数（`evicted`），不淘汰当前键。
 */

export interface DedupeOptions {
  /** 窗口长度，毫秒。默认 10 分钟。 */
  readonly ttlMs?: number;
  /** 最多保留多少键。默认 5000。 */
  readonly capacity?: number;
  readonly now?: () => number;
}

export type DedupeDecision =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly firstSeenAt: number; readonly duplicateCount: number };

export interface DedupeStats {
  readonly accepted: number;
  readonly duplicates: number;
  readonly evicted: number;
  readonly size: number;
}

export interface DedupeWindow {
  accept(key: string): DedupeDecision;
  /** 主动清理过期键（可选；`accept` 内部也会清理）。 */
  prune(): number;
  stats(): DedupeStats;
  /** 测试与诊断用：某键是否仍在窗口内。 */
  has(key: string): boolean;
}

interface Entry {
  firstSeenAt: number;
  lastSeenAt: number;
  count: number;
}

export function createDedupeWindow(options: DedupeOptions = {}): DedupeWindow {
  const ttlMs = options.ttlMs ?? 10 * 60 * 1000;
  const capacity = options.capacity ?? 5000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  let accepted = 0;
  let duplicates = 0;
  let evicted = 0;

  const prune = (): number => {
    const threshold = now() - ttlMs;
    let removed = 0;
    for (const [key, entry] of entries) {
      if (entry.lastSeenAt < threshold) {
        entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  };

  return {
    accept(key) {
      const at = now();
      const existing = entries.get(key);
      if (existing !== undefined && at - existing.lastSeenAt < ttlMs) {
        existing.count += 1;
        existing.lastSeenAt = at;
        duplicates += 1;
        return { accepted: false, firstSeenAt: existing.firstSeenAt, duplicateCount: existing.count };
      }
      // 放进去之前清理一次，避免长跑时无限增长
      if (entries.size >= capacity) {
        prune();
        while (entries.size >= capacity) {
          const oldest = entries.keys().next();
          if (oldest.done === true) break;
          entries.delete(oldest.value);
          evicted += 1;
        }
      }
      entries.set(key, { firstSeenAt: at, lastSeenAt: at, count: 1 });
      accepted += 1;
      return { accepted: true };
    },
    prune,
    stats() {
      return { accepted, duplicates, evicted, size: entries.size };
    },
    has(key) {
      const entry = entries.get(key);
      if (entry === undefined) return false;
      return now() - entry.lastSeenAt < ttlMs;
    },
  };
}
