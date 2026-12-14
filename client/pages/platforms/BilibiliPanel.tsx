/**
 * B 站接入面板（2026-11-10）。
 *
 * ## 画风出处
 *
 * 用户要求「用相似画风美化，完成度不能低于 astrbot 那个 B 站 Bot」。
 * 那套画风的设计语言是从它 117KB 的 `styles.css` 里读出来的：
 *
 * ```
 * 底色    #faf8f9 暖白      强调 #e0638a 粉
 * 阴影    带粉调 rgba(150, 60, 95, α)，不是中性灰
 * 圆角    6 / 10 / 16
 * 卡片    半透明白 + 细边 + 极轻阴影
 * ```
 *
 * 这些值全部落在 `--pv2-bili-*`（见 `tokens/pv2-tokens.css`），
 * **组件里不出现任何颜色字面量** —— R1 规则。
 *
 * ## 六块内容（对齐 astrbot 的功能面）
 *
 * ```
 * 总览     连接三态、今天收发、风控余量
 * 账号     扫码 + 手贴 Cookie + 登录态
 * 私信     开关、节奏、回复范围、拆条
 * 弹幕     房间号、连接状态、实时条数、关键词
 * 风控     写预算、退避状态
 * 流水     最近消息（入/出、成功/失败）
 * ```
 *
 * ## 为什么不是独立导航页
 *
 * 用户明确说过「B站这个接入不需要独立，下面平台接入已经有集成了」。
 * 所以这块是**平台页里 B 站卡片的展开视图**，不是第七个导航项。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'

import { Button, Notice } from '../../design-system/components/index.ts'
import { callBilibili, type BilibiliRequest } from '../../api/bilibili.ts'
import type { AnyTransport } from '../../api/transport.ts'

/**
 * 面板传输层（2026-11-10 修）。
 *
 * ## 原来的问题
 *
 * ```ts
 * const transport = { kind: 'http' as const }   // 裸的，不带令牌
 * ```
 *
 * 所有 `call()` 都会 401。B 站这边因为有服务端代理（代理本身不要令牌），
 * 碰巧能用；但 `platformsStatus` 这类直连端点必然失败 ——
 * 表现就是**卡片上「已连接」，面板里「未接入」**，同一个数据源两个结果。
 *
 * ## 为什么用模块级槽而不是给每个调用点加参数
 *
 * `channel()` 是模块级函数，有 7 个调用点。加参数要改 8 处，
 * 而这个面板**同时只会挂一个**（平台页一次只展开一个平台）。
 *
 * 代价：如果哪天两个面板同时挂，会串。那时的正确做法是把 `channel`
 * 挪进组件内用闭包 —— 不是再加参数。
 */
let activeTransport: AnyTransport = { kind: 'http' as const }

/** 由组件在挂载/更新时设置。 */
export function setChannelTransport(next: AnyTransport | undefined): void {
  activeTransport = next ?? { kind: 'http' as const }
}

/**
 * 走 **companion 的服务端代理**，不直连通道插件。
 *
 * ## 为什么不能直连
 *
 * 通道插件监听 `127.0.0.1:6721` —— 那是 **NAS 上的回环**。
 *
 * 而这段代码跑在**浏览器**里。浏览器发 `fetch('http://127.0.0.1:6721')` 时，
 * 那个 `127.0.0.1` 指的是**用户自己的电脑**。
 *
 * 表现极具迷惑性：
 * ```
 * 服务端 curl 一切正常 / 通道日志一切正常 / 面板却显示「通道不可达」
 * ```
 *
 * ## 为什么用 `call()` 而不是手写 fetch
 *
 * 面板的写路径要带 **CSRF 双提交令牌**（`x-dsh-csrf` + `dsh_panel_csrf` cookie）。
 * `call()` 已经处理了这件事 —— 手写 fetch 会拿到 403，而且那个 403
 * 看起来像"没有权限"，不像"忘了带令牌"。
 */
async function channel<T>(
  path: string,
  init?: BilibiliRequest,
): Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false; readonly reason: string }> {
  try {
    return { ok: true, data: await callBilibili<T>(activeTransport, path, init) }
  } catch (error: unknown) {
    return { ok: false, reason: error instanceof Error ? error.message : '代理请求失败' }
  }
}



// ---------------------------------------------------------------------------
// 类型（和插件端的 protocol.ts / config.ts / stats.ts 对应）
// ---------------------------------------------------------------------------

interface ChannelState {
  readonly loggedIn: boolean
  readonly uid?: string
  readonly uname?: string
  readonly polling: boolean
  readonly intervalMs?: number
  readonly backoffUntil?: string
  readonly delivered?: number
  readonly pending: number
  readonly port: number
  readonly liveRoomId?: string
  readonly authAt?: string
  readonly danmaku: {
    readonly roomId?: string
    readonly connected: boolean
    readonly socketOpen: boolean
    readonly received: number
    readonly lastMessageAt?: string
    readonly lastError?: string
    readonly reconnects: number
  }
}

interface ChannelConfig {
  readonly dmEnabled: boolean
  readonly liveEnabled: boolean
  readonly liveRoomId: string
  readonly replyScope: 'owner' | 'whitelist' | 'all'
  readonly whitelist: readonly string[]
  readonly splitLongReplies: boolean
  readonly activePollSeconds: number
  readonly idlePollSeconds: number
  readonly writeBudgetPerHour: number
  readonly writeBudgetPerDay: number
  readonly liveKeywords: readonly string[]
  readonly liveOwnerOnly: boolean
  readonly watchHistoryEnabled?: boolean
}

