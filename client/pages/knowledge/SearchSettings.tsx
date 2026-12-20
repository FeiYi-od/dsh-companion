/**
 * 网页搜索配置（2026-11-09）。
 *
 * ## 用户要的
 *
 * 「添加一个填写网页搜索功能的地方，兼容大部分搜索渠道」。
 *
 * 所以这里把五个渠道都列出来，选一个填 key 就能用。默认 DuckDuckGo ——
 * 它不需要任何配置，装完插件什么都不填，她就已经能搜。
 *
 * ## 为什么不让宿主管
 *
 * 宿主有内置搜索，但用户可能在 NAS 上用自己的 Tavily key、
 * 自己的 SearXNG 实例。那个选择该由他定，而不是由宿主的全局配置决定。
 *
 * ## key 存哪
 *
 * `search-config.json`，权限 0600。面板上明确告诉用户这件事 ——
 * 密钥泄露的后果是别人花你的额度，不是灾难性的，但也没理由让它可读。
 */

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'

import { Button, Field, Input, Notice, Panel } from '../../design-system/components/index.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { call } from '../../api/transport.ts'

const transport = { kind: 'http' as const }

type Channel = 'bing' | 'deepseek' | 'duckduckgo' | 'tavily' | 'exa' | 'serper' | 'searxng'

interface SearchConfig {
  readonly enabled: boolean
  readonly channel: Channel
  readonly apiKey: string
  readonly baseUrl: string
  readonly maxResults: number
  readonly timeoutMs?: number
  readonly apiKeyConfigured?: boolean
  readonly webProxyConfigured?: boolean
  readonly webProxyFromHost?: boolean
  readonly webReadEnabled?: boolean
  readonly onlineStudyEnabled?: boolean
  readonly webProxy?: string
}

/** 渠道说明 —— 和后端 `CHANNEL_META` 保持一致。 */
const CHANNELS: readonly {
  readonly id: Channel
  readonly label: string
  readonly needsKey: boolean
  readonly needsBaseUrl: boolean
  readonly hint: string
  readonly signup?: string
}[] = [
  {
    id: 'bing',
    label: 'Bing（免费，无需密钥）',
    needsKey: false,
    needsBaseUrl: false,
    hint: '默认渠道，支持中文搜索。',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek 搜索（用你自己的 API 密钥）',
    needsKey: true,
    needsBaseUrl: false,
    hint: 'DeepSeek 官方的搜索工具，国内直连。密钥和聊天用同一个即可。',
    signup: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'duckduckgo',
    label: 'DuckDuckGo（免费，无需密钥）',
    needsKey: false,
    needsBaseUrl: false,
    hint: '部分网络可能无法直连。',
  },
  {
    id: 'tavily',
    label: 'Tavily（AI 搜索专用，有免费额度）',
    needsKey: true,
    needsBaseUrl: false,
    hint: '搜索结果包含提炼后的摘要。',
    signup: 'https://tavily.com',
  },
  {
    id: 'exa',
    label: 'Exa（语义搜索）',
    needsKey: true,
    /* 地址是可选的：留空走官方，走中转站才填 */
    needsBaseUrl: false,
    hint: '地址留空时使用 api.exa.ai，使用中转站时填写地址。',
    signup: 'https://exa.ai',
  },
  {
    id: 'serper',
    label: 'Serper（Google 结果）',
    needsKey: true,
    needsBaseUrl: false,
    hint: '便宜的 Google 搜索代理，覆盖广。',
    signup: 'https://serper.dev',
  },
  {
    id: 'searxng',
    label: 'SearXNG（自建，完全隐私）',
    needsKey: false,
    needsBaseUrl: true,
    hint: '要自己部署一个实例。数据不出你自己的机器。',
    signup: 'https://docs.searxng.org',
  },
]

const PRESET: SearchConfig = {
  enabled: true,
  channel: 'bing',
  apiKey: '',
  baseUrl: '',
  maxResults: 6,
  webReadEnabled: true,
  onlineStudyEnabled: true,
  webProxy: '',
}

function payloadOf(config: SearchConfig, clearProxy: boolean) {
  const { apiKey, webProxy, apiKeyConfigured, webProxyConfigured, webProxyFromHost, ...settings } = config
  return {
    ...settings,
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    ...(clearProxy ? { webProxy: '' } : webProxy?.trim() ? { webProxy: webProxy.trim() } : {}),
  }
}

