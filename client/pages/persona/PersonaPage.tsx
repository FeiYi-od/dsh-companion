import type { JSX } from 'react'
import { AvatarArt } from '../../design-system/components/EmptyArt.tsx'
/**
 * 人设编辑页（目录 07.2）——**"边写边看见她"，不是把 API 响应摊在屏幕上**
 *
 * 布局：左写 / 右预览（sticky）。
 * 分层：稳定层（🔒 影响核心设定，保存需二次确认）· 成长层（可随时调整，直接存）· 世界书（搜索 + 抽屉）。
 *
 * 硬约束：
 *   - 字段只来自 `persona/detail`（
ormalizePersonaDetail` 负责归一化）；认不出的只进「更多字段」只读区；
 *   - 控件类型跟着数据走：字符串→输入、数字→number、日期→date、数组→标签输入、地点→下拉；
 *   - 校验与保存同一份规则（`validatePersona`）：失焦即时提示，有错禁用保存。
 */

import { useEffect, useMemo, useState } from 'react'
import { Button, Drawer, Notice, Panel } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import { WorldbookEditor } from './WorldbookEditor.tsx'
import type { AnyTransport } from '../../api/transport.ts'
import {
  DEPTH_LABELS,
  DISCLOSURE_LABELS,
  STAGE_LABELS,
  type FactDisclosure,
  type FactItem,
  type OccupationStage,
  SHARING_LABELS,
  buildSavePayload,
  createPersonaApi,
  errorFor,
  validatePersona,
  type Depth,
  type IdentityDraft,
  type InterestDraft,
  type PersonaDocument,
  type SharingPolicy,
  type WorldbookEntry,
  type SchedulePreview,
} from '../../api/persona.ts'

export interface PersonaPageProps {
  /** 面板传的是 `AnyTransport`；也兼容旧的 `{ transport }` 包装。 */
  readonly api?: AnyTransport | { readonly transport?: AnyTransport }
  readonly transport?: AnyTransport
}

type SaveState = { readonly kind: 'idle' } | { readonly kind: 'saving' } | { readonly kind: 'saved'; readonly message: string } | { readonly kind: 'error'; readonly message: string }

function resolveTransport(props: PersonaPageProps): AnyTransport | undefined {
  if (props.transport !== undefined) return props.transport
  const api = props.api
  if (api === undefined) return undefined
  if ('kind' in api && (api as AnyTransport).kind !== undefined) return api as AnyTransport
  return (api as { transport?: AnyTransport }).transport
}

/** 标签输入：数组字段一律用它，不要 JSON。 */
function TagInput({
  label,
  values,
  onChange,
  placeholder,
}: {
  readonly label: string
  readonly values: readonly string[]
  readonly onChange: (next: readonly string[]) => void
  readonly placeholder?: string
}) {
  const [draft, setDraft] = useState('')
  const commit = (): void => {
    const value = draft.trim()
    setDraft('')
    if (value.length === 0 || values.includes(value)) return
    onChange([...values, value])
  }
  return (
    <div className="dshc-field">
      <span className="dshc-field__label">{label}</span>
      <div className="dshc-tags">
        {values.map((value) => (
          <span key={value} className="dshc-tag">
            {value}
            <button type="button" className="dshc-tag__remove" aria-label={`删除 ${value}`} onClick={() => onChange(values.filter((item) => item !== value))}>
              ×
            </button>
          </span>
        ))}
        <input
          className="dshc-input dshc-tag__input"
          value={draft}
          placeholder={placeholder ?? '输入后回车添加'}
          aria-label={`${label}（回车添加）`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
            if (event.key === 'Backspace' && draft.length === 0 && values.length > 0) onChange(values.slice(0, -1))
          }}
          onBlur={commit}
        />
      </div>
    </div>
  )
}

/**
 * 事实行：一条事实 = 文本 + 「她什么时候会说」下拉 + 删除。
 *
 * 为什么必须有 disclosure："主动说 / 被问才说 / 只对信任的人说"是陪伴体验的核心差异，
 * 只存文本等于这个字段白存。
 */
