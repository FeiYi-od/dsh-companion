/**
 * OneBot v11 原始结构的宽松类型（入站用）。
 *
 * 定位：**只描述协议形状，不做解释**。解析与归一化在 `segment.ts` / `event-parser.ts` 里做。
 * 为什么不用严格类型：NapCat 与 SnowLuma 的事件字段存在差异且部分未经实机验证
 * （见 `docs/channel-capability-matrix.md` §4 与 §14 的 U4），严格类型会把"未验证"写成"保证存在"。
 * 因此这里全部字段可选，由解析层逐字段判定，缺什么就按缺什么处理。
 *
 * 安全：这些对象来自网络，一律按不可信数据对待（§06.1）。本文件不产生任何副作用。
 */

/** 段对象：`{ type: 'text', data: { text: '…' } }`。`data` 形状随 `type` 变化。 */
export interface RawSegment {
  readonly type?: unknown;
  readonly data?: unknown;
}

/** 发送者（群聊多 `card`/`role`/`title`/`level`，私聊多 `sex`/`age`；两端不全一致）。 */
export interface RawSender {
  readonly user_id?: unknown;
  readonly nickname?: unknown;
  readonly card?: unknown;
  readonly role?: unknown;
  readonly title?: unknown;
  readonly level?: unknown;
  readonly sex?: unknown;
  readonly age?: unknown;
}

/** 事件公共字段 + 各事件族的可选字段（全部可选，由解析层判定）。 */
export interface RawOneBotEvent {
  readonly post_type?: unknown;
  readonly time?: unknown;
  readonly self_id?: unknown;

  // message / message_sent
  readonly message_type?: unknown;
  readonly sub_type?: unknown;
  readonly message_id?: unknown;
  readonly user_id?: unknown;
  readonly group_id?: unknown;
  readonly target_id?: unknown;
  readonly message?: unknown;
  readonly raw_message?: unknown;
  readonly sender?: unknown;
  readonly anonymous?: unknown;
  readonly font?: unknown;

  // notice
  readonly notice_type?: unknown;
  readonly operator_id?: unknown;

  // request
  readonly request_type?: unknown;
  readonly flag?: unknown;
  readonly comment?: unknown;

  // meta_event
  readonly meta_event_type?: unknown;
  readonly status?: unknown;
  readonly interval?: unknown;
}

/** action 应答信封（OneBot v11：`status` / `retcode` / `data` / `message` / `wording` / `echo`）。 */
export interface RawActionEnvelope {
  readonly status?: unknown;
  readonly retcode?: unknown;
  readonly data?: unknown;
  readonly message?: unknown;
  readonly wording?: unknown;
  readonly echo?: unknown;
}

/** 把未知值安全地读成对象；不是对象就返回 `undefined`（不抛错、不构造空对象）。 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** 把未知值读成非空字符串；数字按十进制串处理（QQ 号可能被端点给成 number）。 */
export function asIdString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return value.toString();
  return undefined;
}

/** 把未知值读成字符串（允许空串），用于展示字段。 */
export function asDisplayString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** 把未知值读成有限数字。 */
export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** 把未知值读成布尔。 */
export function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  return undefined;
}
