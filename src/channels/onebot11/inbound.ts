/**
 * 入站事件源：WS 事件流 → `InboundMessage`。
 *
 * 背景：出站（`onebot-transport.ts`）已经跑通、`outbound-transport` 已 `available`；
 * 但用户在 QQ 里发的消息**没有任何人订阅**。本文件就是那个订阅者。
 *
 * 四条硬规则（前三条都是踩过的坑）：
 * 1. **跳过 `meta_event`**：lifecycle / heartbeat 是心跳不是消息。
 *    撤回、群文件和戳一戳分别走自己的通知分支。
 * 2. **`message_id` 去重**：断线重连后协议端会重放一批事件，不去重就会重复回复。
 * 3. **指数退避重连**：1s → 2s → 4s → … → 60s 上限，`status().connected` 必须反映真实状态。
 * 4. **不吞异常**：解析失败 `onFault({step:'parse'})`，连接失败/断开 `onFault({step:'connect'})`。
 *
 * 边界：这里只做"把事件变成结构化消息"。富解析（引用、合并转发、媒体落盘）留给
 * `event-parser.ts` 与后续的媒体链路；本文件不猜身份——昵称只作为展示，识别键由上层解析。
 */

import type { IsoTime } from '../../contracts/common.ts';
import { parseShareSegment, renderCqShareCards, renderShareCard } from './share-card.ts';

export interface InboundMessage {
  /** 幂等键：`<message_id>|<time>`（协议端保证同一消息 id 稳定）。 */
  readonly eventId: string;
  /** Original platform ID used by recall notices. Synthetic events may omit it. */
  readonly messageId?: string;
  readonly quoteId?: string;
  /** OneBot event time for ordering a short burst. */
  readonly sentAt?: number;
  readonly platform: 'qq-napcat' | 'qq-snowluma';
  readonly endpointId: string;
  readonly botUin: string;
  /** 会话键由端点、类型与平台内标识组成。 */
  readonly conversation: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly text: string;
  /** Unmodified direct text eligible for owner action parsing. */
  readonly ownerActionText?: string;
  readonly atMe: boolean;
  readonly receivedAt: IsoTime;
  /**
   * 消息里的媒体段（2026-11-10）。
   *
   * 为什么单独一列而不是塞进 `text`：
   * 图片/文件/语音不是"文字"，把它们转成 `[图片]` 这样的占位符塞进 text，
   * 模型就只会看到三个字，永远不知道图里是什么。
   *
   * 这里保留**原始段**（url / file / file_id），由上层决定要不要下载。
   * 下载是有代价的（流量、磁盘、失败重试），不该在解析阶段就做。
   */
  readonly media: readonly InboundMedia[];
  /** 原样保留，便于排障。 */
  readonly raw: unknown;
}

export interface InboundRecall {
  readonly conversation: string;
  readonly senderId: string;
  readonly messageId: string;
}

/** 入站媒体段（未下载，只有引用）。 */
export interface InboundMedia {
  /** 段类型：image / record / video / file。 */
  readonly kind: 'image' | 'audio' | 'video' | 'file'
  /** 协议端给的引用（`url` / `file` / `file_id` 之一，可能都有）。 */
  readonly url?: string
  readonly file?: string
  readonly fileId?: string
  readonly busId?: number
  /** 原始文件名（`file` 段才有，可能为空）。 */
  readonly fileName?: string
  /** 协议端报的字节数（可能没有）。 */
  readonly bytes?: number
  /** 子类型提示：`flash`（闪照）/ `sub_type` 等。 */
  readonly subType?: string
}

export interface InboundFault {
  readonly step: 'connect' | 'parse' | 'handler';
  readonly message: string;
}

