/**
 * 知乎通道面板（2026-11-11）。
 *
 * ## 和 B 站面板最大的区别
 *
 * **知乎有两条独立通道**，它们的下一步动作完全不同：
 *
 * ```
 * official 挂了  → 去 developer.zhihu.com 换 Access Secret（只影响搜索/热榜）
 * web 挂了       → 去扫码或贴 Cookie（影响聊天）
 * web 被风控     → 等，别重启
 * ```
 *
 * 所以这里必须**分开显示**。合成一句「不可用」会让用户去查网络，
 * 而他只是没配 Secret —— 而那件事跟聊天一点关系都没有。
 *
 * ## 二维码为什么要单独一块
 *
 * 知乎的扫码不是"申请一张码再轮询换 Cookie"（B 站是那样），
 * 而是**服务器上真的起一个 Chromium 打开登录页，把页面里的 canvas 抠出来**。
 * 所以：
 *
 * - 出图要 3–45 秒（起浏览器 + 等页面画完）
 * - 失败时必须说清是"起浏览器失败"还是"登录没成功"
 *
 * 面板这边只负责展示和轮询，不判断成败 —— `status` 字段说得很清楚。
 *
 * ## R1 规则
 *
 * 所有颜色走 `--pv2-bili-*` token（那组名字带 bili 是历史原因，
 * 语义是「接入插件通用」）。组件里零颜色字面量。
 */

import { type JSX, useCallback, useEffect, useRef, useState } from 'react'

import { Button, Field, Input } from '../../design-system/components/index.ts'
import { call } from '../../api/transport.ts'
import type { AnyTransport } from '../../api/transport.ts'
import {
  ChannelMetric,
  ChannelRow,
  ChannelSection,
  ChannelShell,
  ChannelStatus,
} from './ChannelPanelKit.tsx'

/* ── 通道形状（对应 dsh-channel-zhihu 的 protocol.ts）─────────────────── */

interface ScopeState {
  readonly kind: 'ok' | 'paused' | 'missing'
  readonly reason?: string
}

interface ChannelState {
  readonly loggedIn: boolean
  readonly uid?: string
  readonly uname?: string
  readonly polling: boolean
  readonly intervalMs?: number
  readonly backoffUntil?: string
  readonly delivered: number
  readonly pending: number
  readonly port: number
  readonly authAt?: string
  readonly accessScopes: {
    readonly official: ScopeState
    readonly web: ScopeState
  }
}

interface ChannelStats {
  readonly inbound: number
  readonly outbound: number
  readonly failed: number
  readonly inboundDm?: number
  readonly inboundComment?: number
  readonly inboundNotice?: number
}

interface ChannelProfile {
  readonly loggedIn?: boolean
  readonly uid?: string
  readonly uname?: string
  readonly nickname?: string
  readonly avatar?: string
  readonly urlToken?: string
  readonly headline?: string
}

const HTTP_TRANSPORT: AnyTransport = { kind: 'http' }

/**
 * 走服务端代理访问通道。
 *
 * **不能直连 `127.0.0.1:6731`** —— 那是 NAS 的回环，而请求从浏览器发出。
 * 详见 `host/dsh/zhihu-proxy.ts`。
 */
