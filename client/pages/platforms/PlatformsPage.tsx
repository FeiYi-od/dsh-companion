import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
/**
 * 平台集成页（独立栏目）
 *
 * 排版按用户手绘图：**一行两个平台**，左「名字 / 说明 / 状态 / 按钮」，右「二维码区」。
 *
 * 三条原则：
 *   1. **解释留给悬停，别占版面**：`reason` 收进 `<details>`，卡片上只留一行「未接入」；
 *   2. 状态三重编码（图标 ●/○/⌀ + 文字 + 颜色），颜色只是增强；
 *   3. 已登录的二维码区是**灰色弱化**、不是禁用 —— 刷新按钮照样能点（用户可能想换账号）。
 *
 * 字号只有三档：平台名 16 semibold / 说明与状态 12 regular / 按钮 12。
 */

import { compareVersions } from '../../../src/contracts/providers/version.ts'
import { useEffect, useMemo, useState } from 'react'
import { BilibiliPanel } from './BilibiliPanel.tsx'
import { QqPanel } from './QqPanel.tsx'
import { SocialPanel } from './SocialPanel.tsx'
import { WechatPanel } from './WechatPanel.tsx'
import { ChannelLogin, isScanPlatform, type ScanPlatform } from './ChannelLogin.tsx'
import { TiebaPanel } from './TiebaPanel.tsx'
import { XiaoheihePanel } from './XiaoheihePanel.tsx'
import { ActivityPanel } from './ActivityPanel.tsx'
import { ZhihuPanel } from './ZhihuPanel.tsx'
import { Button, Notice } from '../../design-system/components/index.ts'
import { BrandIcon, BRAND_TINT, type PlatformBrand } from '../../design-system/components/BrandIcon.tsx'
import { PageShell } from '../PageShell.tsx'
import { callBilibili } from '../../api/bilibili.ts'
import type { AnyTransport } from '../../api/transport.ts'
import {
  PLATFORMS,
  STATE_LABELS,
  createPlatformsApi,
  type PlatformId,
  type PlatformState,
  type PlatformsLoad,
  type QrCodeTicket,
} from '../../api/platforms.ts'
import {
  createPanelApi,
  type CatalogPluginItem,
  type PluginInstallation,
  type PluginCatalogResponse,
  type PluginSourceModel,
} from '../../api/companion.ts'

export interface PlatformsPageProps {
  readonly transport?: AnyTransport
}

const STATE_ICON: Readonly<Record<PlatformState['kind'], string>> = {
  connected: '●',
  disconnected: '○',
  'not-implemented': '⌀',
  unsupported: '⊘',
}

const isBlocked = (state: PlatformState): boolean => state.kind === 'not-implemented' || state.kind === 'unsupported'

/**
 * 有管理面板的平台（2026-11-10 起逐步扩充）。
 *
 * 用户要求「平台这栏集成几个接入插件的管理页面」。
 *
 * 只有**真的有东西可管**的平台才在这里 —— 其余未接入平台（小红书/抖音）
 * 尚无通道服务，给它们空面板只会让人多点一次。
 *
 * ## 为什么是 `Set<string>` 而不是「名字 → 组件」的映射
 *
 * 试过两种写法，都出过事：
 *
 * ```ts
 * // ① 模块级存 JSX —— 模块加载时就要 createElement，React 还没挂上
 * const PANEL_FOR = { bilibili: () => <BilibiliPanel /> }
 *
 * // ② 存组件引用 —— 类型对不上（BilibiliPanel 要 autoQrSeed）
 * const PANEL_FOR = { bilibili: BilibiliPanel }
 * ```
 *
 * ① 的后果是**整页白屏，控制台一条错误都没有**。
 * 这个坑很贵：看起来像"面板挂了"，实际是"模块加载期就崩了"。
 *
 * 所以只用它回答一个问题：「这个平台有没有管理面板」，
 * 具体渲染哪个组件在渲染期用 if 决定。
 */
const PANEL_FOR: ReadonlySet<string> = new Set(['bilibili', 'qq', 'douyin', 'zhihu', 'wechat', 'xiaoheihe', 'tieba'])

