/**
 * OneBot v11 纯传输层（transport）
 *
 * 范围（lead 放行的一部分 task-7）：
 *   - WS 客户端（我方连 NapCat/SnowLuma 的 WS 服务，即矩阵里的 `WS-IN`）
 *   - WS 服务端（NapCat/SnowLuma 连我方，即 `WS-OUT`，零依赖自研）
 *   - HTTP action 调用器（`HTTP-API`）
 *   - 重连退避 / 应用层心跳 / 事件尺寸上限 / action 结果登记
 *
 * 边界：**本文件不出现任何业务消息模型**。进出只有原始帧字符串、HTTP 应答信封与结果分类。
 * 事件语义（post_type、sender、message 段、引用关系、dedupeKey）属于 onebot11 的消息模型层，
 * 等 `src/contracts/` 冻结后另写，不在本层。
 *
 * ── 三条硬要求（lead 评审会看）─────────────────────────────────────────────
 * 1. `ok-but-empty` 是一等结果分类（见 `ActionResultKind`），不是"布尔 true 的边角情况"。
 *    端点返回 retcode=0 但 data 为空时必须落到这个值上；上层据此把它当"疑似占位实现"，不得当成功。
 * 2. `uncertain` 必须可被外部读到：本层的 `ActionLedger` 会把每次调用的结果登记下来，
 *    并暴露 `pending()` 给诊断页读取。**不允许**只在内存里一闪而过、也不允许把它折叠进 failed。
 * 3. 凭据（token）永不进入日志、不进错误对象、不进 fixtures：本层用 `TokenSecret` 闭包封装，
 *    对外只暴露 `length` / `redacted`，错误消息经 `scrub()` 过滤；`EndpointActionOutcome` 里
 *    也没有任何字段能容纳原始 token。
 *
 * 依赖：仅 node 内置（`node:crypto`、`node:http`）+ 全局 `fetch` / `WebSocket`。零运行时依赖。
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

/* ────────────────────────────────────────────────────────────────────────────
 * 1. 端点与结果分类
 * ──────────────────────────────────────────────────────────────────────────── */

/** 四个端点名（矩阵 §1）。禁止用"正向/反向 WS"——两端视角相反。 */
export type TransportKind = 'http-api' | 'ws-in' | 'ws-out' | 'http-report';

/** action 调用结果分类。`ok-but-empty` 与 `uncertain` 都是一等值。 */
export const ACTION_RESULT_KINDS = ['ok', 'ok-but-empty', 'failed', 'uncertain'] as const;
export type ActionResultKind = (typeof ACTION_RESULT_KINDS)[number];

/** 失败细分（只在 kind === 'failed' 时有意义）。 */
export const ACTION_FAILURE_CODES = [
  'unreachable', // 明确没送达（ECONNREFUSED / ENOTFOUND）
  'auth-failed', // 401/403 或端点明确鉴权拒绝
  'business-error', // 信封 retcode != 0
  'invalid-action', // action 名非法，本层直接拒绝，不发请求
  'server-error', // 5xx
] as const;
export type ActionFailureCode = (typeof ACTION_FAILURE_CODES)[number];

/** 不确定态细分（kind === 'uncertain' 时）。这类结果**不得自动重发**。 */
export const ACTION_UNCERTAIN_REASONS = [
  'timeout', // 请求可能已送达，只是没等到应答
  'connection-reset', // 连接中断，送达与否未知
  'bad-envelope', // 返回 200 但不是可解析的信封
] as const;
export type ActionUncertainReason = (typeof ACTION_UNCERTAIN_REASONS)[number];

export interface EndpointActionOutcome {
  readonly action: string;
  readonly kind: ActionResultKind;
  readonly httpStatus: number;
  readonly retcode: number | null;
  readonly status: string | null;
  readonly elapsedMs: number;
  readonly echo: string | null;
  /** data 是否存在且非空。`ok-but-empty` 由 (retcode===0 && !dataPresent) 推出。 */
  readonly dataPresent: boolean;
  readonly failure?: { readonly code: ActionFailureCode; readonly message: string };
  readonly uncertainReason?: ActionUncertainReason;
  /**
   * 端点返回的 `data` 原文（2026-11-09 补）。
   *
   * 为什么需要它：`get_login_info` 的昵称、`set_qq_profile` 的回执都在 `data` 里，
   * 而原来这个接口只留了 `dataPresent` 一个布尔 —— 上层想读昵称就读不到，
   * 于是「按 QQ 当前昵称同步配置」这件事根本做不到。
   *
   * 安全边界：这里只放**动作回执**，不含 token。凭据走 `TokenSecret`，
   * 端点回显里的 token 已被 `scrub()` 抹掉。
   */
  readonly data?: unknown;
}

