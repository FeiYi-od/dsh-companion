/**
 * 掉线提醒独立页（连接 → 掉线提醒）。
 *
 * 设计要点：
 * 1. Agent 跨在线平台主动联系主人为固有基础能力（不受「掉线提醒」外部推送开关影响），
 *    发现掉线且未能自愈时始终执行，并记入未完话头记忆、恢复在线后自动收口。
 * 2. 页面只保留两个核心开关：「掉线提醒」（外部推送通道）与「自动重连」（优先自愈）。
 * 3. 发现掉线即刻处理与提醒，无需手动设置冷却时间（同一轮持续掉线仅发一次不刷屏）。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Notice } from '../../design-system/components/index.ts'
import { BrandIcon, BRAND_TINT, type PlatformBrand } from '../../design-system/components/BrandIcon.tsx'
import { PageShell } from '../PageShell.tsx'
import { ALERT_CHANNEL_ICON_URLS } from './alert-channel-icons.ts'
import { HealthMatrix, RecoveryRecords } from './ConnectionRecovery.tsx'
import type { AnyTransport } from '../../api/transport.ts'
import {
  PLATFORMS,
  createPlatformsApi,
  type AlertChannelKind,
  type ConnectionAlertEvent,
  type ConnectionAlertSnapshot,
} from '../../api/platforms.ts'

export interface ConnectionAlertsPageProps {
  readonly transport?: AnyTransport
}

const BRANDS: Readonly<Record<string, PlatformBrand>> = {
  qq: 'qq',
  bilibili: 'bilibili',
  wechat: 'wechat',
  xiaohongshu: 'xiaohongshu',
  douyin: 'douyin',
  zhihu: 'zhihu',
  xiaoheihe: 'xiaoheihe',
  tieba: 'tieba',
}

function platformName(id: string): string {
  return PLATFORMS.find((p) => p.id === id)?.name ?? '其他平台'
}

const eventLabels: Record<ConnectionAlertEvent['kind'], string> = {
  reconnected: '已重新连接', recovered: '连接已恢复', 'alert-failed': '提醒失败',
  'alerted-agent': '已通过其他在线平台提醒', 'alerted-serverchan': '已通过方糖提醒',
  'alerted-pushplus': '已通过 PushPlus 提醒', 'alerted-bark': '已通过 Bark 提醒',
  'alerted-webhook': '已通过群机器人提醒', 'alerted-telegram': '已通过 Telegram 提醒',
}

function eventTone(kind: ConnectionAlertEvent['kind']): 'ok' | 'agent' | 'ext' | 'fail' {
  if (kind === 'reconnected' || kind === 'recovered') return 'ok'
  if (kind === 'alerted-agent') return 'agent'
  if (kind === 'alert-failed') return 'fail'
  return 'ext'
}

function ToggleSwitch({
  checked,
  disabled,
  size = 'md',
  label,
  onToggle,
}: {
  readonly checked: boolean
  readonly disabled?: boolean
  readonly size?: 'md' | 'sm'
  readonly label: string
  readonly onToggle: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled ?? false}
      className={`dshc-ca-toggle${size === 'sm' ? ' dshc-ca-toggle--sm' : ''}`}
      onClick={(e) => {
        e.stopPropagation()
        onToggle(!checked)
      }}
    >
      <span className="dshc-ca-toggle__knob" aria-hidden="true" />
    </button>
  )
}

export function ConnectionAlertsPage({ transport }: ConnectionAlertsPageProps) {
  const api = useMemo(() => (transport === undefined ? undefined : createPlatformsApi(transport)), [transport])
  const [snap, setSnap] = useState<ConnectionAlertSnapshot | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const request = useRef(0)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState<AlertChannelKind | undefined>(undefined)
  const [notice, setNotice] = useState<{ kind: 'info' | 'warn' | 'danger'; text: string } | undefined>(undefined)

  const [serverChanDraft, setServerChanDraft] = useState('')
  const [pushPlusDraft, setPushPlusDraft] = useState('')
  const [barkDraft, setBarkDraft] = useState('')
  const [webhookDraft, setWebhookDraft] = useState('')
  const [tgTokenDraft, setTgTokenDraft] = useState('')
  const [tgChatDraft, setTgChatDraft] = useState('')

  const loadAlerts = async (): Promise<void> => {
    const generation = ++request.current
    if (!api) {
      setSnap(undefined)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const next = await api.alerts()
      if (generation !== request.current) return
      setSnap(next)
      if (!next) {
        setServerChanDraft('')
        setPushPlusDraft('')
        setBarkDraft('')
        setWebhookDraft('')
        setTgTokenDraft('')
        setTgChatDraft('')
      }
    } finally {
      if (generation === request.current) setLoading(false)
    }
  }

  useEffect(() => {
    void loadAlerts()
    return () => { request.current++ }
  }, [api])

  const savePatch = async (patch: Parameters<NonNullable<typeof api>['saveAlerts']>[0]): Promise<void> => {
    if (!api) return
    setSaving(true)
    setNotice(undefined)
    try {
      await api.saveAlerts(patch)
      if (patch.serverChanKey !== undefined) setServerChanDraft('')
      if (patch.pushPlusToken !== undefined) setPushPlusDraft('')
      if (patch.barkUrl !== undefined) setBarkDraft('')
      if (patch.webhookUrl !== undefined) setWebhookDraft('')
      if (patch.telegramBotToken !== undefined) setTgTokenDraft('')
      if (patch.telegramChatId !== undefined) setTgChatDraft('')
      await loadAlerts()
      setNotice({ kind: 'info', text: '掉线提醒设置已保存' })
    } catch {
      setNotice({ kind: 'danger', text: '无法确认设置是否保存，请刷新状态并检查通道配置。' })
    } finally {
      setSaving(false)
    }
  }

  const testChannel = async (channel: AlertChannelKind): Promise<void> => {
    if (!api) return
    setTesting(channel)
    setNotice(undefined)
    try {
      const res = await api.testAlerts({
        channel,
        ...(channel === 'serverchan' && serverChanDraft.trim() ? { serverChanKey: serverChanDraft.trim() } : {}),
        ...(channel === 'pushplus' && pushPlusDraft.trim() ? { pushPlusToken: pushPlusDraft.trim() } : {}),
        ...(channel === 'bark' && barkDraft.trim() ? { barkUrl: barkDraft.trim() } : {}),
        ...(channel === 'webhook' && webhookDraft.trim() ? { webhookUrl: webhookDraft.trim() } : {}),
        ...(channel === 'telegram' && tgTokenDraft.trim() ? { telegramBotToken: tgTokenDraft.trim() } : {}),
        ...(channel === 'telegram' && tgChatDraft.trim() ? { telegramChatId: tgChatDraft.trim() } : {}),
      })
      setNotice({ kind: res.ok ? 'info' : 'warn', text: res.ok ? '测试推送已提交，请核对接收情况。' : '测试推送失败，请检查通道配置。' })
    } catch {
      setNotice({ kind: 'danger', text: '无法确认推送结果，请先核对接收情况。' })
    } finally {
      setTesting(undefined)
    }
  }

  const monitored = snap ? snap.platforms.filter((p) => p.everConnected) : []
  const onlineCount = monitored.filter((p) => p.lastState === 'connected').length
  const offlineCount = monitored.filter((p) => p.lastState === 'disconnected').length
  const activeExternalCount = snap
    ? [
        snap.config.notifyViaServerChan && snap.config.serverChanConfigured,
        snap.config.notifyViaPushPlus && snap.config.pushPlusConfigured,
        snap.config.notifyViaBark && snap.config.barkConfigured,
        snap.config.notifyViaWebhook && snap.config.webhookConfigured,
        snap.config.notifyViaTelegram && snap.config.telegramConfigured,
      ].filter(Boolean).length
    : 0

  const cfg = snap?.config

  return (
    <PageShell
      title="掉线提醒"
      purpose=""
      dataSource=""
      dataState={loading ? 'loading' : snap ? 'ready' : 'error'}
    >
      {!loading && !snap ? (
        <Notice kind="warn" variant="inline" title="暂时无法读取连接状态">
          请检查服务及访问权限。
          {api && <Button size="sm" onClick={() => void loadAlerts()}>重新读取</Button>}
        </Notice>
      ) : null}

      {snap && cfg ? (
        <div className="dshc-ca-page">
          {/* 1. 顶部英雄总览卡 */}
          <section className="dshc-ca-hero" aria-label="连接守护总览">
            <div className="dshc-ca-hero__head">
              <div>
                <h2 className="dshc-ca-hero__title">连接守护与掉线提醒</h2>
                <p className="dshc-ca-hero__sub">
                  {snap.recovery ? '各项功能独立记录。未知表示暂无确切结果。' : '仅监控曾经连上的平台，同一次持续掉线仅提醒一次。'}
                </p>
              </div>
              <Button variant="secondary" size="sm" disabled={loading || saving} onClick={() => void loadAlerts()}>
                刷新状态
              </Button>
            </div>

            {snap.recovery ? <HealthMatrix panel={snap.recovery} monitored={monitored}/> : <>
            <div className="dshc-ca-stats">
              <div className="dshc-ca-stat">
                <span className="dshc-ca-stat__label">已纳入监控</span>
                <span className="dshc-ca-stat__val">{monitored.length}</span>
              </div>
              <div className="dshc-ca-stat dshc-ca-stat--ok">
                <span className="dshc-ca-stat__label">当前在线</span>
                <span className="dshc-ca-stat__val">{onlineCount}</span>
              </div>
              <div className={`dshc-ca-stat${offlineCount > 0 ? ' dshc-ca-stat--warn' : ''}`}>
                <span className="dshc-ca-stat__label">异常掉线</span>
                <span className="dshc-ca-stat__val">{offlineCount}</span>
              </div>
              <div className="dshc-ca-stat">
                <span className="dshc-ca-stat__label">已启用外部通道</span>
                <span className="dshc-ca-stat__val">{cfg.enabled ? `${activeExternalCount} / 5` : '已暂停'}</span>
              </div>
            </div>

            {/* Agent 常驻固有能力横幅 */}
            <div className="dshc-ca-agent-banner">
              <span className="dshc-ca-agent-banner__pulse" aria-hidden="true" />
              <div className="dshc-ca-agent-banner__body">
                <div className="dshc-ca-agent-banner__title">
                  <span>Agent 跨在线平台主动联系主人</span>
                  <span className="dshc-ca-agent-banner__tag">固有能力 · 始终启用</span>
                </div>
                <div className="dshc-ca-agent-banner__desc">
                  无论下方外部「掉线提醒」是否开启，一旦某平台掉线且未能自愈，她都会自动从其他在线平台用自然口吻联系你，并记入「未完话头」记忆；重连恢复后自动收口。
                </div>
              </div>
            </div>

            {/* 监控平台雷达条 */}
            <div className="dshc-ca-radar">
              <span className="dshc-ca-radar__label">平台实时守护状态</span>
              {monitored.length > 0 ? (
                <div className="dshc-ca-radar__pills">
                  {monitored.map((p) => {
                    const online = p.lastState === 'connected'
                    const offline = p.lastState === 'disconnected'
                    const brand = Object.hasOwn(BRANDS, p.platform) ? BRANDS[p.platform] : undefined
                    return (
                      <span
                        key={p.platform}
                        className={`dshc-ca-pill dshc-ca-pill--${online ? 'online' : offline ? 'offline' : 'unknown'}`}
                      >
                        <span className="dshc-ca-pill__dot" aria-hidden="true" />
                        {brand ? <BrandIcon brand={brand} size={14} {...(online ? { color: BRAND_TINT[brand] } : {})}/> : null}
                        <span>{platformName(p.platform)}</span>
                        <span className="dshc-ca-pill__state">
                          {online ? '在线' : !offline ? '未知' : p.openThreadMemoryId ? '已掉线 · 已记未完话头' : '已掉线'}
                        </span>
                      </span>
                    )
                  })}
                </div>
              ) : (
                <span className="dshc-ca-section__sub">
                  尚无已连上过的平台进入监控。首次登录成功后将自动纳入守护。
                </span>
              )}
            </div>
            </>}
          </section>

          {snap.recovery && <RecoveryRecords panel={snap.recovery}/>}
          {notice ? (
            <Notice kind={notice.kind} variant="inline" title="掉线提醒">
              {notice.text}
            </Notice>
          ) : null}

          {/* 2. 双核心开关卡：掉线提醒 + 自动重连 */}
          <section className="dshc-ca-switches" aria-label="核心策略开关">
            <div
              className={`dshc-ca-switch-card${cfg.enabled ? ' dshc-ca-switch-card--on' : ''}`}
              onClick={() => {
                if (!saving) void savePatch({ enabled: !cfg.enabled })
              }}
            >
              <div className="dshc-ca-switch-card__info">
                <span className="dshc-ca-switch-card__title">掉线提醒</span>
                <span className="dshc-ca-switch-card__desc">
                  发现平台掉线且未能自动恢复时，立即通过下方已接入的外部推送通道通知你（不影响 Agent 跨在线平台主动联系）。
                </span>
              </div>
              <ToggleSwitch
                checked={cfg.enabled}
                disabled={saving}
                label="掉线提醒开关"
                onToggle={(next) => void savePatch({ enabled: next })}
              />
            </div>

            <div
              className={`dshc-ca-switch-card${cfg.autoReconnectFirst ? ' dshc-ca-switch-card--on' : ''}`}
              onClick={() => {
                if (!saving) void savePatch({ autoReconnectFirst: !cfg.autoReconnectFirst })
              }}
            >
              <div className="dshc-ca-switch-card__info">
                <span className="dshc-ca-switch-card__title">自动重连</span>
                <span className="dshc-ca-switch-card__desc">
                  只控制后台恢复。自动处理仅限低风险操作，登录和授权需你手动完成。关闭后仍可查看状态。
                </span>
              </div>
              <ToggleSwitch
                checked={cfg.autoReconnectFirst}
                disabled={saving}
                label="自动重连开关"
                onToggle={(next) => void savePatch({ autoReconnectFirst: next })}
              />
            </div>
          </section>

          {/* 3. 推送样式直观预览 */}
          <details className="dshc-ca-preview" aria-label="提醒样式预览">
            <summary className="dshc-ca-preview__head">
              <span className="dshc-ca-preview__label">推送消息样式预览</span>
              <span className="dshc-ca-preview__hint">仅为示例，点击展开</span>
            </summary>
            <div className="dshc-ca-preview__card">
              <div className="dshc-ca-preview__msg-title">【掉线提醒】QQ 已掉线</div>
              <div className="dshc-ca-preview__rows">
                <span><strong>掉线平台：</strong>QQ（qq）</span>
                <span><strong>发现时间：</strong>发现掉线即刻推送</span>
                <span><strong>掉线原因：</strong>登录态失效 / 被踢下线</span>
                <span><strong>自动重连：</strong>{cfg.autoReconnectFirst ? '已自动尝试重连，未能恢复' : '未开启自动重连'}</span>
              </div>
            </div>
          </details>

          {/* 4. 外部推送通道接入 */}
          <section className="dshc-ca-section" aria-label="外部推送通道接入">
            <div className="dshc-ca-section__head">
              <h3 className="dshc-ca-section__title">外部推送通道接入</h3>
              <span className="dshc-ca-section__sub">
                {cfg.enabled ? '支持多通道并行推送、智能粘贴完整 URL 自动提取 Key/Token' : '外部掉线提醒当前已关闭，开启上方「掉线提醒」即可恢复推送'}
              </span>
            </div>

            <div className={`dshc-ca-channels${cfg.enabled ? '' : ' dshc-ca-channels--muted'}`}>
              {/* 1. 方糖 / Server酱 */}
              <article className={`dshc-ca-channel${cfg.notifyViaServerChan && cfg.serverChanConfigured ? ' dshc-ca-channel--active' : ''}`}>
                <div className="dshc-ca-channel__top">
                  <div className="dshc-ca-channel__id">
                    <span className="dshc-ca-channel__icon" aria-hidden="true">
                      <img className="dshc-ca-channel__img" src={ALERT_CHANNEL_ICON_URLS.serverchan} alt="" />
                    </span>
                    <div className="dshc-ca-channel__meta">
                      <span className="dshc-ca-channel__name">方糖（Server酱）</span>
                      <span className="dshc-ca-channel__badge-row">
                        <span className="dshc-ca-channel__tag">微信推送</span>
                        {cfg.serverChanConfigured ? (
                          <span className="dshc-ca-channel__mask">已配置</span>
                        ) : null}
                      </span>
                    </div>
                  </div>
                  <ToggleSwitch
                    size="sm"
                    checked={cfg.notifyViaServerChan}
                    disabled={saving || !cfg.enabled}
                    label="启用方糖推送"
                    onToggle={(next) => void savePatch({ notifyViaServerChan: next })}
                  />
                </div>
                <p className="dshc-ca-channel__desc">
                  微信扫码即得 SendKey，支持直接粘贴纯 Key 或完整 <code>sctapi.ftqq.com</code> 地址。
                </p>
                <div className="dshc-ca-channel__form">
                  <input
                    type="password"
                    className="dshc-input"
                    value={serverChanDraft}
                    onChange={(e) => setServerChanDraft(e.currentTarget.value)}
                    placeholder={cfg.serverChanConfigured ? '输入新 SendKey 更换' : '粘贴 SCT... SendKey 或推送地址'}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!serverChanDraft.trim() || saving}
                    onClick={() => void savePatch({ serverChanKey: serverChanDraft.trim(), notifyViaServerChan: true })}
                  >
                    保存
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={testing === 'serverchan'}
                    disabled={!cfg.serverChanConfigured && !serverChanDraft.trim()}
                    onClick={() => void testChannel('serverchan')}
                  >
                    测试
                  </Button>
                </div>
                <div className="dshc-ca-channel__foot">
                  <a className="dshc-ca-getkey" href="https://sct.ftqq.com/sendkey" target="_blank" rel="noopener noreferrer">
                    一键获取 SendKey ↗
                  </a>
                  {cfg.serverChanConfigured ? (
                    <Button variant="ghost" size="sm" disabled={saving} onClick={() => void savePatch({ serverChanKey: '', notifyViaServerChan: false })}>
                      清空
                    </Button>
                  ) : null}
                </div>
              </article>

              {/* 2. PushPlus 推送加 */}
              <article className={`dshc-ca-channel${cfg.notifyViaPushPlus && cfg.pushPlusConfigured ? ' dshc-ca-channel--active' : ''}`}>
                <div className="dshc-ca-channel__top">
                  <div className="dshc-ca-channel__id">
                    <span className="dshc-ca-channel__icon" aria-hidden="true">
                      <img className="dshc-ca-channel__img" src={ALERT_CHANNEL_ICON_URLS.pushplus} alt="" />
                    </span>
                    <div className="dshc-ca-channel__meta">
                      <span className="dshc-ca-channel__name">PushPlus（推送加）</span>
                      <span className="dshc-ca-channel__badge-row">
                        <span className="dshc-ca-channel__tag">微信免费推送</span>
                        {cfg.pushPlusConfigured ? (
                          <span className="dshc-ca-channel__mask">已配置</span>
                        ) : null}
                      </span>
                    </div>
                  </div>
                  <ToggleSwitch
                    size="sm"
                    checked={cfg.notifyViaPushPlus}
                    disabled={saving || !cfg.enabled}
                    label="启用 PushPlus 推送"
                    onToggle={(next) => void savePatch({ notifyViaPushPlus: next })}
                  />
                </div>
                <p className="dshc-ca-channel__desc">
                  国内主流免费微信推送，每日额度充足；支持粘贴纯 Token 或完整推送链接。
                </p>
                <div className="dshc-ca-channel__form">
                  <input
                    type="password"
                    className="dshc-input"
                    value={pushPlusDraft}
                    onChange={(e) => setPushPlusDraft(e.currentTarget.value)}
                    placeholder={cfg.pushPlusConfigured ? '输入新 Token 更换' : '粘贴 PushPlus Token'}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!pushPlusDraft.trim() || saving}
                    onClick={() => void savePatch({ pushPlusToken: pushPlusDraft.trim(), notifyViaPushPlus: true })}
                  >
                    保存
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={testing === 'pushplus'}
                    disabled={!cfg.pushPlusConfigured && !pushPlusDraft.trim()}
                    onClick={() => void testChannel('pushplus')}
                  >
                    测试
                  </Button>
                </div>
                <div className="dshc-ca-channel__foot">
                  <a className="dshc-ca-getkey" href="https://www.pushplus.plus/push1.html" target="_blank" rel="noopener noreferrer">
                    一键获取 Token ↗
                  </a>
                  {cfg.pushPlusConfigured ? (
                    <Button variant="ghost" size="sm" disabled={saving} onClick={() => void savePatch({ pushPlusToken: '', notifyViaPushPlus: false })}>
                      清空
                    </Button>
                  ) : null}
                </div>
              </article>

              {/* 3. Bark (iOS) */}
              <article className={`dshc-ca-channel${cfg.notifyViaBark && cfg.barkConfigured ? ' dshc-ca-channel--active' : ''}`}>
                <div className="dshc-ca-channel__top">
                  <div className="dshc-ca-channel__id">
                    <span className="dshc-ca-channel__icon" aria-hidden="true">
                      <img className="dshc-ca-channel__img" src={ALERT_CHANNEL_ICON_URLS.bark} alt="" />
                    </span>
                    <div className="dshc-ca-channel__meta">
                      <span className="dshc-ca-channel__name">Bark</span>
                      <span className="dshc-ca-channel__badge-row">
                        <span className="dshc-ca-channel__tag">iOS 苹果强提醒</span>
                        {cfg.barkConfigured ? <span className="dshc-ca-channel__mask">已配置</span> : null}
                      </span>
                    </div>
                  </div>
                  <ToggleSwitch
                    size="sm"
                    checked={cfg.notifyViaBark}
                    disabled={saving || !cfg.enabled}
                    label="启用 Bark 推送"
                    onToggle={(next) => void savePatch({ notifyViaBark: next })}
                  />
                </div>
                <p className="dshc-ca-channel__desc">
                  iPhone 打开 Bark App 复制设备 Key 或完整 HTTPS 推送 URL 粘贴即可，支持时效性弹窗响铃。
                </p>
                <div className="dshc-ca-channel__form">
                  <input
                    type="password"
                    className="dshc-input"
                    value={barkDraft}
                    onChange={(e) => setBarkDraft(e.currentTarget.value)}
                    placeholder={cfg.barkConfigured ? '输入新地址更换' : '粘贴 Key 或 https://api.day.app/...'}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!barkDraft.trim() || saving}
                    onClick={() => void savePatch({ barkUrl: barkDraft.trim(), notifyViaBark: true })}
                  >
                    保存
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={testing === 'bark'}
                    disabled={!cfg.barkConfigured && !barkDraft.trim()}
                    onClick={() => void testChannel('bark')}
                  >
                    测试
                  </Button>
                </div>
                <div className="dshc-ca-channel__foot">
                  <a className="dshc-ca-getkey" href="https://bark.day.app/" target="_blank" rel="noopener noreferrer">
                    获取 Bark App / Key ↗
                  </a>
                  {cfg.barkConfigured ? (
                    <Button variant="ghost" size="sm" disabled={saving} onClick={() => void savePatch({ barkUrl: '', notifyViaBark: false })}>
                      清空
                    </Button>
                  ) : null}
                </div>
              </article>

              {/* 4. 群机器人 Webhook */}
              <article className={`dshc-ca-channel${cfg.notifyViaWebhook && cfg.webhookConfigured ? ' dshc-ca-channel--active' : ''}`}>
                <div className="dshc-ca-channel__top">
                  <div className="dshc-ca-channel__id">
                    {cfg.webhookProvider === 'dingtalk' || cfg.webhookProvider === 'wecom' || cfg.webhookProvider === 'feishu' ? (
                      <span className="dshc-ca-channel__icon" aria-hidden="true">
                        <img className="dshc-ca-channel__img" src={ALERT_CHANNEL_ICON_URLS[cfg.webhookProvider]} alt="" />
                      </span>
                    ) : (
                      <span className="dshc-ca-channel__icon dshc-ca-channel__icon--trio" aria-hidden="true">
                        <img src={ALERT_CHANNEL_ICON_URLS.dingtalk} alt="" />
                        <img src={ALERT_CHANNEL_ICON_URLS.wecom} alt="" />
                        <img src={ALERT_CHANNEL_ICON_URLS.feishu} alt="" />
                      </span>
                    )}
                    <div className="dshc-ca-channel__meta">
                      <span className="dshc-ca-channel__name">群机器人 Webhook</span>
                      <span className="dshc-ca-channel__badge-row">
                        <span className="dshc-ca-channel__tag">钉钉 / 企微 / 飞书</span>
                        {cfg.webhookConfigured ? (
                          <span className="dshc-ca-channel__mask">
                            {cfg.webhookProvider === 'dingtalk'
                              ? '钉钉'
                              : cfg.webhookProvider === 'wecom'
                                ? '企业微信'
                                : cfg.webhookProvider === 'feishu'
                                  ? '飞书'
                                  : '通用'}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  </div>
                  <ToggleSwitch
                    size="sm"
                    checked={cfg.notifyViaWebhook}
                    disabled={saving || !cfg.enabled}
                    label="启用群机器人 Webhook"
                    onToggle={(next) => void savePatch({ notifyViaWebhook: next })}
                  />
                </div>
                <p className="dshc-ca-channel__desc">
                  粘贴钉钉、企业微信或飞书群自定义机器人 HTTPS Webhook，后端自动识别协议格式发送。
                </p>
                <div className="dshc-ca-channel__form">
                  <input
                    type="password"
                    className="dshc-input"
                    value={webhookDraft}
                    onChange={(e) => setWebhookDraft(e.currentTarget.value)}
                    placeholder={cfg.webhookConfigured ? '输入新地址更换' : '粘贴 https:// 机器人 Webhook'}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!webhookDraft.trim() || saving}
                    onClick={() => void savePatch({ webhookUrl: webhookDraft.trim(), notifyViaWebhook: true })}
                  >
                    保存
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={testing === 'webhook'}
                    disabled={!cfg.webhookConfigured && !webhookDraft.trim()}
                    onClick={() => void testChannel('webhook')}
                  >
                    测试
                  </Button>
                </div>
                <div className="dshc-ca-channel__foot">
                  <div className="dshc-ca-getkey-group">
                    <a className="dshc-ca-getkey" href="https://open.dingtalk.com/document/robots/custom-robot-access" target="_blank" rel="noopener noreferrer">钉钉 ↗</a>
                    <a className="dshc-ca-getkey" href="https://developer.work.weixin.qq.com/document/path/91770" target="_blank" rel="noopener noreferrer">企微 ↗</a>
                    <a className="dshc-ca-getkey" href="https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot" target="_blank" rel="noopener noreferrer">飞书 ↗</a>
                  </div>
                  {cfg.webhookConfigured ? (
                    <Button variant="ghost" size="sm" disabled={saving} onClick={() => void savePatch({ webhookUrl: '', notifyViaWebhook: false })}>
                      清空
                    </Button>
                  ) : null}
                </div>
              </article>

              {/* 5. Telegram Bot */}
              <article className={`dshc-ca-channel${cfg.notifyViaTelegram && cfg.telegramConfigured ? ' dshc-ca-channel--active' : ''}`}>
                <div className="dshc-ca-channel__top">
                  <div className="dshc-ca-channel__id">
                    <span className="dshc-ca-channel__icon" aria-hidden="true">
                      <img className="dshc-ca-channel__img" src={ALERT_CHANNEL_ICON_URLS.telegram} alt="" />
                    </span>
                    <div className="dshc-ca-channel__meta">
                      <span className="dshc-ca-channel__name">Telegram Bot</span>
                      <span className="dshc-ca-channel__badge-row">
                        <span className="dshc-ca-channel__tag">跨平台即时推送</span>
                        {cfg.telegramConfigured ? <span className="dshc-ca-channel__mask">已配置</span> : null}
                      </span>
                    </div>
                  </div>
                  <ToggleSwitch
                    size="sm"
                    checked={cfg.notifyViaTelegram}
                    disabled={saving || !cfg.enabled}
                    label="启用 Telegram Bot 推送"
                    onToggle={(next) => void savePatch({ notifyViaTelegram: next })}
                  />
                </div>
                <p className="dshc-ca-channel__desc">
                  向 @BotFather 申请 Bot Token 并填入你的 Chat ID，即可第一时间接收掉线消息。
                </p>
                <div className="dshc-ca-channel__form">
                  <input
                    type="password"
                    className="dshc-input"
                    value={tgTokenDraft}
                    onChange={(e) => setTgTokenDraft(e.currentTarget.value)}
                    placeholder={cfg.telegramConfigured ? '输入新令牌更换' : 'Bot Token'}
                  />
                  <input
                    type="password"
                    autoComplete="off"
                    aria-label="Telegram Chat ID"
                    className="dshc-input"
                    style={{ flex: '0 1 112px' }}
                    value={tgChatDraft}
                    onChange={(e) => setTgChatDraft(e.currentTarget.value)}
                    placeholder={cfg.telegramConfigured ? '保留原 Chat ID' : 'Chat ID'}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={(!cfg.telegramConfigured && (!tgTokenDraft.trim() || !tgChatDraft.trim())) || saving}
                    onClick={() =>
                      void savePatch({
                        ...(tgTokenDraft.trim() ? { telegramBotToken: tgTokenDraft.trim() } : {}),
                        ...(tgChatDraft.trim() ? { telegramChatId: tgChatDraft.trim() } : {}),
                        notifyViaTelegram: true,
                      })
                    }
                  >
                    保存
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={testing === 'telegram'}
                    disabled={!cfg.telegramConfigured && (!tgTokenDraft.trim() || !tgChatDraft.trim())}
                    onClick={() => void testChannel('telegram')}
                  >
                    测试
                  </Button>
                </div>
                <div className="dshc-ca-channel__foot">
                  <a className="dshc-ca-getkey" href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">
                    打开 @BotFather 创建 ↗
                  </a>
                  {cfg.telegramConfigured ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={saving}
                      onClick={() => void savePatch({ telegramBotToken: '', telegramChatId: '', notifyViaTelegram: false })}
                    >
                      清空
                    </Button>
                  ) : null}
                </div>
              </article>
            </div>
          </section>

          {/* 5. 最近掉线与自愈记录 */}
          <section className="dshc-ca-timeline-card" aria-label="最近掉线与自愈记录">
            <div className="dshc-ca-section__head">
              <h3 className="dshc-ca-section__title">最近掉线与自愈记录</h3>
              <span className="dshc-ca-section__sub">
                {snap.events.length > 0 ? `共 ${snap.events.length} 条记录` : '暂无掉线事件记录'}
              </span>
            </div>
            {snap.events.length > 0 ? (
              <ul className="dshc-ca-timeline">
                {snap.events.slice(0, 12).map((evt) => (
                  <li key={evt.id} className={`dshc-ca-event dshc-ca-event--${eventTone(evt.kind)}`}>
                    <span className="dshc-ca-event__dot" aria-hidden="true" />
                    <div className="dshc-ca-event__body">
                      <span>{Object.hasOwn(eventLabels, evt.kind) ? eventLabels[evt.kind] : '连接状态更新'}</span>
                      <span className="dshc-ca-event__time">
                        {platformName(evt.platform)} · {new Date(evt.at).toLocaleString('zh-CN', { hour12: false })}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      ) : null}
    </PageShell>
  )
}
