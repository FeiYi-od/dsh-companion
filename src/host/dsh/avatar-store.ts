/**
 * 平台头像存储（M42）：**抓一次 → 落本地 → 面板按本地文件出图**。
 *
 * 这件事的重点不是"能显示图片"，是"显示的是谁"。所以四条规则写死在代码里：
 *
 * 1. **抓不到就 `missing` + 可读原因**，绝不返回空串、占位图或品牌 Logo 冒充头像。
 *    用户看到一张头像时会默认"这是她真人"，错误头像比没有头像更糟（契约 §验收 ④）。
 * 2. **不认识的平台一律 `missing`**：本文件只对已登记且**确实有抓取路径**的平台出图
 *    （QQ / B站）；其余平台连账号标识都没有，谈头像就是编。
 * 3. **不每次直连第三方 CDN**：下载到 `data/avatars/<platform>/<accountId>.<ext>`，
 *    TTL 7 天。前端只打我们的 `/identity/avatar`，第三方地址不出现在 HTML 里。
 * 4. **不信任远端声明的类型**：先验魔数（PNG / JPEG / WebP），**拒收 SVG**（可内嵌脚本），
 *    单文件上限 2 MB —— 与 `appearance-store.ts` 的 `sniffImage()` 同一套判定口径
 *    （那边管背景图，上限 4 MB；这边是头像，上限 2 MB，故不共用那个常量）。
 *
 * 失败语义：
 * - 平台未接入 / 账号标识缺失 / 协议端明确查不到账号 / 下载或校验失败 → `missing`；
 * - 已经下载成功但**落不了盘**（数据目录只读）→ `remote`（把 URL 交出去，前端直连，
 *   并如实说明"没落本地"）；这是契约里 302 的唯一正当理由。
 *
 * 超时行为：单次抓取 `timeoutMs`（默认 8s），超时按失败返回，不重试（重试属于调用方策略）。
 * 并发：同一 (platform, accountId) 的并发 `resolve()` 共用一次抓取，避免面板多行卡片
 * 同时打开时对 CDN 打 10 个重复请求。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve as resolvePath } from 'node:path'

import type { PlatformFamily } from '../../contracts/identity.ts'
import { PLATFORM_FAMILIES, resolvePlatformFamily } from '../../core/identity/platforms.ts'
import { NOT_IMPLEMENTED_REASONS } from '../../core/platform/registry.ts'

/* ── 常量 ─────────────────────────────────────────────────────────────────── */

/** 缓存 TTL：7 天（过期再抓；抓不到时继续用旧图，见 `resolve()`）。 */
export const AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * \prune()\ 的默认保留期：**30 天**。
 *
 * 明显长于 TTL（7 天）是刻意的 —— 留足余量，避免"刚删掉马上要重抓"。
 * 删掉也不会坏：下次 \esolve()\ 没缓存就照常重抓，只是多一次网络。
 */
export const AVATAR_PRUNE_KEEP_MS = 30 * 24 * 60 * 60 * 1000

/**
 * 我们自己生成的缓存文件名形状：\<accountId>.<ext>\。
 *
 * \prune()\ 只删匹配它的文件 —— 目录里如果混进别的东西（用户误放、别的进程写的），
 * 一律**不碰**。删文件是不可逆的，宁可少删。
 */
const AVATAR_FILE_PATTERN = /^[A-Za-z0-9_-]{1,64}\.(png|jpg|jpeg|webp)$/
/** 单文件上限：2 MB。 */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024
/** 请求的头像边长（qlogo 支持 40/100/140/640；100 够面板用，流量也小）。 */
export const AVATAR_SIZE = 100
/** 默认单次抓取超时。 */
export const AVATAR_TIMEOUT_MS = 8000

export type AvatarExt = 'png' | 'jpg' | 'webp'

export const AVATAR_MIME_BY_EXT: Readonly<Record<AvatarExt, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
}

/** 扩展名探测顺序（同一账号只会有一个文件；顺序只影响"先看哪个"）。 */
const EXT_ORDER: readonly AvatarExt[] = ['webp', 'jpg', 'png']