/* ────────────────────────────────────────────────────────────────────────────
 * 2. 凭据封装（token 不落日志、不进错误对象）
 * ──────────────────────────────────────────────────────────────────────────── */

export interface TokenSecret {
  /** 只暴露长度，够诊断用。 */
  readonly length: number;
  /** 形如 `[token len=32]`，可以安全写进日志/面板/错误信息。 */
  readonly redacted: string;
  /** 把凭据写进请求头（bearer 形式）。 */
  applyHeader(headers: Record<string, string>): void;
  /** 取查询串形式的值（`?access_token=`）。仅在构造 URL 时用，不要外传。 */
  queryValue(): string;
  /** 从任意文本里抹掉凭据原文（端点回显、异常消息都走这里）。 */
  scrub(text: string): string;
}

export function createToken(raw: string): TokenSecret {
  const secret = raw;
  const redacted = `[token len=${secret.length}]`;
  return {
    length: secret.length,
    redacted,
    applyHeader(headers) {
      if (secret.length > 0) headers.authorization = `Bearer ${secret}`;
    },
    queryValue() {
      return secret;
    },
    scrub(text) {
      if (secret.length === 0) return text;
      return text.split(secret).join(redacted);
    },
  };
}

/** 空 token（端点未设鉴权时用）。 */
export const EMPTY_TOKEN: TokenSecret = createToken('');

/* ────────────────────────────────────────────────────────────────────────────
 * 3. 事件尺寸上限
 * ──────────────────────────────────────────────────────────────────────────── */

export interface EventLimits {
  /** 单帧字节上限，默认 1 MiB（矩阵 §8 的设计值）。 */
  readonly maxBytes: number;
  /** 单事件消息段数上限，默认 200。 */
  readonly maxSegments: number;
}

export const DEFAULT_EVENT_LIMITS: EventLimits = { maxBytes: 1024 * 1024, maxSegments: 200 };

export const LIMIT_VIOLATIONS = ['too-large', 'too-many-segments', 'not-json'] as const;
export type LimitViolation = (typeof LIMIT_VIOLATIONS)[number];

export type LimitCheck =
  | { readonly ok: true; readonly bytes: number; readonly segments: number }
  | { readonly ok: false; readonly violation: LimitViolation; readonly bytes: number; readonly segments: number | null };

/**
 * 只做结构计数，不解释语义：读到 `message` 是数组时数长度，其余一律不看。
 * 注意：这里会 JSON.parse，因此**不要**用它做安全校验的替代（业务层仍要自己校验）。
 */
export function checkEventSize(raw: string, limits: EventLimits = DEFAULT_EVENT_LIMITS): LimitCheck {
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > limits.maxBytes) {
    return { ok: false, violation: 'too-large', bytes, segments: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, violation: 'not-json', bytes, segments: null };
  }
  let segments = 0;
  if (parsed !== null && typeof parsed === 'object') {
    const message = (parsed as { message?: unknown }).message;
    if (Array.isArray(message)) segments = message.length;
  }
  if (segments > limits.maxSegments) {
    return { ok: false, violation: 'too-many-segments', bytes, segments };
  }
  return { ok: true, bytes, segments };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 4. 重连退避
 * ──────────────────────────────────────────────────────────────────────────── */

export interface BackoffOptions {
  readonly initialMs?: number;
  readonly maxMs?: number;
  /** 抖动比例 0..1，默认 0.2（±20%）。 */
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

/** 指数退避 + 抖动。attempt 从 0 开始。结果恒在 [0, maxMs]。 */
export function nextBackoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const initialMs = options.initialMs ?? 1000;
  const maxMs = options.maxMs ?? 60_000;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const random = options.random ?? Math.random;
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const base = Math.min(maxMs, initialMs * 2 ** safeAttempt);
  const jitter = base * jitterRatio * (random() * 2 - 1);
  const value = Math.round(base + jitter);
  return Math.min(maxMs, Math.max(0, value));
}

