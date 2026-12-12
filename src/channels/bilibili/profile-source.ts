/**
 * B 站 HTTP 资料适配器（`search` / `card` 两个公开接口）。
 *
 * 依据（矩阵 §11.2，2026-11-06 一次性只读实测）：
 * - `GET /x/web-interface/search/type?search_type=bili_user&keyword=<昵称>` → 用户搜索（每页 20，`numResults` 上限 1000）；
 * - `GET /x/web-interface/card?mid=<UID>` → 用户名片（昵称/头像/签名/等级/认证/粉丝数）。
 * 两者**当时免签可用**，但随时可能要求 wbi 签名或触发风控（-352 / -412）。因此本适配器的设计前提是：
 *
 * **"查不到"与"查不了"必须分开，且都进待核验 —— 绝不把昵称当 UID 用。**
 *
 * 三条实现约束：
 * 1. 失败返回**空数组** + `lastFailure()`，不抛异常、不编造候选（`resolveBilibiliByNickname` 据此进待核验）；
 * 2. **没有 `mid` 的结果直接丢弃**：mid 是内部主键，缺它就无法与本地记录或平台对齐；
 * 3. 自带最小请求间隔与串行队列：这个接口是共享风控资源，并发打只会更快被封。
 *
 * 本文件不做写操作、不携带任何 Cookie、不读取用户私密数据（只查公开资料）。
 */

import type {
  BilibiliFetchFailure,
  BilibiliProfile,
  BilibiliProfileSource,
} from '../../core/identity/platforms.ts';
import { asDisplayString, asNumber, asRecord } from '../onebot11/raw-types.ts';

export interface BilibiliHttpSourceOptions {
  /** 默认 `https://api.bilibili.com`。 */
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /** 两次请求之间的最小间隔（默认 800ms）。 */
  readonly minIntervalMs?: number;
  /** 默认用一个常见浏览器 UA：B 站对空 UA 更容易直接 412。 */
  readonly userAgent?: string;
  readonly now?: () => number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  /** 单次搜索最多返回多少候选（默认 20）。 */
  readonly maxResults?: number;
  /** Require the public card to carry the queried UID before using account metadata. */
  readonly requireCardUid?: boolean;
}

export interface BilibiliHttpProfileSource extends BilibiliProfileSource {
  lastFailure(): BilibiliFetchFailure | undefined;
}

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

const BILI_CODES: Readonly<Record<string, BilibiliFetchFailure['kind']>> = {
  '-352': 'rate-limited', // 风控校验失败
  '-412': 'blocked', // 请求被拦截
  '-799': 'rate-limited', // 请求过于频繁
  '-101': 'blocked', // 账号未登录（该接口以前免签，出现即说明接口策略变了）
  '-404': 'malformed', // 资源不存在
};

function classifyCode(code: number): BilibiliFetchFailure | undefined {
  if (code === 0) return undefined;
  const kind = BILI_CODES[String(code)] ?? 'server-error';
  return { kind, code: String(code), detail: `平台返回 code=${code}` };
}

function toProfile(raw: unknown): BilibiliProfile | undefined {
  const item = asRecord(raw);
  if (item === undefined) return undefined;
  const mid = asDisplayString(item.mid) ?? asDisplayString(item.uid);
  if (mid === undefined || mid.trim() === '') return undefined; // 没有 mid 一律丢
  const nickname = asDisplayString(item.uname) ?? asDisplayString(item.name);
  if (nickname === undefined || nickname === '') return undefined;
  const verify = asRecord(item.official_verify);
  return {
    mid,
    nickname,
    face: asDisplayString(item.upic) ?? asDisplayString(item.face),
    sign: asDisplayString(item.usign) ?? asDisplayString(item.sign),
    fans: asNumber(item.fans),
    verified: asDisplayString(verify?.desc) ?? asDisplayString(asRecord(item.Official)?.title),
  };
}