async function channel<T>(
  transport: AnyTransport,
  path: string,
  init?: {
    readonly method?: 'GET' | 'POST'
    readonly body?: unknown
    readonly query?: Record<string, string | number>
  },
): Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false; readonly reason: string }> {
  try {
    /*
     * `call()` 返回的**已经是剥过一层的值**。
     *
     * `transport.ts` 的 `unwrap()` 里有一句：
     * ```
     * if (record.data !== undefined) return record.data
     * ```
     * 所以这里拿到的直接是通道的 `data`（例如 `/state` 的
     * `{loggedIn, accessScopes, ...}`），**不是** `{ok, data}` 信封。
     *
     * 一开始我按信封写（`payload['data']`），结果每次都是 `undefined`，
     * 面板永远停在「读取中…」—— 而网络面板里请求 200、响应体完整。
     * 这类"数据到了但显示不出来"最难查，因为错的不是数据，是取数据的那一层。
     */
    const payload = (await call(transport, 'zhihuProxy', {
      path,
      method: init?.method ?? 'GET',
      ...(init?.body === undefined ? {} : { body: init.body }),
      /*
       * `query` 必须放进 body，不能当 `call()` 的第四个参数 ——
       * 那个参数是 companion 路由自己的 URL query，只认 queryKeys 白名单，
       * 没列的一律静默丢弃。知乎的 `/login/qr?key=` 正好会踩到。
       */
      ...(init?.query === undefined ? {} : { query: init.query }),
    })) as unknown

    /*
     * 代理把通道的 `{ok,data}` 拍平成 `data` 返回，但**失败时**仍是
     * `{error:{code,message}}` 或者 `{ok:false,reason}` —— 两种都要认。
     */
    if (payload !== null && typeof payload === 'object') {
      const record = payload as { ok?: unknown; reason?: unknown; error?: { message?: unknown } }
      if (record.ok === false) {
        return {
          ok: false,
          reason: typeof record.reason === 'string' ? record.reason : '通道返回失败',
        }
      }
      if (record.error !== undefined && typeof record.error === 'object') {
        return {
          ok: false,
          reason:
            typeof record.error.message === 'string' ? record.error.message : '通道返回错误',
        }
      }
    }

    return { ok: true, data: payload as T }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : '请求失败' }
  }
}

/** 一条通道的展示行。 */
function ScopeRow({
  label,
  scope,
}: {
  readonly label: string
  readonly scope: ScopeState | undefined
}): JSX.Element {
  const kind = scope?.kind ?? 'missing'
  const tone = kind === 'ok' ? 'ok' : kind === 'paused' ? 'warn' : 'danger'
  const text = kind === 'ok' ? '可用' : kind === 'paused' ? '风控中' : '不可用'
  /*
   * 不用 `ChannelRow` —— 它的 `value` 只收 `string`，
   * 而这里要放一个状态徽章 + 原因文本。
   */
  return (
    <div
      style={{
        display: 'flex',
        gap: 10,
        alignItems: 'baseline',
        padding: '6px 0',
        flexWrap: 'wrap',
      }}
    >
      <span style={{ minWidth: 180, color: 'var(--pv2-bili-muted)' }}>{label}</span>
      <ChannelStatus tone={tone} text={text} />
      {scope?.reason === undefined ? null : (
        <span style={{ color: 'var(--pv2-bili-muted)', fontSize: 'var(--pv2-fs-11, 11px)' }}>
          {scope.reason}
        </span>
      )}
    </div>
  )
}

export function ZhihuPanel({
  transport: injectedTransport,
}: {
  readonly transport?: AnyTransport
}): JSX.Element {
  const transport = injectedTransport ?? HTTP_TRANSPORT
  const connection = useRef({ transport, revision: 0 })
  if (connection.current.transport !== transport) {
    connection.current = { transport, revision: connection.current.revision + 1 }
  }
  // 切换传输后，旧账号的登录草稿、二维码和请求结果一起销毁。
  return <ZhihuConnection key={connection.current.revision} transport={transport} />
}