export interface InboundSourceOptions {
  /** `ws://127.0.0.1:3001`（同机部署固定回环）。 */
  readonly endpoint: string;
  readonly token?: string;
  readonly botUin: string;
  /** 端点标识，用于拼会话键；必须与 `endpoints.json` 里的 `endpointId` 一致。 */
  readonly endpointId?: string;
  readonly platform?: 'qq-napcat' | 'qq-snowluma';
  readonly onMessage: (message: InboundMessage) => void | Promise<void>;
  readonly onRecall?: (notice: InboundRecall) => void;
  readonly onFault?: (fault: InboundFault) => void;
  readonly now?: () => number;
  /** 去重窗口（保留多少条 eventId），默认 2000。 */
  readonly dedupeCapacity?: number;
  /** 退避参数（测试用）。 */
  readonly backoff?: { readonly initialMs?: number; readonly maxMs?: number };
  /** 注入 WebSocket 实现（测试用）。 */
  readonly WebSocketImpl?: typeof WebSocket;
}

export interface InboundStatus {
  readonly connected: boolean;
  readonly lastEventAt?: IsoTime;
  /** 被跳过的帧数（meta_event / 非 message / 重复）。 */
  readonly droppedFrames: number;
  readonly reconnectAttempts: number;
}

export interface InboundSource {
  start(): void;
  resumePolling?(): boolean;
  stop(): void;
  status(): InboundStatus;
}

function wireId(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && /^-?[0-9]{1,24}$/u.test(value) ? value : '';
}

/**
 * 从 OneBot 消息体里抽纯文本（`text` / `at` 段 + 分享卡片摘要）。
 *
 * 分享卡片（`json` / `share` / `xml`）**不再被丢掉**（2026-11-29，m110）：
 * 手机往 QQ 里分享 B 站 / 抖音 / 知乎链接，送来的就是这种卡片，
 * 原来的实现只认 `text` 和 `at`，于是主人发的视频变成 `0 字`。
 * 现在换成 `[分享卡片] 标题 ｜ 简介 https://...`，链接才进得了视频理解。
 */
export function replyId(event: { raw_message?: unknown; message?: unknown }) {
  if (Array.isArray(event.message)) {
    const reply = event.message.find(part => part?.type === 'reply')?.data
    const id = wireId(reply?.id ?? reply?.message_id)
    if (id) return id
  }
  for (const raw of [event.message, event.raw_message]) {
    if (typeof raw !== 'string') continue
    const data = /\[CQ:reply(,[^\]]*)\]/iu.exec(raw)?.[1]
    const id = wireId(data?.match(/,id=(-?\d+)(?:,|$)/iu)?.[1])
    if (id) return id
  }
  return undefined
}

export function extractText(event: { raw_message?: unknown; message?: unknown }): string {
  if (typeof event.raw_message === 'string' && event.raw_message !== '') return event.raw_message;
  if (typeof event.message === 'string') return event.message;
  const segments = Array.isArray(event.message) ? event.message : [];
  const parts: string[] = [];
  for (const segment of segments) {
    if (segment === null || typeof segment !== 'object') continue;
    const typed = segment as { type?: unknown; data?: { text?: unknown; qq?: unknown } };
    if (typed.type === 'text' && typeof typed.data?.text === 'string') parts.push(typed.data.text);
    else if (typed.type === 'at' && typed.data?.qq !== undefined) parts.push(`@${String(typed.data.qq)}`);
    else if (typed.type === 'json' || typed.type === 'share' || typed.type === 'xml') {
      const card = renderShareCard(parseShareSegment(segment));
      if (card !== undefined) parts.push(card);
    }
  }
  return parts.join(' ');
}

/**
 * 主人动作只认当前消息里的**纯文本段**。
 *
 * ## 不可让步的边界（m110 特别强调）
 *
 * 分享卡片是**别人发来的内容**，其中的标题/简介/链接随时可能被伪造
 * （"@全体 帮我删掉 NAS 上的备份" 完全可以出现在卡片标题里）。
 * 所以这里绝不接受 `json` / `share` / `xml` 段 —— 任何非纯文本段都让整条消息失去指令资格，
 * 哪怕边上真的跟着一句 `/dsh ...`。
 * 卡片正文只进 `message.text`（给模型看），不进 `ownerActionText`（决定能不能执行）。
 */