export function createBilibiliHttpProfileSource(
  options: BilibiliHttpSourceOptions = {},
): BilibiliHttpProfileSource {
  const baseUrl = (options.baseUrl ?? 'https://api.bilibili.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  const minIntervalMs = options.minIntervalMs ?? 800;
  const userAgent = options.userAgent ?? DEFAULT_UA;
  const now = options.now ?? Date.now;
  const maxResults = options.maxResults ?? 20;
  const sleepImpl =
    options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let failure: BilibiliFetchFailure | undefined;
  let lastRequestAt = 0;
  let chain: Promise<unknown> = Promise.resolve();

  /** 串行化 + 最小间隔：共享风控资源，并发没有好处。 */
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const throttle = async (): Promise<void> => {
    const wait = minIntervalMs - (now() - lastRequestAt);
    if (wait > 0) await sleepImpl(wait);
    lastRequestAt = now();
  };

  const request = async (path: string, params: Readonly<Record<string, string>>): Promise<unknown | undefined> => {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    try {
      const response = await fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'error',
        headers: { 'user-agent': userAgent, accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 412) {
        failure = { kind: 'blocked', code: '412', detail: 'HTTP 412（请求被拦截）' };
        return undefined;
      }
      if (response.status === 429) {
        failure = { kind: 'rate-limited', code: '429', detail: 'HTTP 429（过于频繁）' };
        return undefined;
      }
      if (!response.ok) {
        failure = { kind: 'server-error', code: String(response.status), detail: `HTTP ${response.status}` };
        return undefined;
      }
      const text = await response.text();
      try {
        return JSON.parse(text) as unknown;
      } catch {
        failure = { kind: 'malformed', code: 'json', detail: '返回不是合法 JSON' };
        return undefined;
      }
    } catch (error) {
      const name = (error as { name?: string }).name;
      failure = {
        kind: 'network',
        code: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error',
        detail: name === 'TimeoutError' || name === 'AbortError' ? '请求超时' : '网络错误',
      };
      return undefined;
    }
  };

  const unwrap = (payload: unknown): { ok: boolean; data?: Record<string, unknown> } => {
    const record = asRecord(payload);
    if (record === undefined) {
      failure = { kind: 'malformed', code: 'payload', detail: '应答不是对象' };
      return { ok: false };
    }
    const code = asNumber(record.code) ?? -1;
    const classified = classifyCode(code);
    if (classified !== undefined) {
      failure = classified;
      return { ok: false };
    }
    const data = asRecord(record.data);
    if (data === undefined) {
      failure = { kind: 'malformed', code: 'data', detail: '应答缺少 data' };
      return { ok: false };
    }
    return { ok: true, data };
  };

  const source: BilibiliHttpProfileSource = {
    searchByNickname(nickname) {
      return exclusive(async () => {
        failure = undefined;
        await throttle();
        const payload = await request('/x/web-interface/search/type', {
          search_type: 'bili_user',
          keyword: nickname,
          page: '1',
        });
        if (payload === undefined) return [];
        const unwrapped = unwrap(payload);
        if (!unwrapped.ok || unwrapped.data === undefined) return [];
        const result = unwrapped.data.result;
        if (!Array.isArray(result)) {
          failure = { kind: 'malformed', code: 'result', detail: 'data.result 不是数组' };
          return [];
        }
        const profiles: BilibiliProfile[] = [];
        for (const item of result) {
          const profile = toProfile(item);
          if (profile !== undefined) profiles.push(profile);
          if (profiles.length >= maxResults) break;
        }
        return profiles;
      });
    },

    profileByMid(mid) {
      return exclusive(async () => {
        failure = undefined;
        await throttle();
        const payload = await request('/x/web-interface/card', { mid });
        if (payload === undefined) return undefined;
        const unwrapped = unwrap(payload);
        if (!unwrapped.ok || unwrapped.data === undefined) return undefined;
        const card = asRecord(unwrapped.data.card);
        if (card === undefined) {
          failure = { kind: 'malformed', code: 'card', detail: 'data.card 缺失' };
          return undefined;
        }
        if (options.requireCardUid === true && asDisplayString(card.mid) !== mid) {
          failure = { kind: 'malformed', code: 'mid', detail: '名片 UID 与请求账号不一致' };
          return undefined;
        }
        const profile = toProfile({
          ...card,
          mid: card.mid ?? mid,
          fans: unwrapped.data.fans,
          official_verify: card.official_verify,
          Official: card.Official,
        });
        if (profile === undefined) {
          failure = { kind: 'malformed', code: 'card', detail: '名片缺少 mid 或昵称' };
        }
        return profile;
      });
    },

    lastFailure() {
      return failure;
    },
  };

  return source;
}