interface ChannelStats {
  readonly inbound: number
  readonly outbound: number
  readonly failed: number
  readonly inboundDm: number
  readonly inboundDanmaku: number
  readonly dropped: number
  readonly since: string
  readonly config: ChannelConfig
}

interface ActivityEntry {
  readonly at: string
  readonly direction: 'in' | 'out'
  readonly kind: 'dm' | 'danmaku'
  readonly conversation: string
  readonly who: string
  readonly preview: string
  readonly result?: 'ok' | 'failed'
  readonly reason?: string
}

/**
 * 一条观看记录（和插件端 `watch-history-store.ts` 的 `StoredWatchRecord` 对应）。
 *
 * 注意这里**没有 `raw`** —— 存储层刻意剥掉了它（那是几十 KB 的原始 JSON）。
 */
interface WatchRecord {
  readonly id: string
  readonly bvid: string
  readonly title: string
  readonly part?: string
  readonly author: string
  readonly authorMid?: string
  readonly cover?: string
  readonly duration?: number
  readonly progress?: number
  readonly at: string
  readonly firstSeenAt: string
}

interface WatchHistoryPayload {
  readonly items: readonly WatchRecord[]
  readonly total: number
  readonly enabled: boolean
  readonly lastSync?: {
    readonly at: string
    readonly added: number
    readonly updated: number
    readonly error?: string
  }
}

/**
 * 格式化时长为 `12:34` / `1:02:03`。
 *
 * **和插件端的 `formatDuration` 是同一份逻辑** —— 刻意重复而不是共享，
 * 因为客户端产物和宿主产物是分开构建的，共享会把两边绑死。
 */
