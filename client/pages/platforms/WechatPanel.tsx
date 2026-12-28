/**
 * 微信真实账号通道管理面板（对接 `dsh-channel-wechat`，默认 127.0.0.1:6722）。
 *
 * 严格遵循 R1 规则：零颜色字面量，全部使用 `--pv2-*` / `--dshc-*` 令牌。
 * 传输对象 `transport` 仅通过组件 props 与函数参数传递，不存任何模块级可变状态。
 */

import { type JSX, useCallback, useEffect, useRef, useState } from 'react'

import {
  callWechat,
  formatWechatBackendLabel,
  isVerifiedWechatAlias,
  summarizeWechatContacts,
  type WechatBackendKind,
  type WechatChannelState,
  type WechatContactItem,
  type WechatGroupItem,
  type WechatRedactedConfig,
  type WechatSaveConfigResult,
  type WechatSelfProfile,
  type WechatStickerItem,
} from '../../api/wechat.ts'
import type { AnyTransport } from '../../api/transport.ts'
import { ChannelLogin } from './ChannelLogin.tsx'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { Button, Field, Input, Notice, useDshcId } from '../../design-system/components/index.ts'
import {
  ChannelMetric,
  ChannelRow,
  ChannelSection,
  ChannelShell,
  ChannelStatus,
  type ChannelTone,
} from './ChannelPanelKit.tsx'

const DEFAULT_HTTP_TRANSPORT: AnyTransport = { kind: 'http' }

const DEFAULT_ENDPOINTS: Readonly<Record<string, string>> = {
  wechatpadpro: 'http://127.0.0.1:8059',
  'agent-wechat': 'http://127.0.0.1:8787',
}

export function WechatPanel({
  transport: injectedTransport,
}: {
  readonly transport?: AnyTransport
}): JSX.Element {
  const transport = injectedTransport ?? DEFAULT_HTTP_TRANSPORT
  const connection = useRef({ transport, revision: 0 })
  if (connection.current.transport !== transport) {
    connection.current = { transport, revision: connection.current.revision + 1 }
  }
  return <WechatConnection key={connection.current.revision} transport={transport} />
}