function FactRows({
  label,
  facts,
  onChange,
  defaultDisclosure,
}: {
  readonly label: string
  readonly facts: readonly FactItem[]
  readonly onChange: (next: readonly FactItem[]) => void
  readonly defaultDisclosure: FactDisclosure
}) {
  return (
    <div className="dshc-field">
      <span className="dshc-field__label">{label}</span>
      <div className="dshc-stack">
        {facts.map((fact, index) => (
          <div key={fact.factId ?? `new-${index}`} className="dshc-fact-row">
            <textarea
              className="dshc-input"
              rows={2}
              style={{ resize: 'vertical' }}
              aria-label={`${label} ${index + 1}`}
              value={fact.text}
              onChange={(event) => onChange(facts.map((item, i) => (i === index ? { ...item, text: event.target.value } : item)))}
            />
            <div className="dshc-row">
              <label className="dshc-field__label">
                她什么时候会说
                <select
                  className="dshc-input"
                  aria-label={`${label} ${index + 1} 披露策略`}
                  value={fact.disclosure}
                  onChange={(event) => onChange(facts.map((item, i) => (i === index ? { ...item, disclosure: event.target.value as FactDisclosure } : item)))}
                >
                  {(Object.keys(DISCLOSURE_LABELS) as FactDisclosure[]).map((disclosure) => (
                    <option key={disclosure} value={disclosure}>
                      {DISCLOSURE_LABELS[disclosure]}
                    </option>
                  ))}
                </select>
              </label>
              <span className="dshc-grow" />
              <Button variant="ghost" size="sm" onClick={() => onChange(facts.filter((_, i) => i !== index))}>
                删除
              </Button>
            </div>
          </div>
        ))}
        <Button variant="secondary" size="sm" onClick={() => onChange([...facts, { text: '', disclosure: defaultDisclosure }])}>
          + 添加事实
        </Button>
      </div>
    </div>
  )
}

/**
 * 字段单元：**标签（小灰）在上 / 值（黑）在下**，读起来像人物档案而不是表单。
 * 值区里的 input/select 视觉上是文本（无边框），聚焦才出底部细线（CSS 见 components.css）。
 *
 * `hint` 不进版面：挂到 `title`（悬停可见），避免浅色小字堆满卡片。
 */
function Field({ label, required, error, hint, wide, children }: { readonly label: string; readonly required?: boolean; readonly error?: string; readonly hint?: string; readonly wide?: boolean; readonly children: JSX.Element | string | number | null | undefined }) {
  return (
    <label className={`dshc-field-cell${wide === true ? ' dshc-field-cell--wide' : ''}${error === undefined ? '' : ' dshc-field--invalid'}`} title={hint}>
      <span className="dshc-field-cell__label">
        {label}
        {required === true ? (
          <span className="dshc-field__required" aria-hidden="true">
            {' '}*
          </span>
        ) : null}
      </span>
      <span className="dshc-field-cell__value">
        {children}
        {error === undefined ? null : (
          <span className="dshc-field__error" role="alert">
            {error}
          </span>
        )}
      </span>
    </label>
  )
}