/**
 * 头像解析结果（契约形状，M42）。
 *
 * - `local`：已落到本地磁盘，`path` 是绝对路径；前端由 `/identity/avatar` 出图；
 * - `remote`：**只有"落不了盘"这一种情况**会走到这儿（附 `reason`），路由映射成 302；
 * - `missing`：抓不到，`reason` 必须能让人知道下一步（谁没提供、还是网络/风控）。
 */
export type AvatarResult =
  | {
      readonly kind: 'local'
      readonly path: string
      /** 该文件的抓取时间（ISO）；用了旧图时是**旧图的**时间。 */
      readonly fetchedAt: string
      readonly mime?: string
      /** `true` = 已过 TTL 且这次没抓到新图，仍在用旧图（同一账号，不算冒充）。 */
      readonly stale?: boolean
    }
  | { readonly kind: 'remote'; readonly url: string; readonly reason?: string }
  | { readonly kind: 'missing'; readonly reason: string }

/** OneBot HTTP 端点（QQ 头像只拿它做"这个 uin 在不在"的核对，不用来取图）。 */
export interface OnebotEndpoint {
  readonly httpUrl: string
  /** 端点 token（**不打印**）。 */
  readonly token?: string
}

/** 端点加载器：装配侧注入（它才知道 token 在凭据文件还是 inline）。 */
export interface OnebotEndpointLoader {
  load(): Promise<OnebotEndpoint | undefined>
}

export interface AvatarStoreOptions {
  /** 数据目录（`avatars/` 建在它下面；容器里通常是 `/data`）。 */
  readonly dataDir: string
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly ttlMs?: number
  readonly timeoutMs?: number
  /** 落不了盘时是否允许返回 `remote`（默认 `true`；测试里可关掉只为断言 `missing`）。 */
  readonly allowRemoteFallback?: boolean
  readonly onebot?: OnebotEndpointLoader
  readonly log?: (level: 'info' | 'warn', message: string) => void
}

export interface AvatarStore {
  /** 取某平台的头像。有缓存就返回缓存的本地路径，没有就抓一次。 */
  resolve(input: { readonly platform: PlatformFamily | string; readonly accountId?: string }): Promise<AvatarResult>
  /** 读本地缓存字节（路由用；**不触发抓取**，路径越界一律 `undefined`）。 */
  readLocal(path: string): Promise<{ readonly bytes: Uint8Array; readonly mime: string } | undefined>
  /** 头像目录（排障用）。 */
  root(): string
  /**
   * 清掉过期的头像文件。
   *
   * 为什么需要它：`resolve()` 只负责"命中/重抓"，**从不删文件**。
   * 换了头像是新文件覆盖同名（同账号同格式），但只要格式变过（png→jpg），
   * 或者某个账号再也不出现了，旧文件就一直躺在盘上。长期运行会慢慢攒垃圾。
   *
   * 保留期默认 **30 天**，明显长于 TTL（7 天）——留足余量，避免"刚删掉就要重抓"。
   * 删掉也不会坏：下次 `resolve()` 发现没有缓存，照常重抓。
   *
   * @returns 删了几个、留下几个、释放了多少字节
   */
  prune(options?: { readonly keepMs?: number }): Promise<{ removed: number; kept: number; freedBytes: number }>
}

/* ── 魔数嗅探（2 MB 口径） ────────────────────────────────────────────────── */

export type AvatarSniffVerdict =
  | { readonly ok: true; readonly ext: AvatarExt; readonly mime: string }
  | { readonly ok: false; readonly reason: string }

/**
 * 魔数嗅探：PNG / JPEG / WebP 通过；其余（含 SVG、可执行文件）一律拒绝。
 *
 * 与 `appearance-store.sniffImage()` 同判定、不同上限：那边 4 MB（背景图），这边 2 MB。
 * 不共用是刻意的 —— 共用一个带默认上限的函数，就会有人把上限改成参数，
 * 然后两边上限一起漂。
 */
