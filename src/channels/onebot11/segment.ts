/**
 * 消息段：入站解析（协议 → 三段并存）与出站还原（段 → 协议）。
 *
 * 契约要求（`src/contracts/events.ts` 的 `MessageSegment`）：`type` / `raw` / `normalized?` /
 * `normalizationFailed?` 四件套，**`raw` 是协议原文且必须保留**——注入检测与证据追溯要用原文，
 * 引用与撤回也要靠它。因此本文件的规则是：
 *
 * 1. 任何段都先原样存 `raw`；
 * 2. 认得的段补 `normalized`（业务视图）；
 * 3. 认不得 / 缺字段 / 会误读的段**不猜**：`normalized` 缺省 + `normalizationFailed: true`，原文仍在；
 * 4. 远端 URL、卡片正文这类"会过期或可能被当永久引用"的内容只留在 `raw`，
 *    **不进** `normalized.media`（媒体元数据只放文件名、大小、子类型这类非敏感且稳定的值）。
 *
 * 出站方向相反：`toRawSegment()` 以 `raw` 为唯一真实来源，只有上层显式构造了归一化文本
 * 而没有 raw 文本段时才重建。
 */

import type { MessageSegment, NormalizedSegment } from '../../contracts/events.ts';
import { asDisplayString, asIdString, asNumber, asRecord, type RawSegment } from './raw-types.ts';

/** 归一化时能给出展示文本的段种类（给 UI/日志用，不参与身份判定）。 */
const PLACEHOLDER_TEXT: Readonly<Record<string, string>> = {
  face: '[表情]',
  mface: '[商城表情]',
  dice: '[骰子]',
  rps: '[猜拳]',
  poke: '[戳一戳]',
  video: '[视频]',
  record: '[语音]',
  file: '[文件]',
  json: '[卡片]',
  music: '[音乐]',
  forward: '[合并转发]',
  image: '[图片]',
  reply: '[引用]',
};

function normalizeText(data: Record<string, unknown> | undefined): NormalizedSegment {
  const text = asDisplayString(data?.text) ?? '';
  return { kind: 'text', text };
}

function normalizeAt(data: Record<string, unknown> | undefined): NormalizedSegment {
  const qq = asIdString(data?.qq);
  if (qq === undefined) return { kind: 'mention' };
  const label = qq === 'all' ? '@全体成员' : `@${qq}`;
  return { kind: 'mention', text: label };
}

function normalizeMedia(
  kind: 'image' | 'record' | 'video',
  data: Record<string, unknown> | undefined,
): NormalizedSegment {
  const media: Record<string, string | number> = { mediaKind: kind };
  const file = asDisplayString(data?.file);
  if (file !== undefined) media.fileName = file;
  const size = asNumber(data?.file_size);
  if (size !== undefined) media.fileSize = size;
  const subType = asNumber(data?.sub_type);
  if (subType !== undefined) media.subType = subType;
  if (kind === 'record') media.transcribable = 'unknown'; // 矩阵 U9：语音转写能力未验证
  // 注意：`url` / `path` 故意不进 media —— 它们是临时地址（NapCat LRU 会过期），只在 raw 里留着。
  return { kind: 'media', media };
}

function normalizeFile(data: Record<string, unknown> | undefined): NormalizedSegment {
  const media: Record<string, string | number> = { mediaKind: 'file' };
  const name = asDisplayString(data?.file) ?? asDisplayString(data?.name);
  if (name !== undefined) media.fileName = name;
  const fileId = asIdString(data?.file_id);
  if (fileId !== undefined) media.fileId = fileId;
  const size = asNumber(data?.file_size);
  if (size !== undefined) media.fileSize = size;
  return { kind: 'file', media };
}

/**
 * 单段归一化。返回 `undefined` 表示"认得类型但这次给的数据不够"，调用方据此标
 * `normalizationFailed`，而不是塞一个空壳糊过去。
 */
function normalizeOne(type: string, data: Record<string, unknown> | undefined): NormalizedSegment | undefined {
  switch (type) {
    case 'text':
      return normalizeText(data);
    case 'at':
      return normalizeAt(data);
    case 'reply':
      return { kind: 'quote' };
    case 'image':
    case 'record':
    case 'video':
      return normalizeMedia(type, data);
    case 'file':
      return normalizeFile(data);
    case 'json':
    case 'music':
      return { kind: 'card' };
    case 'forward': {
      const forwardId = asIdString(data?.id);
      if (forwardId === undefined) return { kind: 'unknown' };
      return { kind: 'unknown', media: { mediaKind: 'forward', forwardId } };
    }
    case 'face':
    case 'mface':
    case 'dice':
    case 'rps':
    case 'poke': {
      const placeholder = PLACEHOLDER_TEXT[type];
      return placeholder === undefined ? { kind: 'unknown' } : { kind: 'unknown', text: placeholder };
    }
    default:
      return undefined;
  }
}