export function PersonaPage(props: PersonaPageProps) {
  const transport = resolveTransport(props)
  // **依赖必须是 transport 本身，不能是 `[]`**（2026-11-07 线上事故）。
  //
  // 之前写的是 `useMemo(..., [])`，注释还写着"api 只在挂载时绑一次"——
  // 但首帧的 `transport` 往往是 `undefined`（面板先渲染壳、再注入通道），
  // 于是 `personaApi` 被永久钉成 `undefined`：
  //   · 下面 `if (transport === undefined)` 为 false（transport 后来有值了），
  //     所以**不显示**"未配置数据通道"；
  //   · `useEffect` 里 `if (personaApi === undefined) return` → **一个请求都不发**；
  //   · 页面永远停在 loading 骨架 → 看起来就是"读取失败"。
  // NAS 实测表现：network 里只有 `providers/health`，`persona/detail` 从未出现。
  //
  // `createPersonaApi` 只是把 transport 包一层，重建成本可忽略；
  // 而 transport 本身是内联对象时引用每次都变 —— 那正好是我们想要的：跟着最新的走。
  const personaApi = useMemo(() => (transport === undefined ? undefined : createPersonaApi(transport)), [transport])

  const [document, setDocument] = useState<PersonaDocument | undefined>(undefined)
  const [identity, setIdentity] = useState<IdentityDraft | undefined>(undefined)
  const [interests, setInterests] = useState<readonly InterestDraft[]>([])
  const [worldbook, setWorldbook] = useState<readonly WorldbookEntry[]>([])
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set())
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [save, setSave] = useState<SaveState>({ kind: 'idle' })
  const [confirmingStable, setConfirmingStable] = useState(false)
  const [scheduleState, setScheduleState] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const [schedulePreview, setSchedulePreview] = useState<SchedulePreview | undefined>(undefined)
  const [search, setSearch] = useState('')
  const [editingEntry, setEditingEntry] = useState<WorldbookEntry | undefined>(undefined)
  const [revisions, setRevisions] = useState<readonly { revision?: number; savedAt?: string }[]>([])

  /*
   * 世界观草稿（右栏编辑器）。
   *
   * **为什么草稿和 `document` 分开**：世界观是一个几百行的 JSON 对象，
   * 每次按键都回写 `document` 会让左栏整个重渲染（人设表单也跟着抖）。
   * 草稿只在点「保存世界观」时提交，`dirty` 标记驱动保存条是否出现。
   */
  const [worldbookDraft, setWorldbookDraft] = useState<Record<string, unknown>>({})
  const [worldbookDirty, setWorldbookDirty] = useState(false)
  /** 重新拉一次 detail（保存成功后用，让预览和版本号跟着变）。 */
  const [reloadToken, setReloadToken] = useState(0)
  const reload = async (): Promise<void> => {
    setReloadToken((current) => current + 1)
  }

  useEffect(() => {
    if (personaApi === undefined) return
    let cancelled = false
    personaApi
      .detail()
      .then((doc) => {
        if (cancelled) return
        setDocument(doc)
        setIdentity(doc.identity)
        setInterests(doc.interests)
        setWorldbook(doc.worldbook)
        setWorldbookDraft(doc.worldbookFull ?? {})
        setWorldbookDirty(false)
        void personaApi.previewSchedule().then((preview) => {
          if (cancelled) return
          if (preview === undefined) {
            setScheduleState('unavailable')
          } else {
            setScheduleState('ready')
            setSchedulePreview(preview)
          }
        })
        void personaApi.revisions().then((list) => {
          if (!cancelled) setRevisions(list)
        })
      })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(String(cause).slice(0, 160))
      })
    return () => {
      cancelled = true
    }
  }, [personaApi, reloadToken])

  const validation = useMemo(() => (identity === undefined ? undefined : validatePersona(identity, interests, document?.places ?? [])), [identity, interests, document])

  if (transport === undefined) {
    return (
      <PageShell title="人设" purpose="唯一活动人设与世界书。" dataSource="persona/detail" dataState="unconfigured">
        <Panel title="人设" variant="read">
          <div className="dshc-empty">未配置数据通道：设置 globalThis.__DSHC_API_BASE__ 后重试。</div>
        </Panel>
      </PageShell>
    )
  }
  if (loadError !== undefined) {
    return (
      <PageShell title="人设" purpose="唯一活动人设与世界书。" dataSource="persona/detail" dataState="error">
        <Notice kind="danger" variant="inline" title="读取人设失败">
          {loadError}
        </Notice>
      </PageShell>
    )
  }
  if (document === undefined || identity === undefined || personaApi === undefined) {
    return (
      <PageShell title="人设" purpose="唯一活动人设与世界书。" dataSource="persona/detail" dataState="loading">
        <Panel title="人设" variant="plain" state="loading">
          <div className="dshc-skeleton" data-dshc-size="block" />
        </Panel>
      </PageShell>
    )
  }

  const occupationTitle = identity.occupation.title
  const validationResult = validation ?? { errors: [], valid: true, summary: '' }
  const patchIdentity = (patch: Partial<IdentityDraft>): void => setIdentity((current) => (current === undefined ? current : { ...current, ...patch }))
  const markTouched = (field: string): void => setTouched((current) => new Set(current).add(field))
  const liveError = (field: string): string | undefined => (touched.has(field) ? errorFor(validationResult, field) : undefined)

  const runSave = async (layer: 'stable' | 'growth'): Promise<void> => {
    setSave({ kind: 'saving' })
    try {
      const result = await personaApi.save(buildSavePayload(document, layer, { identity, interests }, layer === 'stable' ? `修改稳定层（${identity.fullName}）` : '修改成长层（兴趣）'))
      setDocument((current) => (current === undefined ? current : { ...current, revision: result.revision ?? current.revision }))
      setSave({ kind: 'saved', message: layer === 'stable' ? '稳定层已保存（影响她的核心设定）' : '成长层已保存' })
      void personaApi.revisions().then(setRevisions)
    } catch (cause) {
      setSave({ kind: 'error', message: String(cause).slice(0, 180) })
    }
  }

  const filteredEntries = worldbook.filter((entry) => search.trim() === '' || entry.title.includes(search.trim()) || entry.content.includes(search.trim()))

  return (
    <PageShell
      title="人设"
      purpose="决定她是谁的底色，与随日子生长的变化。"
      dataSource="persona/detail"
      dataState="ready"
      actions={<span className="dshc-read__meta">{document.revision === undefined ? '未知修订号' : `r${document.revision}`}{revisions.length > 0 ? ` · 历史 ${revisions.length} 个版本` : ''}</span>}
    >
      <div className="dshc-persona">
        <div className="dshc-persona__editor">
          <div className="dshc-persona__stable">
            <Panel icon={<span aria-hidden="true">🔒</span>} title="她是谁" subtitle="影响她的核心设定 · 保存需二次确认" variant="read">
              <div className="dshc-field-grid">
                <Field label="全名" required error={liveError('identity.fullName')}>
                  <input className="dshc-input" value={identity.fullName} onChange={(event) => patchIdentity({ fullName: event.target.value })} onBlur={() => markTouched('identity.fullName')} />
                </Field>
                <Field label="简称">
                  <input className="dshc-input" value={identity.shortName} onChange={(event) => patchIdentity({ shortName: event.target.value })} />
                </Field>
                <Field label="年龄" error={liveError('identity.age')}>
                  <input
                    className="dshc-input"
                    type="number"
                    inputMode="numeric"
                    value={identity.age ?? ''}
                    onChange={(event) => patchIdentity({ age: event.target.value === '' ? undefined : Number(event.target.value) })}
                    onBlur={() => markTouched('identity.age')}
                  />
                </Field>
                <Field label="生日" error={liveError('identity.birthday')}>
                  {/* `type="date"` 要求 YYYY-MM-DD，而人设里存的是 `11-19`（没有年份）。
                  用文本输入 + 格式提示，避免"浏览器显示空白但数据其实在"的假故障。 */}
                <input className="dshc-input" inputMode="numeric" placeholder="11-19" value={identity.birthday ?? ''} onChange={(event) => patchIdentity({ birthday: event.target.value === '' ? undefined : event.target.value })} onBlur={() => markTouched('identity.birthday')} />
                </Field>
                {/* 职业拆四格：只给一个文本框，改职位会把 单位/阶段/起始年 静默丢掉 */}
                <Field label="职位" required error={liveError('identity.occupation.title')}>
                  <input
                    className="dshc-input"
                    value={identity.occupation.title}
                    onChange={(event) => patchIdentity({ occupation: { ...identity.occupation, title: event.target.value } })}
                    onBlur={() => markTouched('identity.occupation.title')}
                  />
                </Field>
                <Field label="单位">
                  <input
                    className="dshc-input"
                    value={identity.occupation.organization}
                    onChange={(event) => patchIdentity({ occupation: { ...identity.occupation, organization: event.target.value } })}
                  />
                </Field>
                <Field label="阶段">
                  <select
                    className="dshc-input"
                    value={identity.occupation.stage}
                    onChange={(event) => patchIdentity({ occupation: { ...identity.occupation, stage: event.target.value as OccupationStage } })}
                  >
                    {(Object.keys(STAGE_LABELS) as OccupationStage[]).map((stage) => (
                      <option key={stage} value={stage}>
                        {STAGE_LABELS[stage]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="起始年" error={liveError('identity.occupation.sinceYear')}>
                  <input
                    className="dshc-input"
                    type="number"
                    inputMode="numeric"
                    min={1950}
                    max={new Date().getFullYear()}
                    value={identity.occupation.sinceYear ?? ''}
                    onChange={(event) => patchIdentity({ occupation: { ...identity.occupation, sinceYear: event.target.value === '' ? undefined : Number(event.target.value) } })}
                    onBlur={() => markTouched('identity.occupation.sinceYear')}
                  />
                </Field>
                <Field label="教育">
                  <input className="dshc-input" value={identity.education} onChange={(event) => patchIdentity({ education: event.target.value })} />
                </Field>
                <Field label="居住地" hint={document.places.length === 0 ? '世界书里还没有地点' : undefined} error={liveError('identity.residencePlaceId')}>
                  <select className="dshc-input" value={identity.residencePlaceId} onChange={(event) => patchIdentity({ residencePlaceId: event.target.value })} onBlur={() => markTouched('identity.residencePlaceId')}>
                    <option value="">（未设置）</option>
                    {document.places.map((place) => (
                      <option key={place.id} value={place.id}>
                        {place.title}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="一句话自述" required wide error={liveError('identity.selfDescription')}>
                  <textarea
                    className="dshc-input"
                    rows={4}
                    style={{ resize: 'vertical' }}
                    value={identity.selfDescription}
                    onChange={(event) => patchIdentity({ selfDescription: event.target.value })}
                    onBlur={() => markTouched('identity.selfDescription')}
                  />
                </Field>
              </div>

              <FactRows label="公开事实" facts={identity.publicFacts} onChange={(next) => patchIdentity({ publicFacts: next })} defaultDisclosure="on-ask" />
              <FactRows
                label="私密事实（只她与你知道）"
                facts={identity.privateFacts}
                onChange={(next) => patchIdentity({ privateFacts: next })}
                defaultDisclosure="trusted-only"
              />

              {document.extra.length === 0 ? null : (
                <details className="dshc-read" style={{ padding: 'var(--dshc-s-4)' }}>
                  <summary className="dshc-read__meta">更多字段（{document.extra.length} 项，只读）</summary>
                  <dl className="dshc-read__meta">
                    {document.extra.map((item) => (
                      <div key={item.key}>
                        {item.key}：{item.value}
                      </div>
                    ))}
                  </dl>
                </details>
              )}

              <div className="dshc-row">
                <Button variant="primary" size="sm" disabled={!validationResult.valid || save.kind === 'saving'} loading={save.kind === 'saving'} onClick={() => setConfirmingStable(true)}>
                  保存稳定层
                </Button>
                <span className="dshc-read__meta" role="status" aria-live="polite">
                  {validationResult.valid ? '可以保存' : validationResult.summary}
                </span>
              </div>
            </Panel>
          </div>

          <Panel icon={<span aria-hidden="true">✦</span>} title="她的兴趣" subtitle="可以随时调整 · 直接保存" variant="read">
            <div className="dshc-stack">
              {interests.map((interest, index) => (
                <div key={interest.interestId} className="dshc-interest-card">
                  <div className="dshc-row">
                    <input
                      className="dshc-input dshc-grow"
                      value={interest.name}
                      aria-label={`兴趣 ${index + 1} 名称`}
                      placeholder="兴趣名称（例如：日常整理与手工记录）"
                      onChange={(event) => setInterests((current) => current.map((item, i) => (i === index ? { ...item, name: event.target.value } : item)))}
                      onBlur={() => markTouched(`interest.${index}.name`)}
                    />
                    <select
                      className="dshc-input"
                      aria-label={`兴趣 ${index + 1} 深度`}
                      value={interest.depth}
                      onChange={(event) => setInterests((current) => current.map((item, i) => (i === index ? { ...item, depth: event.target.value as Depth } : item)))}
                    >
                      {(Object.keys(DEPTH_LABELS) as Depth[]).map((depth) => (
                        <option key={depth} value={depth}>
                          {DEPTH_LABELS[depth]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <textarea
                    className="dshc-input"
                    rows={2}
                    aria-label={`兴趣 ${index + 1} 做法`}
                    placeholder="怎么做（例如：每周至少三个晚上练补纸与托裱）"
                    value={interest.practice}
                    onChange={(event) => setInterests((current) => current.map((item, i) => (i === index ? { ...item, practice: event.target.value } : item)))}
                    onBlur={() => markTouched(`interest.${index}.practice`)}
                  />
                  <TagInput label="产物" values={interest.artifacts} onChange={(next) => setInterests((current) => current.map((item, i) => (i === index ? { ...item, artifacts: next } : item)))} />
                  <div className="dshc-row">
                    <label className="dshc-field__label">
                      分享策略
                      <select
                        className="dshc-input"
                        aria-label={`兴趣 ${index + 1} 分享策略`}
                        value={interest.sharingPolicy}
                        onChange={(event) => setInterests((current) => current.map((item, i) => (i === index ? { ...item, sharingPolicy: event.target.value as SharingPolicy } : item)))}
                      >
                        {(Object.keys(SHARING_LABELS) as SharingPolicy[]).map((policy) => (
                          <option key={policy} value={policy}>
                            {SHARING_LABELS[policy]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="dshc-grow" />
                    <Button variant="ghost" size="sm" onClick={() => setInterests((current) => current.filter((_, i) => i !== index))}>
                      删除
                    </Button>
                  </div>
                  {touched.has(`interest.${index}.practice`) && errorFor(validationResult, `interest.${index}.practice`) !== undefined ? (
                    <span className="dshc-field__error">{errorFor(validationResult, `interest.${index}.practice`)}</span>
                  ) : null}
                </div>
              ))}
              <div className="dshc-row">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    setInterests((current) => [
                      ...current,
                      { interestId: `interest-${Date.now().toString(36)}`, name: '', depth: 'steady', practice: '', artifacts: [], sharingPolicy: 'by-topic' },
                    ])
                  }
                >
                  + 添加兴趣
                </Button>
                <Button variant="primary" size="sm" disabled={!validationResult.valid} onClick={() => void runSave('growth')}>
                  保存成长层
                </Button>
                <span className="dshc-read__meta">成长层不需要二次确认</span>
              </div>
            </div>
          </Panel>

          <Panel icon={<span aria-hidden="true">▤</span>} title={`世界书（${worldbook.length} 条）`} subtitle="搜索后在抽屉里编辑" variant="read">
            <div className="dshc-row">
              <input className="dshc-input dshc-grow" placeholder="搜索标题或正文…" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="搜索世界书条目" />
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  const entry: WorldbookEntry = { entryId: `entry-${Date.now().toString(36)}`, title: '', kind: undefined, content: '', updatedAt: undefined }
                  setWorldbook((current) => [entry, ...current])
                  setEditingEntry(entry)
                }}
              >
                + 新增条目
              </Button>
            </div>
            <ul className="dshc-worldbook-list">
              {filteredEntries.map((entry) => (
                <li key={entry.entryId}>
                  <button type="button" className="dshc-worldbook-row" onClick={() => setEditingEntry(entry)}>
                    <span className="dshc-grow">
                      <strong>{entry.title.length > 0 ? entry.title : '（未命名条目）'}</strong>
                      <span className="dshc-read__meta"> {entry.kind ?? '未分类'}</span>
                    </span>
                    <span className="dshc-read__meta">{entry.updatedAt === undefined ? '' : `${entry.updatedAt.slice(5, 16).replace('T', ' ')} 修改`}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Panel>

          {/*
            * 名片 / 兴趣 / 日程预览（2026-11-09 补回）。
            *
            * 这三块原来在右栏，换 `WorldbookEditor` 时被移走，但**没落地到左栏** ——
            * 于是 `AvatarArt` / `scheduleState` / `schedulePreview` 全成了死代码，
            * 功能是真的丢了，而页面看起来一切正常（这才是最坏的那种）。
            *
            * 是 `tsconfig.client.json` 那套类型检查把它们揪出来的：
            * 三个 `TS6133 声明未使用` 直接指到这里。
            *
            * 现在放在左栏末尾是对的：它们属于「填完能立刻看到效果」的反馈区，
            * 不该占着唯一的右栏，但也不该消失。
            */}

          <Panel icon={<span aria-hidden="true">◍</span>} title="名片" subtitle="她在各处出现时的样子">
            <div className="dshc-kv">
              <div className="dshc-kv__item">
                <span className="dshc-kv__key">全名</span>
                <span className="dshc-kv__val">{identity.fullName.length > 0 ? identity.fullName : '（未填）'}</span>
              </div>
              <div className="dshc-kv__item">
                <span className="dshc-kv__key">日常称呼</span>
                <span className="dshc-kv__val">
                  {identity.shortName.length > 0 ? identity.shortName : '（未填）'}
                </span>
              </div>
              <div className="dshc-kv__item">
                <span className="dshc-kv__key">职业</span>
                <span className="dshc-kv__val">
                  {identity.occupation.title.length > 0 ? identity.occupation.title : '（未填）'}
                  {identity.occupation.organization.length > 0 ? ` · ${identity.occupation.organization}` : ''}
                </span>
              </div>
              <div className="dshc-kv__item">
                <span className="dshc-kv__key">年龄</span>
                <span className="dshc-kv__val">
                  {identity.age === undefined ? '（未填）' : `${String(identity.age)} 岁`}
                </span>
              </div>
              <div className="dshc-kv__item dshc-kv__item--link">
                <span className="dshc-kv__key">形象</span>
                <span className="dshc-kv__val">
                  <AvatarArt id="default" width={36} />
                </span>
              </div>
            </div>
          </Panel>

          <Panel
            icon={<span aria-hidden="true">✦</span>}
            title={`兴趣（${interests.length} 项）`}
            subtitle="日程里的「自由块」就从这里长出来"
          >
            {interests.length === 0 ? (
              <p className="dshc-read__body">还没有兴趣条目。填了之后，日程里才会出现属于她自己的时间。</p>
            ) : (
              <ul className="dshc-kv">
                {interests.slice(0, 8).map((interest) => (
                  <li key={interest.interestId} className="dshc-kv__item">
                    <span className="dshc-kv__key">{interest.name}</span>
                    <span className="dshc-kv__val">
                      {DEPTH_LABELS[interest.depth]}
                      {interest.practice.length > 0 ? ` · ${interest.practice}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel
            icon={<span aria-hidden="true">▦</span>}
            title="日程预览"
            subtitle={
              scheduleState === 'ready'
                ? '由人设推导出的三天，不是她的真实日程'
                : scheduleState === 'loading'
                  ? '正在推导…'
                  : '后端未提供预览'
            }
          >
            {scheduleState === 'unavailable' ? (
              <p className="dshc-read__body">
                这个版本的宿主没给日程预览接口。填完人设后，真实日程会在生活日程页生成。
              </p>
            ) : schedulePreview === undefined ? (
              <div className="dshc-skeleton" data-dshc-size="block" />
            ) : (
              <div className="dshc-stack">
                {schedulePreview.days.slice(0, 3).map((day) => (
                  <div key={day.date}>
                    <div className="dshc-read__meta">
                      {day.date}
                      {day.weekday === undefined ? '' : ` · ${day.weekday}`}
                    </div>
                    <ul className="dshc-kv">
                      {day.blocks.slice(0, 6).map((block) => (
                        <li key={block.blockId} className="dshc-kv__item">
                          <span className="dshc-kv__key">
                            {block.start}–{block.end}
                          </span>
                          <span className="dshc-kv__val">{block.title}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
                {/*
                  * 「这是预览」这条**必须显示**。
                  * 后端在响应里专门带了 `preview: true`，就是想让人看见这句 ——
                  * 不显示的话，用户会以为她已经按这个在过日子了。
                  */}
                <p className="dshc-read__meta">
                  预览：由人设推导，用于检查填写是否合理。真实日程由生活引擎换周时生成。
                </p>
              </div>
            )}
          </Panel>
        </div>

        <aside className="dshc-persona__preview" aria-label="世界观">
          {/*
           * 右栏从「预览卡片」换成**世界观编辑器**（2026-11-09）。
           *
           * 用户原话：「改完人设和世界观（分成两栏吧我感觉内容会不少）」。
           * 之前右栏是三张只读预览卡（名片 / 兴趣云 / 日程预览），而 `worldbook.json`
           * 的 14 个顶层字段一个都编辑不了 —— 世界观是日程内容的主要来源，却不能填。
           *
           * 名片 / 兴趣云 / 日程预览移到左栏末尾：它们仍是"填完能立刻看到效果"的反馈区，
           * 但不该占着唯一的右栏。
           */}
          <WorldbookEditor
            value={document.worldbookFull}
            onChange={(next) => {
              setWorldbookDraft(next)
            }}
            readOnly={document.worldbookFull === undefined}
          />
          {worldbookDirty ? (
            <div className="dshc-wb-savebar">
              <span className="dshc-read__meta">世界观有未保存的改动</span>
              <Button
                variant="primary"
                onClick={() => {
                  void (async () => {
                    /*
                     * 这里原先是 `if (result.ok)` —— 但 `personaApi.save` 返回的是
                     * `{ revision?: number }`，**根本没有 `ok` 字段**。
                     *
                     * 后果：条件恒为 false。保存其实成功了，但 dirty 标记不清、
                     * 页面也不 reload，用户看到的只是「点了保存没反应」。
                     *
                     * 现在按「不抛错即成功」判断：`save` 出错会走 catch。
                     */
                    try {
                      await personaApi.save({ worldbook: worldbookDraft })
                      setWorldbookDirty(false)
                      await reload()
                    } catch (cause) {
                      setSave({
                        kind: 'error',
                        message: cause instanceof Error ? cause.message : String(cause),
                      })
                    }
                  })()
                }}
              >
                保存世界观
              </Button>
            </div>
          ) : null}
        </aside>
      </div>

      <Drawer open={confirmingStable} title="确认修改「她是谁」" onClose={() => setConfirmingStable(false)} side="bottom">
        <div className="dshc-stack">
          <Notice kind="warn" variant="inline" title="这部分影响她的核心设定">
            改完后她会按新设定说话与行动；历史记忆不会被改写，但后续召回会按新人设解读。
          </Notice>
          <ul className="dshc-read__meta">
            <li>全名：{identity.fullName}</li>
            <li>年龄：{identity.age ?? '未填'}</li>
            <li>职业：{occupationTitle}</li>
            <li>自述：{identity.selfDescription}</li>
          </ul>
          <div className="dshc-row">
            <Button
              variant="danger"
              size="sm"
              onClick={() => {
                setConfirmingStable(false)
                void runSave('stable')
              }}
            >
              确认保存
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirmingStable(false)}>
              取消
            </Button>
          </div>
        </div>
      </Drawer>

      <Drawer open={editingEntry !== undefined} title="编辑世界书条目" onClose={() => setEditingEntry(undefined)} side="bottom">
        {editingEntry === undefined ? null : (
          <div className="dshc-stack">
            <Field label="标题">
              <input
                className="dshc-input"
                value={editingEntry.title}
                onChange={(event) => {
                  const next = { ...editingEntry, title: event.target.value }
                  setEditingEntry(next)
                  setWorldbook((current) => current.map((item) => (item.entryId === next.entryId ? next : item)))
                }}
              />
            </Field>
            <Field label="正文">
              <textarea
                className="dshc-input"
                rows={6}
                value={editingEntry.content}
                onChange={(event) => {
                  const next = { ...editingEntry, content: event.target.value }
                  setEditingEntry(next)
                  setWorldbook((current) => current.map((item) => (item.entryId === next.entryId ? next : item)))
                }}
              />
            </Field>
            <div className="dshc-row">
              <Button variant="primary" size="sm" onClick={() => setEditingEntry(undefined)}>
                保存
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setWorldbook((current) => current.filter((item) => item.entryId !== editingEntry.entryId))
                  setEditingEntry(undefined)
                }}
              >
                删除
              </Button>
            </div>
          </div>
        )}
      </Drawer>

      {save.kind === 'saved' || save.kind === 'error' ? (
        <Notice kind={save.kind === 'error' ? 'danger' : 'success'} variant="inline" title={save.kind === 'error' ? '保存失败' : '已保存'}>
          {save.message}
        </Notice>
      ) : null}
    </PageShell>
  )
}