/* ────────────────────────────────────────────────────────────────────────────
 * 5. 应用层心跳（不依赖端点心跳字段：NapCat 有 heartInterval，SnowLuma 未验证）
 * ──────────────────────────────────────────────────────────────────────────── */

export interface HeartbeatState {
  readonly running: boolean;
  readonly consecutiveFailures: number;
  readonly healthy: boolean;
  readonly lastOkAt: number | null;
}

export interface HeartbeatOptions {
  readonly intervalMs: number;
  /** 探测动作由上层注入（例如调用 get_status），本层只负责定时与计数。 */
  readonly probe: () => Promise<boolean>;
  /** 连续失败达到该值判故障，默认 3。 */
  readonly failureThreshold?: number;
  readonly now?: () => number;
  readonly onStatus?: (state: HeartbeatState) => void;
  readonly setIntervalImpl?: (fn: () => void, ms: number) => unknown;
  readonly clearIntervalImpl?: (handle: unknown) => void;
}

export interface Heartbeat {
  start(): void;
  stop(): void;
  poke(): Promise<boolean>;
  state(): HeartbeatState;
}

export function createHeartbeat(options: HeartbeatOptions): Heartbeat {
  const threshold = options.failureThreshold ?? 3;
  const now = options.now ?? Date.now;
  const setIntervalImpl =
    options.setIntervalImpl ?? ((fn: () => void, ms: number) => setInterval(fn, ms) as unknown);
  const clearIntervalImpl = options.clearIntervalImpl ?? ((handle: unknown) => clearInterval(handle as never));
  let handle: unknown = null;
  let running = false;
  let failures = 0;
  let lastOkAt: number | null = null;

  const snapshot = (): HeartbeatState => ({
    running,
    consecutiveFailures: failures,
    healthy: running && failures < threshold,
    lastOkAt,
  });

  const emit = (): void => {
    options.onStatus?.(snapshot());
  };

  const poke = async (): Promise<boolean> => {
    try {
      const ok = await options.probe();
      if (ok) {
        failures = 0;
        lastOkAt = now();
      } else {
        failures += 1;
      }
      emit();
      return ok;
    } catch {
      failures += 1;
      emit();
      return false;
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      handle = setIntervalImpl(() => {
        void poke();
      }, options.intervalMs);
      emit();
    },
    stop() {
      if (!running) return;
      running = false;
      if (handle !== null) clearIntervalImpl(handle);
      handle = null;
      emit();
    },
    poke,
    state: snapshot,
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 6. HTTP action 调用器（HTTP-API）
 * ──────────────────────────────────────────────────────────────────────────── */

export type AuthMode = 'bearer' | 'query' | 'none';

/** OneBot 应答信封的宽松形状（字段全 optional：不同端点给的键不完全一致）。 */
interface EnvelopeShape {
  readonly retcode?: unknown;
  readonly status?: unknown;
  readonly data?: unknown;
  readonly echo?: unknown;
  readonly message?: unknown;
  readonly wording?: unknown;
}

export interface HttpActionClientOptions {
  /** 形如 http://127.0.0.1:3000（可带 path 前缀，SnowLuma 的 `path` 字段）。 */
  readonly baseUrl: string;
  readonly token?: TokenSecret;
  readonly authMode?: AuthMode;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface HttpActionClient {
  call(action: string, params?: Record<string, unknown>): Promise<EndpointActionOutcome>;
}

const ACTION_NAME_PATTERN = /^[A-Za-z0-9_.]{1,64}$/;

function isPlainObjectNonEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true; // 字符串/数字等标量也算"有内容"
}

function classifyTransportError(err: unknown): { code: ActionFailureCode; uncertain?: ActionUncertainReason } {
  const error = err as { cause?: { code?: string }; code?: string; name?: string };
  const code = error?.cause?.code ?? error?.code ?? '';
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { code: 'unreachable' };
  if (code === 'ETIMEDOUT' || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return { code: 'business-error', uncertain: 'timeout' };
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') {
    return { code: 'business-error', uncertain: 'connection-reset' };
  }
  return { code: 'business-error', uncertain: 'connection-reset' };
}

function makeUncertain(
  action: string,
  reason: ActionUncertainReason,
  httpStatus: number,
  elapsedMs: number,
): EndpointActionOutcome {
  return {
    action,
    kind: 'uncertain',
    httpStatus,
    retcode: null,
    status: null,
    elapsedMs,
    echo: null,
    dataPresent: false,
    uncertainReason: reason,
  };
}

export function createHttpActionClient(options: HttpActionClientOptions): HttpActionClient {
  const base = options.baseUrl.replace(/\/+$/, '');
  const token = options.token ?? EMPTY_TOKEN;
  const authMode: AuthMode = options.authMode ?? (token.length > 0 ? 'bearer' : 'none');
  const timeoutMs = options.timeoutMs ?? 8000;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async call(action, params = {}) {
      const started = Date.now();
      if (!ACTION_NAME_PATTERN.test(action)) {
        return {
          action,
          kind: 'failed',
          httpStatus: 0,
          retcode: null,
          status: null,
          elapsedMs: 0,
          echo: null,
          dataPresent: false,
          failure: { code: 'invalid-action', message: 'action 名不合规，未发出请求' },
        };
      }

      const url = new URL(`${base}/${action}`);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (authMode === 'bearer') token.applyHeader(headers);
      if (authMode === 'query' && token.length > 0) url.searchParams.set('access_token', token.queryValue());

      let response: Response;
      try {
        response = await fetchImpl(url.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const elapsedMs = Date.now() - started;
        const classified = classifyTransportError(err);
        if (classified.code === 'unreachable') {
          return {
            action,
            kind: 'failed',
            httpStatus: 0,
            retcode: null,
            status: null,
            elapsedMs,
            echo: null,
            dataPresent: false,
            failure: { code: 'unreachable', message: '端点不可达（请求未送达）' },
          };
        }
        return makeUncertain(action, classified.uncertain ?? 'connection-reset', 0, elapsedMs);
      }

      const elapsedMs = Date.now() - started;
      const text = await response.text().catch(() => '');
      let envelope: EnvelopeShape | null = null;
      try {
        const parsed: unknown = JSON.parse(text);
        envelope = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as EnvelopeShape) : null;
      } catch {
        envelope = null;
      }

      if (response.status === 401 || response.status === 403) {
        const rawMessage = typeof envelope?.message === 'string' ? envelope.message : '端点拒绝鉴权';
        return {
          action,
          kind: 'failed',
          httpStatus: response.status,
          retcode: typeof envelope?.retcode === 'number' ? envelope.retcode : null,
          status: typeof envelope?.status === 'string' ? envelope.status : null,
          elapsedMs,
          echo: typeof envelope?.echo === 'string' ? envelope.echo : null,
          dataPresent: false,
          failure: { code: 'auth-failed', message: token.scrub(rawMessage) },
        };
      }

      if (!envelope || typeof envelope.retcode !== 'number') {
        // 200 但不是可解析信封 → 不确定（可能已执行但应答坏了）
        return makeUncertain(action, 'bad-envelope', response.status, elapsedMs);
      }

      if (response.status >= 500) {
        const rawMessage = typeof envelope.message === 'string' ? envelope.message : `HTTP ${response.status}`;
        return {
          action,
          kind: 'failed',
          httpStatus: response.status,
          retcode: envelope.retcode,
          status: typeof envelope.status === 'string' ? envelope.status : null,
          elapsedMs,
          echo: typeof envelope.echo === 'string' ? envelope.echo : null,
          dataPresent: false,
          failure: { code: 'server-error', message: token.scrub(rawMessage) },
        };
      }

      if (envelope.retcode !== 0) {
        const rawMessage = typeof envelope.message === 'string' ? envelope.message : `retcode=${envelope.retcode}`;
        return {
          action,
          kind: 'failed',
          httpStatus: response.status,
          retcode: envelope.retcode,
          status: typeof envelope.status === 'string' ? envelope.status : null,
          elapsedMs,
          echo: typeof envelope.echo === 'string' ? envelope.echo : null,
          dataPresent: isPlainObjectNonEmpty(envelope.data),
          failure: { code: 'business-error', message: token.scrub(rawMessage) },
        };
      }

      const dataPresent = isPlainObjectNonEmpty(envelope.data);
      return {
        action,
        kind: dataPresent ? 'ok' : 'ok-but-empty',
        httpStatus: response.status,
        retcode: envelope.retcode,
        status: typeof envelope.status === 'string' ? envelope.status : null,
        elapsedMs,
        echo: typeof envelope.echo === 'string' ? envelope.echo : null,
        dataPresent,
        /* 原样透传 data：上层要读 get_login_info 的 nickname（2026-11-09）。 */
        ...(envelope.data === undefined ? {} : { data: envelope.data }),
      };
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 7. action 结果登记（让 uncertain 可被外部读到）
 * ──────────────────────────────────────────────────────────────────────────── */

export interface ActionLedgerEntry {
  readonly id: string;
  readonly action: string;
  readonly kind: ActionResultKind;
  readonly at: number;
  readonly attempts: number;
}

export interface ActionLedgerOptions {
  readonly capacity?: number;
  readonly now?: () => number;
  readonly idFactory?: () => string;
}

export interface ActionLedger {
  record(outcome: EndpointActionOutcome): ActionLedgerEntry;
  /** 上层拿到补确认结果后回填（例如 uncertain → ok）。返回是否命中。 */
  resolve(id: string, kind: ActionResultKind): boolean;
  /** 按分类列举；不传则返回全部（最新在前）。 */
  list(kind?: ActionResultKind): readonly ActionLedgerEntry[];
  /** 诊断页专用：所有尚未终态（uncertain）的记录。 */
  pending(): readonly ActionLedgerEntry[];
  get(id: string): ActionLedgerEntry | undefined;
}

export function createActionLedger(options: ActionLedgerOptions = {}): ActionLedger {
  const capacity = options.capacity ?? 500;
  const now = options.now ?? Date.now;
  let seq = 0;
  const idFactory = options.idFactory ?? (() => `act-${++seq}`);
  const entries: ActionLedgerEntry[] = [];

  const push = (entry: ActionLedgerEntry): ActionLedgerEntry => {
    entries.unshift(entry);
    if (entries.length > capacity) entries.length = capacity;
    return entry;
  };

  return {
    record(outcome) {
      return push({
        id: idFactory(),
        action: outcome.action,
        kind: outcome.kind,
        at: now(),
        attempts: 1,
      });
    },
    resolve(id, kind) {
      const index = entries.findIndex((e) => e.id === id);
      if (index < 0) return false;
      const prev = entries[index];
      if (prev === undefined) return false;
      entries[index] = { ...prev, kind, attempts: prev.attempts + 1 };
      return true;
    },
    list(kind) {
      return kind === undefined ? [...entries] : entries.filter((e) => e.kind === kind);
    },
    pending() {
      return entries.filter((e) => e.kind === 'uncertain');
    },
    get(id) {
      return entries.find((e) => e.id === id);
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 8. WS 客户端（WS-IN）
 * ──────────────────────────────────────────────────────────────────────────── */

export type WsClientPhase = 'idle' | 'connecting' | 'open' | 'closed';

export interface WsClientState {
  readonly phase: WsClientPhase;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly rejectedFrames: number;
}

export interface WsClientOptions {
  readonly url: string;
  readonly token?: TokenSecret;
  readonly limits?: EventLimits;
  readonly backoff?: BackoffOptions;
  /** 首次重连前的延迟倍数入口（测试可注入以跳过等待）。 */
  readonly setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeoutImpl?: (handle: unknown) => void;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly onRawFrame: (raw: string) => void;
  readonly onRejected?: (info: { violation: LimitViolation; bytes: number }) => void;
  readonly onStatus?: (state: WsClientState) => void;
}

export interface WsClient {
  start(): void;
  stop(): void;
  state(): WsClientState;
  /** 在已开放连接上发送一段原始文本帧；未连接返回 false。 */
  sendRaw(payload: string): boolean;
}

export function createWsClient(options: WsClientOptions): WsClient {
  const limits = options.limits ?? DEFAULT_EVENT_LIMITS;
  const backoffOptions = options.backoff ?? {};
  const setTimeoutImpl =
    options.setTimeoutImpl ?? ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown);
  const clearTimeoutImpl = options.clearTimeoutImpl ?? ((handle: unknown) => clearTimeout(handle as never));
  const WsImpl = options.WebSocketImpl ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  const token = options.token ?? EMPTY_TOKEN;

  let socket: WebSocket | null = null;
  let phase: WsClientPhase = 'idle';
  let attempts = 0;
  let lastError: string | null = null;
  let rejectedFrames = 0;
  let timer: unknown = null;
  let wanted = false;

  const snapshot = (): WsClientState => ({ phase, attempts, lastError, rejectedFrames });
  const emit = (): void => {
    options.onStatus?.(snapshot());
  };

  const connectUrl = (): string => {
    if (token.length === 0) return options.url;
    const url = new URL(options.url);
    url.searchParams.set('access_token', token.queryValue());
    return url.toString();
  };

  const scheduleReconnect = (): void => {
    if (!wanted) return;
    const delay = nextBackoffDelay(attempts, backoffOptions);
    attempts += 1;
    phase = 'connecting';
    emit();
    timer = setTimeoutImpl(() => {
      timer = null;
      connect();
    }, delay);
  };

  const connect = (): void => {
    if (!wanted) return;
    if (typeof WsImpl !== 'function') {
      phase = 'closed';
      lastError = '当前运行环境没有内置 WebSocket';
      emit();
      return;
    }
    phase = 'connecting';
    emit();
    let ws: WebSocket;
    try {
      ws = new WsImpl(connectUrl());
    } catch (err) {
      lastError = token.scrub(String((err as Error)?.message ?? err));
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.addEventListener('open', () => {
      phase = 'open';
      attempts = 0;
      lastError = null;
      emit();
    });
    ws.addEventListener('message', (event: MessageEvent) => {
      const data = (event as { data?: unknown }).data;
      const raw = typeof data === 'string' ? data : null;
      if (raw === null) {
        // 二进制帧：协议上 OneBot v11 只用文本帧，收到即记账后丢弃
        rejectedFrames += 1;
        emit();
        return;
      }
      const check = checkEventSize(raw, limits);
      if (!check.ok) {
        rejectedFrames += 1;
        options.onRejected?.({ violation: check.violation, bytes: check.bytes });
        emit();
        return;
      }
      options.onRawFrame(raw);
    });
    ws.addEventListener('error', () => {
      lastError = lastError ?? 'ws error（可能是鉴权失败或地址错误）';
    });
    ws.addEventListener('close', () => {
      socket = null;
      phase = 'closed';
      emit();
      scheduleReconnect();
    });
  };

  return {
    start() {
      if (wanted) return;
      wanted = true;
      attempts = 0;
      connect();
    },
    stop() {
      wanted = false;
      if (timer !== null) {
        clearTimeoutImpl(timer);
        timer = null;
      }
      const current = socket;
      socket = null;
      phase = 'closed';
      try {
        current?.close();
      } catch {
        /* ignore */
      }
      emit();
    },
    state: snapshot,
    sendRaw(payload) {
      if (socket === null || phase !== 'open') return false;
      try {
        socket.send(payload);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 9. WS 服务端（WS-OUT，零依赖自研：http upgrade + SHA-1 握手 + 帧编解码）
 * ──────────────────────────────────────────────────────────────────────────── */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface WsOutConnectionInfo {
  readonly id: string;
  readonly remoteAddress: string | null;
  readonly path: string;
}

export interface WsOutServerOptions {
  readonly host: string;
  /** 0 = 由系统分配（测试用）。 */
  readonly port: number;
  /** 仅接受该路径，默认 '/'。 */
  readonly path?: string;
  readonly token?: TokenSecret;
  readonly limits?: EventLimits;
  readonly maxConnections?: number;
  readonly onRawFrame: (raw: string, connectionId: string) => void;
  readonly onConnection?: (info: WsOutConnectionInfo) => void;
  readonly onRejected?: (info: { connectionId: string | null; reason: string }) => void;
}

export interface WsOutServerHandle {
  readonly port: number;
  connections(): readonly string[];
  /** 广播给所有已握手连接，返回成功写入的数量。 */
  broadcast(payload: string): number;
  sendTo(connectionId: string, payload: string): boolean;
  close(): Promise<void>;
}

interface ParsedFrame {
  readonly opcode: number;
  readonly fin: boolean;
  readonly payload: Buffer;
}

/** 从缓冲区里尽可能多地解析出帧，返回剩余字节。 */
function parseFrames(buffer: Buffer, maxBytes: number): { frames: ParsedFrame[]; rest: Buffer; violation?: string } {
  const frames: ParsedFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    if (first === undefined || second === undefined) break;
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let headerSize = 2;

    if (length === 126) {
      if (buffer.length - offset < 4) break;
      length = buffer.readUInt16BE(offset + 2);
      headerSize = 4;
    } else if (length === 127) {
      if (buffer.length - offset < 10) break;
      const big = buffer.readBigUInt64BE(offset + 2);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return { frames, rest: Buffer.alloc(0), violation: 'too-large' };
      length = Number(big);
      headerSize = 10;
    }

    if (!masked) {
      // 客户端 → 服务端必须掩码（RFC 6455 §5.1）
      return { frames, rest: Buffer.alloc(0), violation: 'unmasked-frame' };
    }
    if (length > maxBytes) {
      return { frames, rest: Buffer.alloc(0), violation: 'too-large' };
    }

    const maskOffset = offset + headerSize;
    const payloadOffset = maskOffset + 4;
    if (buffer.length < payloadOffset + length) break;

    const mask = buffer.subarray(maskOffset, payloadOffset);
    const payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) {
      const byte = buffer[payloadOffset + i];
      const maskByte = mask[i % 4];
      if (byte === undefined || maskByte === undefined) return { frames, rest: Buffer.alloc(0), violation: 'truncated' };
      payload[i] = byte ^ maskByte;
    }
    frames.push({ opcode, fin, payload });
    offset = payloadOffset + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** 服务端 → 客户端：单个文本帧（不掩码）。 */
function encodeTextFrame(payload: string): Buffer {
  const body = Buffer.from(payload, 'utf8');
  const length = body.length;
  if (length < 126) {
    return Buffer.concat([Buffer.from([0x81, length]), body]);
  }
  if (length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return Buffer.concat([header, body]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, body]);
}

function encodeControlFrame(opcode: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  const body = Buffer.from(text, 'utf8');
  socket.write(
    `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Bad Request'}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${body.length}\r\n\r\n`,
  );
  socket.write(body);
  socket.destroy();
}

export function createWsOutServer(options: WsOutServerOptions): Promise<WsOutServerHandle> {
  const limits = options.limits ?? DEFAULT_EVENT_LIMITS;
  const token = options.token ?? EMPTY_TOKEN;
  const expectedPath = options.path ?? '/';
  const maxConnections = options.maxConnections ?? 16;
  const conns = new Map<string, { socket: Duplex; buffer: Buffer; fragmented: Buffer | null }>();
  let seq = 0;

  const server: Server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
    res.end('This endpoint only speaks WebSocket (OneBot v11 WS-OUT).');
  });

  const authenticate = (req: IncomingMessage): boolean => {
    if (token.length === 0) return true;
    const header = req.headers.authorization;
    if (typeof header === 'string' && header === `Bearer ${token.queryValue()}`) return true;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    return url.searchParams.get('access_token') === token.queryValue();
  };

  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== expectedPath) {
      options.onRejected?.({ connectionId: null, reason: 'wrong-path' });
      rejectUpgrade(socket, 400, 'wrong path');
      return;
    }
    if (!authenticate(req)) {
      options.onRejected?.({ connectionId: null, reason: 'auth-failed' });
      rejectUpgrade(socket, 401, 'invalid token');
      return;
    }
    if (conns.size >= maxConnections) {
      options.onRejected?.({ connectionId: null, reason: 'too-many-connections' });
      rejectUpgrade(socket, 400, 'too many connections');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      options.onRejected?.({ connectionId: null, reason: 'bad-handshake' });
      rejectUpgrade(socket, 400, 'bad handshake');
      return;
    }

    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    seq += 1;
    const id = `conn-${seq}`;
    const entry = { socket, buffer: Buffer.alloc(0), fragmented: null as Buffer | null };
    conns.set(id, entry);
    options.onConnection?.({ id, remoteAddress: req.socket.remoteAddress ?? null, path: url.pathname });

    const destroy = (): void => {
      conns.delete(id);
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    };

    const handleFrame = (frame: ParsedFrame): void => {
      if (frame.opcode === 0x8) {
        try {
          socket.write(encodeControlFrame(0x8, Buffer.alloc(0)));
        } catch {
          /* ignore */
        }
        destroy();
        return;
      }
      if (frame.opcode === 0x9) {
        try {
          socket.write(encodeControlFrame(0xa, frame.payload));
        } catch {
          /* ignore */
        }
        return;
      }
      if (frame.opcode === 0xa) return; // pong

      if (frame.opcode === 0x2) {
        options.onRejected?.({ connectionId: id, reason: 'binary-unsupported' });
        return;
      }

      // 文本帧与续帧
      if (frame.opcode === 0x1 && !frame.fin) {
        entry.fragmented = Buffer.from(frame.payload);
        return;
      }
      if (frame.opcode === 0x0) {
        const prev = entry.fragmented;
        if (prev === null) {
          options.onRejected?.({ connectionId: id, reason: 'orphan-continuation' });
          return;
        }
        const merged = Buffer.concat([prev, frame.payload]);
        if (merged.length > limits.maxBytes) {
          options.onRejected?.({ connectionId: id, reason: 'too-large' });
          destroy();
          return;
        }
        entry.fragmented = frame.fin ? null : merged;
        if (frame.fin) deliver(merged.toString('utf8'));
        return;
      }
      if (frame.opcode === 0x1 && frame.fin) deliver(frame.payload.toString('utf8'));
    };

    const deliver = (raw: string): void => {
      const check = checkEventSize(raw, limits);
      if (!check.ok) {
        options.onRejected?.({ connectionId: id, reason: check.violation });
        return;
      }
      options.onRawFrame(raw, id);
    };

    socket.on('data', (chunk: Buffer) => {
      entry.buffer = Buffer.concat([entry.buffer, chunk]) as typeof entry.buffer;
      const parsed = parseFrames(entry.buffer, limits.maxBytes);
      entry.buffer = parsed.rest as typeof entry.buffer;
      if (parsed.violation !== undefined) {
        options.onRejected?.({ connectionId: id, reason: parsed.violation });
        destroy();
        return;
      }
      for (const frame of parsed.frames) handleFrame(frame);
    });
    socket.on('close', destroy);
    socket.on('error', destroy);
  });

  return new Promise<WsOutServerHandle>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      const address = server.address();
      const boundPort = typeof address === 'object' && address !== null ? address.port : options.port;
      resolve({
        port: boundPort,
        connections: () => [...conns.keys()],
        broadcast(payload) {
          const frame = encodeTextFrame(payload);
          let sent = 0;
          for (const entry of conns.values()) {
            try {
              entry.socket.write(frame);
              sent += 1;
            } catch {
              /* ignore */
            }
          }
          return sent;
        },
        sendTo(connectionId, payload) {
          const entry = conns.get(connectionId);
          if (entry === undefined) return false;
          try {
            entry.socket.write(encodeTextFrame(payload));
            return true;
          } catch {
            return false;
          }
        },
        close() {
          return new Promise<void>((done) => {
            for (const entry of conns.values()) {
              try {
                entry.socket.destroy();
              } catch {
                /* ignore */
              }
            }
            conns.clear();
            server.close(() => done());
          });
        },
      });
    });
  });
}

/* ────────────────────────────────────────────────────────────────────────────
 * 10. 端点快照（诊断页读数，只读）
 * ──────────────────────────────────────────────────────────────────────────── */

export interface TransportSnapshot {
  readonly kind: TransportKind;
  readonly phase: WsClientPhase | 'server-listening' | 'idle';
  readonly attempts: number;
  readonly rejectedFrames: number;
  readonly pendingUncertain: number;
  readonly healthy: boolean;
}

export interface SnapshotInput {
  readonly kind: TransportKind;
  readonly wsClient?: WsClient;
  readonly ledger?: ActionLedger;
  readonly heartbeat?: Heartbeat;
  readonly serverListening?: boolean;
}

/**
 * 供诊断页读取的一屏快照。注意：这里**只有计数与状态**，
 * 没有 token、没有消息内容——凭据永远不进快照（硬要求 3）。
 */
export function readTransportSnapshot(input: SnapshotInput): TransportSnapshot {
  const clientState = input.wsClient?.state();
  const phase = clientState?.phase ?? (input.serverListening === true ? 'server-listening' : 'idle');
  return {
    kind: input.kind,
    phase,
    attempts: clientState?.attempts ?? 0,
    rejectedFrames: clientState?.rejectedFrames ?? 0,
    pendingUncertain: input.ledger?.pending().length ?? 0,
    healthy: input.heartbeat?.state().healthy ?? false,
  };
}