export function SearchSettings(): JSX.Element {
  const [config, setConfig] = useState<SearchConfig>(PRESET)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)
  const [probe, setProbe] = useState<{ ok: boolean; hits?: number; reason?: string } | null>(null)
  const [clearProxy, setClearProxy] = useState(false)
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    let alive = true
    call<SearchConfig>(transport, 'searchGet')
      .then((result) => {
        if (!alive) return
        setConfig({
          ...PRESET,
          ...result,
          enabled: result.enabled !== false,
          channel: result.channel,
          apiKey: '',
          webProxy: '',
          baseUrl: result.baseUrl ?? '',
          maxResults: result.maxResults ?? PRESET.maxResults,
        })
        setLoaded(true)
      })
      .catch(() => {
        if (alive) setLoaded(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const meta = useMemo(() => CHANNELS.find((c) => c.id === config.channel) ?? CHANNELS[0], [config.channel])

  const save = useCallback(async (): Promise<void> => {
    setSaving(true)
    setMessage(null)
    try {
      const result = await call<SearchConfig>(transport, 'searchSave', payloadOf(config, clearProxy))
      setConfig({ ...PRESET, ...result, apiKey: '', webProxy: '' })
      setClearProxy(false)
      setMessage({ kind: 'ok', text: '已保存联网设置' })
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '保存失败' })
    } finally {
      setSaving(false)
    }
  }, [config, clearProxy])

  const runProbe = useCallback(async (web = false): Promise<void> => {
    setTesting(true)
    setProbe(null)
    setMessage({ kind: 'info', text: web ? '正在试读公开网页……' : '正在测试搜索渠道……' })
    try {
      const result = await call<{ ok: boolean; hits?: number; reason?: string }>(
        transport,
        'searchProbe',
        { ...payloadOf(config, clearProxy), ...(web ? { webProbe: true } : {}) },
      )
      if (!web) setProbe(result)
      setMessage(
        result.ok
          ? {
              kind: 'ok',
              text:
                web ? '已通过当前网络读取公开网页' : result.hits === 0
                  ? '连上了，但没搜到结果 —— 可能被限流或关键词太泛。'
                  : `连上了，搜到 ${String(result.hits)} 条。`,
            }
          : { kind: 'error', text: result.reason ?? '搜索失败' },
      )
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '搜索失败' })
    } finally {
      setTesting(false)
    }
  }, [config, clearProxy])

  const keyMissing = meta?.needsKey === true && !config.apiKeyConfigured && config.apiKey.trim().length === 0
  const baseMissing = meta?.needsBaseUrl === true && config.baseUrl.trim().length === 0

  return (
    <Panel
      title="网页搜索"
      subtitle={config.enabled ? `当前搜索：${meta?.label ?? '未选'}${keyMissing || baseMissing ? '（还缺配置）' : ''}` : '搜索供应商已关闭'}
    >
      <GuideDetail title="搜索结果与联网学习">建议每次返回 3–8 条结果，条数过多可能让回复变长。主动联网学习需要开启公开网页读取，学习时段结束后会按角色兴趣查找并记录公开资料。</GuideDetail>
      <div className="dshc-form-grid dshc-field--bounded">
        <Field label="渠道" hint={meta?.hint ?? ''}>
          {({ inputId }) => (
            <select
              id={inputId}
              className="dshc-input"
              value={config.channel}
              onChange={(event) => {
                const next = event.target.value as Channel
                /* 换渠道时清掉另一个渠道的专属字段，避免脏数据 */
                setConfig((c) => ({
                  ...c,
                  channel: next,
                  ...(next !== c.channel ? { apiKey: '', apiKeyConfigured: false } : {}),
                  ...(CHANNELS.find((x) => x.id === next)?.needsBaseUrl === true ? {} : { baseUrl: '' }),
                }))
              }}
            >
              {CHANNELS.map((channel) => (
                <option key={channel.id} value={channel.id}>
                  {channel.label}
                </option>
              ))}
            </select>
          )}
        </Field>

        {meta?.needsKey === true ? (
          <Field
            label="API 密钥"
            hint={
              meta.signup === undefined
                ? '会存进 search-config.json（0600）'
                : `去 ${meta.signup} 申请；会存进 search-config.json（0600）`
            }
          >
            {({ inputId }) => (
              <Input
                id={inputId}
                type="password"
                value={config.apiKey}
                placeholder={config.apiKeyConfigured ? '已保存，留空保留' : '粘贴密钥'}
                onChange={(event) => setConfig((c) => ({ ...c, apiKey: event.target.value }))}
              />
            )}
          </Field>
        ) : null}

        {meta?.needsBaseUrl === true ? (
          <Field label="实例地址" hint="自建 SearXNG 的根地址">
            {({ inputId }) => (
              <Input
                id={inputId}
                value={config.baseUrl}
                placeholder="http://127.0.0.1:8080"
                onChange={(event) => setConfig((c) => ({ ...c, baseUrl: event.target.value }))}
              />
            )}
          </Field>
        ) : null}

        <Field label="一次返回几条">
          {({ inputId }) => (
            <Input
              id={inputId}
              type="number"
              value={String(config.maxResults)}
              onChange={(event) => {
                const parsed = Number(event.target.value)
                setConfig((c) => ({
                  ...c,
                  maxResults: Number.isFinite(parsed) ? Math.min(20, Math.max(1, Math.round(parsed))) : 6,
                }))
              }}
            />
          )}
        </Field>
        <Field label="公开网页读取">
          {({ inputId }) => (
            <input id={inputId} type="checkbox" checked={config.webReadEnabled !== false}
              onChange={(event) => setConfig((current) => ({ ...current, webReadEnabled: event.target.checked }))} />
          )}
        </Field>
        <Field label="主动联网学习" hint="需开启公开网页读取。">
          {({ inputId }) => (
            <input id={inputId} type="checkbox" checked={config.onlineStudyEnabled !== false}
              disabled={config.webReadEnabled === false}
              onChange={(event) => setConfig((current) => ({ ...current, onlineStudyEnabled: event.target.checked }))} />
          )}
        </Field>
        <Field label="HTTP(S) CONNECT 代理"
          hint={clearProxy ? '保存后清除面板代理。' : config.webProxyFromHost ? '宿主已提供代理配置。可在此设置覆盖。' :
            '宿主已接入 VPN 时可留空。代理用于公开网页读取与联网学习。'}>
          {({ inputId }) => (
            <Input id={inputId} type="password" value={config.webProxy ?? ''}
              placeholder={config.webProxyConfigured ? '已保存，留空保留' : '例如 http://127.0.0.1:7890'}
              onChange={(event) => {
                setClearProxy(false)
                setConfig((current) => ({ ...current, webProxy: event.target.value }))
              }} />
          )}
        </Field>
      </div>

      <div className="dshc-toolbar">
        <Button variant="secondary" disabled={!loaded || testing} onClick={() => void runProbe()}>
          测试搜索
        </Button>
        <Button variant="secondary" disabled={!loaded || testing} onClick={() => void runProbe(true)}>
          测试公开网页
        </Button>
        {config.webProxyConfigured && !clearProxy ? (
          <Button variant="ghost" onClick={() => {
            setClearProxy(true)
            setConfig((current) => ({ ...current, webProxy: '' }))
          }}>清除代理</Button>
        ) : null}
        <Button variant="primary" disabled={!loaded || saving} loading={saving} onClick={() => void save()}>
          保存
        </Button>
        <Button
          variant="ghost"
          disabled={!loaded}
          onClick={() => setConfig((c) => ({ ...c, enabled: !c.enabled }))}
        >
          {config.enabled ? '关掉搜索' : '开启搜索'}
        </Button>
        {probe?.ok === true ? <span className="dshc-field__hint">搜到 {String(probe.hits ?? 0)} 条</span> : null}
      </div>

      {keyMissing || baseMissing ? (
        <Notice kind="warn" variant="inline" title="还缺配置">
          {meta?.needsKey === true ? '这个渠道需要 API 密钥。' : ''}
          {meta?.needsBaseUrl === true ? '这个渠道需要填自建地址。' : ''}
        </Notice>
      ) : null}

      {message === null ? null : (
        <Notice kind={message.kind === 'ok' ? 'success' : message.kind === 'error' ? 'danger' : 'info'}>
          {message.text}
        </Notice>
      )}
    </Panel>
  )
}
