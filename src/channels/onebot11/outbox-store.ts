/**
 * Outbox 持久化（JSONL，append-only）。
 *
 * 为什么必须持久化（lead 的硬要求，也是本项目最不能错的地方）：
 * `uncertain`（发送结果不确定）这个状态**一旦重启就消失**，面板就会告诉用户"没发出去"，
 * 而消息可能已经发了。所以 outbox 的每条状态变更都要落盘，重启后：
 * - `uncertain` 项必须还在，并且**不许自动重发**（要人工或策略确认）；
 * - `queued` 项可以续发（它还没发过），因此要把**段内容**一起存下来；
 * - `acked` / `failed` 只留摘要，不保留正文（§13.5：默认不把聊天全文当诊断日志）。
 *
 * 为什么选 JSONL 而不是 SQLite：
 * - outbox 是"事件流"性质，写入频率低（每条出站一次），append-only 天然崩溃安全；
 * - 尾部半行（进程被杀）可以整行丢弃，不影响前面已确认的记录；
 * - 记忆模块有自己的 SQLite 库与迁移体系（§09.5 / §13.3），outbox 混进去会造成两个模块抢同一个库、
 *   迁移互相阻塞。分开存也让"备份恢复"边界清楚（§13.6）。
 *
 * 失败语义：写盘失败**不能静默**——`append` 抛错由调用方转成告警（诊断页要能看到"outbox 未能落盘"）；
 * 读回时坏行丢弃并计数（`readAll()` 的第二个返回值），不因为一行坏了就丢掉整个 outbox。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { OutboundState } from '../../contracts/events.ts';

/** 持久化记录版本号（未来字段变更时用来迁移/忽略旧行）。 */
export const OUTBOX_RECORD_VERSION = 1;

/** 意图摘要：不含正文，用于重启后在面板上仍能说清"这是发给谁的哪条"。 */
export interface PersistedIntentSummary {
  readonly platform: string;
  readonly conversationId: string;
  readonly targetContactId?: string;
  readonly producedBy: string;
  readonly createdAt: string;
  readonly notBefore?: string;
  /** 段数（不存正文）。 */
  readonly segmentCount: number;
  /** 仅主动分享保留短脱敏预览（≤120 字），供面板「分享记录」展示。 */
  readonly preview?: string;
  /** 引用关系（本地消息 id 弱引用）。 */
  readonly replyTo?: string;
}

/** 仅 `queued` / `sending` 记录保留段内容，保证重启后还能续发。 */
export interface PersistedIntentPayload {
  readonly segments: readonly unknown[];
}

export interface OutboxRecord {
  readonly v: number;
  readonly intentKey: string;
  readonly state: OutboundState;
  readonly endpointId?: string;
  readonly transportRole?: string;
  readonly platformRetcode?: number;
  readonly platformMessage?: string;
  readonly uncertaintyReason?: string;
  readonly attempts: number;
  readonly updatedAt: string;
  readonly intent: PersistedIntentSummary;
  readonly payload?: PersistedIntentPayload;
}

export interface OutboxReadResult {
  readonly records: readonly OutboxRecord[];
  /** 被丢弃的坏行数（截断、非 JSON、版本不认）。 */
  readonly corruptLines: number;
}

export interface OutboxStore {
  /** 追加一条记录（一行 JSON）。 */
  append(record: OutboxRecord): void;
  /** 读回全部记录（按写入顺序）并报告坏行数。 */
  readAll(): OutboxReadResult;
  /** 原子重写（compact 用：临时文件 + rename）。 */
  rewrite(records: readonly OutboxRecord[]): void;
  /** 落盘位置（诊断页展示；内存实现返回 `:memory:`）。 */
  describe(): string;
}

/** 最小文件系统接口（便于测试注入内存实现，不写真实文件）。 */
export interface FsLike {
  appendFileSync(path: string, data: string, encoding: 'utf8'): void;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string, encoding: 'utf8'): void;
  mkdirSync(path: string, options: { recursive: true }): void;
  existsSync(path: string): boolean;
  renameSync(from: string, to: string): void;
}

const nodeFs: FsLike = {
  appendFileSync: (path, data, encoding) => appendFileSync(path, data, encoding),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  writeFileSync: (path, data, encoding) => writeFileSync(path, data, encoding),
  mkdirSync: (path, options) => {
    mkdirSync(path, options);
  },
  existsSync: (path) => existsSync(path),
  renameSync: (from, to) => renameSync(from, to),
};

/** JSONL 实现。 */
export function createJsonlOutboxStore(options: { readonly filePath: string; readonly fs?: FsLike }): OutboxStore {
  const filePath = options.filePath;
  const fs = options.fs ?? nodeFs;

  const ensureDir = (): void => {
    const dir = dirname(filePath);
    if (dir !== '' && dir !== '.') fs.mkdirSync(dir, { recursive: true });
  };

  return {
    append(record) {
      ensureDir();
      fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
    },
    readAll() {
      if (!fs.existsSync(filePath)) return { records: [], corruptLines: 0 };
      const text = fs.readFileSync(filePath, 'utf8');
      const records: OutboxRecord[] = [];
      let corruptLines = 0;
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') continue;
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (
            parsed !== null &&
            typeof parsed === 'object' &&
            (parsed as { v?: unknown }).v === OUTBOX_RECORD_VERSION &&
            typeof (parsed as { intentKey?: unknown }).intentKey === 'string'
          ) {
            records.push(parsed as OutboxRecord);
          } else {
            corruptLines += 1;
          }
        } catch {
          // 尾部截断行（进程被杀）与真正的坏行都走这里：丢弃并计数，不抛错
          corruptLines += 1;
        }
      }
      return { records, corruptLines };
    },
    rewrite(records) {
      ensureDir();
      const tmp = `${filePath}.tmp`;
      const text = records.map((record) => JSON.stringify(record)).join('\n');
      fs.writeFileSync(tmp, text === '' ? '' : `${text}\n`, 'utf8');
      fs.renameSync(tmp, filePath);
    },
    describe() {
      return filePath;
    },
  };
}

/** 内存实现（测试/禁用持久化时用；`describe()` 返回 `:memory:` 便于日志区分）。 */
export function createMemoryOutboxStore(): OutboxStore {
  const lines: string[] = [];
  return {
    append(record) {
      lines.push(JSON.stringify(record));
    },
    readAll() {
      const records: OutboxRecord[] = [];
      let corruptLines = 0;
      for (const line of lines) {
        try {
          records.push(JSON.parse(line) as OutboxRecord);
        } catch {
          corruptLines += 1;
        }
      }
      return { records, corruptLines };
    },
    rewrite(records) {
      lines.length = 0;
      for (const record of records) lines.push(JSON.stringify(record));
    },
    describe() {
      return ':memory:';
    },
  };
}