const BRANDS: Readonly<Record<string, PlatformBrand>> = {
  qq: 'qq', bilibili: 'bilibili', wechat: 'wechat', xiaohongshu: 'xiaohongshu',
  douyin: 'douyin', zhihu: 'zhihu', xiaoheihe: 'xiaoheihe', heybox: 'xiaoheihe', tieba: 'tieba',
}

export function toBrand(id: string): PlatformBrand | undefined {
  return Object.hasOwn(BRANDS, id) ? BRANDS[id] : undefined
}

function QrBox({ state, ticket, loading }: { readonly state: PlatformState; readonly ticket: QrCodeTicket | undefined; readonly loading: boolean }) {
  if (isBlocked(state)) {
    return (
      <div className="dshc-platform-card__qr dshc-platform-card__qr--blocked">
        <span className="dshc-platform-card__qr-label">未接入</span>
      </div>
    )
  }
  if (loading) {
    return (
      <div className="dshc-platform-card__qr">
        <span className="dshc-platform-card__qr-label">获取中…</span>
      </div>
    )
  }
  if (ticket?.available === true) {
    return (
      <div className={`dshc-platform-card__qr${state.kind === 'connected' ? ' dshc-platform-card__qr--muted' : ''}`}>
        <img className="dshc-platform-card__qr-img" src={ticket.image} alt="登录二维码" />
        {state.kind === 'connected' ? <span className="dshc-platform-card__qr-label">已登录</span> : null}
      </div>
    )
  }
  if (state.kind === 'connected') {
    // 已登录且没有二维码：灰色弱化 + 「已登录」（视觉弱化≠禁用）
    return (
      <div className="dshc-platform-card__qr dshc-platform-card__qr--muted">
        <span className="dshc-platform-card__qr-label">已登录</span>
      </div>
    )
  }
  return (
    <div className="dshc-platform-card__qr dshc-platform-card__qr--empty">
      <span className="dshc-platform-card__qr-label">点按钮获取</span>
    </div>
  )
}

