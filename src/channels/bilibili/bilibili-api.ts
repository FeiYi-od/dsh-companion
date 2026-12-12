/**
 * B 站消息 API（2026-11-10）。
 *
 * ## 只做三件事
 *
 * ```
 * 拉私信   收件箱轮询（bilibili 的私信接口）
 * 发私信   以她自己的号回过去
 * 发弹幕   在直播间说话
 * ```
 *
 * ## 与 `bilibili-mcp` / whale / scroll 的区别
 *
 * 那些项目**自己起 agent** 去读、去判断、去回。这里**不判断任何东西** ——
 * 拿到的消息原样返回，发出去的内容由调用方决定。
 * 判断在人设和记忆那套里（`dsh-companion` 的 turn 管线），不在这里。
 *
 * ## 风控
 *
 * B 站对高频写操作很敏感（412 / 429）。这里的做法：
 *
 * ```
 * 每一次写操作之间强制至少 WRITE_INTERVAL_MS
 * 撞到 412/429 立刻进入退避，退避期间写操作直接拒绝（不排队、不重试）
 * ```
 *
 * **没有自动重试** —— 重试是风控的加速器，交给用户的作息去解决。
 */

import type { BilibiliCredentials } from './bilibili-auth.ts'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** 两次写之间至少隔这么久（毫秒）。实测 1.5 秒以下容易被判连击。 */
export const WRITE_INTERVAL_MS = 1500

/** 撞到风控后的退避阶梯（毫秒）。 */
export const RISK_BACKOFF_MS = [5 * 60_000, 10 * 60_000, 20 * 60_000, 30 * 60_000] as const

/**
 * B 站的业务级风控码（HTTP 200 但 `code` 是这个值）。
 *
 * 这几个**不是"重试就好"**，是"停手"：
 *
 * ```
 * -509  请求过于频繁（私信专用；参考 astrbot_plugin_bilibili_ai_bot 的实测）
 * -412  风控校验失败
 * -352  风控校验失败（另一个形态）
 * 10030 弹幕内容被过滤
 * 10031 弹幕发送过快
 * ```
 *
 * 把它们当普通错误重试，只会让封禁来得更快。
 */
export const RISK_CODES = new Set([-509, -412, -352])

/** 私信专属的"太频繁"码 —— 退避起点比通用风控长一倍。 */
export const DM_RATE_LIMIT_CODE = -509

/** 一条私信（或弹幕）的归一化形状。 */
export interface BilibiliMessage {
  /** 幂等键。 */
  readonly id: string
  /** 会话键：私信是对方的 uid，弹幕是房间号。 */
  readonly conversation: string
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly at: string
  readonly kind: 'dm' | 'danmaku'
}

