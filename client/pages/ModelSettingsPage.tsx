/**
 * 模型选择页（2026-11-09 重做，对齐 DSH 的「快速配置」形态）。
 *
 * ## 三个来源，一个下拉
 *
 * ```
 * 从 DSH 目录选     ← 默认。列出部署机 ctx.llm 里全部 provider 的全部模型，
 *                      按 provider 分组（像 DSH 自己的模型选择器）。
 *                      本地 Ollama 也在这里 —— 宿主支持它，插件不重复实现。
 * + 自定义端点      ← 下拉底部。只有这里才展开 baseUrl / apiKey 填写项。
 * （跟随宿主默认）  ← 第一项。不配置就用宿主的默认模型。
 * ```
 *
 * ## 为什么只做一个下拉
 *
 * 第一版是「服务商下拉 + 模型下拉」两个框。用户给的截图是**一个**：
 * 全部模型扁平列出来、按 provider 分组、顶部带搜索。两个框的问题是
 * 选完 provider 还要再选一次 model，而模型名本身已经能说明来源。
 *
 * ## 卡片里的策略字段
 *
 * ```
 * 最大尝试次数（含首次）  默认 5，用满才换下一个模型
 * 请求超时                默认 15 秒
 * 单次 Token 上限         默认 0 = 不限制
 * 备用模型链              可增删，最多 8 个
 * ```
 *
 * ## 关于 apiKey
 *
 * 宿主目录里的 provider **不填也不接受**密钥 —— 那是宿主的事。
 * 只有「+ 自定义端点」需要，因为自建服务没人替它管密钥。
 * 它会存进 `model-routes.json`（0600），面板上明说了这件事。
 */

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'

import { PageShell } from './PageShell.tsx'
import { GuideDetail } from '../components/PageGuide.tsx'
import { Button, Field, Input, Notice, Panel } from '../design-system/components/index.ts'
import { call } from '../api/transport.ts'
import type { ModelTask } from '../../src/host/dsh/model-routing.ts'

const transport = { kind: 'http' as const }

type Task = Exclude<ModelTask, 'life'>

/** 自定义端点的伪 provider 名（和 host 侧 `CUSTOM_PROVIDER` 一致）。 */
const CUSTOM_PROVIDER = 'custom-openai'
/** 下拉里代表「自定义」的哨兵值。 */
const CUSTOM_TOKEN = '__custom__'

interface Route {
  readonly provider: string
  readonly model: string
}

interface RoutePolicy extends Route {
  /** 自定义端点地址（仅 provider === CUSTOM_PROVIDER）。 */
  readonly baseUrl?: string
  /** 自定义端点密钥（仅 provider === CUSTOM_PROVIDER）。存 model-routes.json，0600。 */
  readonly apiKey?: string
  /** 宿主只报告是否有已存密钥，不回显原文。 */
  readonly apiKeyConfigured?: boolean
  readonly fallbacks?: readonly RoutePolicy[]
  readonly maxAttempts?: number
  readonly timeoutMs?: number
  readonly maxTokens?: number
}

type Routes = Partial<Record<ModelTask | 'default', RoutePolicy>>

interface CatalogEntry {
  readonly provider: string
  readonly name: string
  readonly registered: boolean
  readonly configurable: boolean
  readonly models: readonly { readonly id: string; readonly name: string }[]
  readonly modelsReason?: string
}

interface Catalog {
  readonly providers: readonly CatalogEntry[]
  readonly source: string
  readonly reason?: string
}

const TASKS: readonly {
  readonly id: Task
  readonly name: string
  readonly purpose: string
}[] = [
  {
    id: 'chat',
    name: '聊天回复',
    purpose: '新建或恢复会话时生效。',
  },
  {
    id: 'memory',
    name: '记忆提取',
    purpose: '从已验证会话中提取原文。',
  },
  {
    id: 'writing',
    name: '独立写作',
    purpose: '用于日记和自主创作。',
  },
  {
    id: 'review',
    name: '每日复盘',
    purpose: '用低成本推理模型整理每日行为。留空沿用聊天模型。',
  },
  {
    id: 'schedule',
    name: '日程与地图',
    purpose: '常规日程由本地规则处理。需要模型匹配地图时，留空沿用主动分享模型。',
  },
  {
    id: 'repair',
    name: '脚本修复',
    purpose: '用于隔离沙箱中的代码修复。留空沿用写作模型，其次是聊天模型。',
  },
  {
    id: 'proactive',
    name: '主动分享',
    purpose: '润色主动消息，留空沿用聊天配置。',
  },
  {
    id: 'vision',
    name: '图片识别',
    purpose: '需支持图片输入。',
  },
  {
    id: 'visionDetail',
    name: '精细识图',
    purpose: '用于小字、表格、扫描件和逐行转录。',
  },
  {
    id: 'video',
    name: '视频理解',
    purpose: '用于抖音和 B 站公开视频，按片段计费。无法连续播放时只分析可用的字幕或画面，留空沿用文字和识图设置。',
  },
]

