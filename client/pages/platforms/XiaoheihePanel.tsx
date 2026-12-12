/**
 * 小黑盒真实账号通道管理面板（对接 `dsh-channel-xiaoheihe`，默认 127.0.0.1:6741）。
 *
 * 严格遵循 R1 规则：零颜色字面量，全部使用 `--pv2-*` / `--dshc-*` 令牌。
 * 传输对象 `transport` 仅通过组件 props 与函数参数传递，不存任何模块级可变状态。
 */

import { type JSX, useCallback, useEffect, useRef, useState } from 'react'

import {
  callXiaoheihe,
  isXiaoheiheWriteCircuitOpen,
  type XiaoheiheChannelState,
  type XiaoheiheFeedItem,
  type XiaoheiheProfile,
  type XiaoheiheQrResponse,
  type XiaoheiheQrStatusResponse,
} from '../../api/xiaoheihe.ts'
import type { AnyTransport } from '../../api/transport.ts'
import { Button, Field, Input, Notice } from '../../design-system/components/index.ts'
import {
  ChannelMetric,
  ChannelRow,
  ChannelSection,
  ChannelShell,
  ChannelStatus,
  type ChannelTone,
} from './ChannelPanelKit.tsx'

const DEFAULT_HTTP_TRANSPORT: AnyTransport = { kind: 'http' }

export function XiaoheihePanel({
  transport: injectedTransport,
}: {
  readonly transport?: AnyTransport
}): JSX.Element {
  const transport = injectedTransport ?? DEFAULT_HTTP_TRANSPORT
  const connection = useRef({ transport, revision: 0 })
  if (connection.current.transport !== transport) {
    connection.current = { transport, revision: connection.current.revision + 1 }
  }
  return <XiaoheiheConnection key={connection.current.revision} transport={transport} />
}

