/**
 * 人设页 v2（2026-11-09 重构）。
 *
 * ## 和旧 `PersonaPage` 的区别
 *
 * ```
 * 旧：左栏 12 个输入框 + 右栏世界书编辑器
 *    —— 24 个字段只暴露 12 个；世界观挤在 24rem 宽的栏里
 * 新：左栏 7 组（按用户给的框架）+ 右栏「此刻的她」只读状态
 *    —— 世界观搬去独立的「世界观」导航项
 * ```
 *
 * ## 草稿模型
 *
 * 所有编辑先进本地 `draft`，点保存才写盘。**不做即时保存** ——
 * 人设是"她是谁"，改到一半就落盘等于让她中途变成另一个人。
 *
 * ## 右栏为什么是只读
 *
 * 那些进度（熟练度、热度、目标）是**生成器算的**。人能拖它们等于伪造事实。
 * 要改初始值就在左栏改，那是"起点"；右栏显示的是"此刻"。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'

import { Button, Notice, Panel, Progress } from '../../../design-system/components/index.ts'
import type { PersonaApi, PersonaDocument, PersonaV2 } from '../../../api/persona.ts'
import { personaSectionIcon } from '../../../design-system/components/persona-icons.tsx'
import { BiologySection, IdentitySection, PsychologySection } from './sections-basic.tsx'
import { ExpressionSection, InterestSection, ResourceSection, StorySection, type BackstoryDraft } from './sections-dynamic.tsx'
import { PersonaProfileCard } from './PersonaProfileCard.tsx'

interface Draft {
  readonly v2: PersonaV2
  readonly identity: {
    fullName: string
    shortName: string
    age: number | undefined
    birthday: string
    selfDescription: string
  }
  readonly backstory: readonly BackstoryDraft[]
  readonly catchphrases: readonly string[]
}

function draftOf(document: PersonaDocument): Draft {
  const stable = document.stable as Record<string, unknown>
  const identity = (stable['identity'] ?? {}) as Record<string, unknown>
  const growth = document.growth as Record<string, unknown>
  const expression = (growth['expression'] ?? {}) as Record<string, unknown>

  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

  return {
    v2: document.v2,
    identity: {
      fullName: text(identity['fullName']) || document.identity.fullName,
      shortName: text(identity['shortName']) || document.identity.shortName,
      age: typeof identity['age'] === 'number' ? identity['age'] : document.identity.age,
      // IdentityDraft.birthday 是 string | undefined（可能没填），归一成 ''
      birthday: text(identity['birthday']) || document.identity.birthday || '',
      selfDescription: text(identity['selfDescription']) || document.identity.selfDescription,
    },
    backstory: list(stable['backstory']).map((item) => {
      const event = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}
      return {
        ...event,
        summary: text(event['summary']),
        lastingEffect: text(event['lastingEffect']),
        behaviorTrace: text(event['behaviorTrace']),
      }
    }),
    catchphrases: list(expression['catchphrases']).map((item) => text(item)).filter((item) => item.length > 0),
  }
}

export interface PersonaPageV2Props {
  readonly api: PersonaApi
}

export function PersonaPageV2({ api }: PersonaPageV2Props): JSX.Element {
  const [document, setDocument] = useState<PersonaDocument | undefined>(undefined)
  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const [savedDraft, setSavedDraft] = useState<Draft | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | undefined>(undefined)
  const editorHeading = useRef<HTMLHeadingElement | null>(null)
  const previewHeading = useRef<HTMLHeadingElement | null>(null)
  /*
   * 迁移提示条（2026-11-09）。
   *
   * Argon 的建议：直接替换旧页面，但要在顶部给一条可关闭的提示，
   * 告诉用户「原来那 12 项设定已经自动迁进对应分组了」。
   * 没有这条提示，用户打开新页面看到 7 个折叠组、原来的输入框不见了，
   * 第一反应是「我的数据呢」。
   *
   * 只在**这次会话第一次打开**时出现（存 localStorage），不是每次。
   */
  const [showMigrate, setShowMigrate] = useState(false)

  const reload = useCallback(async (afterSave = false): Promise<void> => {
    setLoading(true)
    try {
      const next = await api.detail()
      const baseline = draftOf(next)
      setDocument(next)
      setDraft(baseline)
      setSavedDraft(baseline)
      setMessage(afterSave ? { kind: 'ok', text: '人设已保存。' } : undefined)
    } catch (cause) {
      setMessage(afterSave
        ? { kind: 'warn', text: '人设已保存，暂时无法刷新预览。' }
        : { kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    try {
      const KEY = 'dshc.persona.v2.migrated'
      if (window.localStorage.getItem(KEY) !== '1') setShowMigrate(true)
    } catch {
      /* 无痕模式拿不到 localStorage —— 那就干脆不显示，不猜 */
    }
  }, [])

  const dirty = useMemo(() => {
    if (savedDraft === undefined || draft === undefined) return false
    return JSON.stringify(savedDraft) !== JSON.stringify(draft)
  }, [savedDraft, draft])

  const patchV2 = useCallback((patch: Partial<PersonaV2>): void => {
    setDraft((prev) => (prev === undefined ? prev : { ...prev, v2: { ...prev.v2, ...patch } }))
  }, [])

  const patchIdentity = useCallback((patch: Partial<Draft['identity']>): void => {
    setDraft((prev) => (prev === undefined ? prev : { ...prev, identity: { ...prev.identity, ...patch } }))
  }, [])

  const save = useCallback(async (): Promise<void> => {
    if (draft === undefined || !dirty || saving) return
    setSaving(true)
    setMessage(undefined)
    try {
      /*
       * 补丁只带 **v2 + identity + backstory + expression.catchphrases** ——
       * 其它 stable/growth 字段（价值观、矛盾、temperament……）不在这里改，
       * 所以不带上去，`applyPersonaPatch` 只会动传进来的键。
       */
      await api.save({
        ...(draft.v2 === savedDraft?.v2 ? {} : { v2: draft.v2 as unknown as Record<string, unknown> }),
        identity: {
          ...(document?.stable.identity as unknown as Record<string, unknown>),
          fullName: draft.identity.fullName,
          shortName: draft.identity.shortName,
          ...(draft.identity.age === undefined ? {} : { age: draft.identity.age }),
          birthday: draft.identity.birthday,
          selfDescription: draft.identity.selfDescription,
        },
        ...(draft.backstory === savedDraft?.backstory ? {} : { backstory: draft.backstory }),
        expression: {
          ...((document?.growth.expression as unknown as Record<string, unknown>) ?? {}),
          catchphrases: [...draft.catchphrases],
        },
      })
      setSavedDraft(draft)
      await reload(true)
    } catch (cause) {
      setMessage({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setSaving(false)
    }
  }, [api, draft, document, dirty, saving, reload, savedDraft])

  if (loading && draft === undefined) {
    return <Panel title="人设" subtitle="读取中…">{null}</Panel>
  }

  if (draft === undefined) {
    return (
      <Panel title="人设" subtitle="读不到">
        <Notice kind="danger" title="读取失败">
          {message?.text ?? '后端没有返回人设数据。'}
          <div className="dshc-row" style={{ marginBlockStart: 'var(--dshc-s-2)' }}>
            <Button variant="secondary" onClick={() => void reload()}>
              重试
            </Button>
          </div>
        </Notice>
      </Panel>
    )
  }

  const v2 = draft.v2
  /*
   * document 这个变量名和全局 DOM 撞了 —— TS 在 JSX 里会把它当成
   * Document | undefined。起个别名避免歧义，也省掉一路的 optional chaining。
   */
  const live = document?.dynamic

  /*
   * NPC 关系行（2026-11-09 加）。
   *
   * 名字要从 worldbook.npcNetwork 取 —— dynamic-state.json 里只有 npcId，
   * 而面板上显示 
pc-he-yufen 对人类没有意义。名字缺了就用 id 兜底。
   */
  const npcRows = Object.entries(live?.npcs ?? {})
    .map(([npcId, axis]) => ({
      npcId,
      name: document?.npcNames[npcId] ?? npcId.replace(/^npc-/, ''),
      closeness: Math.round(axis.closeness),
      trend: axis.trend,
      trendLabel:
        axis.trend === 'improving'
          ? '在走近'
          : axis.trend === 'drifting'
            ? '在淡'
            : axis.trend === 'strained'
              ? '绷着'
              : '',
    }))
    /* 亲近度高的排前面 —— 用户最关心的是"谁最亲" */
    .sort((a, b) => b.closeness - a.closeness)

  return (
    <div className="dshc-pv2-layout">
      <div className="dshc-pv2">
        {/* ── 左栏：七组基座 ───────────────────────────────────────────── */}
        <div className="dshc-pv2__col">
          <header className="dshc-pv2-editor-head">
            <div>
              <h2 ref={editorHeading} tabIndex={-1}>人设基座</h2>
              <p>编辑档案、性格、爱好和生活起点</p>
            </div>
            <div className="dshc-pv2-editor-actions">
              <span className="dshc-pv2-draft-status" role="status" data-dirty={dirty}>
                {saving ? '正在保存' : dirty ? '有未保存的改动' : null}
              </span>
              <Button className="dshc-pv2-jump" variant="ghost" size="sm" onClick={() => previewHeading.current?.focus()}>
                查看名片
              </Button>
              <Button className="dshc-pv2-save" variant="primary" size="sm" loading={saving} disabled={!dirty || saving} onClick={() => void save()}>
                保存人设
              </Button>
            </div>
          </header>

          {showMigrate ? (
            <div className="dshc-pv2-migrate" role="status">
              <span className="dshc-grow">
                原有设定已迁入人设分组。居住地和人物关系可在「世界观」页编辑。
              </span>
              <button
                type="button"
                aria-label="知道了，不再提示"
                onClick={() => {
                  setShowMigrate(false)
                  try {
                    window.localStorage.setItem('dshc.persona.v2.migrated', '1')
                  } catch {
                    /* 同上，存不了就算了 */
                  }
                }}
              >
                ✕
              </button>
            </div>
          ) : null}

          {message === undefined ? null : (
            <Notice kind={message.kind === 'ok' ? 'success' : message.kind === 'warn' ? 'warn' : 'danger'}>{message.text}</Notice>
          )}

          <fieldset className="dshc-pv2-fields" disabled={saving}>
            <legend className="dshc-sr-only">人设设置</legend>
            <Pv2Card index={1} title="生理与基础档案" purpose="姓名、作息与身体节奏" defaultOpen>
              <BiologySection
                value={v2}
                onChange={patchV2}
                identity={draft.identity}
                onIdentityChange={patchIdentity}
              />
            </Pv2Card>

            <Pv2Card index={2} title="性格与心理模型" purpose="性格底色与情绪起伏">
              <PsychologySection value={v2} onChange={patchV2} />
            </Pv2Card>

            <Pv2Card index={3} title="身份与职业" purpose="日常身份与忙碌时段">
              <IdentitySection value={v2} onChange={patchV2} />
            </Pv2Card>

            <Pv2Card index={4} title="爱好与技能" purpose="喜欢的事与投入热情">
              <InterestSection value={v2} onChange={patchV2} />
            </Pv2Card>

            <Pv2Card index={5} title="经济与资源" purpose="生活开销与日常习惯">
              <ResourceSection value={v2} onChange={patchV2} />
            </Pv2Card>

            <Pv2Card index={6} title="履历与目标" purpose="过往印记与心愿清单">
              <StorySection
                value={v2}
                onChange={patchV2}
                backstory={draft.backstory}
                onBackstoryChange={(next) => {
                  setDraft((prev) => (prev === undefined ? prev : { ...prev, backstory: next }))
                }}
              />
            </Pv2Card>

            <Pv2Card index={7} title="表达与边界" purpose="说话语气与相处分寸">
              <ExpressionSection
                value={v2}
                onChange={patchV2}
                selfDescription={draft.identity.selfDescription}
                onSelfDescriptionChange={(next) => patchIdentity({ selfDescription: next })}
                catchphrases={draft.catchphrases}
                onCatchphrasesChange={(next) => {
                  setDraft((prev) => (prev === undefined ? prev : { ...prev, catchphrases: next }))
                }}
              />
            </Pv2Card>
          </fieldset>
        </div>

        {/* ── 右栏：此刻的她（只读）──────────────────────────────────────── */}
        <aside className="dshc-pv2__aside" aria-label="人设名片与状态">
          <PersonaProfileCard key={document?.personaId} api={api} heading={previewHeading}
            fullName={draft.identity.fullName} age={draft.identity.age} selfDescription={draft.identity.selfDescription}
            onEdit={() => editorHeading.current?.focus()} />
          <section className="dshc-pv2-live" aria-label="此刻的她">
            <h2 className="dshc-pv2__aside-title">此刻的她</h2>
            <p className="dshc-pv2__aside-note">身份、爱好和目标的进度随生活记录更新。</p>

            {v2.identities.length === 0 ? null : (
              <div className="dshc-pv2__stack">
                <span className="dshc-pv2__section-label">身份资历</span>
                {v2.identities.map((slot) => {
                  /*
                   * 当前值优先读 `dynamic`（结算出来的），没有就退回基座值。
                   * baseline 恒为基座值 —— 两者的差就是"这段日子长出来的"。
                   */
                  const current = live?.identities[slot.slotId]?.seniority
                  const title = live?.identities[slot.slotId]?.title ?? slot.title
                  return (
                    <Progress
                      key={slot.slotId}
                      label={title.length === 0 ? '（未命名身份）' : title}
                      value={current ?? slot.seniority}
                      baseline={slot.seniority}
                      tone="success"
                    />
                  )
                })}
              </div>
            )}

            {v2.interests.length === 0 ? null : (
              <div className="dshc-pv2__stack">
                <span className="dshc-pv2__section-label">爱好热度</span>
                {v2.interests.map((slot) => {
                  const current = live?.interests[slot.interestId]?.heat
                  return (
                    <Progress
                      key={slot.interestId}
                      label={slot.name}
                      value={current ?? slot.heat}
                      baseline={slot.heat}
                      tone="warmth"
                    />
                  )
                })}
              </div>
            )}

            {v2.goals.length === 0 ? null : (
              <div className="dshc-pv2__stack">
                <span className="dshc-pv2__section-label">目标进度</span>
                {v2.goals.map((goal) => (
                  (() => {
                    const current = live?.goals[goal.goalId]?.progress
                    const progress = current ?? goal.progress
                    return (
                      <Progress
                        key={goal.goalId}
                        label={goal.statement}
                        value={progress}
                        baseline={goal.progress}
                        tone={progress >= 100 ? 'success' : 'normal'}
                        {...(progress >= 100 ? { note: '已归档' } : {})}
                      />
                    )
                  })()
                ))}
              </div>
            )}

            {v2.identities.length === 0 && v2.interests.length === 0 && v2.goals.length === 0 ? (
              <p className="dshc-pv2__aside-note">
                还没有可展示的状态。先在左边填一个身份、一个爱好、一个目标，
                这里就会出现她随时间变化的痕迹。
              </p>
            ) : null}

            <div className="dshc-pv2__stack">
              <span className="dshc-pv2__section-label">生理节律</span>
              <Progress
                label="体能上限"
                value={v2.rhythm.stamina}
                tone="normal"
              />
              <p className="dshc-pv2__aside-note" style={{ margin: 0 }}>
                睡眠需求 {v2.rhythm.sleepNeedHours} 小时 ·{' '}
                {v2.chronotype === 'early'
                  ? '晨型人'
                  : v2.chronotype === 'night-owl'
                    ? '夜猫子'
                    : v2.chronotype === 'fragmented'
                      ? '碎片化睡眠'
                      : '规律作息'}
                {v2.rhythm.stamina < 50 ? ' · 连着干两小时就该歇了' : ''}
              </p>
            </div>

            {/*
              * 人际关系（2026-11-09 加）。
              *
              * 结算器从这天跑过的块推「见了谁」，按地点匹配算相处时长。
              * 之前这些数字只在 dynamic-state.json 里，面板上一个都看不到。
              *
              * 用列表不用进度条：右栏只有 22-26rem 宽，而 NPC 通常有 5-6 个 ——
              * 六条进度条会挤成一片色块，还不如一行一个人名加一句状态。
              */}
            {npcRows.length === 0 ? null : (
              <div className="dshc-pv2__stack">
                <span className="dshc-pv2__section-label">人际关系</span>
                {npcRows.map((row) => (
                  <div key={row.npcId} className="dshc-pv2__npc">
                    <span className="dshc-pv2__npc-name">{row.name}</span>
                    <span className="dshc-pv2__npc-value">{row.closeness}%</span>
                    <span className="dshc-pv2__npc-trend" data-trend={row.trend}>
                      {row.trendLabel}
                    </span>
                  </div>
                ))}
                <p className="dshc-pv2__aside-note" style={{ margin: 0 }}>
                  数值会随见面次数慢慢变 —— 久了不见会淡，起摩擦会绷。
                </p>
              </div>
            )}

            {/*
              * 最近变化（2026-11-09 加）。
              *
              * 这是 `dynamic-state.json` 里最近一天的结算记录。它回答的是
              * 「她这两天有什么不一样」—— 光看进度条的绝对值感受不到这件事。
              */}
            {live !== undefined && live.latestChanges.length > 0 ? (
              <div className="dshc-pv2__stack">
                <span className="dshc-pv2__section-label">
                  最近变化{live.latestDate.length > 0 ? ` · ${live.latestDate.slice(5)}` : ''}
                </span>
                <ul className="dshc-pv2__changes">
                  {live.latestChanges.map((change, index) => (
                    <li key={`${String(index)}-${change.because}`} className="dshc-pv2__change">
                      {change.because}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        </aside>
      </div>
    </div>
  )
}

/** 原生折叠分组，摘要按宽度换行。 */
function Pv2Card({
  index,
  title,
  purpose,
  defaultOpen,
  children,
}: {
  /** 1-7，用来取对应图标。 */
  readonly index: number
  readonly title: string
  readonly purpose: string
  readonly defaultOpen?: boolean
  readonly children: ReactNode
}): JSX.Element {
  return (
    <details className="dshc-pv2-card" open={defaultOpen}>
      <summary className="dshc-pv2-card__head">
        <span className="dshc-pv2-card__badge" aria-hidden="true">
          {personaSectionIcon(index)}
        </span>
        <span className="dshc-pv2-card__heading">
          <span className="dshc-pv2-card__title">{title}</span>
          <span className="dshc-pv2-card__purpose">{purpose}</span>
        </span>
      </summary>
      <div className="dshc-pv2-card__body">{children}</div>
    </details>
  )
}
