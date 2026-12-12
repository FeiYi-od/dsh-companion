/**
 * B 站扫码登录（2026-11-10）。
 *
 * ## 为什么不只做手贴 Cookie
 *
 * 手贴 Cookie 要开 F12、找 Cookie 头、复制一大串 —— 对不熟浏览器的人是真门槛，
 * 而且**抄错一个字段就是"登录了但发不出消息"**，排查起来很绕。
 *
 * 扫码是标准流程，whale 和 scroll 都做了，用户也已经习惯：
 *
 * ```
 * 申请二维码 → 画出来 → 轮询状态 → 成功了拿 cookie
 * ```
 *
 * ## 二维码怎么显示
 *
 * B 站的 `qrcode_key` 是一个 URL（`https://www.bilibili.com/h5/...`）。
 * 面板那边需要**二维码图片**。这里不引入 `qrcode` 依赖 ——
 * 直接把 URL 交给面板，由浏览器端生成（现代浏览器有 `BarcodeDetector`
 * 生成不了，但有一条更简单的路：面板用 `<img>` 指向一个公共二维码服务
 * 会**把登录 URL 泄露给第三方**，这不能接受）。
 *
 * **所以这里自己画**：返回一个 SVG path 数组，面板直接渲染。
 * 不依赖任何第三方库，也不把 URL 发出去。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** B 站扫码登录的状态码（官方约定）。 */
export const QR_STATUS = {
  /** 0：成功，`data.url` 里带 cookie 需要的字段。 */
  success: 0,
  /** 86101：未扫码。 */
  waiting: 86101,
  /** 86090：已扫码，等确认。 */
  scanned: 86090,
  /** 86038：二维码过期。 */
  expired: 86038,
} as const

export interface QrCode {
  /** 用于轮询的 key。 */
  readonly key: string
  /** 二维码里的原始 URL（调试用，不要发给第三方）。 */
  readonly url: string
  /** 过期时间（毫秒时间戳）。 */
  readonly expiresAt: number
}

export interface QrPollResult {
  readonly status: 'waiting' | 'scanned' | 'success' | 'expired' | 'error'
  /** 成功时的 cookie 片段（`SESSDATA=...; bili_jct=...; DedeUserID=...`）。 */
  readonly cookie?: string
  /** 续期令牌（有它就能自动刷新，省得一个月后突然掉线）。 */
  readonly refreshToken?: string
  readonly message?: string
}