const DEFAULT_ATTEMPTS = 5
const DEFAULT_TIMEOUT_MS = 15_000

/** 把策略拼成下拉的值。 */
function tokenOf(policy: RoutePolicy | undefined): string {
  if (policy === undefined || policy.provider.length === 0) return ''
  if (policy.provider === CUSTOM_PROVIDER) return CUSTOM_TOKEN
  return `${policy.provider}::${policy.model}`
}

/** 解析下拉的值。 */
function routeOfToken(token: string): Route | undefined {
  if (token.length === 0) return undefined
  if (token === CUSTOM_TOKEN) return { provider: CUSTOM_PROVIDER, model: '' }
  const index = token.indexOf('::')
  if (index < 0) return undefined
  return { provider: token.slice(0, index), model: token.slice(index + 2) }
}

export function ModelSettingsPage(): JSX.Element {
  const [routes, setRoutes] = useState<Routes>({})
  const [catalog, setCatalog] = useState<Catalog | undefined>(undefined)
  const [loaded, setLoaded] = useState(false)
  const [message, setMessage] = useState('')
  const [search, setSearch] = useState('')
  const [probeHint, setProbeHint] = useState<Record<string, string>>({})

  useEffect(() => {
    let alive = true
    /*
     * `modelsGet` 返回的是 `{ configured, reason?, ...routes }` ——
     * 元数据和路由混在同一层（宿主侧的既有契约，为了区分"没配置过"
     * 和"配置成空对象"）。
     *
     * 不能原样塞进 state：保存时整个对象会被发回去，而 `validateModelRoutes`
     * 只认 chat/memory/life/proactive/default，于是报「未知功能：configured」。
     * 实测踩过这个坑。
     */
    call<Record<string, unknown>>(transport, 'modelsGet')
      .then((result) => {
        if (!alive) return
        const { configured: _configured, reason: _reason, ...rest } = result
        setRoutes(rest as Routes)
        setLoaded(true)
      })
      .catch((error: unknown) => {
        if (alive) setMessage(error instanceof Error ? error.message : '读取失败')
      })
    call<Catalog>(transport, 'modelsCatalog')
      .then((result) => {
        if (alive) setCatalog(result)
      })
      .catch(() => {
        if (alive) setCatalog({ providers: [], source: 'none', reason: '服务商目录读取失败。' })
      })
    return () => {
      alive = false
    }
  }, [])

  const providers = catalog?.providers ?? []

  /**
   * 有模型的 provider（分组用）。
   *
   * 搜索按「模型名 + 模型 id + provider 名」匹配 —— 用户可能记得住
   * `deepseek-flash` 这个 id，也可能只记得「DeepSeek-V4.1-Flash」这个显示名。
   */
  const groups = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    const seenProviders = new Set<string>()
    return providers
      .filter((entry) => {
        if (seenProviders.has(entry.provider)) return false
        seenProviders.add(entry.provider)
        return true
      })
      .map((entry) => {
        const seenModels = new Set<string>()
        return {
          ...entry,
          models: entry.models.filter((model) => {
            if (seenModels.has(model.id)) return false
            seenModels.add(model.id)
            return (
              keyword.length === 0 ||
              model.id.toLowerCase().includes(keyword) ||
              model.name.toLowerCase().includes(keyword) ||
              entry.provider.toLowerCase().includes(keyword) ||
              entry.name.toLowerCase().includes(keyword)
            )
          }),
        }
      })
      .filter((entry) => entry.models.length > 0)
  }, [providers, search])

  const totalModels = useMemo(() => groups.reduce((sum, group) => sum + group.models.length, 0), [groups])

  const edit = useCallback((task: Task, patch: Partial<RoutePolicy>): void => {
    setRoutes((current) => {
      const existing = current[task] ?? { provider: '', model: '' }
      return { ...current, [task]: { ...existing, ...patch } }
    })
  }, [])

  const selectPrimary = (task: Task, next: Route | undefined): void => {
    if (next === undefined) {
      setRoutes((current) => ({ ...current, [task]: undefined }))
    } else {
      edit(task, next.provider === CUSTOM_PROVIDER ? next : { ...next, baseUrl: undefined, apiKey: undefined, apiKeyConfigured: undefined })
    }
  }

  const editFallback = useCallback((task: Task, index: number, patch: Partial<RoutePolicy>): void => {
    setRoutes((current) => {
      const existing = current[task] ?? { provider: '', model: '' }
      const fallbacks = [...(existing.fallbacks ?? [])]
      const target = fallbacks[index] ?? { provider: '', model: '' }
      fallbacks[index] = { ...target, ...patch }
      return { ...current, [task]: { ...existing, fallbacks } }
    })
  }, [])

  const addFallback = useCallback((task: Task): void => {
    setRoutes((current) => {
      const existing = current[task] ?? { provider: '', model: '' }
      if ((existing.fallbacks ?? []).length >= 8) return current
      return {
        ...current,
        [task]: { ...existing, fallbacks: [...(existing.fallbacks ?? []), { provider: '', model: '' }] },
      }
    })
  }, [])

  const removeFallback = useCallback((task: Task, index: number): void => {
    setRoutes((current) => {
      const existing = current[task] ?? { provider: '', model: '' }
      const fallbacks = (existing.fallbacks ?? []).filter((_, i) => i !== index)
      return {
        ...current,
        [task]: {
          ...existing,
          ...(fallbacks.length === 0 ? { fallbacks: undefined } : { fallbacks }),
        },
      }
    })
  }, [])

  const save = async (): Promise<void> => {
    try {
      const payload = Object.fromEntries(Object.entries(routes).map(([task, policy]) => {
        if (policy === undefined) return [task, undefined]
        const { apiKeyConfigured: _configured, ...route } = policy
        return [task, route]
      }))
      setRoutes(await call<Routes>(transport, 'modelsSave', payload))
      setMessage('配置已保存。')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存失败')
    }
  }

  /** 下拉本体：一个框列所有模型 + 自定义项。 */
  const picker = (
    policy: RoutePolicy | undefined,
    onChange: (next: Route | undefined) => void,
    id: string,
    primary = true,
    allowCustom = primary,
    primaryPlaceholder = '（使用默认模型）',
  ): JSX.Element => {
    const selected = tokenOf(policy)
    const selectedInOptions =
      selected === '' ||
      (selected === CUSTOM_TOKEN && allowCustom) ||
      groups.some((group) => group.provider === policy?.provider && group.models.some((model) => model.id === policy.model))
    const selectedProvider = providers.find((provider) => provider.provider === policy?.provider)
    const selectedName = selectedProvider?.models.find((model) => model.id === policy?.model)?.name ?? policy?.model
    return (
      <select
        id={id}
        className="dshc-input"
        value={selected}
        onChange={(event) => onChange(routeOfToken(event.target.value))}
      >
        <option value="" disabled={!primary}>{primary ? primaryPlaceholder : '（请选择备用模型）'}</option>
        {!selectedInOptions ? (
          <option value={selected}>{`${selectedName} · ${selectedProvider?.name ?? policy?.provider}（当前选择）`}</option>
        ) : null}
        {groups.map((group) => (
          <optgroup
            key={group.provider}
            label={group.name === group.provider ? group.provider : `${group.name}（${group.provider}）`}
          >
            {group.models.map((model) => (
              <option key={`${group.provider}::${model.id}`} value={`${group.provider}::${model.id}`}>
                {model.name}
              </option>
            ))}
          </optgroup>
        ))}
        {allowCustom ? <option value={CUSTOM_TOKEN}>+ 自定义端点…</option> : null}
      </select>
    )
  }

  return (
    <PageShell
      title="模型选择"
      purpose="分别设置对话、写作、记忆、识图和视频理解模型。"
      dataSource=""
      ready={loaded}
    >
      <div className="dshc-form-grid dshc-field--bounded">
        <Field label="搜索模型">
          {({ inputId }) => (
            <Input id={inputId} value={search} onChange={(event) => setSearch(event.target.value)} />
          )}
        </Field>
      </div>

      <GuideDetail title="识图与视频模型">聊天图片使用图片识别模型。精细识图留空时沿用该模型。连续分析视频画面和音轨可选 OpenCode Go 的 MiMo，或支持 video_url 的自定义端点。</GuideDetail>
      {TASKS.map((task) => {
        const policy = routes[task.id]
        const attempts = policy?.maxAttempts ?? DEFAULT_ATTEMPTS
        const timeoutSec = Math.round((policy?.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)
        const fallbacks = policy?.fallbacks ?? []
        const isCustom = policy?.provider === CUSTOM_PROVIDER
        const isVision = task.id === 'vision' || task.id === 'visionDetail' || task.id === 'video'
        const isWriting = task.id === 'writing'
        const supportsCustom = task.id === 'memory' || isWriting || isVision ||
          task.id === 'review' || task.id === 'repair' || task.id === 'schedule'
        const legacy = isWriting ? routes.life : undefined
        const placeholder = task.id === 'video' ? '（沿用原有文字和识图设置）' :
          task.id === 'visionDetail' ? '（沿用图片识别模型）' : isVision ? '（关闭独立图片识别）' :
          isWriting ? (legacy === undefined ? '（尚未设置写作模型）' : `（沿用旧日记模型 ${legacy.model}）`) : undefined

        return (
          <Panel key={task.id} title={task.name}>
            <p className="dshc-read__meta">{task.purpose}</p>

            <div className="dshc-form-grid dshc-field--bounded">
              <Field
                label="模型"
                hint={totalModels === 0 ? (catalog?.reason ?? '没有匹配的模型') : undefined}
              >
                {({ inputId }) => picker(
                  policy, (next) => selectPrimary(task.id, next), inputId, true, supportsCustom,
                  placeholder,
                )}
              </Field>
            </div>
            {legacy !== undefined ? (
              <details>
                <summary>旧日记设置</summary>
                <p>{legacy.model} · 独立写作留空时沿用此模型。</p>
                <Button variant="secondary" onClick={() => setRoutes((current) => ({ ...current, life: undefined }))}>
                  清除旧日记设置
                </Button>
              </details>
            ) : null}

            {/* ── 自定义端点：只有选了「+ 自定义端点」才出现 ────────────── */}
            {isCustom && !supportsCustom ? (
              <Notice kind="warn" variant="inline" title="请切换到宿主模型">
                现有自定义端点保留在配置中。该任务由宿主代理运行，只支持 DSH 目录中的模型。
              </Notice>
            ) : null}
            {isCustom && supportsCustom ? (
              <div className="dshc-pv2__stack">
                <span className="dshc-pv2__section-label">自定义端点</span>
                <div className="dshc-form-grid dshc-field--bounded">
                  <Field label="端点地址" hint="OpenAI 兼容的根地址，不要带 /v1/chat/completions。">
                    {({ inputId }) => (
                      <Input
                        id={inputId}
                        value={policy.baseUrl ?? ''}
                        onChange={(event) => edit(task.id, { baseUrl: event.target.value })}
                      />
                    )}
                  </Field>
                  <Field label="模型名" hint={isVision
                    ? '填写支持 image_url 图片输入的模型标识。'
                    : '端点使用的模型标识，如 qwen2.5:7b。'}>
                    {({ inputId }) => (
                      <Input
                        id={inputId}
                        value={policy.model}
                        onChange={(event) => edit(task.id, { model: event.target.value })}
                      />
                    )}
                  </Field>
                  <Field label="API Key" hint={policy.apiKeyConfigured
                    ? '已存密钥。地址不变时可留空保留，换地址请重新填写。'
                    : '可留空。填写后由宿主保存。'}>
                    {({ inputId }) => (
                      <Input
                        id={inputId}
                        type="password"
                        value={policy.apiKey ?? ''}
                        onChange={(event) => edit(task.id, { apiKey: event.target.value })}
                      />
                    )}
                  </Field>
                  {policy.apiKeyConfigured ? (
                    <Button variant="ghost" disabled={policy.apiKey === ''} onClick={() => edit(task.id, { apiKey: '' })}>
                      {policy.apiKey === '' ? '保存后清除密钥' : '清除已存密钥'}
                    </Button>
                  ) : null}
                  <div style={{ maxInlineSize: '10rem' }}>
                    <Field label="测试连接" hint={probeHint[task.id] ?? (isVision ? '仅检查模型目录连通性。' : '')}>
                      {() => (
                        <Button
                          variant="secondary"
                          onClick={() => {
                            void (async () => {
                              try {
                                setProbeHint((prev) => ({ ...prev, [task.id]: '正在探测……' }))
                                const result = await call<{
                                  readonly ok: boolean
                                  readonly models?: readonly string[]
                                  readonly reason?: string
                                }>(transport, 'modelsCustomProbe', {
                                  task: task.id,
                                  baseUrl: policy.baseUrl ?? '',
                                  ...(policy.apiKey === undefined ? {} : { apiKey: policy.apiKey }),
                                })
                                if (result.ok) {
                                  const list = result.models ?? []
                                  setProbeHint((prev) => ({
                                    ...prev,
                                    [task.id]:
                                      list.length === 0
                                        ? '连上了，但一个模型都没有。'
                                        : `连上了：${list.slice(0, 5).join('、')}${list.length > 5 ? ' …' : ''}`,
                                  }))
                                } else {
                                  setProbeHint((prev) => ({
                                    ...prev,
                                    [task.id]: `探测失败：${result.reason ?? '未知原因'}`,
                                  }))
                                }
                              } catch (error) {
                                setProbeHint((prev) => ({
                                  ...prev,
                                  [task.id]: error instanceof Error ? error.message : '探测失败',
                                }))
                              }
                            })()
                          }}
                        >
                          测试
                        </Button>
                      )}
                    </Field>
                  </div>
                </div>
              </div>
            ) : null}

            <details className="dshc-stack">
              <summary>高级设置</summary>
              {!supportsCustom ? <p className="dshc-read__meta">此用途由宿主会话负责重试和超时。</p> : null}
              <div className="dshc-form-grid dshc-field--bounded">
              <Field label="最大尝试次数" hint={`含首次。用满 ${String(attempts)} 次仍失败才换下一个模型。`}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="number"
                    value={String(attempts)}
                    onChange={(event) => {
                      const parsed = Number(event.target.value)
                      edit(task.id, {
                        maxAttempts: Number.isFinite(parsed)
                          ? Math.min(20, Math.max(1, Math.round(parsed)))
                          : DEFAULT_ATTEMPTS,
                      })
                    }}
                  />
                )}
              </Field>
              <Field label="请求超时" hint="超时计为一次失败。">
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="number"
                    value={String(timeoutSec)}
                    onChange={(event) => {
                      const parsed = Number(event.target.value)
                      edit(task.id, {
                        timeoutMs: Number.isFinite(parsed)
                          ? Math.min(120, Math.max(1, Math.round(parsed))) * 1000
                          : DEFAULT_TIMEOUT_MS,
                      })
                    }}
                  />
                )}
              </Field>
              <Field label="单次 Token 上限" hint="0 = 不限制。">
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="number"
                    value={String(policy?.maxTokens ?? 0)}
                    onChange={(event) => {
                      const parsed = Number(event.target.value)
                      edit(task.id, {
                        maxTokens: Number.isFinite(parsed) ? Math.min(128_000, Math.max(0, Math.round(parsed))) : 0,
                      })
                    }}
                  />
                )}
              </Field>
            </div>

            {/* ── 备用模型链 ───────────────────────────────────────────── */}
              <div className="dshc-pv2__stack">
                <span className="dshc-pv2__section-label">备用模型</span>
                {fallbacks.map((fallback, index) => (
                  <div key={`${task.id}-fb-${String(index)}`} className="dshc-form-grid dshc-field--bounded">
                    <Field label={`备用 ${String(index + 1)}`}>
                      {({ inputId }) =>
                        picker(fallback, (next) => {
                          if (next !== undefined) editFallback(task.id, index, next)
                        }, inputId, false)
                      }
                    </Field>
                    {fallback.provider === CUSTOM_PROVIDER ? (
                      <Field label={`备用 ${String(index + 1)} · 地址`}>
                        {({ inputId }) => (
                          <Input
                            id={inputId}
                            value={fallback.baseUrl ?? ''}
                            onChange={(event) => editFallback(task.id, index, { baseUrl: event.target.value })}
                          />
                        )}
                      </Field>
                    ) : null}
                    <div style={{ maxInlineSize: '6rem' }}>
                      <Button variant="ghost" onClick={() => removeFallback(task.id, index)}>
                        移除
                      </Button>
                    </div>
                  </div>
                ))}
              <div className="dshc-toolbar">
                <Button variant="secondary" disabled={fallbacks.length >= 8} onClick={() => addFallback(task.id)}>
                  加一个备用模型
                </Button>
                <span className="dshc-field__hint">最多 8 个。</span>
              </div>
              </div>
            </details>
          </Panel>
        )
      })}

      <div className="dshc-toolbar">
        <Button variant="primary" disabled={!loaded} onClick={() => void save()}>
          保存模型设置
        </Button>
      </div>
      {message ? <p role="status">{message}</p> : null}
    </PageShell>
  )
}