export interface BilibiliApiDeps {
  readonly getCredentials: () => BilibiliCredentials | undefined
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface BilibiliApi {
  /** 拉一次私信收件箱（只返回比上次新的）。 */
  pollDm(): Promise<readonly BilibiliMessage[]>
  /** 发私信。`csrf` 从登录态取。 */
  sendDm(input: { readonly uid: string; readonly text: string }): Promise<BilibiliWriteResult>
  /** 发弹幕到直播间。 */
  sendDanmaku(input: {
    readonly roomId: string
    readonly text: string
  }): Promise<BilibiliWriteResult>
  /** 现在能不能写（退避中就是 `false`）。 */
  canWrite(): { readonly ok: boolean; readonly retryInMs?: number; readonly reason?: string }
  /** 当前风控状态（面板诊断用）。 */
  riskStatus(): { readonly backoffUntil?: string; readonly consecutive: number }
}

export type BilibiliWriteResult =
  | { readonly ok: true; readonly id?: string }
  | { readonly ok: false; readonly reason: string; readonly retryInMs?: number }

/** 剥掉 `<em class="keyword">` 这类富文本标签 —— B 站私信正文带这个。 */
export function stripTags(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

export function createBilibiliApi(deps: BilibiliApiDeps): BilibiliApi {
  const doFetch = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((): void => {})

  let lastWriteAt = 0
  let backoffUntil = 0
  let consecutiveRisk = 0
  /** 已经交付过的消息 id —— 防重复进 turn。 */
  const seen = new Set<string>()

  const headers = (cookie: string): Record<string, string> => ({
    'user-agent': UA,
    cookie,
    referer: 'https://message.bilibili.com/',
    origin: 'https://message.bilibili.com',
  })

  const canWrite = (): { readonly ok: boolean; readonly retryInMs?: number; readonly reason?: string } => {
    const current = now()
    if (current < backoffUntil) {
      return {
        ok: false,
        retryInMs: backoffUntil - current,
        reason: `风控退避中，还要等 ${String(Math.ceil((backoffUntil - current) / 60_000))} 分钟`,
      }
    }
    const since = current - lastWriteAt
    if (lastWriteAt > 0 && since < WRITE_INTERVAL_MS) {
      return { ok: false, retryInMs: WRITE_INTERVAL_MS - since, reason: '写操作太密（至少隔 1.5 秒）' }
    }
    return { ok: true }
  }

  /** 记一次风控命中，进入下一级退避。 */
  const noteRisk = (httpStatus: number): void => {
    const step = RISK_BACKOFF_MS[Math.min(consecutiveRisk, RISK_BACKOFF_MS.length - 1)]
    consecutiveRisk += 1
    backoffUntil = now() + (step ?? 30 * 60_000)
    log(
      'warn',
      `[companion:bilibili] 撞到风控 HTTP ${String(httpStatus)}，退避 ${String(Math.round((step ?? 0) / 60_000))} 分钟`,
    )
  }

  return {
    canWrite,

    riskStatus() {
      return {
        consecutive: consecutiveRisk,
        ...(backoffUntil > now() ? { backoffUntil: new Date(backoffUntil).toISOString() } : {}),
      }
    },

    async pollDm() {
      const credentials = deps.getCredentials()
      if (credentials === undefined) return []

      /*
       * `msgfeed` 的 `feed/latest` 只要登录态就能读，不需要 csrf。
       * 返回的是"消息中心"的最新条目，含私信与新粉丝等 —— 只挑私信。
       */
      const url = 'https://api.vc.bilibili.com/x/im/web/msgfeed/latest?build=0&mobi_app=web'
      let response: Response
      try {
        response = await doFetch(url, { headers: headers(credentials.cookie) })
      } catch (error: unknown) {
        log('warn', `[companion:bilibili] 拉私信失败：${error instanceof Error ? error.message : 'network'}`)
        return []
      }
      if (response.status === 412 || response.status === 429) {
        noteRisk(response.status)
        return []
      }
      if (!response.ok) {
        log('warn', `[companion:bilibili] 拉私信 HTTP ${String(response.status)}`)
        return []
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        return []
      }

      const code = (payload as { code?: unknown }).code
      if (code !== 0) {
        /* -101 是未登录 —— 这是个明确的信号，不该静默 */
        log('warn', `[companion:bilibili] 拉私信被拒 code=${String(code)}（-101 = 登录态失效）`)
        return []
      }

      const items = (payload as { data?: { items?: unknown } }).data?.items
      if (!Array.isArray(items)) return []

      const out: BilibiliMessage[] = []
      for (const raw of items) {
        if (raw === null || typeof raw !== 'object') continue
        const item = raw as {
          id?: unknown
          type?: unknown
          user?: { id?: unknown; nickname?: unknown }
          item?: { source?: unknown; content?: unknown }
          ts?: unknown
        }
        /* type 4 是私信；其余（新粉丝、系统通知）跳过 */
        if (item.type !== 4) continue

        const id = String(item.id ?? '')
        if (id.length === 0 || seen.has(id)) continue

        const senderId = String(item.user?.id ?? '')
        const senderName = String(item.user?.nickname ?? senderId)
        const text = stripTags(String(item.item?.content ?? ''))
        if (text.length === 0) continue

        seen.add(id)
        out.push({
          id: `dm:${id}`,
          conversation: `bilibili:dm:${senderId}`,
          senderId,
          senderName,
          text,
          at: new Date(Number(item.ts ?? 0) * 1000 || now()).toISOString(),
          kind: 'dm',
        })
      }

      /* 只保留最近 2000 条 id，防内存无界 */
      if (seen.size > 2000) {
        const keep = [...seen].slice(-1000)
        seen.clear()
        for (const id of keep) seen.add(id)
      }
      return out
    },

    async sendDm(input) {
      const credentials = deps.getCredentials()
      if (credentials === undefined) return { ok: false, reason: '未登录' }

      const gate = canWrite()
      if (!gate.ok) return { ok: false, reason: gate.reason ?? '写操作受限', ...(gate.retryInMs === undefined ? {} : { retryInMs: gate.retryInMs }) }

      const body = new URLSearchParams({
        'msg[sender_uid]': credentials.uid,
        'msg[receiver_id]': input.uid,
        'msg[receiver_type]': '1',
        'msg[msg_type]': '1',
        'msg[msg_status]': '0',
        'msg[content]': JSON.stringify({ content: input.text }),
        'msg[timestamp]': String(Math.floor(now() / 1000)),
        'msg[dev_id]': '372778FD-E9F5-4C7E-9F0F-0E5C0F1A2B3C',
        csrf: credentials.csrf,
        csrf_token: credentials.csrf,
        build: '0',
        mobi_app: 'web',
      })

      let response: Response
      try {
        lastWriteAt = now()
        response = await doFetch('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
          method: 'POST',
          headers: {
            ...headers(credentials.cookie),
            'content-type': 'application/x-www-form-urlencoded',
            referer: `https://message.bilibili.com/#/whisper/mid${input.uid}`,
          },
          body: body.toString(),
        })
      } catch (error: unknown) {
        return { ok: false, reason: error instanceof Error ? error.message : '网络错误' }
      }

      if (response.status === 412 || response.status === 429) {
        noteRisk(response.status)
        return { ok: false, reason: `风控 HTTP ${String(response.status)}` }
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        return { ok: false, reason: `HTTP ${String(response.status)}` }
      }
      const code = (payload as { code?: unknown }).code
      const message = (payload as { message?: unknown }).message
      if (code === 0) {
        consecutiveRisk = 0
        return { ok: true, id: String((payload as { data?: { msg_key?: unknown } }).data?.msg_key ?? '') || undefined }
      }

      /*
       * `-509` 是私信的"太频繁"（2026-11-10，来源见 RISK_CODES 注释）。
       *
       * 它和 412 的区别：412 是 HTTP 层，-509 是业务层（HTTP 200 但 code=-509）。
       * 早期实现只看了 HTTP 状态，所以 `-509` 会被当成普通失败 → 用户看到
       * "发失败"，重试一次 → 更频繁 → 更久发不出去。
       *
       * 这里把它也计入风控退避，**并且不重试**。
       */
      if (typeof code === 'number' && (RISK_CODES.has(code) || code === DM_RATE_LIMIT_CODE)) {
        noteRisk(200)
        return {
          ok: false,
          reason: `B 站限流（code=${String(code)}），已进入退避：${String(message ?? '')}`.trim(),
        }
      }
      return { ok: false, reason: `code=${String(code)} ${String(message ?? '')}`.trim() }
    },

    async sendDanmaku(input) {
      const credentials = deps.getCredentials()
      if (credentials === undefined) return { ok: false, reason: '未登录' }

      const gate = canWrite()
      if (!gate.ok) return { ok: false, reason: gate.reason ?? '写操作受限', ...(gate.retryInMs === undefined ? {} : { retryInMs: gate.retryInMs }) }

      /*
       * 发弹幕需要真实房间号（短号要先 resolve 成长号）。
       * 调用方传进来的应该是**已经解析好的** roomId —— 这里不再自己 resolve，
       * 免得一个写操作里塞两次请求（第二次失败会把第一次的成功也变成失败）。
       */
      const body = new URLSearchParams({
        bubble: '0',
        msg: input.text,
        color: '16777215',
        mode: '1',
        fontsize: '25',
        rnd: String(Math.floor(now() / 1000)),
        roomid: input.roomId,
        csrf: credentials.csrf,
        csrf_token: credentials.csrf,
      })

      let response: Response
      try {
        lastWriteAt = now()
        response = await doFetch('https://api.live.bilibili.com/msg/send', {
          method: 'POST',
          headers: {
            ...headers(credentials.cookie),
            'content-type': 'application/x-www-form-urlencoded',
            referer: `https://live.bilibili.com/${input.roomId}`,
          },
          body: body.toString(),
        })
      } catch (error: unknown) {
        return { ok: false, reason: error instanceof Error ? error.message : '网络错误' }
      }

      if (response.status === 412 || response.status === 429) {
        noteRisk(response.status)
        return { ok: false, reason: `风控 HTTP ${String(response.status)}` }
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        return { ok: false, reason: `HTTP ${String(response.status)}` }
      }
      const code = (payload as { code?: unknown }).code
      const message = (payload as { message?: unknown; msg?: unknown }).message ?? (payload as { msg?: unknown }).msg
      if (code === 0) {
        consecutiveRisk = 0
        return { ok: true }
      }
      /*
       * 弹幕接口的常见拒绝码：
       *   10030 内容被过滤  10031 发送过快  10032/10033 需要验证
       * 这些都不是"重试就好"，如实告诉调用方。
       */
      return { ok: false, reason: `code=${String(code)} ${String(message ?? '')}`.trim() }
    },
  }
}