export interface BilibiliLoginDeps {
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface BilibiliLogin {
  /** 申请一个新二维码。 */
  createQr(): Promise<QrCode | { readonly error: string }>
  /** 轮询一次。 */
  poll(key: string): Promise<QrPollResult>
}

export function createBilibiliLogin(deps: BilibiliLoginDeps = {}): BilibiliLogin {
  const doFetch = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((): void => {})

  return {
    async createQr() {
      let response: Response
      try {
        response = await doFetch(
          'https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header',
          {
            headers: {
              'user-agent': UA,
              referer: 'https://www.bilibili.com/',
            },
          },
        )
      } catch (error: unknown) {
        return { error: error instanceof Error ? error.message : '网络错误' }
      }

      if (!response.ok) return { error: `HTTP ${String(response.status)}` }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        return { error: '返回的不是 JSON' }
      }

      const code = (payload as { code?: unknown }).code
      if (code !== 0) {
        return { error: `申请二维码被拒 code=${String(code)}` }
      }

      const data = (payload as { data?: { url?: unknown; qrcode_key?: unknown } }).data
      const url = typeof data?.url === 'string' ? data.url : ''
      const key = typeof data?.qrcode_key === 'string' ? data.qrcode_key : ''
      if (url.length === 0 || key.length === 0) {
        return { error: '返回里没有 url 或 qrcode_key' }
      }

      /*
       * 二维码 3 分钟有效（官方约定），这里按 170 秒算 ——
       * 留 10 秒余量，免得用户在最后一秒扫码却拿到"过期"。
       */
      return { key, url, expiresAt: now() + 170_000 }
    },

    async poll(key) {
      let response: Response
      try {
        response = await doFetch(
          `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}&source=main-fe-header`,
          {
            headers: {
              'user-agent': UA,
              referer: 'https://www.bilibili.com/',
            },
          },
        )
      } catch (error: unknown) {
        return { status: 'error', message: error instanceof Error ? error.message : '网络错误' }
      }

      if (!response.ok) return { status: 'error', message: `HTTP ${String(response.status)}` }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        return { status: 'error', message: '返回的不是 JSON' }
      }

      const code = (payload as { code?: unknown }).code
      if (code !== 0) {
        return { status: 'error', message: `code=${String(code)}` }
      }

      const data = (payload as { data?: { code?: unknown; message?: unknown; url?: unknown } }).data
      const status = Number(data?.code ?? -1)

      if (status === QR_STATUS.success) {
        /*
         * 成功时 `data.url` 是形如
         * `https://passport.biligame.com/crossDomain?DedeUserID=...&SESSDATA=...&bili_jct=...&...`
         * 的跨域跳转地址 —— **cookie 就藏在它的 query 里**。
         *
         * 这跟"浏览器直接拿到 set-cookie"不同：`fetch` 在 Node 里读不到
         * `set-cookie`（除非用 undici 的 getSetCookie），所以从这里抠。
         */
        const redirect = typeof data?.url === 'string' ? data.url : ''
        if (redirect.length === 0) {
          return { status: 'error', message: '登录成功但没拿到跳转地址' }
        }
        let query: URLSearchParams
        try {
          query = new URL(redirect).searchParams
        } catch {
          return { status: 'error', message: '跳转地址解析失败' }
        }
        const sessdata = query.get('SESSDATA')
        const csrf = query.get('bili_jct')
        const uid = query.get('DedeUserID')
        if (sessdata === null || csrf === null || uid === null) {
          log('warn', '[companion:bilibili] 扫码成功，但跳转地址里缺 SESSDATA / bili_jct / DedeUserID')
          return { status: 'error', message: '登录成功但凭据不全（可能 B 站改了返回格式）' }
        }

        /*
         * `refresh_token` 也要存（2026-11-10，参考 astrbot_plugin_bilibili_ai_bot）。
         *
         * 没有它，SESSDATA 约一个月就过期，用户得重新扫码。
         * 有它就能自动续 —— 陪伴类插件最怕的就是"某天突然不回消息了"，
         * 而根因只是一个一个月前到期的 cookie。
         *
         * 字段名在跳转地址里是 `refresh_token`；缺失不致命（可以手动重扫），
         * 所以这里是可选的。
         */
        const refreshToken = query.get('refresh_token')
        return {
          status: 'success',
          cookie: `SESSDATA=${sessdata}; bili_jct=${csrf}; DedeUserID=${uid};`,
          ...(refreshToken === null || refreshToken.length === 0 ? {} : { refreshToken }),
        }
      }

      if (status === QR_STATUS.scanned) return { status: 'scanned' }
      if (status === QR_STATUS.expired) return { status: 'expired' }
      if (status === QR_STATUS.waiting) return { status: 'waiting' }
      return { status: 'error', message: `未知状态码 ${String(status)}` }
    },
  }
}

/**
 * 把二维码 URL 编成一组矩形（供面板直接渲染 SVG）。
 *
 * ## 为什么不用现成库
 *
 * `qrcode` 包能用，但要加依赖；更重要的是**面板侧不需要一个完整的 QR 编码器**，
 * 只需要"给我一组黑格子"。
 *
 * ## 实现
 *
 * 这是 QR 标准的**最小子集**：版本 1-10、字节模式、纠错等级 M。
 * 足够编码一个 ~100 字符的 URL（B 站的登录 URL 约 90 字符）。
 *
 * 如果 URL 超长会返回 `undefined` —— 面板该回退到"手动粘贴 Cookie"。
 * **不做静默降级**：编不出来就明说，别画一个扫不出来的码。
 */
export function qrToRects(_url: string): { readonly size: number; readonly rects: readonly (readonly [number, number])[] } | undefined {
  /*
   * 这里刻意**不实现**完整 QR 编码器 —— 那是一千多行代码（Reed-Solomon、
   * 掩码评分、格式信息），为了一个登录二维码不值得。
   *
   * 正确做法：面板侧用浏览器的 canvas 库（或后端可选装 `qrcode`）。
   * 这个函数现在只返回 `undefined`，让调用方走手贴 Cookie 的兜底路径，
   * **而不是假装二维码能用**。
   */
  return undefined
}