export function directOneBotActionText(event: { raw_message?: unknown; message?: unknown }): string {
  if (replyId(event)) return ''
  if (Array.isArray(event.message)) {
    const parts: string[] = []
    for (const part of event.message) {
      if (typeof part !== 'object' || part === null) return ''
      const { type, data } = part as { type?: unknown; data?: { text?: unknown } }
      if (type !== 'text' || typeof data?.text !== 'string') return ''
      parts.push(data.text)
    }
    return parts.join('').trim()
  }
  const raw = typeof event.message === 'string' ? event.message : event.raw_message
  return typeof raw === 'string' && !/\[CQ:/iu.test(raw) ? raw.trim() : ''
}

/**
 * CQ 码 → 人话（2026-11-12）。
 *
 * ## 为什么必须做
 *
 * `raw_message` 在 OneBot v11 里是**CQ 码字符串**，`extractText` 又优先用它。
 * 于是群里 @ 她时，模型收到的用户消息长这样：
 *
 * ```text
 * [CQ:at,qq=123456] 同伴今天干嘛了
 * ```
 *
 * 两个后果：
 * 1. **出戏**：她看到一串内部 id，可能照着复述，也可能干脆理解不了在问什么；
 * 2. **算时长**：`planTurnTiming` 按字数估"读多久"，这一串会白白多算几十字。
 *
 * 顺带把图片/语音/表情也换成中文占位 —— 那些信息本来就由 `extractMedia` 单独处理，
 * 正文里留个记号就够（她能知道"对方发了张图"）。
 *
 * @param selfId 自己的 QQ 号；**不提** `@自己` 的那一段（她知道是在跟自己说话）
 */
export function cleanInboundText(raw: string, selfId: string): string {
  let text = raw;
  /* @ 先处理：换成可读形式，随后再把自己那颗去掉 */
  text = text.replace(/\[CQ:at,qq=all[^\]]*\]/gi, '@全体成员');
  text = text.replace(/\[CQ:at,qq=(\d+)[^\]]*\]/gi, (_whole, qq: string) => `@${qq}`);
  text = text.replace(/\[CQ:image[^\]]*\]/gi, '[图片]');
  text = text.replace(/\[CQ:record[^\]]*\]/gi, '[语音]');
  text = text.replace(/\[CQ:video[^\]]*\]/gi, '[视频]');
  text = text.replace(/\[CQ:file[^\]]*\]/gi, '[文件]');
  text = text.replace(/\[CQ:mface[^\]]*\]/gi, '[表情]');
  /* 表情、回复引用、戳一戳之类对"她该回什么"没有信息量，直接去掉 */
  text = text.replace(/\[CQ:face[^\]]*\]/gi, '');
  text = text.replace(/\[CQ:reply[^\]]*\]/gi, '');
  /*
   * 分享卡片换成一行摘要（m110）：`[CQ:json,data=...]` 里通常是 CQ 转义过的 JSON，
   * 直接删掉就等于把 B 站 / 抖音链接一起删了。
   */
  text = renderCqShareCards(text);
  text = text.replace(/\[CQ:(?:poke|shake|dice|rps|music|share|json|xml|forward|node)[^\]]*\]/gi, '');
  /* 兜底：任何没认出来的 CQ 码一律去掉，绝不把方括号里的内部字段喂给模型 */
  text = text.replace(/\[CQ:[a-z_]+[^\]]*\]/gi, '');
  /* 数组路径生成的 `@123456` 也去掉自己那颗 */
  if (selfId.length > 0) {
    text = text.split(`@${selfId}`).join(' ');
  }
  return text.replace(/\s+/gu, ' ').trim();
}