function ZhihuConnection({ transport }: { readonly transport: AnyTransport }): JSX.Element {
  const refreshRequest = useRef(0)

  const [state, setState] = useState<ChannelState | undefined>(undefined)
  const [stats, setStats] = useState<ChannelStats | undefined>(undefined)
  const [profile, setProfile] = useState<ChannelProfile | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)

  const [cookieDraft, setCookieDraft] = useState('')
  const [secretDraft, setSecretDraft] = useState('')

  /** 当前显示的二维码（dataURL + 轮询 key）。 */
  const [qr, setQr] = useState<{ readonly key: string; readonly image: string } | undefined>(undefined)
  const [qrHint, setQrHint] = useState<string | undefined>(undefined)

  const refresh = useCallback(async (): Promise<void> => {
    const request = ++refreshRequest.current
    const [nextState, nextStats, nextProfile] = await Promise.all([
      channel<ChannelState>(transport, '/state'),
      channel<ChannelStats>(transport, '/stats'),
      channel<ChannelProfile>(transport, '/profile'),
    ])
    if (request !== refreshRequest.current) return
    if (nextState.ok) {
      setState(nextState.data)
      setError(undefined)
      if (!nextState.data.loggedIn) setProfile(undefined)
    } else {
      setError(nextState.reason)
    }
    if (nextStats.ok) setStats(nextStats.data)
    if (nextProfile.ok && nextProfile.data.loggedIn !== false) {
      setProfile(nextProfile.data)
    } else if (nextProfile.ok && nextProfile.data.loggedIn === false) {
      setProfile(undefined)
    }
  }, [transport])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 10_000)
    return () => {
      clearInterval(timer)
      refreshRequest.current += 1
    }
  }, [refresh])

  useEffect(() => {
    if (qr === undefined) return
    let active = true
    let checking = false
    const timer = setInterval(() => {
      if (checking) return
      checking = true
      void (async () => {
        const result = await channel<{ status: string; message?: string; uname?: string }>(
          transport,
          '/login/qr',
          { query: { key: qr.key } },
        )
        if (!active) return
        if (!result.ok) {
          setQrHint(result.reason)
          return
        }
        const status = result.data.status
        if (status === 'confirmed') {
          setQr(undefined)
          setQrHint(`登录成功${result.data.uname === undefined ? '' : `：${result.data.uname}`}`)
          await refresh()
          return
        }
        if (status === 'expired' || status === 'failed') {
          setQr(undefined)
          setQrHint(result.data.message ?? (status === 'expired' ? '二维码已过期' : '扫码失败'))
          return
        }
        setQrHint(result.data.message ?? '等待扫码…')
      })().finally(() => { checking = false })
    }, 2_500)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [qr, refresh, transport])

  const startQr = async (): Promise<void> => {
    setBusy(true)
    setQrHint('正在启动浏览器，最多等 45 秒…')
    try {
      const result = await channel<{ key: string; image: string }>(transport, '/login/qr', { method: 'POST' })
      if (result.ok) {
        setQr({ key: result.data.key, image: result.data.image })
        setQrHint('用知乎 App 扫码')
      } else {
        setQrHint(result.reason)
      }
    } finally {
      setBusy(false)
    }
  }

  const submitCookie = async (): Promise<void> => {
    if (cookieDraft.trim().length === 0) return
    setBusy(true)
    try {
      const result = await channel<{ uid: string }>(transport, '/login/cookie', {
        method: 'POST',
        body: { cookie: cookieDraft.trim() },
      })
      if (result.ok) {
        setCookieDraft('')
        setNotice(`Cookie 已保存（uid ${result.data.uid}）`)
        await refresh()
      } else {
        setNotice(result.reason)
      }
    } finally {
      setBusy(false)
    }
  }

  const submitSecret = async (): Promise<void> => {
    if (secretDraft.trim().length === 0) return
    setBusy(true)
    try {
      const result = await channel<{ ok: boolean }>(transport, '/login/secret', {
        method: 'POST',
        body: { secret: secretDraft.trim() },
      })
      if (result.ok) {
        setSecretDraft('')
        setNotice('Access Secret 已保存')
        await refresh()
      } else {
        setNotice(result.reason)
      }
    } finally {
      setBusy(false)
    }
  }

  const logout = async (): Promise<void> => {
    setBusy(true)
    try {
      await channel(transport, '/logout', { method: 'POST' })
      setProfile(undefined)
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  if (error !== undefined) {
    return (
      <ChannelShell>
        <ChannelSection title="知乎通道" hint="dsh-channel-zhihu">
          <ChannelStatus tone="danger" text={`通道不可达：${error}`} />
          <p style={{ marginTop: 12, color: 'var(--pv2-bili-muted)' }}>
            先确认 <code>dsh-channel-zhihu</code> 已安装并在跑（默认端口 6731）。
          </p>
        </ChannelSection>
      </ChannelShell>
    )
  }

  if (state === undefined) {
    return (
      <ChannelShell>
        <ChannelSection title="知乎通道" hint="读取中…">
          {null}
        </ChannelSection>
      </ChannelShell>
    )
  }

  const webOk = state.accessScopes.web.kind === 'ok'

  return (
    <ChannelShell>
      {/* ① 两条通道分开说 */}
      <ChannelSection
        title="通道状态"
        hint="知乎分两条：网页（读写聊天）和官方（只读搜索）"
      >
        <ChannelRow
          label="账号"
          value={
            profile?.nickname !== undefined && profile.nickname !== ''
              ? profile.nickname
              : (state.uname ?? state.uid ?? (webOk ? '已登录' : '未登录'))
          }
        />
        {profile?.urlToken !== undefined && profile.urlToken !== '' ? (
          <ChannelRow label="主页标识" value={profile.urlToken} />
        ) : null}
        {profile?.headline !== undefined && profile.headline !== '' ? (
          <ChannelRow label="简介" value={profile.headline} />
        ) : null}
        <ScopeRow label="网页通道（私信/通知/评论）" scope={state.accessScopes.web} />
        <ScopeRow label="官方通道（搜索/热榜）" scope={state.accessScopes.official} />
        <ChannelRow label="轮询" value={state.polling ? '在跑' : '停着'} />
        <ChannelRow
          label="间隔"
          value={state.intervalMs === undefined ? '—' : `${String(Math.round(state.intervalMs / 1000))} 秒`}
        />
        {state.backoffUntil === undefined ? null : (
          <ChannelRow label="风控退避到" value={state.backoffUntil} />
        )}

        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
          <Button variant="primary" size="sm" loading={busy} onClick={() => void startQr()}>
            扫码登录
          </Button>
          <Button variant="ghost" size="sm" loading={busy} onClick={() => void refresh()}>
            刷新
          </Button>
          {webOk ? (
            <Button variant="ghost" size="sm" loading={busy} onClick={() => void logout()}>
              退出账号
            </Button>
          ) : null}
        </div>
      </ChannelSection>

      {/* ② 二维码 */}
      {qr === undefined && qrHint === undefined ? null : (
        <ChannelSection title="扫码登录" hint="二维码在服务器上生成，会自动刷新状态">
          {qr === undefined ? null : (
            <div
              style={{
                display: 'flex',
                justifyContent: 'center',
                padding: 12,
                /* 二维码必须纯白底 —— 暗色模式下也是，否则手机扫不出来 */
                background: 'var(--pv2-bili-qr-bg)',
                borderRadius: 'var(--pv2-radius-10, 10px)',
              }}
            >
              <img src={qr.image} alt="知乎登录二维码" width={240} height={240} />
            </div>
          )}
          <p style={{ marginTop: 10, color: 'var(--pv2-bili-muted)' }}>{qrHint}</p>
        </ChannelSection>
      )}

      {/* ③ 手贴 Cookie */}
      <ChannelSection
        title="手贴 Cookie"
        hint="扫码不可用时的退路 · 必须含 z_c0"
      >
        {/* `Field` 的 children 是**函数**（receives `{ inputId, describedBy }`），
            不是普通节点 —— 它要给 input 注入 id 才能让 label 关联上。 */}
        <Field label="Cookie">
          {({ inputId, describedBy }) => (
            <Input
              id={inputId}
              {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
              value={cookieDraft}
              placeholder="复制 zhihu.com 的完整 Cookie 串"
              onChange={(event) => setCookieDraft(event.target.value)}
            />
          )}
        </Field>
        <div style={{ marginTop: 8 }}>
          <Button variant="primary" size="sm" loading={busy} onClick={() => void submitCookie()}>
            保存 Cookie
          </Button>
        </div>
      </ChannelSection>

      {/* ④ 官方通道 Secret */}
      <ChannelSection
        title="官方通道"
        hint="developer.zhihu.com 的 Access Secret · 只影响搜索和热榜"
      >
        <Field label="Access Secret">
          {({ inputId, describedBy }) => (
            <Input
              id={inputId}
              {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
              value={secretDraft}
              placeholder="在 developer.zhihu.com/profile 新建一个"
              onChange={(event) => setSecretDraft(event.target.value)}
            />
          )}
        </Field>
        <div style={{ marginTop: 8 }}>
          <Button variant="primary" size="sm" loading={busy} onClick={() => void submitSecret()}>
            保存 Secret
          </Button>
        </div>
      </ChannelSection>

      {/* ⑤ 统计 */}
      <ChannelSection title="今日统计" hint={`端口 ${String(state.port)}`}>
        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
          <ChannelMetric label="收到" value={String(stats?.inbound ?? 0)} />
          <ChannelMetric label="发出" value={String(stats?.outbound ?? 0)} />
          <ChannelMetric label="失败" value={String(stats?.failed ?? 0)} />
          <ChannelMetric label="待取" value={String(state.pending)} />
        </div>
        {notice === undefined ? null : (
          <p style={{ marginTop: 10, color: 'var(--pv2-bili-muted)' }}>{notice}</p>
        )}
      </ChannelSection>
    </ChannelShell>
  )
}