export function PlatformsPage({ transport }: PlatformsPageProps) {
  const api = useMemo(() => (transport === undefined ? undefined : createPlatformsApi(transport)), [transport])
  const panelApi = useMemo(() => (transport === undefined ? undefined : createPanelApi(transport)), [transport])
  const [load, setLoad] = useState<PlatformsLoad>({ kind: 'loading' })
  const [login, setLogin] = useState<ScanPlatform | undefined>(undefined)
  const [tickets, setTickets] = useState<Readonly<Record<string, QrCodeTicket | undefined>>>({})
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const [catalog, setCatalog] = useState<PluginCatalogResponse | undefined>(undefined)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState<string | undefined>(undefined)
  const [editingSource, setEditingSource] = useState(false)
  const [sourceDraft, setSourceDraft] = useState<PluginSourceModel>({ owner: 'FeiYi-od', repo: 'dsh-channel-plugins', branch: 'main' })
  const [savingSource, setSavingSource] = useState(false)
  const [submitting, setSubmitting] = useState<string | undefined>(undefined)
  const [installation, setInstallation] = useState<PluginInstallation | undefined>(undefined)
  const installingId = submitting ?? (installation?.pending ? installation.id : undefined)
  const [catalogNotice, setCatalogNotice] = useState<string | undefined>(undefined)

  /*
   * 状态刷新（2026-11-10）。
   *
   * 两件事：
   * ```
   * 1. 登录态会变（用户在面板里扫码/退出），卡片上的按钮要跟着变
   *    → 定时重拉 + 手动 reload
   * 2. 之前只在 mount 时拉一次 → 扫完码卡片还显示「扫码登录」
   * ```
   *
   * 10 秒一次而不是 3 秒：这只是卡片上的状态字，不是实时数据。
   */
  const [reloadSeed, setReloadSeed] = useState(0)

  useEffect(() => {
    if (api === undefined) return
    let cancelled = false
    let pulling = false
    const pull = (): void => {
      if (pulling) return
      pulling = true
      void api.status().then((result) => {
        if (!cancelled) setLoad(result)
      }).finally(() => { pulling = false })
    }
    pull()
    const timer = setInterval(pull, 10_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [api, reloadSeed])

  const loadPluginCatalog = async (refresh = false) => {
    if (!panelApi?.platformsPluginsCatalog) return
    setCatalogLoading(true)
    setCatalogError(undefined)
    try {
      const next = await panelApi.platformsPluginsCatalog(refresh)
      setCatalog(next)
      setSourceDraft(next.source)
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : '抓取 GitHub 插件源失败，请检查仓库是否已公开或网络连通性。')
    } finally {
      setCatalogLoading(false)
    }
  }

  useEffect(() => {
    if (!panelApi?.platformsPluginsCatalog) return
    void loadPluginCatalog(false)
  }, [panelApi])

  const savePluginSource = async (event: { preventDefault: () => void }) => {
    event.preventDefault()
    if (!panelApi?.savePlatformsPluginsSource) return
    setSavingSource(true)
    setCatalogError(undefined)
    setCatalogNotice(undefined)
    try {
      const saved = await panelApi.savePlatformsPluginsSource({
        owner: sourceDraft.owner.trim(),
        repo: sourceDraft.repo.trim(),
        branch: sourceDraft.branch.trim() || 'main',
      })
      setSourceDraft(saved.source)
      setEditingSource(false)
      setCatalogNotice(`已切换插件源至 ${saved.source.owner}/${saved.source.repo}@${saved.source.branch}，正在拉取最新清单…`)
      await loadPluginCatalog(true)
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : '保存插件源失败。')
    } finally {
      setSavingSource(false)
    }
  }

  useEffect(() => {
    if (!panelApi?.pluginInstallation || submitting) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const waiting = !!installation?.pending
    const start = Date.now()
    async function follow() {
      try {
        const state = await panelApi!.pluginInstallation!()
        if (!active) return
        setInstallation(state)
        if (!state.pending) {
          if (waiting) {
            setReloadSeed(seed => seed + 1)
            await loadPluginCatalog(false)
          }
          return
        }
        if (state.phase === 'timeout') return
      } catch {
        if (!active || !waiting) return
        if (Date.now() - start > 420_000) {
          setCatalogError('暂时无法连接宿主，请刷新页面核对安装结果。')
          return
        }
        setInstallation(last => last && { ...last, message: '正在等待宿主重连，请稍候…' })
      }
      if (active) timer = setTimeout(() => void follow(), 2000)
    }
    void follow()
    return () => { active = false; clearTimeout(timer) }
  }, [panelApi, submitting, installation?.pending])

  const install = async (plugin: CatalogPluginItem) => {
    if (!panelApi?.installPlugin || installingId || !plugin.installable) return
    setSubmitting(plugin.id)
    setCatalogError(undefined)
    setCatalogNotice(undefined)
    try {
      const state = await panelApi.installPlugin(plugin)
      setInstallation(state)
      if (!state.pending) await loadPluginCatalog(false)
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : '未能提交安装任务。')
    } finally { setSubmitting(undefined) }
  }

  const stateOf = (id: PlatformId): PlatformState =>
    load.kind === 'loading'
      ? { kind: 'not-implemented', reason: '正在读取状态' }
      : load.items.find((item) => item.id === id)?.state ?? { kind: 'not-implemented', reason: '尚未接入' }

  /** 让状态重新拉一次。 */
  const reload = (): void => {
    setReloadSeed((n) => n + 1)
  }

  /**
   * B 站二维码（2026-11-10）。
   *
   * ## 为什么要在平台页单独做一份
   *
   * 卡片**右侧**那个框（`QrBox`）读的是 `tickets[platform.id]`，
   * 而 `tickets` 来自 `platforms/qrcode` 端点 —— 那个端点是给 OneBot
   * 那套设计的，里面对 B 站直接 `return fail(UNSUPPORTED_CAPABILITY)`。
   *
   * 所以之前的状态是：
   * ```
   * 点「扫码登录」→ 下面面板里出码了     ✓
   * 但卡片右边的框还是「点按钮获取」    ✗  ← 用户以为坏了
   * ```
   *
   * 用户的要求很明确：「点按扫码登录就会弹出登录二维码」——
   * 那个"弹出"应该在**卡片上就能看见**，不该逼人往下滚。
   *
   * 所以这里直接打通道插件的 `/login/qr`，把 SVG 转成 data URL 塞进
   * `tickets.bilibili`，右边的框就显示了。
   */
  const [biliQrKey, setBiliQrKey] = useState<string | null>(null)
  const [biliQrHint, setBiliQrHint] = useState<string | null>(null)

  const requestBilibiliQr = async (): Promise<void> => {
    if (transport === undefined) return
    setPending((current) => new Set(current).add('bilibili'))
    try {
      const result = await callBilibili<{ key?: string; url?: string; svg?: string }>(transport, '/login/qr', {
        method: 'POST',
      })

      if (typeof result.key !== 'string' || result.key.length === 0) {
        setBiliQrHint('申请二维码失败')
        return
      }
      if (typeof result.svg !== 'string' || result.svg.length === 0) {
        setBiliQrHint('二维码生成失败，请用面板里的粘贴方式')
        return
      }

      setTickets((current) => ({
        ...current,
        bilibili: {
          image: `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(result.svg as string)))}`,
          available: true,
          ...(typeof result.url === 'string' ? { ticket: result.url } : {}),
        },
      }))
      setBiliQrKey(result.key)
      setBiliQrHint('等待扫码…')
    } catch (error: unknown) {
      setBiliQrHint(error instanceof Error ? error.message : '申请二维码失败')
    } finally {
      setPending((current) => {
        const next = new Set(current)
        next.delete('bilibili')
        return next
      })
    }
  }

  /* 卡片上的二维码也要轮询 —— 否则扫完了卡片还停在「等待扫码」 */
  useEffect(() => {
    if (biliQrKey === null || transport === undefined) return
    let stopped = false
    let checking = false
    const timer = setInterval(() => {
      void (async () => {
        if (checking) return
        checking = true
        try {
          /*
           * **`key` 必须放在第三个参数（body）里**（2026-11-10 修）。
           *
           * `call(transport, route, body?, query?)` 的第四个参数是
           * **companion 自己路由**的 URL query，只有 `ROUTES[route].queryKeys`
           * 白名单里列出的键才会被 `routeUrl` 拼上去。
           *
           * 而 `bilibiliProxy` 的 ROUTES 定义没有 `queryKeys` ——
           * 所以写成 `call(..., {...}, { key })` 时那个 key **被静默丢弃**。
           *
           * 后果链：
           * ```
           * 代理收到没 key 的请求 → 通道返回「缺少 key」
           * → 前端拿不到 status → 一直停在「等待扫码…」
           * → 用户扫了手机也毫无反应
           * ```
           *
           * 而代理本来就从 body 里读 `query`（见 bilibili-proxy.ts），
           * 所以正确位置是 body。
           */
          const result = await callBilibili<{ status?: string; message?: string }>(transport, '/login/qr', {
            query: { key: biliQrKey },
          })
          if (stopped) return
          const status = result.status
          if (status === 'scanned') setBiliQrHint('已扫码，请在手机上确认')
          else if (status === 'waiting') setBiliQrHint('等待扫码…')
          else if (status === 'error') setBiliQrHint(result.message ?? '扫码查询失败')
          else if (status === 'success' || status === 'expired') {
            setBiliQrKey(null)
            setBiliQrHint(status === 'success' ? '登录成功' : '二维码已过期')
            setTickets((current) => ({ ...current, bilibili: undefined }))
            reload()
          }
        } catch (error: unknown) {
          if (!stopped) setBiliQrHint(error instanceof Error ? error.message : '扫码查询失败')
        } finally {
          checking = false
        }
      })()
    }, 2_500)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [biliQrKey, transport])

  /**
   * 退出 B 站账号（2026-11-10）。
   *
   * 走 companion 的代理打通道插件的 `/logout` —— 浏览器不能直连 6721
   * （那个 127.0.0.1 是用户自己的电脑，见 `bilibili-proxy.ts`）。
   */
  const logoutBilibili = async (): Promise<void> => {
    if (transport === undefined) return
    setPending((current) => new Set(current).add('bilibili'))
    try {
      await callBilibili(transport, '/logout', { method: 'POST' })
      /*
       * 退出后**不再自动出码**（用户要求：退出就是退出）。
       * 想换号他再点一次「扫码登录」即可 —— 自动弹一张码反而像没退干净。
       */
      setTickets((current) => ({ ...current, bilibili: undefined }))
      setBiliQrKey(null)
      setBiliQrHint(null)
    } catch (error: unknown) {
      setBiliQrHint(error instanceof Error ? error.message : '退出 B 站账号失败')
    } finally {
      setPending((current) => {
        const next = new Set(current)
        next.delete('bilibili')
        return next
      })
      reload()
    }
  }

  const fetchQr = async (id: 'qq'): Promise<void> => {
    if (api === undefined) return
    setPending((current) => new Set(current).add(id))
    const result = await api.qrcode(id)
    setPending((current) => {
      const next = new Set(current)
      next.delete(id)
      return next
    })
    setTickets((current) => ({ ...current, [id]: result }))
  }

  /*
   * 哪个平台展开了详情面板（2026-11-10）。
   *
   * 只有 B 站有详情面板 —— 其余平台是"未接入"，点开也没内容可看。
   * 用 state 而不是 details：面板里有输入框和实时刷新，
   * 用原生 `<details>` 会在收起时继续轮询，白烧请求。
   */
  const [expanded, setExpanded] = useState<string | null>(null)
  /*
   * 「扫码登录」按一次 +1（2026-11-10）。
   *
   * 用计数器而不是布尔：用户可能想**再要一张新码**（上一张过期了），
   * 布尔值第二次点就没变化了。
   */
  /* 面板里的出码现在由卡片按钮驱动（同一套 requestBilibiliQr），这个计数器只保留给「登录成功后重新取一次」 */
  const [autoQrSeed] = useState(0)

  const connected = load.kind === 'ready' ? load.connectedCount : 0

  return (
    <PageShell
      title="平台集成"
      purpose=""
      dataSource=""
      dataState={load.kind === 'loading' ? 'loading' : load.kind === 'unavailable' ? 'error' : 'ready'}
    >
      {load.kind === 'unavailable' ? (
        <Notice kind="warn" variant="inline" title="平台状态接口未装配">
          {load.reason}
        </Notice>
      ) : null}

      <div className="dshc-row">
        <span className="dshc-badge dshc-badge--ok">
          已连接 {connected} / {PLATFORMS.length}
        </span>
      </div>

      {load.kind === 'ready' && load.delivery ? (
        <Notice kind={load.delivery.warning ? 'warn' : 'info'} variant="inline" title={load.delivery.title}>
          {load.delivery.detail}
        </Notice>
      ) : null}
      {load.kind === 'ready' && load.items.length > 0 && PLATFORMS.every((platform) => isBlocked(stateOf(platform.id))) ? (
        /**
         * `dshc-empty--figure`：这张插图是**白底 RGB**（没有 alpha），靠 multiply 融进
         * 它所在的浅色面。别的页插图都躺在 Panel 里，天然有近白底；这一块是裸放在
         * 渐变页背景上的 —— 不给它一块近白底面，就会看见一个 240×150 的白方块。
         */
        <div className="dshc-empty dshc-empty--figure">
          <EmptyArt id="platforms" />
          暂无已接入的平台。
        </div>
      ) : null}
      {login && transport ? <ChannelLogin platform={login} transport={transport}
        onChanged={reload} onClose={() => setLogin(undefined)} /> : null}
      <div className="dshc-platform-list">
        {PLATFORMS.map((platform) => {
          const state = stateOf(platform.id)
          const blocked = isBlocked(state)
          const ticket = tickets[platform.id]
          const loading = pending.has(platform.id)
          const brand = toBrand(platform.id)
          const scan = isScanPlatform(platform.id) ? platform.id : undefined
          const canScan = scan && !blocked && transport && state.kind !== 'connected'
          function showLogin() {
            setExpanded(null)
            setLogin(scan)
          }
          return (
            <article key={platform.id} className="dshc-platform-card dshc-glass--2">
              <div className="dshc-platform-card__main">
                <div className="dshc-platform-card__head">
                  <h3 className="dshc-platform-card__name">{platform.name}</h3>
                  {brand === undefined ? null : (
                    <span className={blocked ? 'dshc-platform-card__brand--unavailable' : undefined} style={state.kind === 'connected' ? undefined : { color: 'var(--dshc-fg-3)' }}>
                      <BrandIcon brand={brand} size={24} color={state.kind === 'connected' ? BRAND_TINT[brand] : undefined} />
                    </span>
                  )}
                </div>
                <p className="dshc-platform-card__auth">{platform.hint}</p>
                {blocked ? (
                  <details className="dshc-platform-card__why">
                    <summary className={`dshc-platform-card__state dshc-platform-card__state--${state.kind}`}>
                      <span aria-hidden="true">{STATE_ICON[state.kind]}</span> {STATE_LABELS[state.kind]}
                      <span className="dshc-platform-card__hint"> · 原因</span>
                    </summary>
                    <p>{'reason' in state ? state.reason : null}</p>
                  </details>
                ) : (
                  <p className={`dshc-platform-card__state dshc-platform-card__state--${state.kind}`}>
                    <span aria-hidden="true">{STATE_ICON[state.kind]}</span> {STATE_LABELS[state.kind]}
                    {state.kind === 'connected' && state.account !== undefined ? ` · ${state.account}` : ''}
                  </p>
                )}
                <div className="dshc-platform-card__actions">
                  {/*
                    * B 站不走 `platforms/qrcode`（2026-11-10）。
                    *
                    * 那个端点里写死了 `if (platform !== 'qq') return fail(UNSUPPORTED_CAPABILITY)` ——
                    * 因为它是给 OneBot / SnowLuma 那套设计的通用二维码机制。
                    *
                    * B 站的扫码在**独立通道插件**里（`dsh-channel-bilibili` 的
                    * `/login/qr`），所以这个按钮直接展开下面的管理面板并让它自动申请。
                    */}
                  {/*
                    * 三个按钮**平铺**，不用 `<>` 包。
                    *
                    * 试过 `<>` + 嵌套三元，在这套手写 React shim 下
                    * 第一个分支的按钮渲染不出来（点了「管理」还整页白屏）。
                    * 平铺虽然啰嗦，但每个按钮都是独立的顶层表达式，不会踩这个。
                    */}
                  {/*
                    * B 站的登录 / 退出（2026-11-10）。
                    *
                    * 用户要求：「点按扫码登录就会弹出登录二维码（登录后按键改成退出账号）」。
                    *
                    * 所以这一个位置在两种状态下是**两个语义**：
                    * ```
                    * 未登录  扫码登录  →  展开面板 + 自动出码
                    * 已登录  退出账号  →  直接调 /logout，清掉本地 cookie
                    * ```
                    * 用同一个按钮位置而不是并排两个：用户不该同时看到
                    * "扫码登录"和"退出账号"—— 那两种状态是互斥的。
                    */}
                  {PANEL_FOR.has(platform.id) && platform.id === 'bilibili' ? (
                    state.kind === 'connected' ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={loading}
                        onClick={() => void logoutBilibili()}
                        title="清掉本地保存的 B 站登录态"
                      >
                        退出账号
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={pending.has('bilibili')}
                        onClick={() => {
                          /* 卡片右侧直接出码 —— 用户不必往下滚 */
                          void requestBilibiliQr()
                        }}
                        title="在卡片右侧显示登录二维码"
                      >
                        扫码登录
                      </Button>
                    )
                  ) : null}
                  {canScan ? (
                    <Button size="sm" variant="secondary" onClick={showLogin}>
                      扫码登录
                    </Button>
                  ) : null}
                  {PANEL_FOR.has(platform.id) ? (
                    <Button
                      variant={expanded === platform.id ? 'primary' : 'secondary'}
                      size="sm"
                      onClick={() => {
                        setExpanded((current) => (current === platform.id ? null : platform.id))
                      }}
                      title={
                        platform.id === 'bilibili'
                          ? '账号、私信、弹幕、风控、流水'
                          : platform.id === 'zhihu' || platform.id === 'douyin' ? '管理账号、消息、浏览记录和互动'
                          : platform.id === 'wechat'
                            ? '后端配置、扫码登录、联系人、群聊与原生表情'
                            : platform.id === 'xiaoheihe'
                              ? '账号登录、签名熔断保护、只读动态预览'
                              : platform.id === 'tieba' ? '浏览帖子、验证账号、管理回复与提及' : '连接状态、登录指引、配置位置'
                      }
                    >
                      {expanded === platform.id ? '收起管理' : '管理'}
                    </Button>
                  ) : null}
                </div>

              </div>
              <div className="dshc-platform-card__side">
                {platform.id === 'tieba'
                  ? <a className="dshc-read__meta" href="https://tieba.baidu.com/" rel="noreferrer" target="_blank">打开贴吧 ↗</a>
                  : canScan ? <button type="button" aria-label={'获取' + platform.name + '二维码'}
                      style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer' }} onClick={showLogin}>
                      <QrBox state={state} ticket={ticket} loading={loading} />
                    </button>
                  : <QrBox state={state} ticket={ticket} loading={loading} />}
                {platform.id === 'bilibili' && biliQrHint !== null ? (
                  <span className="dshc-platform-card__qr-hint" role="status">{biliQrHint}</span>
                ) : null}
                {platform.id === 'qq' && state.kind === 'connected' && ticket?.available !== true ? (
                  <button type="button" className="dshc-platform-card__refresh" aria-label="刷新二维码" onClick={() => void fetchQr('qq')}>
                    ↻
                  </button>
                ) : null}
              </div>
            </article>
          )
        })}
      </div>

      {/*
        * B 站接入面板（2026-11-10）。
        *
        * 放在卡片列表**下方**而不是卡片内部：那张卡是网格项，
        * 宽度不够放六块设置。展开时单独占一行，读起来才像"设置页"。
        */}
      {expanded !== null && PANEL_FOR.has(expanded) ? (
        <div className="dshc-bili-panel-host">
          {transport&&(expanded==='qq'||expanded==='bilibili'||expanded==='wechat')?
            <SocialPanel key={expanded} site={expanded} transport={transport}/>:null}
          {/*
            * 平台页可以同时挂着多个接入插件，但**一次只展开一个** ——
            * 两个面板同时挂着会让每个都在轮询自己的状态端点，
            * 而用户其实只看得到其中一个。
            */}
          {expanded === 'bilibili' ? (
            <BilibiliPanel autoQrSeed={autoQrSeed} onAuthChanged={reload} {...(transport === undefined ? {} : { transport })} />
          ) : expanded === 'douyin' && transport ? (
            <ActivityPanel site="douyin" transport={transport} onChanged={reload} login={() => setLogin('douyin')} />
          ) : expanded === 'zhihu' ? (
            <ZhihuPanel {...(transport === undefined ? {} : { transport })} />
          ) : expanded === 'wechat' ? (
            <WechatPanel {...(transport === undefined ? {} : { transport })} />
          ) : expanded === 'tieba' ? (
            <TiebaPanel transport={transport} onChanged={reload} />
          ) : expanded === 'xiaoheihe' ? (
            <XiaoheihePanel {...(transport === undefined ? {} : { transport })} />
          ) : (
            <QqPanel {...(transport === undefined ? {} : { transport })} />
          )}
        </div>
      ) : null}

      {panelApi?.platformsPluginsCatalog ? (
        <section className="dshc-plugin-store" aria-label="接入插件商店">
          <div className="dshc-plugin-store__head">
            <div>
              <h3>接入插件商店（GitHub 源）</h3>
              <p className="dshc-read__meta" style={{ margin: '4px 0 0' }}>
                当前源：{catalog ? `${catalog.source.owner}/${catalog.source.repo} @ ${catalog.source.branch}` : `${sourceDraft.owner}/${sourceDraft.repo} @ ${sourceDraft.branch}`}
                {' · '}由宿主校验、安装并启用通道。安装时服务会短暂重启，已有账号和数据保留。
              </p>
            </div>
            <div className="dshc-row" style={{ flexWrap: 'wrap' }}>
              <Button variant="ghost" size="sm" disabled={!!installingId} onClick={() => setEditingSource((v) => !v)}>
                {editingSource ? '收起源设置' : '切换 GitHub 源'}
              </Button>
              <Button variant="secondary" size="sm" loading={catalogLoading} onClick={() => void loadPluginCatalog(true)}>
                刷新清单
              </Button>
            </div>
          </div>

          {editingSource ? (
            <form className="dshc-plugin-store__source-form" onSubmit={(e) => void savePluginSource(e)}>
              <label className="dshc-id-field">
                <span className="dshc-id-field__label">GitHub 用户名 / 组织</span>
                <input
                  type="text"
                  className="dshc-input"
                  value={sourceDraft.owner}
                  onChange={(e) => setSourceDraft({ ...sourceDraft, owner: e.currentTarget.value })}
                  placeholder="FeiYi-od"
                />
              </label>
              <label className="dshc-id-field">
                <span className="dshc-id-field__label">公开插件仓库名</span>
                <input
                  type="text"
                  className="dshc-input"
                  value={sourceDraft.repo}
                  onChange={(e) => setSourceDraft({ ...sourceDraft, repo: e.currentTarget.value })}
                  placeholder="dsh-channel-plugins"
                />
              </label>
              <label className="dshc-id-field">
                <span className="dshc-id-field__label">分支名</span>
                <input
                  type="text"
                  className="dshc-input"
                  value={sourceDraft.branch}
                  onChange={(e) => setSourceDraft({ ...sourceDraft, branch: e.currentTarget.value })}
                  placeholder="main"
                />
              </label>
              <Button type="submit" variant="primary" size="sm" loading={savingSource} disabled={!!installingId}>
                保存并拉取
              </Button>
            </form>
          ) : null}

          {submitting ? <Notice kind="info" variant="inline">正在获取并校验安装包…</Notice>
            : installation?.message && (installation.pending || Date.now() - (installation.timestamp ?? 0) < 600_000) ? (
              <Notice kind={installation.phase === 'timeout' ? 'warn' : installation.pending || installation.phase === 'installed' ? 'info' : 'danger'}
                variant="inline" title={catalog?.plugins.find(p => p.id === installation.id)?.name ?? '接入插件'}>
                {installation.message}
              </Notice>
            ) : installation?.enabled === false ? <Notice kind="warn" variant="inline">宿主尚未启用插件安装服务。</Notice> : null}
          {catalogNotice ? <Notice kind="info" variant="inline" title="插件源">{catalogNotice}</Notice> : null}
          {catalogError ? <Notice kind="danger" variant="inline" title="插件商店">{catalogError}</Notice> : null}

          {catalogLoading && !catalog ? (
            <div className="dshc-skeleton" data-dshc-size="block" />
          ) : catalog && catalog.plugins.length > 0 ? (
            <div className="dshc-plugin-store__grid">
              {catalog.plugins.map((plugin) => {
                const newer = plugin.installedVersion && plugin.version && compareVersions(plugin.version, plugin.installedVersion) === 1
                const repair = plugin.installedVersion === plugin.version && plugin.installed && plugin.configured === false && !newer
                const installed = plugin.installed && !newer && !repair
                const busy = installingId === plugin.id
                const brand = plugin.platform ? toBrand(plugin.platform) : undefined
                return (
                  <article key={plugin.id} className="dshc-plugin-card">
                    <div className="dshc-plugin-card__top">
                      <span className="dshc-plugin-card__title">
                        {brand ? <BrandIcon brand={brand} size={18} color={BRAND_TINT[brand]} /> : null}
                        <span>{plugin.name}</span>
                      </span>
                      <span className={`dshc-badge dshc-badge--${plugin.running ? 'ready' : 'empty'}`}>
                        {busy ? '安装中' : newer ? '有更新' : repair ? '待配置' : plugin.running ? '运行中' : plugin.installed ? '已安装' : '未接入'}
                      </span>
                    </div>
                    {plugin.description ? <p className="dshc-plugin-card__desc">{plugin.description}</p> : null}
                    <div className="dshc-plugin-card__foot">
                      <span className="dshc-read__meta">
                        {plugin.version ? `v${plugin.version.replace(/^v/i, '')}` : '最新'}
                        {newer ? ` · 当前 v${plugin.installedVersion}` : plugin.sha256 ? ` · SHA-256 ${plugin.sha256.slice(0, 8)}` : ''}
                      </span>
                      <Button
                        variant={installed ? 'ghost' : 'primary'}
                        size="sm"
                        disabled={!!installed || !!installingId || !plugin.installable || !panelApi.installPlugin}
                        loading={busy}
                        title={plugin.installable ? '安装后将自动重启宿主并检查通道' : '需要启用宿主安装服务并选择支持的官方插件'}
                        onClick={() => void install(plugin)}
                      >
                        {busy ? '安装中' : installed ? '已安装' : !plugin.installable ? '暂不支持安装' :
                          newer ? '一键升级' : repair ? '修复接入' : '一键安装'}
                      </Button>
                    </div>
                  </article>
                )
              })}
            </div>
          ) : !catalogLoading && !catalogError ? (
            <p className="dshc-read__meta" style={{ margin: 0 }}>当前插件源中暂无通道插件。</p>
          ) : null}
        </section>
      ) : null}
    </PageShell>
  )
}