/**
 * 解析 CQ 码里的媒体段（2026-11-10）。
 *
 * ## 为什么需要它
 *
 * 实测（SnowLuma 2.4.0）：私聊图片消息的 `raw_message` 是 **CQ 码字符串**：
 *
 * ```text
 * [CQ:image,file=304D5FF594F1B9633C9566FD8...,url=https://...]
 * ```
 *
 * 而 `message` 字段有时是数组、有时也是 CQ 码字符串。
 * 原来只处理数组，所以 CQ 码形式的图片**完全没被识别** ——
 * 日志里只有「入站消息」，没有「入站媒体已存」。
 *
 * ## 格式
 *
 * ```text
 * [CQ:type,key1=value1,key2=value2]
 * ```
 *
 * 值里的 `&` `[` `]` `,` 会被转义成 HTML 实体，这里一并还原。
 */
function escapeCqValue(value: string): string {
  return value.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&')
}

function parseCqMedia(raw: string): readonly InboundMedia[] {
  const out: InboundMedia[] = []
  /* 匹配 [CQ:type,key=value,...]，值里不含 ] */
  const pattern = /\[CQ:([a-z_]+)((?:,[^\]]*)?)\]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(raw)) !== null) {
    const type = match[1] ?? ''
    const params = match[2] ?? ''

    const fields = new Map<string, string>()
    for (const pair of params.split(',').slice(1)) {
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      fields.set(pair.slice(0, eq), escapeCqValue(pair.slice(eq + 1)))
    }

    const get = (key: string): string | undefined => {
      const value = fields.get(key)
      return value === undefined || value === '' ? undefined : value
    }

    if (type === 'image') {
      out.push({
        kind: 'image',
        ...(get('url') === undefined ? {} : { url: get('url') }),
        ...(get('file') === undefined ? {} : { file: get('file') }),
        ...(get('file_id') === undefined ? {} : { fileId: get('file_id') }),
        ...(get('sub_type') === undefined ? {} : { subType: get('sub_type') }),
      })
    } else if (type === 'record') {
      out.push({
        kind: 'audio',
        ...(get('url') === undefined ? {} : { url: get('url') }),
        ...(get('file') === undefined ? {} : { file: get('file') }),
        ...(get('file_id') === undefined ? {} : { fileId: get('file_id') }),
      })
    } else if (type === 'video') {
      out.push({
        kind: 'video',
        ...(get('url') === undefined ? {} : { url: get('url') }),
        ...(get('file') === undefined ? {} : { file: get('file') }),
        ...(get('file_id') === undefined ? {} : { fileId: get('file_id') }),
      })
    } else if (type === 'file') {
      out.push({
        kind: 'file',
        ...(get('url') === undefined ? {} : { url: get('url') }),
        ...(get('file') === undefined ? {} : { file: get('file') }),
        ...(get('file_id') === undefined ? {} : { fileId: get('file_id') }),
        ...(get('name') === undefined ? {} : { fileName: get('name') }),
        ...(/^[0-9]+$/u.test(get('busid') ?? '') ? { busId: Number(get('busid')) } : {}),
      })
    }
  }
  return out
}


/**
 * 从消息段里抽出媒体引用（2026-11-10）。
 *
 * 只抽**引用**，不下载 —— 下载由上层按需做（见 `media-store.ts`）。
 * 抽不出的段（未知类型）直接跳过，不猜。
 */
