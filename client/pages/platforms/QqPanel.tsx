import { useEffect, useMemo, useState, type JSX } from 'react'
import { Button, Notice } from '../../design-system/components/index.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { createPlatformsApi, STATE_LABELS, type PlatformsLoad, type QrCodeTicket } from '../../api/platforms.ts'
import type { AnyTransport } from '../../api/transport.ts'
import { ChannelMetric, ChannelRow, ChannelSection, ChannelShell, ChannelStatus, type ChannelTone } from './ChannelPanelKit.tsx'

export function QqPanel({ transport }: { readonly transport?: AnyTransport }): JSX.Element {
  const api = useMemo(() => transport === undefined ? undefined : createPlatformsApi(transport), [transport])
  const [load, setLoad] = useState<PlatformsLoad>({ kind: 'loading' })
  const [ticket, setTicket] = useState<QrCodeTicket | undefined>(undefined)
  const [requestingQr, setRequestingQr] = useState(false)

  useEffect(() => {
    if (api === undefined) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const pull = async (): Promise<void> => {
      const result = await api.status()
      if (!active) return
      setLoad(result)
      timer = setTimeout(() => void pull(), 8_000)
    }
    void pull()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [api])

  const state = load.kind === 'ready' ? load.items.find((item) => item.id === 'qq')?.state : undefined
  const error = api === undefined ? '平台状态通道未配置' : load.kind === 'unavailable' ? load.reason : undefined
  const label = error !== undefined ? '状态不可用' : state === undefined ? '正在读取' : STATE_LABELS[state.kind]
  const tone: ChannelTone = state?.kind === 'connected' ? 'ok' : state?.kind === 'disconnected' ? 'warn' : 'idle'
  const account = state?.kind === 'connected' ? state.account : undefined
  const since = state?.kind === 'connected' ? state.since : undefined
  const reason = state !== undefined && 'reason' in state ? state.reason : undefined

  const fetchQr = async (): Promise<void> => {
    if (api === undefined) return
    setRequestingQr(true)
    setTicket(undefined)
    try {
      setTicket(await api.qrcode('qq'))
    } finally {
      setRequestingQr(false)
    }
  }

  return (
    <ChannelShell>
      <div className="dshc-bili-hero">
        <div className="dshc-bili-hero__main">
          <ChannelStatus tone={tone} text={label} />
          <div className="dshc-bili-hero__meta">
            <span>OneBot v11</span>
            <span>·</span>
            <span>NapCat / SnowLuma</span>
          </div>
        </div>
      </div>

      {error === undefined ? null : <Notice kind="danger">{error}</Notice>}
      <ChannelSection title="连接">
        <div className="dshc-bili-account">
          <ChannelRow label="状态" value={label} />
          <ChannelRow label="账号" value={account ?? '—'} />
          <ChannelRow label="连上于" value={since === undefined ? '—' : new Date(since).toLocaleString()} />
        </div>
        <div className="dshc-bili-metrics" style={{ marginTop: '14px' }}>
          <ChannelMetric value={state?.kind === 'connected' ? 1 : 0} label="在线账号" tone={tone} />
          <ChannelMetric value="v11" label="协议" />
        </div>
        {reason === undefined ? null : (
          <div style={{ marginTop: '12px' }}><Notice kind="warn">{reason}</Notice></div>
        )}
      </ChannelSection>

      <ChannelSection title="QQ 登录">
        <GuideDetail title="QQ 扫码登录">在 NapCat 或 SnowLuma 的 WebUI 扫码。配置二维码转发源后，也可在这里获取二维码。登录进度以协议端为准。</GuideDetail>
        <Button variant="secondary" size="sm" loading={requestingQr} disabled={api === undefined} onClick={() => void fetchQr()}>
          获取配置的二维码
        </Button>
        {ticket?.available === true ? <img className="dshc-platform-card__qr-img" src={ticket.image} alt="QQ 登录二维码" /> : null}
        {ticket?.reason === undefined ? null : <Notice kind="warn">{ticket.reason}</Notice>}
      </ChannelSection>

      <ChannelSection title="配置" hint="更新后重启宿主">
        <div className="dshc-bili-account">
          <ChannelRow label="文件" value="config/companion.env" />
          <ChannelRow label="WebSocket" value="DSH_COMPANION_ENDPOINT_URL" />
          <ChannelRow label="HTTP" value="DSH_COMPANION_HTTP_URL" />
          <ChannelRow label="令牌引用" value="DSH_COMPANION_TOKEN_REF" />
        </div>
      </ChannelSection>
    </ChannelShell>
  )
}