/** 把一段原始段对象变成契约里的 `MessageSegment`。 */
export function parseSegment(raw: unknown): MessageSegment {
  const record = asRecord(raw);
  const type = asDisplayString(record?.type);
  if (record === undefined || type === undefined || type === '') {
    return {
      type: type ?? 'unknown',
      raw: record ?? { note: '段不是对象，原文无法保留为结构化字段' },
      normalizationFailed: true,
    };
  }
  const data = asRecord(record.data);
  const normalized = normalizeOne(type, data);
  if (normalized === undefined) {
    return { type, raw: record, normalizationFailed: true };
  }
  return { type, raw: record, normalized };
}

/** CQ 码特征串：出现就说明是 `string` 消息格式，段边界不可靠。 */
const CQ_CODE_PATTERN = /\[CQ:[a-zA-Z0-9_.-]+(?:,[^\]]*)?\]/;

/**
 * 解析 `message` 字段。
 *
 * 三种输入都要处理：
 * - 数组（本项目要求端点的 `messagePostFormat` / `messageFormat` 固定为 `array`）；
 * - 字符串（`string` 模式）：整串当文本，但如果里面出现 CQ 码则**标归一化失败**，
 *   因为把 `[CQ:at,qq=…]` 当纯文本会直接破坏引用与 @ 语义；
 * - 缺失：用 `raw_message` 兜底，同样按"段边界不可靠"处理。
 */
export function parseMessageSegments(message: unknown, rawMessage: unknown): readonly MessageSegment[] {
  if (Array.isArray(message)) {
    return message.map((segment) => parseSegment(segment));
  }

  const text = asDisplayString(message) ?? asDisplayString(rawMessage);
  if (text === undefined) return [];

  const hasCqCode = CQ_CODE_PATTERN.test(text);
  const rawSegment: Record<string, unknown> = {
    type: 'text',
    data: { text, source: Array.isArray(message) ? 'array' : typeof message === 'string' ? 'string' : 'raw_message' },
  };
  const segment: MessageSegment = hasCqCode
    ? { type: 'text', raw: rawSegment, normalizationFailed: true }
    : {
        type: 'text',
        raw: rawSegment,
        normalized: { kind: 'text', text },
      };
  return [segment];
}

/**
 * 出站：把契约里的段还原成协议段对象。
 *
 * 规则：`raw` 优先（它是协议原文）；只有 `raw` 里没有 `type` 时才用 `normalized` 重建 text 段。
 * 两者都不可用属于编程错误，直接抛错（不静默发出错误内容）。
 */
export function toRawSegment(segment: MessageSegment): RawSegment {
  const rawType = asDisplayString(segment.raw.type);
  if (rawType !== undefined && rawType !== '') {
    return { type: rawType, data: segment.raw.data ?? {} };
  }
  const normalized = segment.normalized;
  if (normalized?.kind === 'text' && normalized.text !== undefined) {
    return { type: 'text', data: { text: normalized.text } };
  }
  throw new Error('出站段缺少可用原文：raw.type 缺失且无法从 normalized 重建');
}

/** 出站：整条消息段数组还原。 */
export function toRawSegments(segments: readonly MessageSegment[]): readonly RawSegment[] {
  return segments.map((segment) => toRawSegment(segment));
}

/**
 * 把段拼成便于日志/测试阅读的纯文本（**不用于业务判定**，身份与权限一律看识别键）。
 * 引用段渲染成 `[引用]`，@ 渲染成 `@qq`。
 */
export function segmentsToPlainText(segments: readonly MessageSegment[]): string {
  const parts: string[] = [];
  for (const segment of segments) {
    const normalized = segment.normalized;
    if (normalized?.text !== undefined) {
      parts.push(normalized.text);
      continue;
    }
    if (normalized?.kind === 'media' || normalized?.kind === 'file') {
      const name = normalized.media?.fileName;
      parts.push(typeof name === 'string' ? name : `[${segment.type}]`);
      continue;
    }
    if (segment.type === 'reply') {
      parts.push(PLACEHOLDER_TEXT.reply ?? '[引用]');
      continue;
    }
    parts.push(PLACEHOLDER_TEXT[segment.type] ?? `[${segment.type}]`);
  }
  return parts.join('');
}