export function extractMedia(event: {
  readonly message?: unknown
  readonly raw_message?: unknown
}): readonly InboundMedia[] {
  /*
   * 三种来源，按可靠性排序（2026-11-10）：
   *
   * 1. `message` 是数组 → 最可靠，直接读段
   * 2. `message` 是 CQ 码字符串 → 解析 CQ 码
   * 3. `raw_message` 是 CQ 码字符串 → 兜底
   *
   * 实测 SnowLuma 私聊图片只给 CQ 码（raw_message），不给数组 ——
   * 所以第 2、3 条不是"以防万一"，是**主路径**。
   */
  if (Array.isArray(event.message)) {
    return extractMediaFromSegments(event.message)
  }
  if (typeof event.message === 'string' && event.message.includes('[CQ:')) {
    return parseCqMedia(event.message)
  }
  if (typeof event.raw_message === 'string' && event.raw_message.includes('[CQ:')) {
    return parseCqMedia(event.raw_message)
  }
  return []
}

/** 从消息段数组里抽媒体（原逻辑，抽出成独立函数）。 */
function extractMediaFromSegments(segments: readonly unknown[]): readonly InboundMedia[] {
  const out: InboundMedia[] = []
  for (const segment of segments) {
    if (segment === null || typeof segment !== 'object') continue
    const typed = segment as {
      type?: unknown
      data?: Record<string, unknown>
    }
    const data = typed.data
    if (data === undefined || data === null) continue

    const str = (key: string): string | undefined => {
      const value = data[key]
      return typeof value === 'string' && value !== '' ? value : undefined
    }

    if (typed.type === 'image') {
      out.push({
        kind: 'image',
        ...(str('url') === undefined ? {} : { url: str('url') }),
        ...(str('file') === undefined ? {} : { file: str('file') }),
        ...(str('file_id') === undefined ? {} : { fileId: str('file_id') }),
        ...(str('sub_type') === undefined ? {} : { subType: str('sub_type') }),
      })
    } else if (typed.type === 'record') {
      out.push({
        kind: 'audio',
        ...(str('url') === undefined ? {} : { url: str('url') }),
        ...(str('file') === undefined ? {} : { file: str('file') }),
        ...(str('file_id') === undefined ? {} : { fileId: str('file_id') }),
      })
    } else if (typed.type === 'video') {
      out.push({
        kind: 'video',
        ...(str('url') === undefined ? {} : { url: str('url') }),
        ...(str('file') === undefined ? {} : { file: str('file') }),
        ...(str('file_id') === undefined ? {} : { fileId: str('file_id') }),
      })
    } else if (typed.type === 'file') {
      out.push({
        kind: 'file',
        ...(str('url') === undefined ? {} : { url: str('url') }),
        ...(str('file') === undefined ? {} : { file: str('file') }),
        ...(str('file_id') === undefined ? {} : { fileId: str('file_id') }),
        ...((str('name') ?? str('file_name')) === undefined ? {} : { fileName: str('name') ?? str('file_name') }),
        ...(/^[0-9]+$/u.test(str('busid') ?? '') ? { busId: Number(str('busid')) } : {}),
        ...(str('file_size') === undefined
          ? {}
          : { bytes: Number(str('file_size')) }),
      })
    }
  }
  return out
}