function WechatConnection({ transport }: { readonly transport: AnyTransport }): JSX.Element {
  const refreshRequest = useRef(0)
  const backendSelectId = useDshcId('wechat-backend')

  const [state, setState] = useState<WechatChannelState | undefined>(undefined)
  const [profile, setProfile] = useState<WechatSelfProfile | undefined>(undefined)
  const [config, setConfig] = useState<WechatRedactedConfig | undefined>(undefined)
  const [contacts, setContacts] = useState<readonly WechatContactItem[]>([])
  const [groups, setGroups] = useState<readonly WechatGroupItem[]>([])
  const [stickers, setStickers] = useState<readonly WechatStickerItem[]>([])
  const [summaryLoaded, setSummaryLoaded] = useState(false)
  const [summaryError, setSummaryError] = useState<string | undefined>(undefined)

  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ readonly kind: 'success' | 'warn' | 'danger' | 'info'; readonly text: string } | undefined>(undefined)

  const [backendDraft, setBackendDraft] = useState<WechatBackendKind>('wechatpadpro')
  const [endpointDraft, setEndpointDraft] = useState('http://127.0.0.1:8059')
  const [wsDraft, setWsDraft] = useState('')
  const [tokenDraft, setTokenDraft] = useState('')
  const [configDirty, setConfigDirty] = useState(false)

  const [loginOpen, setLoginOpen] = useState(false)
  const lastAccount = useRef<string | undefined>(undefined)

  const refreshSummaries = useCallback(async (): Promise<void> => {
    const account = lastAccount.current
    const [contactsRes, groupsRes, stickersRes] = await Promise.allSettled([
      callWechat<{ readonly contacts?: readonly WechatContactItem[] }>(transport, '/contacts'),
      callWechat<{ readonly groups?: readonly WechatGroupItem[] }>(transport, '/groups'),
      callWechat<readonly WechatStickerItem[] | { readonly items?: readonly WechatStickerItem[] }>(
        transport,
        '/stickers',
        { query: { limit: '10' } },
      ),
    ])

    if (account !== lastAccount.current) return
    const errs: string[] = []
    if (contactsRes.status === 'fulfilled') {
      setContacts(Array.isArray(contactsRes.value.contacts) ? contactsRes.value.contacts : [])
    } else {
      errs.push(contactsRes.reason instanceof Error ? contactsRes.reason.message : '联系人读取失败')
    }

    if (groupsRes.status === 'fulfilled') {
      setGroups(Array.isArray(groupsRes.value.groups) ? groupsRes.value.groups : [])
    } else {
      errs.push(groupsRes.reason instanceof Error ? groupsRes.reason.message : '群聊读取失败')
    }

    if (stickersRes.status === 'fulfilled') {
      const val = stickersRes.value
      if (Array.isArray(val)) {
        setStickers(val)
      } else if (val !== null && typeof val === 'object' && 'items' in val && Array.isArray(val.items)) {
        setStickers(val.items)
      } else {
        setStickers([])
      }
    } else {
      errs.push(stickersRes.reason instanceof Error ? stickersRes.reason.message : '原生表情读取失败')
    }

    setSummaryLoaded(true)
    setSummaryError(errs.length > 0 ? errs.join('；') : undefined)
  }, [transport])

  const refresh = useCallback(async (statusOnly = false): Promise<void> => {
    const request = ++refreshRequest.current
    const [stateRes, configRes] = await Promise.allSettled([
      callWechat<WechatChannelState>(transport, '/state'),
      statusOnly ? Promise.resolve(undefined) : callWechat<WechatRedactedConfig>(transport, '/config'),
    ])
    if (request !== refreshRequest.current) return
    const next = stateRes.status === 'fulfilled' ? stateRes.value : undefined
    if (stateRes.status === 'fulfilled') {
      setState(stateRes.value)
      setError(undefined)
    } else {
      setState(undefined)
      setError(stateRes.reason instanceof Error ? stateRes.reason.message : '无法读取微信通道状态')
    }

    if (configRes.status === 'fulfilled' && configRes.value) {
      const cfg = configRes.value
      setConfig(cfg)
      if (!configDirty) {
        setBackendDraft(cfg.backend)
        setEndpointDraft(cfg.endpointUrl)
        setWsDraft(cfg.wsUrl)
      }
    }

    const online = next?.loggedIn && next.connected
    const account = online ? next.selfWxid : undefined
    const changed = lastAccount.current !== account
    lastAccount.current = account
    if (!online || changed) {
      setProfile(undefined)
      setContacts([])
      setGroups([])
      setStickers([])
      setSummaryLoaded(false)
      setSummaryError(undefined)
    }
    if (online && (!statusOnly || changed)) {
      const current = await callWechat<WechatSelfProfile>(transport, '/profile').catch(() => undefined)
      if (request !== refreshRequest.current) return
      setProfile(current?.wxid === account ? current : undefined)
    }
  }, [configDirty, transport])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => { if (!document.hidden) void refresh(true) }, 30_000)
    return () => {
      clearInterval(timer)
      refreshRequest.current += 1
    }
  }, [refresh])

  const requestSync = async (part: 'contacts' | 'stickers') => {
    if (busy || !state?.connected || !state.loggedIn || !state.selfWxid) return
    setBusy(true)
    try {
      const result = await callWechat<{ submitted?: boolean }>(transport, '/account/sync', {
        method: 'POST', body: { part, accountId: state.selfWxid },
      })
      if (!result.submitted) throw Error()
      setNotice({ kind: 'info', text: '已提交同步任务，稍后可刷新汇总。' })
    } catch {
      setNotice({ kind: 'warn', text: '同步未确认，请核实主人权限、微信状态及通道版本。' })
    } finally {
      setBusy(false)
    }
  }

  const handleBackendChange = (nextBackend: WechatBackendKind): void => {
    setConfigDirty(true)
    const prevDefault = DEFAULT_ENDPOINTS[backendDraft]
    const nextDefault = DEFAULT_ENDPOINTS[nextBackend]
    setBackendDraft(nextBackend)
    if (nextDefault !== undefined && (endpointDraft.trim() === '' || endpointDraft.trim() === prevDefault)) {
      setEndpointDraft(nextDefault)
    }
  }

  const saveConfig = async (): Promise<void> => {
    if (endpointDraft.trim() === '') {
      setNotice({ kind: 'warn', text: '请填写后端 HTTP 接口地址（endpointUrl）' })
      return
    }
    setBusy(true)
    setNotice(undefined)
    try {
      const body: Record<string, unknown> = {
        backend: backendDraft,
        endpointUrl: endpointDraft.trim(),
        wsUrl: wsDraft.trim(),
      }
      if (tokenDraft.trim() !== '') {
        body['token'] = tokenDraft.trim()
      }
      const res = await callWechat<WechatSaveConfigResult>(transport, '/config', {
        method: 'POST',
        body,
      })
      setTokenDraft('')
      setConfigDirty(false)
      if (res.connectWarning !== undefined && res.connectWarning !== '') {
        setNotice({ kind: 'warn', text: `配置已保存，但重连后端提示：${res.connectWarning}` })
      } else {
        setNotice({ kind: 'success', text: res.reconnected ? '配置已保存并重新连接后端' : '配置已保存' })
      }
      await refresh()
    } catch (err: unknown) {
      setNotice({ kind: 'danger', text: err instanceof Error ? err.message : '保存配置失败' })
    } finally {
      setBusy(false)
    }
  }

  if (error !== undefined && state === undefined) {
    return (
      <ChannelShell>
        <ChannelSection title="微信通道" hint="dsh-channel-wechat · 默认 127.0.0.1:6722">
          <ChannelStatus tone="danger" text={`通道不可达：${error}`} />
          <p className="dshc-bili-login__paste-hint" style={{ marginTop: 10 }}>
            请确认 <code>dsh-channel-wechat</code> 已启动并监听回环端口 6722。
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
        <ChannelSection title="微信通道" hint="读取中…">
          {null}
        </ChannelSection>
      </ChannelShell>
    )
  }

  const ownAvatar=state.loggedIn&&profile?.wxid===state.selfWxid&&profile?.avatarUrl&&profile.avatarUrl.length<=131100&&
    /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(profile.avatarUrl)?profile.avatarUrl:undefined
  const realNickname = profile?.nickname ?? state.selfNickname
  const realAlias = profile?.alias ?? state.selfAlias
  const realWxid = profile?.wxid ?? state.selfWxid
  const verifiedAlias = isVerifiedWechatAlias(realAlias) ? realAlias : undefined
  const backendLabel = formatWechatBackendLabel(state.backend)
  const tone: ChannelTone = state.connected && state.loggedIn
    ? 'ok'
    : state.connected
      ? 'warn'
      : 'idle'
  const statusText = state.connected && state.loggedIn
    ? '已连接并登录真实账号'
    : state.connected
      ? '后端在线 · 账号未登录'
      : '后端未连接'

  const contactSummary = summarizeWechatContacts(contacts)
  const isReservedBackend = state.backend === 'gewechat' || state.backend === 'onebot11-bridge'

  return (
    <ChannelShell>
      {/* ① 实时连接与真实账号状态 */}
      <div className="dshc-bili-hero">
        <div className="dshc-bili-hero__main">
          <ChannelStatus tone={tone} text={statusText} />
          <div className="dshc-bili-hero__meta">
            <span>{backendLabel}</span>
            <span>·</span>
            <span>端口 {state.port}</span>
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

      {notice === undefined ? null : (
        <Notice kind={notice.kind} variant="inline">
          {notice.text}
        </Notice>
      )}

      <ChannelSection title="真实账号与连接状态">
        <div className="dshc-bili-account">
          {ownAvatar?<img src={ownAvatar} width={48} height={48} alt="微信账号头像" className="dshc-pv2__avatar-image"/>:null}
          <ChannelRow label="协议后端" value={backendLabel} />
          <ChannelRow label="登录状态" value={state.loggedIn ? '已登录' : '未登录'} />
          <ChannelRow label="账号昵称" value={realNickname && realNickname !== '' ? realNickname : '—'} />
          <ChannelRow label="微信号" value={verifiedAlias ?? '未设置 / 待补全'} />
          <ChannelRow label="wxid" value={realWxid && realWxid !== '' ? realWxid : '—'} />
        </div>
        <div className="dshc-bili-metrics" style={{ marginTop: 14 }}>
          <ChannelMetric value={state.delivered} label="已投递" tone={tone} />
          <ChannelMetric value={state.pending} label="待取队列" />
          <ChannelMetric value={state.seq} label="消息序号" />
        </div>
      </ChannelSection>

      {/* ② 后端配置 */}
      <ChannelSection title="协议后端配置">
        <GuideDetail title="微信协议后端配置">可选 WeChatPadPro Docker 或 agent-wechat Rust。GeWeChat 和 OneBot 11 桥接暂未开放。WebSocket 地址留空时会根据 HTTP 接口地址自动推导。</GuideDetail>
        <div className="dshc-bili-grid">
          <div className="dshc-bili-field">
            <label className="dshc-bili-field__label" htmlFor={backendSelectId}>
              后端类型
            </label>
            <select
              id={backendSelectId}
              className="dshc-bili-select"
              value={backendDraft}
              onChange={(event) => handleBackendChange(event.target.value as WechatBackendKind)}
            >
              <option value="wechatpadpro">WeChatPadPro Docker</option>
              <option value="agent-wechat">agent-wechat Rust</option>
              {isReservedBackend || backendDraft === 'gewechat' ? (
                <option value="gewechat" disabled>
                  GeWeChat（预留槽位）
                </option>
              ) : null}
              {isReservedBackend || backendDraft === 'onebot11-bridge' ? (
                <option value="onebot11-bridge" disabled>
                  OneBot 11 桥接（预留槽位）
                </option>
              ) : null}
            </select>
          </div>

          <Field label="HTTP 接口地址（endpointUrl）">
            {({ inputId, describedBy }) => (
              <Input
                id={inputId}
                {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
                value={endpointDraft}
                placeholder="http://127.0.0.1:8059"
                onChange={(event) => {
                  setConfigDirty(true)
                  setEndpointDraft(event.target.value)
                }}
              />
            )}
          </Field>

          <Field label="WebSocket 地址（wsUrl，可选）">
            {({ inputId, describedBy }) => (
              <Input
                id={inputId}
                {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
                value={wsDraft}
                placeholder="ws://127.0.0.1:8059/ws"
                onChange={(event) => {
                  setConfigDirty(true)
                  setWsDraft(event.target.value)
                }}
              />
            )}
          </Field>

          <Field
            label="后端令牌（token）"
            hint={config?.hasToken ? '服务端已保存令牌（从不回显）；留空保存则保持原令牌' : '可选，按需填写协议后端鉴权令牌'}
          >
            {({ inputId, describedBy }) => (
              <Input
                id={inputId}
                type="password"
                autoComplete="new-password"
                {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
                value={tokenDraft}
                placeholder={config?.hasToken ? '已保存（留空保持不变）' : '输入协议后端 Token'}
                onChange={(event) => setTokenDraft(event.target.value)}
              />
            )}
          </Field>
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
          <Button variant="primary" size="sm" loading={busy} onClick={() => void saveConfig()}>
            保存配置并应用
          </Button>
        </div>
      </ChannelSection>

      {!state.loggedIn && <ChannelSection title="微信登录">
        <div className="dshc-row">
          <Button variant="secondary" size="sm" disabled={busy || isReservedBackend || !state.connected || !!state.lastError?.includes('安全限制')}
            onClick={() => setLoginOpen(true)}>查看登录选项</Button>
          <span>个人号接入有风险。收到安全提醒后，请暂停扫码。</span>
        </div>
      </ChannelSection>}
      {loginOpen && <ChannelLogin platform="wechat" transport={transport}
        onChanged={() => void refresh()} onClose={() => setLoginOpen(false)} />}

      {/* ④ 联系人 / 群聊与原生表情快览 */}
      <ChannelSection
        title="联系人、群聊与原生表情快览"
        actions={
          <div className="dshc-row">
          {state.backend === 'agent-wechat' && state.loggedIn && state.connected && state.selfWxid && <>
            <Button size="sm" disabled={busy} onClick={() => void requestSync('contacts')}>同步联系人</Button>
            <Button size="sm" disabled={busy} onClick={() => void requestSync('stickers')}>同步表情</Button>
          </>}
          <Button
            variant="ghost"
            size="sm"
            loading={busy}
            disabled={!state.loggedIn || !state.connected}
            onClick={() => void refreshSummaries()}
          >
            {summaryLoaded ? '刷新汇总' : '读取汇总'}
          </Button>
          </div>
        }
      >
        {!state.loggedIn || !state.connected ? (
          <p className="dshc-bili-login__paste-hint">
            未登录，已暂停读取。
          </p>
        ) : !summaryLoaded ? (
          <p className="dshc-bili-login__paste-hint">按需读取，尚未加载。</p>
        ) : (
          <>
            <div className="dshc-bili-metrics">
              <ChannelMetric value={contactSummary.total} label="联系人总数" />
              <ChannelMetric value={contactSummary.verifiedAliasCount} label="已验证微信号（alias）" tone="ok" />
              <ChannelMetric
                value={contactSummary.pendingWxidCount}
                label="待补全 wxid_*"
                tone={contactSummary.pendingWxidCount > 0 ? 'warn' : 'idle'}
              />
              <ChannelMetric value={groups.length} label="群聊数" />
              <ChannelMetric value={stickers.length} label="原生表情（前 10）" tone="accent" />
            </div>

            {summaryError !== undefined ? (
              <div style={{ marginTop: 10 }}>
                <Notice kind="warn" variant="inline">
                  {summaryError}
                </Notice>
              </div>
            ) : null}

            {summaryLoaded && contacts.length > 0 ? (
              <div className="dshc-bili-feed" style={{ marginTop: 12 }}>
                {contacts.slice(0, 5).map((contact) => {
                  const hasAlias = isVerifiedWechatAlias(contact.alias)
                  return (
                    <div key={contact.wxid} className="dshc-bili-feed__row">
                      <span className="dshc-bili-feed__tag">{hasAlias ? '已验' : '待补'}</span>
                      <span className="dshc-bili-feed__who">{contact.remark ?? contact.nickname}</span>
                      <span className="dshc-bili-feed__text">
                        {hasAlias ? `微信号 ${contact.alias}` : `wxid ${contact.wxid}`}
                      </span>
                    </div>
                  )
                })}
              </div>
            ) : null}
          </>
        )}
      </ChannelSection>
    </ChannelShell>
  )
}