function XiaoheiheConnection({ transport }: { readonly transport: AnyTransport }): JSX.Element {
  const refreshRequest = useRef(0)

  const [state, setState] = useState<XiaoheiheChannelState | undefined>(undefined)
  const [profile, setProfile] = useState<XiaoheiheProfile | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ readonly kind: 'success' | 'warn' | 'danger' | 'info'; readonly text: string } | undefined>(undefined)

  const [heyboxIdDraft, setHeyboxIdDraft] = useState('')
  const [tokenDraft, setTokenDraft] = useState('')

  const [qr, setQr] = useState<{ readonly ticket: string; readonly image: string } | undefined>(undefined)
  const [qrHint, setQrHint] = useState<string | undefined>(undefined)

  const [feedItems, setFeedItems] = useState<readonly XiaoheiheFeedItem[]>([])
  const [feedLoaded, setFeedLoaded] = useState(false)
  const [feedLoading, setFeedLoading] = useState(false)
  const [feedError, setFeedError] = useState<string | undefined>(undefined)

  const refresh = useCallback(async (): Promise<void> => {
    const request = ++refreshRequest.current
    const [stateRes, profileRes] = await Promise.allSettled([
      callXiaoheihe<XiaoheiheChannelState>(transport, '/state'),
      callXiaoheihe<XiaoheiheProfile>(transport, '/profile'),
    ])
    if (request !== refreshRequest.current) return

    if (stateRes.status === 'fulfilled') {
      setState(stateRes.value)
      setError(undefined)
      if (!stateRes.value.loggedIn) {
        setProfile(undefined)
      }
    } else {
      setError(stateRes.reason instanceof Error ? stateRes.reason.message : '无法读取小黑盒通道状态')
    }

    if (profileRes.status === 'fulfilled') {
      setProfile(profileRes.value)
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
    let polling = false
    const timer = setInterval(() => {
      if (polling) return
      polling = true
      void (async () => {
        try {
          const res = await callXiaoheihe<XiaoheiheQrStatusResponse>(transport, '/login/qr/status', {
            query: { ticket: qr.ticket },
          })
          if (!active) return
          if (res.status === 'confirmed') {
            setQr(undefined)
            const who = res.nickname ?? res.uname ?? res.heyboxId ?? res.uid
            setQrHint(who ? `小黑盒扫码登录成功：${who}` : '小黑盒扫码登录成功')
            await refresh()
            return
          }
          if (res.status === 'expired' || res.status === 'failed') {
            setQr(undefined)
            setQrHint(res.message ?? (res.status === 'expired' ? '二维码已过期，请重新获取' : '扫码登录失败'))
            return
          }
          setQrHint(res.message ?? (res.status === 'scanned' ? '已扫码，请在小黑盒 App 确认' : '等待小黑盒 App 扫码…'))
        } catch (err: unknown) {
          if (active) {
            setQrHint(err instanceof Error ? err.message : '查询扫码状态失败')
          }
        } finally {
          polling = false
        }
      })()
    }, 2_500)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [qr, refresh, transport])

  const submitCookieLogin = async (): Promise<void> => {
    const cleanId = heyboxIdDraft.trim()
    const cleanToken = tokenDraft.trim()
    if (cleanId === '' || cleanToken === '') {
      setNotice({ kind: 'warn', text: '请同时填写 heybox_id 与 x_xhh_tokenid' })
      return
    }
    setBusy(true)
    setNotice(undefined)
    try {
      const res = await callXiaoheihe<{ readonly uid?: string; readonly uname?: string }>(
        transport,
        '/login/cookie',
        {
          method: 'POST',
          body: {
            heyboxId: cleanId,
            xXhhTokenId: cleanToken,
          },
        },
      )
      setTokenDraft('')
      const label = res.uname ?? res.uid ?? cleanId
      setNotice({ kind: 'success', text: `小黑盒真实账号凭据已核验并保存（${label}）` })
      await refresh()
    } catch (err: unknown) {
      setNotice({ kind: 'danger', text: err instanceof Error ? err.message : 'Cookie 登录核验失败' })
    } finally {
      setBusy(false)
    }
  }

  const startQrLogin = async (): Promise<void> => {
    setBusy(true)
    setQrHint('正在申请小黑盒登录二维码…')
    try {
      const res = await callXiaoheihe<XiaoheiheQrResponse>(transport, '/login/qr', { method: 'POST' })
      const ticket = res.ticket ?? res.key
      if (typeof ticket !== 'string' || ticket.trim() === '' || typeof res.image !== 'string' || res.image.trim() === '') {
        setQr(undefined)
        setQrHint('未获取到可用的登录二维码，请改用下方 Cookie 凭据登录')
        return
      }
      setQr({ ticket: ticket.trim(), image: res.image.trim() })
      setQrHint('请使用小黑盒 App 扫描二维码完成登录')
    } catch (err: unknown) {
      setQr(undefined)
      setQrHint(err instanceof Error ? err.message : '扫码通道当前不可用，请改用 Cookie 凭据登录')
    } finally {
      setBusy(false)
    }
  }

  const previewFeed = async (): Promise<void> => {
    setFeedLoading(true)
    setFeedError(undefined)
    try {
      const res = await callXiaoheihe<{ readonly items?: readonly XiaoheiheFeedItem[] }>(transport, '/feed', {
        query: { limit: '5' },
      })
      setFeedItems(Array.isArray(res.items) ? res.items : [])
      setFeedLoaded(true)
    } catch (err: unknown) {
      setFeedError(err instanceof Error ? err.message : '读取只读动态失败')
    } finally {
      setFeedLoading(false)
    }
  }

  if (error !== undefined && state === undefined) {
    return (
      <ChannelShell>
        <ChannelSection title="小黑盒通道" hint="dsh-channel-xiaoheihe · 默认 127.0.0.1:6741">
          <ChannelStatus tone="danger" text={`通道不可达：${error}`} />
          <p className="dshc-bili-login__paste-hint" style={{ marginTop: 10 }}>
            请确认 <code>dsh-channel-xiaoheihe</code> 已启动并监听回环端口 6741。
          </p>
          <div style={{ marginTop: 12 }}>
            <Button variant="secondary" size="sm" loading={busy} onClick={() => void refresh()}>
              重新连接
            </Button>
          </div>
        </ChannelSection>
      </ChannelShell>
    )
  }

  if (state === undefined) {
    return (
      <ChannelShell>
        <ChannelSection title="小黑盒通道" hint="读取中…">
          {null}
        </ChannelSection>
      </ChannelShell>
    )
  }

  const writeCircuitOpen = isXiaoheiheWriteCircuitOpen(state)
  const tone: ChannelTone = !state.loggedIn
    ? 'idle'
    : writeCircuitOpen
      ? 'warn'
      : 'ok'
  const statusText = !state.loggedIn
    ? '通道在线（尚未登录真实账号）'
    : writeCircuitOpen
      ? '已登录（签名熔断保护中 · 只读可用）'
      : '已登录并正常运行'

  const accountName = profile?.nickname ?? state.uname ?? state.nickname
  const accountId = profile?.heyboxId ?? state.heyboxId ?? state.uid
  const cooldownHint = state.signer?.cooldownUntil ?? state.backoffUntil

  return (
    <ChannelShell>
      {/* ① 实时状态与写熔断告警 */}
      <div className="dshc-bili-hero">
        <div className="dshc-bili-hero__main">
          <ChannelStatus tone={tone} text={statusText} />
          <div className="dshc-bili-hero__meta">
            <span>端口 {state.port}</span>
            <span>·</span>
            <span>{state.polling ? '轮询中' : '轮询已暂停'}</span>
            {state.lastError ? (
              <>
                <span>·</span>
                <span className="dshc-bili-hero__warn">{state.lastError}</span>
              </>
            ) : null}
          </div>
        </div>
        <Button variant="ghost" size="sm" loading={busy} onClick={() => void refresh()}>
          刷新状态
        </Button>
      </div>

      {writeCircuitOpen ? (
        <Notice kind="warn" variant="inline" title="签名熔断保护，只读可用">
          写操作签名或风控校验已触发熔断，当前已暂停主动发信与写操作，但仍可安全读取动态与资料。
          {state.signer?.reason ? ` 原因：${state.signer.reason}` : ''}
          {cooldownHint ? ` 冷却截止：${cooldownHint}` : ''}
        </Notice>
      ) : null}

      {notice === undefined ? null : (
        <Notice kind={notice.kind} variant="inline">
          {notice.text}
        </Notice>
      )}

      <ChannelSection
        title="真实账号状态"
        hint="来自 GET /state 与 GET /profile"
      >
        <div className="dshc-bili-account">
          <ChannelRow label="登录状态" value={state.loggedIn ? '已登录' : '未登录'} />
          <ChannelRow label="账号昵称" value={accountName && accountName !== '' ? accountName : '—'} />
          <ChannelRow label="heybox_id" value={accountId && accountId !== '' ? accountId : '—'} />
          <ChannelRow label="写签名保护" value={writeCircuitOpen ? '签名熔断保护（只读可用）' : '正常'} />
          {profile?.level === undefined ? null : (
            <ChannelRow label="等级" value={`Lv.${String(profile.level)}`} />
          )}
          {profile?.bio === undefined || profile.bio === '' ? null : (
            <ChannelRow label="简介" value={profile.bio} />
          )}
        </div>
        <div className="dshc-bili-metrics" style={{ marginTop: 14 }}>
          <ChannelMetric value={state.delivered} label="已投递" tone={tone} />
          <ChannelMetric value={state.pending} label="待取队列" />
          <ChannelMetric
            value={state.intervalMs === undefined ? '—' : `${String(Math.round(state.intervalMs / 1000))} 秒`}
            label="轮询间隔"
          />
        </div>
      </ChannelSection>

      {/* ② 真实账号登录（Cookie 表单 + 可选扫码） */}
      <ChannelSection
        title="真实账号登录"
        hint="使用浏览器 Cookie（heybox_id + x_xhh_tokenid）或可选扫码完成登录；令牌仅提交不回显"
      >
        <div className="dshc-bili-grid">
          <Field label="heybox_id" required>
            {({ inputId, describedBy }) => (
              <Input
                id={inputId}
                {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
                value={heyboxIdDraft}
                placeholder="输入小黑盒 Cookie 中的 heybox_id"
                onChange={(event) => setHeyboxIdDraft(event.target.value)}
              />
            )}
          </Field>

          <Field label="x_xhh_tokenid" hint="敏感凭据按密码输入处理，提交后自动清空草稿" required>
            {({ inputId, describedBy }) => (
              <Input
                id={inputId}
                type="password"
                autoComplete="new-password"
                {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
                value={tokenDraft}
                placeholder="输入小黑盒 Cookie 中的 x_xhh_tokenid"
                onChange={(event) => setTokenDraft(event.target.value)}
              />
            )}
          </Field>
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
          <Button variant="primary" size="sm" loading={busy} onClick={() => void submitCookieLogin()}>
            保存并核验 Cookie
          </Button>
          <Button variant="secondary" size="sm" loading={busy} onClick={() => void startQrLogin()}>
            扫码登录（可选）
          </Button>
        </div>

        {qr === undefined && qrHint === undefined ? null : (
          <div className="dshc-bili-login" style={{ marginTop: 14 }}>
            <div className="dshc-bili-login__qr">
              {qr === undefined ? null : (
                <div className="dshc-bili-login__qr-img">
                  <img src={qr.image} alt="小黑盒登录二维码" width={200} height={200} />
                </div>
              )}
            </div>
            <div className="dshc-bili-login__paste">
              <span className="dshc-bili-login__paste-title">扫码状态</span>
              <p className="dshc-bili-login__qr-hint" role="status" style={{ textAlign: 'left' }}>
                {qrHint}
              </p>
            </div>
          </div>
        )}
      </ChannelSection>

      {/* ③ 只读动态预览 */}
      <ChannelSection
        title="只读动态预览"
        hint="纯只读通道验证（GET /feed?limit=5），即使写签名处于熔断保护中也可正常读取"
        actions={
          <Button variant="secondary" size="sm" loading={feedLoading} onClick={() => void previewFeed()}>
            预览动态（5 条）
          </Button>
        }
      >
        {feedError === undefined ? null : (
          <Notice kind="danger" variant="inline">
            {feedError}
          </Notice>
        )}
        {!feedLoaded ? (
          <p className="dshc-bili-login__paste-hint">
            点击右上角「预览动态（5 条）」测试只读通道拉取。
          </p>
        ) : feedItems.length === 0 ? (
          <p className="dshc-bili-login__paste-hint">暂无动态条目。</p>
        ) : (
          <div className="dshc-bili-feed">
            {feedItems.map((item) => (
              <div key={item.linkId} className="dshc-bili-feed__row">
                <span className="dshc-bili-feed__tag">{item.topic ?? '动态'}</span>
                <span className="dshc-bili-feed__who">{item.authorName}</span>
                <span className="dshc-bili-feed__text">
                  {item.title !== '' ? item.title : item.summary}
                </span>
                <span className="dshc-bili-feed__time">{item.createdAt}</span>
              </div>
            ))}
          </div>
        )}
      </ChannelSection>
    </ChannelShell>
  )
}