function formatDuration(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return undefined
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${String(hours)}:${pad(minutes)}:${pad(secs)}` : `${String(minutes)}:${pad(secs)}`
}

/** 观看进度百分比（0–100）。拿不到就返回 undefined。 */
function progressPercent(progress: number | undefined, duration: number | undefined): number | undefined {
  if (progress === undefined || duration === undefined) return undefined
  if (!Number.isFinite(progress) || !Number.isFinite(duration) || duration <= 0) return undefined
  return Math.max(0, Math.min(100, Math.round((progress / duration) * 100)))
}

/** 相对时间（`3 分钟前` / `昨天 12:35`）。面板看的是"最近"，绝对时间信息量低。 */
function relativeTime(iso: string, nowMs: number = Date.now()): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return '时间未知'
  const deltaMs = nowMs - at
  if (deltaMs < 0) return '刚刚'
  const minutes = Math.floor(deltaMs / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${String(minutes)} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天'
  if (days < 30) return `${String(days)} 天前`
  /* 超过一个月就显示日期 —— "45 天前"没有意义 */
  return new Date(at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}


// ---------------------------------------------------------------------------
// 小部件
// ---------------------------------------------------------------------------

/** 分节标题（astrbot 的 `.section-head` 那种：图标 + 标题 + 右侧动作）。 */
function Section({
  title,
  hint,
  children,
  actions,
}: {
  readonly title: string
  readonly hint?: string
  readonly children: JSX.Element | readonly JSX.Element[] | null
  readonly actions?: JSX.Element | null
}): JSX.Element {
  return (
    <section className="dshc-bili-section">
      <div className="dshc-bili-section__head">
        <div className="dshc-bili-section__title-wrap">
          <h4 className="dshc-bili-section__title">{title}</h4>
          {hint === undefined ? null : <p className="dshc-bili-section__hint">{hint}</p>}
        </div>
        {actions ?? null}
      </div>
      <div className="dshc-bili-section__body">{children}</div>
    </section>
  )
}

/** 一个指标（大数字 + 小标签）。 */
function Metric({
  value,
  label,
  tone = 'idle',
}: {
  readonly value: string | number
  readonly label: string
  readonly tone?: 'ok' | 'warn' | 'idle' | 'danger' | 'accent'
}): JSX.Element {
  return (
    <div className="dshc-bili-metric" data-tone={tone}>
      <span className="dshc-bili-metric__value">{value}</span>
      <span className="dshc-bili-metric__label">{label}</span>
    </div>
  )
}

/** 状态点 + 文字。 */
function StatusDot({ tone, text }: { readonly tone: 'ok' | 'warn' | 'idle' | 'danger'; readonly text: string }): JSX.Element {
  return (
    <span className="dshc-bili-status" data-tone={tone}>
      <i className="dshc-bili-status__dot" />
      {text}
    </span>
  )
}

/** 开关。 */
export function Toggle({
  checked,
  onChange,
  label,
  hint,
  disabled = false,
}: {
  readonly checked: boolean
  readonly onChange: (next: boolean) => void
  readonly label: string
  readonly hint?: string
  readonly disabled?: boolean
}): JSX.Element {
  return (
    <label className="dshc-bili-toggle" data-disabled={disabled ? 'true' : 'false'}>
      <span className="dshc-bili-toggle__text">
        <strong>{label}</strong>
        {hint === undefined ? null : <em>{hint}</em>}
      </span>
      <input
        type="checkbox"
        role="switch" aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.checked)
        }}
      />
      <span className="dshc-bili-toggle__track" aria-hidden="true">
        <i />
      </span>
    </label>
  )
}

/** 数字输入（带单位与范围提示）。 */
function NumberField({
  label,
  value,
  min,
  max,
  unit,
  onCommit,
}: {
  readonly label: string
  readonly value: number
  readonly min: number
  readonly max: number
  readonly unit: string
  readonly onCommit: (next: number) => void
}): JSX.Element {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => {
    setDraft(String(value))
  }, [value])

  const commit = (): void => {
    const parsed = Number.parseInt(draft, 10)
    if (!Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    const clamped = Math.max(min, Math.min(max, parsed))
    setDraft(String(clamped))
    if (clamped !== value) onCommit(clamped)
  }

  return (
    <label className="dshc-bili-field">
      <span className="dshc-bili-field__label">{label}</span>
      <span className="dshc-bili-field__input">
        <input
          type="number"
          value={draft}
          min={min}
          max={max}
          onChange={(event) => {
            setDraft(event.target.value)
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit()
          }}
        />
        <em>{unit}</em>
      </span>
      <span className="dshc-bili-field__range">
        {String(min)}–{String(max)}
      </span>
    </label>
  )
}

/** 量条（今日收发/风控余量）。 */
function Meter({
  used,
  total,
  label,
  warn = false,
}: {
  readonly used: number
  readonly total: number
  readonly label: string
  readonly warn?: boolean
}): JSX.Element {
  const percent = total <= 0 ? 0 : Math.min(100, Math.round((used / total) * 100))
  return (
    <div className="dshc-bili-meter" data-warn={warn || percent >= 80 ? 'true' : 'false'}>
      <div className="dshc-bili-meter__head">
        <span>{label}</span>
        <span className="dshc-bili-meter__num">
          {String(used)} / {String(total)}
        </span>
      </div>
      <div className="dshc-bili-meter__track">
        <i style={{ width: `${String(percent)}%` }} />
      </div>
    </div>
  )
}

/** 时间（只显示时分，面板不关心日期）。 */
function fmtTime(iso?: string): string {
  if (iso === undefined || iso === '') return '—'
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return '—'
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
}

// ---------------------------------------------------------------------------
// 主面板
// ---------------------------------------------------------------------------

export function BilibiliPanel({
  autoQrSeed = 0,
  onAuthChanged,
  transport: injectedTransport,
}: {
  /**
   * 外部要求"现在给我一张二维码"的信号（计数器）。
   *
   * 平台页的「扫码登录」按钮点一次 +1，这里就自动申请一张。
   * 用计数器而不是布尔：用户可能想再要一张新的（上一张过期了），
   * 布尔值第二次点就没变化了。
   */
  readonly autoQrSeed?: number
  /** 登录态变了（扫码成功 / 粘贴成功 / 登出）→ 通知平台页刷新卡片上的按钮。 */
  readonly onAuthChanged?: () => void
  /** 面板传输层（带认证令牌）。不传就只有代理能用，直连端点会失败。 */
  readonly transport?: AnyTransport
}): JSX.Element {
  const [state, setState] = useState<ChannelState | null>(null)
  const [stats, setStats] = useState<ChannelStats | null>(null)
  const [recent, setRecent] = useState<readonly ActivityEntry[]>([])
  /*
   * 浏览记录（2026-11）。
   *
   * `null` = 还没加载；`enabled: false` = 采集关着。
   * 两者要分开 —— 不然用户看到"还没有记录"会以为是空的，
   * 而实际上是开关没开。
   */
  const [watch, setWatch] = useState<WatchHistoryPayload | null>(null)
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  /* 扫码状态 */
  const [qr, setQr] = useState<{ key: string; svg?: string; url: string } | null>(null)
  const [qrStatus, setQrStatus] = useState<string>('')
  /* 手贴 Cookie */
  const [cookieDraft, setCookieDraft] = useState('')
  /* 直播间输入 */
  const [roomDraft, setRoomDraft] = useState('')
  /* 关键词输入 */
  const [keywordDraft, setKeywordDraft] = useState('')

  /**
   * `onAuthChanged` 放进 ref（2026-11-10 修 —— 这个 bug 很贵）。
   *
   * ## 原来的写法
   *
   * ```ts
   * useEffect(() => { ...轮询... }, [qr, refresh, onAuthChanged])
   * ```
   *
   * 父组件传的 `reload` 是个**每次渲染都新建**的函数：
   *
   * ```ts
   * const reload = () => setReloadSeed(n => n + 1)   // 每次渲染都是新引用
   * ```
   *
   * 后果：`useEffect` 每次渲染都**清理重建** —— `clearInterval` 之后
   * 立刻 `setInterval`，轮询被反复打断，**永远跑不完一轮**。
   *
   * 表现极具迷惑性：二维码正常显示、点扫码也正常、但**扫完之后界面毫无反应**
   * （因为那次成功的 poll 根本没机会发生）。
   *
   * 修法：回调走 ref，effect 的依赖里不再有它。
   */
  const onAuthChangedRef = useRef(onAuthChanged)
  useEffect(() => {
    onAuthChangedRef.current = onAuthChanged
  }, [onAuthChanged])

  /* 把父组件给的 transport 装进模块级槽 —— 必须在任何 `channel()` 调用之前 */
  setChannelTransport(injectedTransport)

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    const [stateResult, statsResult, recentResult, watchResult] = await Promise.all([
      channel<ChannelState>('/state'),
      channel<ChannelStats>('/stats'),
      channel<{ readonly items: readonly ActivityEntry[] }>('/recent', { query: { limit: 50 } }),
      channel<WatchHistoryPayload>('/history'),
    ])
    if (!alive.current) return

    if (!stateResult.ok) {
      setError(stateResult.reason)
      setState(null)
      return
    }
    setError(null)
    setState(stateResult.data)
    if (statsResult.ok) setStats(statsResult.data)
    if (recentResult.ok) setRecent(recentResult.data.items ?? [])
    /*
     * `/history` 失败**不让整个面板报错**。
     *
     * 它的数据是"锦上添花"—— 通道没登录、或者观看历史接口挂了，
     * 不该让账号、私信、弹幕那几块也一起变成错误态。
     * 所以只有成功时才覆盖，失败保留上次的值（或 null）。
     */
    if (watchResult.ok) setWatch(watchResult.data)
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => {
      void refresh()
    }, 5_000)
    return () => {
      clearInterval(timer)
    }
  }, [refresh])

  /**
   * `refresh` 也走 ref（同上）。
   *
   * `useCallback` 在标准 React 里是稳定的，但这套手写 shim 不一定 ——
   * **依赖"某个 hook 一定稳定"是这类轮询 bug 的温床**。
   *
   * 放 ref 的位置必须在 `refresh` 定义**之后** —— 否则 `useRef(refresh)`
   * 会在初始化时读到 TDZ（`Block-scoped variable used before its declaration`）。
   */
  const refreshRef = useRef(refresh)
  useEffect(() => {
    refreshRef.current = refresh
  }, [refresh])

  /* 扫码轮询 —— 有 qr 才跑 */
  useEffect(() => {
    if (qr === null) return
    let cancelled = false
    let checking = false
    const timer = setInterval(() => {
      void (async () => {
        if (checking) return
        checking = true
        try {
          const result = await channel<{ status: string; message?: string }>('/login/qr', {
            query: { key: qr.key },
          })
          if (cancelled || !alive.current) return
          if (!result.ok) {
            setQrStatus(`查询失败：${result.reason}`)
            return
          }
          const status = result.data.status
          const labels: Record<string, string> = {
            waiting: '等待扫码…',
            scanned: '已扫码，请在手机上确认',
            success: '登录成功',
            expired: '二维码已过期，重新获取',
            error: result.data.message ?? '出错了',
          }
          setQrStatus(labels[status] ?? status)
          if (status === 'success' || status === 'expired') {
            setQr(null)
            await refreshRef.current()
            if (status === 'success') onAuthChangedRef.current?.()
          }
        } finally {
          checking = false
        }
      })()
    }, 2_500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [qr])

  /**
   * 自动申请二维码（2026-11-10）。
   *
   * 只在 `autoQrSeed` 变化时触发。**跳过初始的 0** ——
   * 否则面板一渲染就去要码，用户还没说要。
   */
  useEffect(() => {
    if (autoQrSeed === 0) return
    void (async () => {
      setBusy(true)
      const result = await channel<{ key: string; url: string; svg?: string }>('/login/qr', { method: 'POST' })
      setBusy(false)
      if (!alive.current) return
      if (!result.ok) {
        setNotice({ kind: 'error', text: result.reason })
        return
      }
      setQr({
        key: result.data.key,
        url: result.data.url,
        ...(result.data.svg === undefined ? {} : { svg: result.data.svg }),
      })
      setQrStatus(result.data.svg === undefined ? '二维码生成失败，请用右边的粘贴方式' : '等待扫码…')
    })()
  }, [autoQrSeed])

  const patchConfig = useCallback(
    async (patch: Partial<ChannelConfig>): Promise<void> => {
      setBusy(true)
      const result = await channel<ChannelConfig>('/config', {
        method: 'POST',
        body: patch,
      })
      setBusy(false)
      if (!alive.current) return
      if (!result.ok) {
        setNotice({ kind: 'error', text: result.reason })
        return
      }
      setNotice({ kind: 'ok', text: '已保存' })
      await refresh()
    },
    [refresh],
  )

  const config = stats?.config ?? null
  const connected = state?.loggedIn === true
  const danmakuLive = state?.danmaku.connected === true
  const backoff = state?.backoffUntil

  const statusTone = useMemo<'ok' | 'warn' | 'idle' | 'danger'>(() => {
    if (error !== null) return 'danger'
    if (connected) return 'ok'
    if (state !== null) return 'warn'
    return 'idle'
  }, [connected, error, state])

  const statusText = useMemo(() => {
    if (error !== null) return '通道不可达'
    if (connected) return `已连接 · ${state?.uname ?? state?.uid ?? ''}`
    if (state !== null) return '通道在线 · 未登录'
    return '检测中…'
  }, [connected, error, state])

  return (
    <div className="dshc-bili">
      {/* ── 顶部状态条 ─────────────────────────────────────────── */}
      <div className="dshc-bili-hero">
        <div className="dshc-bili-hero__main">
          <StatusDot tone={statusTone} text={statusText} />
          <div className="dshc-bili-hero__meta">
            <span>端口 {state?.port ?? '—'}</span>
            <span>·</span>
            <span>{state?.polling === true ? `轮询中 ${String(Math.round((state.intervalMs ?? 0) / 1000))}s` : '轮询停'}</span>
            {backoff === undefined ? null : (
              <>
                <span>·</span>
                <span className="dshc-bili-hero__warn">风控退避至 {fmtTime(backoff)}</span>
              </>
            )}
          </div>
        </div>
        <Button variant="secondary" onClick={() => void refresh()}>
          刷新
        </Button>
      </div>

      {error === null ? null : (
        <Notice kind="danger">
          连不上 B 站通道插件：{error}
          <br />
          先确认 `dsh-channel-bilibili` 已安装并在跑（它监听 NAS 上的回环 6721）。
        </Notice>
      )}

      {notice === null ? null : (
        <Notice kind={notice.kind === 'ok' ? 'success' : 'danger'}>{notice.text}</Notice>
      )}

      {/* ── 总览 ───────────────────────────────────────────────── */}
      <Section title="总览" hint={`统计自 ${stats?.since ?? '今天'} 起`}>
        <div className="dshc-bili-metrics">
          <Metric value={stats?.inbound ?? 0} label="今日收到" tone="accent" />
          <Metric value={stats?.outbound ?? 0} label="今日回复" tone="ok" />
          <Metric value={stats?.failed ?? 0} label="发送失败" tone={(stats?.failed ?? 0) > 0 ? 'danger' : 'idle'} />
          <Metric value={state?.danmaku.received ?? 0} label="弹幕累计" tone="idle" />
        </div>
        <div className="dshc-bili-meters">
          <Meter
            used={stats?.outbound ?? 0}
            total={config?.writeBudgetPerDay ?? 200}
            label="今日回复预算"
          />
          <Meter
            used={stats?.inboundDm ?? 0}
            total={Math.max(1, stats?.inboundDm ?? 0)}
            label={`私信 ${String(stats?.inboundDm ?? 0)} / 弹幕 ${String(stats?.inboundDanmaku ?? 0)}`}
          />
        </div>
      </Section>

      {/* ── 账号 ───────────────────────────────────────────────── */}
      <Section
        title="账号"
        hint={connected ? '登录态有效' : '未登录时只能收弹幕，不能收发私信'}
        actions={
          connected ? (
            <Button
              variant="secondary"
              onClick={() => {
                void (async () => {
                  await channel('/logout', { method: 'POST' })
                  await refresh()
                  setNotice({ kind: 'ok', text: '已登出' })
                  onAuthChangedRef.current?.()
                })()
              }}
            >
              登出
            </Button>
          ) : null
        }
      >
        {connected ? (
          <div className="dshc-bili-account">
            <div className="dshc-bili-account__row">
              <span>UID</span>
              <strong>{state?.uid ?? '—'}</strong>
            </div>
            <div className="dshc-bili-account__row">
              <span>昵称</span>
              <strong>{state?.uname ?? '（未取到，不影响收发）'}</strong>
            </div>
            <div className="dshc-bili-account__row">
              <span>登录于</span>
              <strong>{state?.authAt === undefined ? '—' : new Date(state.authAt).toLocaleString()}</strong>
            </div>
          </div>
        ) : (
          <div className="dshc-bili-login">
            <div className="dshc-bili-login__qr">
              {qr?.svg === undefined ? (
                <div className="dshc-bili-login__qr-empty">
                  <span>扫码登录</span>
                  <Button
                    variant="primary"
                    loading={busy}
                    onClick={() => {
                      void (async () => {
                        setBusy(true)
                        const result = await channel<{ key: string; url: string; svg?: string }>('/login/qr', {
                          method: 'POST',
                        })
                        setBusy(false)
                        if (!result.ok) {
                          setNotice({ kind: 'error', text: result.reason })
                          return
                        }
                        setQr({ key: result.data.key, url: result.data.url, ...(result.data.svg === undefined ? {} : { svg: result.data.svg }) })
                        setQrStatus(result.data.svg === undefined ? '二维码生成失败，请用右边的粘贴方式' : '等待扫码…')
                      })()
                    }}
                  >
                    获取二维码
                  </Button>
                </div>
              ) : (
                <>
                  {/* svg 来自通道插件，是它自己生成的 —— 用 dangerouslySetInnerHTML
                      是因为 React 不支持直接渲染 SVG 字符串，而这里的内容**完全可控**
                      （源自我方代码，不是用户输入） */}
                  <div className="dshc-bili-login__qr-img">
                    {/*
                      二维码是通道插件生成的 SVG 字符串。

                      为什么用 `<img src="data:...">` 而不是 `dangerouslySetInnerHTML`：
                      ```
                      项目的 React 是**手写 shim**（client/types/react-shim.d.ts），
                      没有 dangerouslySetInnerHTML —— 加它等于给 shim 开一个能注入
                      任意 HTML 的口子，而这里只是想显示一张图。
                      ```
                      base64 而不是 URL 编码：SVG 里有 `#`（颜色）和 `"`（属性），
                      URL 编码容易漏字符，base64 不会。
                    */}
                    <img
                      className="dshc-bili-login__qr-inner"
                      src={`data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(qr.svg)))}`}
                      alt="B 站登录二维码"
                    />
                  </div>
                  <span className="dshc-bili-login__qr-hint">{qrStatus}</span>
                </>
              )}
            </div>

            <div className="dshc-bili-login__paste">
              <span className="dshc-bili-login__paste-title">或者粘贴 Cookie</span>
              <p className="dshc-bili-login__paste-hint">
                浏览器登录 B 站 → F12 → Network → 任一请求的 Cookie 头，整行贴进来。
                <br />
                需要包含 <code>SESSDATA</code>、<code>bili_jct</code>、<code>DedeUserID</code> 三个。
              </p>
              <textarea
                className="dshc-bili-login__textarea"
                value={cookieDraft}
                placeholder="SESSDATA=...; bili_jct=...; DedeUserID=..."
                onChange={(event) => {
                  setCookieDraft(event.target.value)
                }}
                rows={3}
              />
              <Button
                variant="primary"
                loading={busy}
                disabled={cookieDraft.trim().length === 0}
                onClick={() => {
                  void (async () => {
                    setBusy(true)
                    const result = await channel<{ uid: string }>('/login/cookie', {
                      method: 'POST',
                      body: { cookie: cookieDraft },
                    })
                    setBusy(false)
                    if (!result.ok) {
                      setNotice({ kind: 'error', text: result.reason })
                      return
                    }
                    setCookieDraft('')
                    setNotice({ kind: 'ok', text: `登录成功（uid ${result.data.uid}）` })
                    await refresh()
                    onAuthChangedRef.current?.()
                  })()
                }}
              >
                保存并登录
              </Button>
            </div>
          </div>
        )}
      </Section>

      {/* ── 私信 ───────────────────────────────────────────────── */}
      <Section title="私信" hint="轮询间隔决定她多久看一次收件箱；太短容易被风控">
        {config === null ? (
          <span className="dshc-bili-empty">读不到配置</span>
        ) : (
          <div className="dshc-bili-grid">
            <Toggle
              label="监听私信"
              hint="关掉之后不再收新私信"
              checked={config.dmEnabled}
              onChange={(next) => {
                void patchConfig({ dmEnabled: next })
              }}
            />
            <Toggle
              label="采集观看历史"
              hint="开启后定期读取并保存此 B 站账号的观看记录。"
              checked={config.watchHistoryEnabled ?? false}
              onChange={(next) => { void patchConfig({ watchHistoryEnabled: next }) }}
            />
            <Toggle
              label="长回复拆条"
              hint="此配置可保存，当前通道仍按固定规则拆条。"
              checked={config.splitLongReplies}
              onChange={(next) => {
                void patchConfig({ splitLongReplies: next })
              }}
            />
            <NumberField
              label="活跃期间隔"
              value={config.activePollSeconds}
              min={30}
              max={3600}
              unit="秒"
              onCommit={(next) => {
                void patchConfig({ activePollSeconds: next })
              }}
            />
            <NumberField
              label="空闲期间隔"
              value={config.idlePollSeconds}
              min={30}
              max={3600}
              unit="秒"
              onCommit={(next) => {
                void patchConfig({ idlePollSeconds: next })
              }}
            />
            <label className="dshc-bili-field dshc-bili-field--wide">
              <span className="dshc-bili-field__label">回复范围</span>
              <select
                className="dshc-bili-select"
                value={config.replyScope}
                onChange={(event) => {
                  void patchConfig({ replyScope: event.target.value as ChannelConfig['replyScope'] })
                }}
              >
                <option value="owner">只回主人</option>
                <option value="whitelist">主人 + 白名单</option>
                <option value="all">所有安全用户</option>
              </select>
              <span className="dshc-bili-field__range">
                此配置可保存，当前实际回复仍由陪伴插件的回复闸门决定。
              </span>
            </label>
            <span className="dshc-bili-field__range dshc-bili-field--wide">
              生效的轮询间隔会加上通道最低间隔及风控退避，见总览状态。
            </span>
          </div>
        )}
      </Section>

      {/* ── 直播弹幕 ───────────────────────────────────────────── */}
      <Section
        title="直播弹幕"
        hint="弹幕不需要登录也能收；发弹幕需要登录"
        actions={
          <StatusDot
            tone={danmakuLive ? 'ok' : state?.danmaku.socketOpen === true ? 'warn' : 'idle'}
            text={
              danmakuLive
                ? `已连 ${state?.liveRoomId ?? ''}`
                : state?.danmaku.socketOpen === true
                  ? 'TCP 通了，认证中'
                  : '未连接'
            }
          />
        }
      >
        <div className="dshc-bili-live">
          <div className="dshc-bili-live__row">
            <input
              className="dshc-bili-input"
              value={roomDraft}
              placeholder="直播间号"
              onChange={(event) => {
                setRoomDraft(event.target.value)
              }}
            />
            <Button
              variant={config?.liveEnabled === true ? 'secondary' : 'primary'}
              loading={busy}
              disabled={roomDraft.trim().length === 0 && config?.liveEnabled !== true}
              onClick={() => {
                void (async () => {
                  const enabling = config?.liveEnabled !== true
                  await patchConfig({
                    liveEnabled: enabling,
                    liveRoomId: enabling ? roomDraft.trim() : (config?.liveRoomId ?? ''),
                  })
                })()
              }}
            >
              {config?.liveEnabled === true ? '停止监听' : '开始监听'}
            </Button>
          </div>

          <div className="dshc-bili-live__stats">
            <span>收到 {state?.danmaku.received ?? 0} 条</span>
            <span>·</span>
            <span>重连 {state?.danmaku.reconnects ?? 0} 次</span>
            <span>·</span>
            <span>最后一条 {fmtTime(state?.danmaku.lastMessageAt)}</span>
          </div>

          {state?.danmaku.lastError === undefined ? null : (
            <Notice kind="danger">{state.danmaku.lastError}</Notice>
          )}

          <div className="dshc-bili-keywords">
            <span className="dshc-bili-field__label">弹幕关键词（暂只保存）</span>
            <div className="dshc-bili-keywords__inputs">
              <input
                className="dshc-bili-input"
                value={keywordDraft}
                placeholder="输入关键词后回车"
                onChange={(event) => {
                  setKeywordDraft(event.target.value)
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return
                  const word = keywordDraft.trim()
                  if (word.length === 0 || config === null) return
                  if (config.liveKeywords.includes(word)) {
                    setKeywordDraft('')
                    return
                  }
                  void patchConfig({ liveKeywords: [...config.liveKeywords, word] })
                  setKeywordDraft('')
                }}
              />
              <div className="dshc-bili-chips">
                {(config?.liveKeywords ?? []).length === 0 ? (
                  <span className="dshc-bili-empty">尚未配置关键词</span>
                ) : (
                  (config?.liveKeywords ?? []).map((word) => (
                    <button
                      key={word}
                      type="button"
                      className="dshc-bili-chip"
                      title="点击移除"
                      onClick={() => {
                        if (config === null) return
                        void patchConfig({ liveKeywords: config.liveKeywords.filter((item) => item !== word) })
                      }}
                    >
                      {word} ×
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>

          <Toggle
            label="弹幕只回主人"
            hint="此配置可保存，当前实际回复仍由陪伴插件的回复闸门决定。"
            checked={config?.liveOwnerOnly ?? false}
            onChange={(next) => {
              void patchConfig({ liveOwnerOnly: next })
            }}
          />
        </div>
      </Section>

      {/* ── 风控 ───────────────────────────────────────────────── */}
      <Section title="风控" hint="撞到限流就停手，不重试 —— 重试是风控的加速器">
        {config === null ? (
          <span className="dshc-bili-empty">读不到配置</span>
        ) : (
          <div className="dshc-bili-grid">
            <NumberField
              label="每小时最多回"
              value={config.writeBudgetPerHour}
              min={1}
              max={200}
              unit="条"
              onCommit={(next) => {
                void patchConfig({ writeBudgetPerHour: next })
              }}
            />
            <NumberField
              label="每天最多回"
              value={config.writeBudgetPerDay}
              min={1}
              max={2000}
              unit="条"
              onCommit={(next) => {
                void patchConfig({ writeBudgetPerDay: next })
              }}
            />
            <div className="dshc-bili-field dshc-bili-field--wide">
              <span className="dshc-bili-field__label">当前状态</span>
              <div className="dshc-bili-risk">
                {backoff === undefined ? (
                  <StatusDot tone="ok" text="没有退避，可以正常发" />
                ) : (
                  <StatusDot tone="danger" text={`退避中，到 ${fmtTime(backoff)} 恢复`} />
                )}
                <span className="dshc-bili-field__range">
                  每日和每小时预算暂只保存。通道已执行发送间隔和风控退避。
                </span>
              </div>
            </div>
          </div>
        )}
      </Section>

      {/* ── 流水 ───────────────────────────────────────────────── */}
      <Section
        title="最近消息"
        hint={`最近 ${String(recent.length)} 条${(stats?.dropped ?? 0) > 0 ? `（丢了 ${String(stats?.dropped ?? 0)} 条）` : ''}`}
        actions={
          <Button
            variant="secondary"
            onClick={() => {
              void (async () => {
                await channel('/recent/clear', { method: 'POST' })
                await refresh()
              })()
            }}
          >
            清空
          </Button>
        }
      >
        {recent.length === 0 ? (
          <span className="dshc-bili-empty">还没有消息</span>
        ) : (
          <div className="dshc-bili-feed">
            {recent.map((entry, index) => (
              <div
                key={`${entry.at}-${String(index)}`}
                className="dshc-bili-feed__row"
                data-direction={entry.direction}
                data-result={entry.result ?? ''}
              >
                <span className="dshc-bili-feed__time">{fmtTime(entry.at)}</span>
                <span className="dshc-bili-feed__tag" data-kind={entry.kind}>
                  {entry.kind === 'dm' ? '私信' : '弹幕'}
                </span>
                <span className="dshc-bili-feed__who">
                  {entry.direction === 'in' ? entry.who : '她'}
                  {entry.direction === 'out' ? ' →' : ''}
                </span>
                <span className="dshc-bili-feed__text">{entry.preview}</span>
                {entry.result === 'failed' ? (
                  <span className="dshc-bili-feed__fail" title={entry.reason ?? ''}>
                    失败
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </Section>

      {/* ── 浏览记录 ───────────────────────────────────────────────
        *
        * ## 为什么单独一节而不是塞进「最近消息」
        *
        * 「最近消息」是**收发流水**（她说了什么、对方说了什么），
        * 「浏览记录」是**行为记录**（她看了什么）。两者的时间尺度、
        * 数据来源、读者关注点都不同 —— 混在一列里会两头都不好用。
        *
        * ## 为什么默认折叠
        *
        * 观看记录可能上百条，展开时会把下面的内容全推下去。
        * 默认收起，点一下展开 —— 用户想看才看。
        */}
      <Section
        title="浏览记录"
        hint={
          watch === null
            ? '加载中…'
            : `共 ${String(watch.total)} 条${
                watch.lastSync === undefined
                  ? ''
                  : watch.lastSync.error !== undefined
                    ? ` · 上次采集失败：${watch.lastSync.error}`
                    : ` · 上次采集 ${relativeTime(watch.lastSync.at)}`
              }`
        }
        actions={
          <div className="dshc-bili-history__actions">
            <Button
              variant="secondary"
              onClick={() => {
                void (async () => {
                  setHistoryBusy(true)
                  const result = await channel<{ lastSync?: WatchHistoryPayload['lastSync'] }>('/history/sync', {
                    method: 'POST',
                  })
                  setHistoryBusy(false)
                  if (!result.ok) {
                    setNotice({ kind: 'error', text: result.reason })
                    return
                  }
                  await refresh()
                })()
              }}
            >
              {historyBusy ? '采集中…' : '立即刷新'}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                void (async () => {
                  await channel('/history/clear', { method: 'POST' })
                  await refresh()
                })()
              }}
            >
              清空
            </Button>
          </div>
        }
      >
        {watch === null ? (
          <span className="dshc-bili-empty">加载中…</span>
        ) : watch.enabled === false ? (
          <span className="dshc-bili-empty">
            观看记录采集已关闭。在设置里打开「观看历史」就会开始记录。
          </span>
        ) : watch.items.length === 0 ? (
          <span className="dshc-bili-empty">
            {watch.lastSync?.error !== undefined
              ? `还没有记录 —— ${watch.lastSync.error}`
              : '还没有记录。她刷 B 站之后，看过的视频会出现在这里。'}
          </span>
        ) : (
          <>
            {!historyExpanded && watch.items.length > 6 ? (
              <div className="dshc-bili-history__list">
                {watch.items.slice(0, 6).map((record) => (
                  <WatchRow key={record.id} record={record} />
                ))}
              </div>
            ) : (
              <div className="dshc-bili-history__list">
                {watch.items.map((record) => (
                  <WatchRow key={record.id} record={record} />
                ))}
              </div>
            )}
            {watch.items.length > 6 ? (
              <button
                type="button"
                className="dshc-bili-history__more"
                onClick={() => {
                  setHistoryExpanded((previous) => !previous)
                }}
              >
                {historyExpanded ? '收起' : `展开全部 ${String(watch.items.length)} 条`}
              </button>
            ) : null}
          </>
        )}
      </Section>
    </div>
  )
}

/**
 * 一条观看记录。
 *
 * 布局：`[标题] [UP主] [进度] [时间]`
 *
 * 标题是链接 —— 点开就去 B 站，这是这个面板最自然的行为。
 * 进度只在有 `duration` 时显示，否则只显示「看到 5:12」。
 */
function WatchRow({ record }: { readonly record: WatchRecord }): JSX.Element {
  const percent = progressPercent(record.progress, record.duration)
  const watched = formatDuration(record.progress)
  const total = formatDuration(record.duration)
  /*
   * 标题前缀「已看完」/「看到 X%」——
   *
   * 这个信息比时间更有用：用户想知道"她到底看完了没"，
   * 而不是"她什么时候点的"。
   */
  const progressLabel =
    percent === undefined
      ? watched === undefined
        ? undefined
        : `看到 ${watched}`
      : percent >= 95
        ? '已看完'
        : `看到 ${String(percent)}%${watched === undefined || total === undefined ? '' : `（${watched} / ${total}）`}`

  return (
    <div className="dshc-bili-history__row">
      {/*
        * 标题可点 → 去 B 站。
        *
        * ## 为什么用 button 不用 `<a href>`
        *
        * 这个项目的 JSX shim 只声明了 `HTMLAttributes<Element>`，
        * 没有 `AnchorHTMLAttributes` —— 写 `<a href>` 会 TS2322。
        * 用 button + `window.open` 效果一样，且不依赖 shim 补齐标签类型。
        *
        * `noopener,noreferrer`：防止 B 站页面通过 `window.opener` 反向操作面板。
        */}
      <button
        type="button"
        className="dshc-bili-history__title"
        title={record.part === undefined ? record.title : `${record.title} · ${record.part}`}
        onClick={() => {
          window.open(`https://www.bilibili.com/video/${record.bvid}`, '_blank', 'noopener,noreferrer')
        }}
      >
        {record.title}
      </button>
      {record.part === undefined ? null : <span className="dshc-bili-history__part">{record.part}</span>}
      <span className="dshc-bili-history__author">{record.author}</span>
      {progressLabel === undefined ? null : (
        <span className="dshc-bili-history__progress" data-done={percent !== undefined && percent >= 95}>
          {progressLabel}
        </span>
      )}
      <time className="dshc-bili-history__time" dateTime={record.at} title={record.at}>
        {relativeTime(record.at)}
      </time>
    </div>
  )
}