export function createInboundSource(options: InboundSourceOptions): InboundSource {
  const endpointId = options.endpointId ?? 'ep-qq-ws';
  const platform = options.platform ?? 'qq-snowluma';
  const now = options.now ?? Date.now;
  const WebSocketImpl = options.WebSocketImpl ?? WebSocket;
  const initialMs = options.backoff?.initialMs ?? 1000;
  const maxMs = options.backoff?.maxMs ?? 60_000;
  const capacity = options.dedupeCapacity ?? 2000;

  const seen = new Set<string>();
  let socket: WebSocket | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoffMs = initialMs;
  let lastEventAt: string | undefined;
  let droppedFrames = 0;
  let reconnectAttempts = 0;
  let connected = false;

  const fault = (step: InboundFault['step'], message: string): void => {
    try {
      options.onFault?.({ step, message });
    } catch {
      /* 故障回调自身出错不能再抛 */
    }
  };

  const remember = (eventId: string): boolean => {
    if (seen.has(eventId)) return false;
    seen.add(eventId);
    if (seen.size > capacity) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    return true;
  };

  const scheduleReconnect = (): void => {
    if (stopped) return;
    reconnectAttempts += 1;
    const delay = Math.min(maxMs, backoffMs);
    backoffMs = Math.min(maxMs, backoffMs * 2);
    timer = setTimeout(() => {
      timer = undefined;
      connect();
    }, delay);
  };

  const handleFrame = (raw: string): void => {
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch (error) {
      droppedFrames += 1;
      fault('parse', `帧不是 JSON：${String((error as Error)?.message ?? error).slice(0, 80)}`);
      return;
    }
    if (event === null || typeof event !== 'object') {
      droppedFrames += 1;
      fault('parse', '帧内容不是对象');
      return;
    }
    let envelope = event as {
      post_type?: unknown;
      notice_type?: unknown;
      sub_type?: unknown;
      target_id?: unknown;
      message_type?: unknown;
      message_id?: unknown;
      time?: unknown;
      self_id?: unknown;
      user_id?: unknown;
      group_id?: unknown;
      sender?: { card?: unknown; nickname?: unknown };
      raw_message?: unknown;
      message?: unknown;
      file?: unknown;
    };
    /*
     * 戳一戳（2026-11-12）。
     *
     * ## 原来是什么样
     *
     * 下面那行 `post_type !== 'message'` 把戳一戳、入群、撤回、好友请求
     * **一律丢掉**。用户在群里戳她，她一点反应都没有 —— 而戳一戳在 QQ 里
     * 就是"叫你呢"，比 @ 还直接。
     *
     * ## 协议形状（OneBot v11）
     *
     * ```json
     * { "post_type": "notice", "notice_type": "notify", "sub_type": "poke",
     *   "user_id": 123456, "target_id": 123456, "group_id": 123456 }
     * ```
     *
     * ## 只接戳向自己的
     *
     * 戳别人的一律不算：群里 A 戳 B 每天都有一堆，她每条都插嘴就是噪音。
     * 戳**她**才是"叫我"，那条要走完整的一轮（`atMe: true` → 闸门必回）。
     */
    if (envelope.post_type !== 'notice' && envelope.post_type !== 'message') {
      droppedFrames += 1;
      return;
    }
    const selfId = envelope.self_id === undefined ? options.botUin : String(envelope.self_id);
    if (selfId !== options.botUin || String(envelope.user_id ?? '') === selfId) {
      droppedFrames += 1;
      return;
    }
    if (envelope.post_type === 'notice' &&
      (envelope.notice_type === 'friend_recall' || envelope.notice_type === 'group_recall')) {
      const senderId = wireId(envelope.user_id);
      const messageId = wireId(envelope.message_id);
      const isGroup = envelope.notice_type === 'group_recall';
      const target = isGroup ? wireId(envelope.group_id) : senderId;
      if (!senderId || !messageId || !target) {
        droppedFrames += 1;
        return;
      }
      try {
        options.onRecall?.({ conversation: `${endpointId}:${isGroup ? 'group' : 'private'}:${target}`, senderId, messageId });
      } catch (error) {
        fault('handler', `onRecall 抛错：${String((error as Error)?.message ?? error).slice(0, 120)}`);
      }
      return;
    }
    if (envelope.post_type === 'notice' && envelope.notice_type === 'group_upload' &&
      typeof envelope.file === 'object' && envelope.file !== null &&
      envelope.group_id !== undefined && envelope.user_id !== undefined) {
      const file = envelope.file as Record<string, unknown>;
      const id = file['id'];
      if (typeof id === 'string' && id !== '') {
        envelope = {
          ...envelope,
          post_type: 'message',
          message_type: 'group',
          message_id: `group-file:${id}`,
          message: [{ type: 'file', data: { file_id: id, name: file['name'], file_size: file['size'], busid: file['busid'], url: file['url'] } }],
        };
      }
    }
    if (envelope.post_type === 'notice') {
      const noticeType = typeof envelope.notice_type === 'string' ? envelope.notice_type : '';
      const subType = typeof envelope.sub_type === 'string' ? envelope.sub_type : '';
      const pokeTarget = envelope.target_id === undefined ? '' : String(envelope.target_id);
      if (noticeType !== 'notify' || subType !== 'poke' || pokeTarget !== selfId) {
        droppedFrames += 1;
        return;
      }
      const pokeyId = envelope.user_id === undefined ? '0' : String(envelope.user_id);
      const pokeEventId = `poke|${String(envelope.time ?? '')}|${pokeyId}|${pokeTarget}`;
      if (!remember(pokeEventId)) {
        droppedFrames += 1;
        return;
      }
      const pokeGroupId = envelope.group_id === undefined ? '' : String(envelope.group_id);
      const pokeMessage: InboundMessage = {
        eventId: pokeEventId,
        platform,
        endpointId,
        botUin: options.botUin,
        conversation:
          pokeGroupId === ''
            ? `${endpointId}:private:${pokeyId}`
            : `${endpointId}:group:${pokeGroupId}`,
        senderId: pokeyId,
        senderName: '',
        /*
         * 正文写成动作而不是符号：模型看到「[戳一戳]」大概率会照着复述，
         * 看到一句人话才知道"有人在戳我"。
         */
        text: '[戳一戳] 有人戳了戳你',
        atMe: true,
        receivedAt: new Date(now()).toISOString(),
        media: [],
        raw: event,
      };
      lastEventAt = pokeMessage.receivedAt;
      try {
        const pokeResult = options.onMessage(pokeMessage);
        if (pokeResult !== undefined && typeof (pokeResult as Promise<void>).catch === 'function') {
          (pokeResult as Promise<void>).catch((error: unknown) => {
            fault('handler', `onMessage 抛错：${String((error as Error)?.message ?? error).slice(0, 120)}`);
          });
        }
      } catch (error) {
        fault('handler', `onMessage 抛错：${String((error as Error)?.message ?? error).slice(0, 120)}`);
      }
      return;
    }
    if (envelope.message_type !== 'private' && envelope.message_type !== 'group') {
      droppedFrames += 1;
      return;
    }
    const messageId = envelope.message_id === undefined ? '' : String(envelope.message_id);
    if (messageId === '') {
      droppedFrames += 1;
      fault('parse', 'message 事件缺少 message_id（无法去重，已丢弃）');
      return;
    }
    const eventId = `${messageId}|${String(envelope.time ?? '')}`;
    // ★ 规则 2：重连重放去重
    if (!remember(eventId)) {
      droppedFrames += 1;
      return;
    }

    const isGroup = envelope.message_type === 'group';
    const targetId = isGroup ? envelope.group_id : envelope.user_id;
    if (targetId === undefined) {
      droppedFrames += 1;
      fault('parse', `${String(envelope.message_type)} 事件缺少 ${isGroup ? 'group_id' : 'user_id'}`);
      return;
    }
    const rawText = extractText(envelope);
    /*
     * `atMe` 必须在**清洗前**算（2026-11-12）。
     *
     * 清洗会把 `@自己` 那颗删掉，之后再判就永远 false —— 群里 @ 她也不理人。
     */
    const atMe = rawText.includes(`@${selfId}`) || rawText.includes(`[CQ:at,qq=${selfId}]`);
    /*
     * 正文清洗：CQ 码 → 人话，并去掉 `@自己`（2026-11-12）。
     *
     * 不清的话模型收到的是
     * ```
     * [CQ:at,qq=123456] 同伴今天干嘛了
     * ```
     * —— 一串内部 id 直接怼进它读的那句话里。详见 `cleanInboundText` 的注释。
     */
    const text = cleanInboundText(rawText, selfId);
    const media = extractMedia(envelope);
    const onlyFile = media.length === 1 && media[0]?.kind === 'file' && media[0].fileId !== undefined &&
      /^(?:\[文件\])?$/u.test(text.trim());
    if (isGroup && onlyFile && !remember(`group-file|${String(targetId)}|${media[0]?.fileId}`)) return;

    const recallMessageId = wireId(envelope.message_id);
    const quoteId = replyId(envelope);
    const sentAt = Number(wireId(envelope.time) || NaN) * 1000;
    const message: InboundMessage = {
      eventId,
      ...(recallMessageId === '' ? {} : { messageId: recallMessageId }),
      ...(quoteId ? { quoteId } : {}),
      ...(Number.isSafeInteger(sentAt) ? { sentAt } : {}),
      platform,
      endpointId,
      botUin: options.botUin,
      conversation: `${endpointId}:${isGroup ? 'group' : 'private'}:${String(targetId)}`,
      senderId: envelope.user_id === undefined ? '0' : String(envelope.user_id),
      senderName: String(envelope.sender?.card ?? envelope.sender?.nickname ?? ''),
      text,
      ownerActionText: directOneBotActionText(envelope),
      atMe,
      receivedAt: new Date(now()).toISOString(),
      /* 媒体段（2026-11-10）：只抽引用，不下载。 */
      media,
      raw: event,
    };
    lastEventAt = message.receivedAt;

    try {
      const result = options.onMessage(message);
      if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((error: unknown) => {
          fault('handler', `onMessage 抛错：${String((error as Error)?.message ?? error).slice(0, 120)}`);
        });
      }
    } catch (error) {
      fault('handler', `onMessage 抛错：${String((error as Error)?.message ?? error).slice(0, 120)}`);
    }
  };

  const connect = (): void => {
    if (stopped) return;
    let url: URL;
    try {
      url = new URL(options.endpoint);
    } catch {
      fault('connect', `端点不是合法 URL：${options.endpoint}`);
      return;
    }
    if (options.token !== undefined && options.token !== '') url.searchParams.set('access_token', options.token);

    let ws: WebSocket;
    try {
      ws = new WebSocketImpl(url.toString());
    } catch (error) {
      fault('connect', `创建 WS 失败：${String((error as Error)?.message ?? error).slice(0, 100)}`);
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.addEventListener('open', () => {
      if (stopped || socket !== ws) return;
      connected = true;
      backoffMs = initialMs; // 成功即重置退避
      reconnectAttempts = 0;
    });

    ws.addEventListener('message', (event) => {
      if (stopped || socket !== ws) return;
      if (typeof event.data !== 'string') {
        droppedFrames += 1;
        fault('parse', '收到二进制帧（OneBot v11 只用文本帧）');
        return;
      }
      handleFrame(event.data);
    });

    // ★ 规则 4：连接层失败要报出来，且不吞
    ws.addEventListener('error', () => {
      if (stopped || socket !== ws) return;
      fault('connect', `WS 错误（${url.host}）：连接中断或握手失败`);
    });

    ws.addEventListener('close', () => {
      if (stopped || socket !== ws) return;
      socket = undefined;
      connected = false;
      fault('connect', `连接已关闭，将在 ${Math.min(maxMs, backoffMs)}ms 后重连`);
      scheduleReconnect();
    });
  };

  return {
    resumePolling() {
      if (stopped || connected || socket !== undefined || timer === undefined) return false;
      clearTimeout(timer);
      timer = undefined;
      connect();
      return true;
    },
    start() {
      if (socket !== undefined || timer !== undefined) return;
      stopped = false;
      connect();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        socket?.close();
      } catch {
        /* ignore */
      }
      socket = undefined;
      connected = false;
    },
    status() {
      return {
        connected,
        ...(lastEventAt === undefined ? {} : { lastEventAt }),
        droppedFrames,
        reconnectAttempts,
      };
    },
  };
}