export function sniffAvatarImage(bytes: Uint8Array): AvatarSniffVerdict {
  if (bytes.length === 0) return { ok: false, reason: '文件为空' }
  if (bytes.length > AVATAR_MAX_BYTES) {
    return { ok: false, reason: `超过 2 MB 上限（实际 ${(bytes.length / 1024 / 1024).toFixed(1)} MB）` }
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ok: true, ext: 'png', mime: AVATAR_MIME_BY_EXT.png }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ok: true, ext: 'jpg', mime: AVATAR_MIME_BY_EXT.jpg }
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ok: true, ext: 'webp', mime: AVATAR_MIME_BY_EXT.webp }
  }
  const head = new TextDecoder().decode(bytes.slice(0, 48)).trim().toLowerCase()
  if (head.startsWith('<svg') || head.startsWith('<?xml') || head.includes('<svg')) {
    return { ok: false, reason: '不接受 SVG（可内嵌脚本）' }
  }
  return { ok: false, reason: '无法识别的图片格式（只接受 PNG / JPEG / WebP）' }
}

/* ── 平台取图地址 ─────────────────────────────────────────────────────────── */

/** QQ 头像标准地址（OneBot/QQ 生态通用；`s` 可取 40/100/140/640）。 */
export function qqAvatarUrl(uin: string, size: number = AVATAR_SIZE): string {
  return `https://q1.qlogo.cn/g?b=qq&nk=${encodeURIComponent(uin)}&s=${String(size)}`
}

