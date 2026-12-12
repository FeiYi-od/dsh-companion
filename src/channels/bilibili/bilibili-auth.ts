/**
 * B 站登录态（2026-11-10）。
 *
 * ## 为什么这一层必须先写
 *
 * B 站所有需要"以某个身份说话"的接口都要 cookie。没有登录态，
 * 私信读不了、弹幕发不出 —— 整个通道是死的。
 *
 * ## 两种取得方式
 *
 * ```
 * 扫码   浏览器登录流程：申请二维码 → 轮询状态 → 拿 cookie
 * 手贴   用户从浏览器 F12 抄 Cookie 头，原样存
 * ```
 *
 * 扫码更友好，但**手贴是兜底**：扫码接口偶尔改，手贴永远能用。
 *
 * ## 落盘
 *
 * `data/bilibili-auth.json`，权限 600（里面有 SESSDATA，等价于账号密码）。
 *
 * ## 失败语义
 *
 * 没有登录态 → `undefined`，调用方**不要**假装能发。这比"悄悄失败"好：
 * 用户能一眼看到"未登录"，而不是"消息发了但对面没收到"。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** B 站收到的 cookie 原样存（键值对）。 */
export interface BilibiliCredentials {
  /** 原始 Cookie 头，例如 `SESSDATA=xxx; bili_jct=yyy; DedeUserID=123`。 */
  readonly cookie: string
  /** CSRF token（`bili_jct` 的值）—— 所有写操作都要带。 */
  readonly csrf: string
  /** 自己的 UID（`DedeUserID`）。 */
  readonly uid: string
  /** 昵称（登录后拉一次，失败就是空）。 */
  readonly uname?: string
  readonly obtainedAt: string
}

export interface BilibiliAuthStore {
  /** 读当前登录态；没有就是 `undefined`。 */
  get(): BilibiliCredentials | undefined
  /** 写入（会做基本校验：缺 SESSDATA 或 bili_jct 一律拒）。 */
  save(input: { readonly cookie: string; readonly uid?: string; readonly uname?: string }):
    | { readonly ok: true; readonly credentials: BilibiliCredentials }
    | { readonly ok: false; readonly reason: string }
  /** 清除（登出）。 */
  clear(): void
  /** 只读检查，不触发网络。 */
  status(): { readonly loggedIn: boolean; readonly uid?: string; readonly uname?: string; readonly at?: string }
}

/**
 * 从 Cookie 头里抠出 `bili_jct` 与 `DedeUserID`。
 *
 * 单独抽出来是因为**这是用户手贴时最容易出错的地方**：他可能多贴了
 * `Cookie:` 前缀、可能只贴了一半、可能换行。宽松一点解析，严一点校验。
 */
export function parseCookie(cookie: string): {
  readonly csrf?: string
  readonly uid?: string
  readonly sessdata?: string
  readonly pairs: Readonly<Record<string, string>>
} {
  const pairs: Record<string, string> = {}
  /* 去掉可能被一起复制进来的 `Cookie:` 前缀，并统一换行 */
  const cleaned = cookie.replace(/^\s*cookie\s*:/i, '').replace(/[\r\n]+/g, ' ')
  for (const part of cleaned.split(';')) {
    const trimmed = part.trim()
    if (trimmed.length === 0) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (key.length === 0) continue
    pairs[key] = value
  }
  return {
    ...(pairs['bili_jct'] === undefined ? {} : { csrf: pairs['bili_jct'] }),
    ...(pairs['DedeUserID'] === undefined ? {} : { uid: pairs['DedeUserID'] }),
    ...(pairs['SESSDATA'] === undefined ? {} : { sessdata: pairs['SESSDATA'] }),
    pairs,
  }
}

export function createBilibiliAuthStore(dataDir: string): BilibiliAuthStore {
  const file = join(dataDir, 'bilibili-auth.json')
  let cached: BilibiliCredentials | undefined

  const load = (): BilibiliCredentials | undefined => {
    if (cached !== undefined) return cached
    if (!existsSync(file)) return undefined
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<BilibiliCredentials>
      if (typeof raw.cookie !== 'string' || typeof raw.csrf !== 'string' || typeof raw.uid !== 'string') {
        return undefined
      }
      cached = {
        cookie: raw.cookie,
        csrf: raw.csrf,
        uid: raw.uid,
        ...(raw.uname === undefined ? {} : { uname: raw.uname }),
        obtainedAt: typeof raw.obtainedAt === 'string' ? raw.obtainedAt : new Date().toISOString(),
      }
      return cached
    } catch {
      /* 文件坏了就当没登录 —— 不要抛，否则整个通道起不来 */
      return undefined
    }
  }

  return {
    get: load,

    save(input) {
      const parsed = parseCookie(input.cookie)
      if (parsed.sessdata === undefined || parsed.sessdata.length === 0) {
        return { ok: false, reason: 'Cookie 里没有 SESSDATA —— 多半没登录成功，或者只复制了一半' }
      }
      if (parsed.csrf === undefined || parsed.csrf.length === 0) {
        return { ok: false, reason: 'Cookie 里没有 bili_jct —— 没有它发不了任何消息（写操作需要它）' }
      }
      const uid = input.uid ?? parsed.uid
      if (uid === undefined || uid.length === 0) {
        return { ok: false, reason: 'Cookie 里没有 DedeUserID，也没指定 uid —— 不知道自己是谁' }
      }

      const credentials: BilibiliCredentials = {
        cookie: input.cookie.replace(/^\s*cookie\s*:/i, '').replace(/[\r\n]+/g, ' ').trim(),
        csrf: parsed.csrf,
        uid,
        ...(input.uname === undefined ? {} : { uname: input.uname }),
        obtainedAt: new Date().toISOString(),
      }

      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const temp = `${file}.${randomUUID()}.tmp`
      /* 600：这个文件里的 SESSDATA 等价于账号密码，不能让别的用户读到 */
      writeFileSync(temp, `${JSON.stringify(credentials, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      try {
        renameSync(temp, file)
      } catch (error: unknown) {
        try {
          unlinkSync(temp)
        } catch {
          /* 清理失败无所谓 */
        }
        throw error
      }
      cached = credentials
      return { ok: true, credentials }
    },

    clear() {
      cached = undefined
      try {
        if (existsSync(file)) unlinkSync(file)
      } catch {
        /* 删不掉也不该让登出失败 */
      }
    },

    status() {
      const current = load()
      if (current === undefined) return { loggedIn: false }
      return {
        loggedIn: true,
        uid: current.uid,
        ...(current.uname === undefined ? {} : { uname: current.uname }),
        at: current.obtainedAt,
      }
    },
  }
}