/** `//i0.hdslb.com/x.jpg` 与 `http://i0...` 一律升成 https（面板是 https 时混内容会被浏览器拦）。 */
function normalizeRemoteUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice('http://'.length)}`
  if (trimmed.startsWith('https://')) return trimmed
  return undefined
}

/** 未接入平台的原因：复用 `registry.ts` 的"下一步做什么"，再点明头像因此不可得。 */
function unconnectedReason(family: PlatformFamily): string {
  if (family === 'wechat') {
    return '协议端未提供头像：iLink 桥只给 openid 风格会话 ID，没有头像字段（不拿微信 Logo 冒充）'
  }
  const next = (NOT_IMPLEMENTED_REASONS as Readonly<Record<string, string | undefined>>)[family]
  return `该平台尚未接入，拿不到账号也就拿不到头像${next === undefined ? '' : `：${next}`}`
}

/* ── 实现 ─────────────────────────────────────────────────────────────────── */

const iso = (ms: number): string => new Date(ms).toISOString()

/** 账号标识白名单：只允许字母/数字/下划线/减号（直接挡掉 `../`、`\`、`:` 这些）。 */
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

function normalizeAccountId(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return ACCOUNT_ID_PATTERN.test(trimmed) ? trimmed : undefined
}

export function createAvatarStore(options: AvatarStoreOptions): AvatarStore {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? AVATAR_TTL_MS
  const timeoutMs = options.timeoutMs ?? AVATAR_TIMEOUT_MS
  const allowRemote = options.allowRemoteFallback ?? true
  const log = options.log ?? (() => undefined)
  const root = join(options.dataDir, 'avatars')

  /** 在飞请求去重（同一头像被多行卡片同时请求时只抓一次）。 */
  const inflight = new Map<string, Promise<AvatarResult>>()

  const dirOf = (family: PlatformFamily): string => join(root, family)

  /* ── 缓存读写 ──────────────────────────────────────────────────────────── */

  const findCached = async (
    family: PlatformFamily,
    accountId: string,
  ): Promise<{ readonly path: string; readonly ext: AvatarExt; readonly mtimeMs: number } | undefined> => {
    const dir = dirOf(family)
    for (const ext of EXT_ORDER) {
      const candidate = join(dir, `${accountId}.${ext}`)
      try {
        const info = await stat(candidate)
        if (info.isFile() && info.size > 0 && info.size <= AVATAR_MAX_BYTES) {
          return { path: candidate, ext, mtimeMs: info.mtimeMs }
        }
      } catch {
        /* 不存在就试下一个扩展名 */
      }
    }
    return undefined
  }

  /**
   * 原子写：先写临时文件再 rename（半截文件比"没有文件"更糟：面板会裂图，
   * 而下一次抓取还会因为文件存在而认为已缓存）。
   */
  const persist = async (
    family: PlatformFamily,
    accountId: string,
    bytes: Uint8Array,
    ext: AvatarExt,
  ): Promise<string> => {
    const dir = dirOf(family)
    await mkdir(dir, { recursive: true })
    const target = join(dir, `${accountId}.${ext}`)
    const temp = join(dir, `.${accountId}.${randomUUID()}.tmp`)
    await writeFile(temp, bytes)
    await rename(temp, target)
    // 换过格式时清掉旧扩展名，避免 findCached 拿到旧的那张
    for (const other of EXT_ORDER) {
      if (other === ext) continue
      await unlink(join(dir, `${accountId}.${other}`)).catch(() => undefined)
    }
    return target
  }

  const localResult = (path: string, mime: string | undefined, mtimeMs: number, stale: boolean): AvatarResult => ({
    kind: 'local',
    path,
    fetchedAt: iso(mtimeMs),
    ...(mime === undefined ? {} : { mime }),
    ...(stale ? { stale: true } : {}),
  })

  /* ── 网络 ──────────────────────────────────────────────────────────────── */

  const getJson = async (
    url: string,
    headers: Readonly<Record<string, string>>,
  ): Promise<{ readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly reason: string }> => {
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) return { ok: false, reason: `HTTP ${String(response.status)}` }
      const text = await response.text()
      if (text.length > 512 * 1024) return { ok: false, reason: '响应过大（超过 512 KiB）' }
      try {
        return { ok: true, body: JSON.parse(text) as unknown }
      } catch {
        return { ok: false, reason: '响应不是合法 JSON' }
      }
    } catch (error) {
      return { ok: false, reason: `请求失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  const downloadImage = async (
    url: string,
  ): Promise<
    | { readonly ok: true; readonly bytes: Uint8Array; readonly ext: AvatarExt; readonly mime: string }
    | { readonly ok: false; readonly reason: string }
  > => {
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'image/png,image/jpeg,image/webp;q=0.9,image/*;q=0.5',
          'user-agent': 'dsh-companion/avatar (+local panel)',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) return { ok: false, reason: `HTTP ${String(response.status)}` }
      // 先看声明大小（省一次下载），再按实际字节数卡一遍（声明可以是假的）
      const declared = Number(response.headers.get('content-length') ?? '0')
      if (Number.isFinite(declared) && declared > AVATAR_MAX_BYTES) {
        return { ok: false, reason: `远端声明的文件大小 ${(declared / 1024 / 1024).toFixed(1)} MB 超过 2 MB 上限` }
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > AVATAR_MAX_BYTES) {
        return { ok: false, reason: `下载到 ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB，超过 2 MB 上限` }
      }
      const verdict = sniffAvatarImage(bytes)
      if (!verdict.ok) return { ok: false, reason: verdict.reason }
      return { ok: true, bytes, ext: verdict.ext, mime: verdict.mime }
    } catch (error) {
      return { ok: false, reason: `下载失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  const loadEndpoint = async (): Promise<OnebotEndpoint | undefined> => {
    if (options.onebot === undefined) return undefined
    try {
      return await options.onebot.load()
    } catch (error) {
      log('warn', `端点加载失败：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /**
   * `get_stranger_info`：只用来**否定**（"协议端都说没有这个号"就不抓图）。
   *
   * 为什么不做成"必须成功才抓图"：端点容器重启时会短暂连不上，那时头像不该集体消失。
   * uin 来自协议事件的 `sender.user_id`（真实发过消息的人），所以端点不可用时按 uin 拼
   * qlogo 地址是安全的；真正要挡的是"端点明确回报查无此人 / 查回来是另一个人"。
   */
  const probeStranger = async (
    endpoint: OnebotEndpoint,
    uin: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly definitive: boolean; readonly reason: string }> => {
    let url: URL
    try {
      const base = endpoint.httpUrl.replace(/\/+$/u, '')
      url = new URL(`${base}/get_stranger_info`)
    } catch {
      return { ok: false, definitive: false, reason: `端点地址不合法：${endpoint.httpUrl}` }
    }
    url.searchParams.set('user_id', uin)
    url.searchParams.set('no_cache', 'false')
    const headers: Record<string, string> = { accept: 'application/json' }
    if (endpoint.token !== undefined && endpoint.token !== '') headers['authorization'] = `Bearer ${endpoint.token}`
    const outcome = await getJson(url.toString(), headers)
    if (!outcome.ok) return { ok: false, definitive: false, reason: outcome.reason }
    const payload = (typeof outcome.body === 'object' && outcome.body !== null ? outcome.body : {}) as {
      status?: unknown
      retcode?: unknown
      data?: unknown
    }
    const retcode = typeof payload.retcode === 'number' ? payload.retcode : 0
    if (retcode !== 0) {
      return {
        ok: false,
        definitive: true,
        reason: `协议端 get_stranger_info 返回 retcode=${String(retcode)}（${String(payload.status ?? 'unknown')}）：查不到该账号`,
      }
    }
    const data = (typeof payload.data === 'object' && payload.data !== null ? payload.data : {}) as {
      user_id?: unknown
      nickname?: unknown
    }
    if (data.user_id === undefined && data.nickname === undefined) {
      return { ok: false, definitive: true, reason: '协议端 get_stranger_info 返回的 data 为空：查不到该账号' }
    }
    if (data.user_id !== undefined && String(data.user_id) !== uin) {
      return {
        ok: false,
        definitive: true,
        reason: `协议端返回的账号是 ${String(data.user_id)}，与请求的 ${uin} 不一致`,
      }
    }
    return { ok: true }
  }

  const qqSource = async (uin: string): Promise<{ readonly url: string } | { readonly missing: string }> => {
    const endpoint = await loadEndpoint()
    if (endpoint !== undefined) {
      const probe = await probeStranger(endpoint, uin)
      if (!probe.ok && probe.definitive) return { missing: probe.reason }
      if (!probe.ok) log('info', `get_stranger_info 暂时不可用（${probe.reason}），按 uin 拼 qlogo 地址继续`)
    }
    return { url: qqAvatarUrl(uin) }
  }

  const bilibiliSource = async (mid: string): Promise<{ readonly url: string } | { readonly missing: string }> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      referer: `https://space.bilibili.com/${mid}`,
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    }
    // ① card 接口（未登录也能取到 face，风控最轻）
    const card = await getJson(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(mid)}`, headers)
    if (card.ok) {
      const body = (typeof card.body === 'object' && card.body !== null ? card.body : {}) as {
        code?: unknown
        data?: { card?: { face?: unknown } }
      }
      const face = body.data?.card?.face
      if (typeof face === 'string') {
        const url = normalizeRemoteUrl(face)
        if (url !== undefined) return { url }
      }
    }
    // ② acc/info（有 face，但常被风控 -352）
    const info = await getJson(`https://api.bilibili.com/x/space/acc/info?mid=${encodeURIComponent(mid)}`, headers)
    if (info.ok) {
      const body = (typeof info.body === 'object' && info.body !== null ? info.body : {}) as {
        code?: unknown
        message?: unknown
        data?: { face?: unknown }
      }
      const face = body.data?.face
      if (typeof face === 'string') {
        const url = normalizeRemoteUrl(face)
        if (url !== undefined) return { url }
      }
      const code = typeof body.code === 'number' ? body.code : undefined
      return {
        missing: `B站接口没有返回头像地址（code=${String(code ?? 'unknown')}${typeof body.message === 'string' ? `，${body.message}` : ''}）`,
      }
    }
    return { missing: `B站接口取不到资料：${info.reason}` }
  }

  /* ── resolve ───────────────────────────────────────────────────────────── */

  const resolveOnce = async (
    family: PlatformFamily,
    accountId: string | undefined,
  ): Promise<AvatarResult> => {
    // 未接入的平台：连账号都没有 —— 直接 missing，不联网、不缓存、不拿 Logo 顶上
    if (family !== 'qq' && family !== 'bilibili') {
      return { kind: 'missing', reason: unconnectedReason(family) }
    }
    const id = accountId === undefined ? undefined : normalizeAccountId(accountId)
    if (id === undefined) {
      return {
        kind: 'missing',
        reason:
          family === 'qq'
            ? '缺少可用的 QQ 号（头像按 uin 拼 qlogo 地址，没有它就抓不到）'
            : '缺少可用的 B站 mid（昵称不能当 mid 用，必须由资料适配器给出）',
      }
    }

    const cached = await findCached(family, id)
    if (cached !== undefined && now() - cached.mtimeMs < ttlMs) {
      return localResult(cached.path, AVATAR_MIME_BY_EXT[cached.ext], cached.mtimeMs, false)
    }

    const source = family === 'qq' ? await qqSource(id) : await bilibiliSource(id)
    if ('missing' in source) {
      // 抓不到新图但本地有旧图：同一账号的旧头像**不是冒充**，比裂图有用
      if (cached !== undefined) {
        return localResult(cached.path, AVATAR_MIME_BY_EXT[cached.ext], cached.mtimeMs, true)
      }
      return { kind: 'missing', reason: source.missing }
    }

    const downloaded = await downloadImage(source.url)
    if (!downloaded.ok) {
      if (cached !== undefined) {
        return localResult(cached.path, AVATAR_MIME_BY_EXT[cached.ext], cached.mtimeMs, true)
      }
      return { kind: 'missing', reason: `下载头像失败：${downloaded.reason}` }
    }

    try {
      const path = await persist(family, id, downloaded.bytes, downloaded.ext)
      return localResult(path, downloaded.mime, now(), false)
    } catch (error) {
      const reason = `头像已下载但无法落本地：${error instanceof Error ? error.message : String(error)}`
      log('warn', reason)
      // 落不了盘时**不假装成功**：要么给出 remote（前端直连，附原因），要么 missing
      return allowRemote ? { kind: 'remote', url: source.url, reason } : { kind: 'missing', reason }
    }
  }

  return {
    async resolve(input) {
      const family = resolvePlatformFamily(input.platform)
      if (family === undefined) {
        const shown = typeof input.platform === 'string' ? input.platform : String(input.platform)
        return {
          kind: 'missing',
          reason: `未知平台「${shown}」：面板只认已登记的 ${String(PLATFORM_FAMILIES.length)} 个平台（${PLATFORM_FAMILIES.join('/')}），不拿品牌 Logo 冒充头像`,
        }
      }
      const key = `${family}/${input.accountId ?? ''}`
      const running = inflight.get(key)
      if (running !== undefined) return running
      const task = resolveOnce(family, input.accountId).finally(() => {
        inflight.delete(key)
      })
      inflight.set(key, task)
      return task
    },

    async readLocal(path) {
      // 只允许读 avatars/ 下面的文件（路由把服务层给的路径原样传回来，这里再挡一次越界）
      const absoluteRoot = resolvePath(root)
      const target = resolvePath(path)
      const rel = relative(absoluteRoot, target)
      if (rel === '' || rel.startsWith('..') || rel.includes(':')) return undefined
      try {
        const bytes = new Uint8Array(await readFile(target))
        const verdict = sniffAvatarImage(bytes)
        if (!verdict.ok) return undefined
        return { bytes, mime: verdict.mime }
      } catch {
        return undefined
      }
    },

    root() {
      return root
    },

    async prune(options) {
      const keepMs = options?.keepMs ?? AVATAR_PRUNE_KEEP_MS
      const cutoff = now() - keepMs
      let removed = 0
      let kept = 0
      let freedBytes = 0

      /*
       * 只扫 `avatars/` 下的已登记平台子目录。
       *
       * **不递归到任意深度**：这个目录是我们自己管的，扁平两层（平台/文件）。
       * 万一有人往里面塞了别的东西，递归删会误伤 —— 宁可少删。
       */
      for (const family of PLATFORM_FAMILIES) {
        const dir = join(root, family)
        let names: string[]
        try {
          names = await readdir(dir)
        } catch {
          continue // 目录还不存在，正常
        }
        for (const name of names) {
          const path = join(dir, name)
          if (!AVATAR_FILE_PATTERN.test(name)) {
            // 不是我们生成的（不符合 `<id>.<ext>`）→ 一律不碰
            kept += 1
            continue
          }
          let info: { mtimeMs: number; size: number }
          try {
            const st = await stat(path)
            if (!st.isFile()) {
              kept += 1
              continue
            }
            info = { mtimeMs: st.mtimeMs, size: st.size }
          } catch {
            continue
          }
          if (info.mtimeMs >= cutoff) {
            kept += 1
            continue
          }
          try {
            await unlink(path)
            removed += 1
            freedBytes += info.size
          } catch (error) {
            // 删不掉不算失败：下次再试。但要留痕，否则"越攒越多"没人知道
            log(
              'warn',
              `[avatar] 清理失败 ${family}/${name}：${error instanceof Error ? error.message : String(error)}`,
            )
            kept += 1
          }
        }
      }

      if (removed > 0) {
        log('info', `[avatar] 清理 ${removed} 个过期头像，释放 ${(freedBytes / 1024).toFixed(1)} KB`)
      }
      return { removed, kept, freedBytes }
    },
  }
}
