/**
 * 世界观页（WorldviewPage.tsx）
 *
 * 定位：独立于人设页的世界法则配置。人设页管"她是谁"，本页管"她所在的世界怎么运转"。
 *
 * ── 2026-11-08 重构：跨题材通用 ───────────────────────────────────────────
 *
 * 第一版只覆盖现代都市，用户指出要同时兼容奇幻/仙侠/古风/赛博/废土，
 * 于是改成题材基调（Genre）作为总开关：
 *   切「现代都市 + 无魔」→ 通讯默认手机微信、货币人民币、天气绑现实城市 API
 *   切「仙侠 + 高魔」    → 通讯默认传音玉简、货币灵石、天气改规则概率生成
 *
 * ── 2026-11-09 补顶层主干 + 换版式 ───────────────────────────────────────
 *
 * 用户原话：「最核心的设计是在表单最上方设一个『世界题材基调（Genre）』作为总开关，
 * 并将底下的字段从『现代专属名词』抽象成『跨题材通用底座』。」
 *
 * 上一版有「时区、时间流速、季节、地点列表」，缺的是**它们上面那一层**：
 * 这地方长什么样（区域风貌）、社会靠什么运转（社会底层结构）。
 * 这一版补上，并把版式从「左卡片列 + 右只读状态栏」改成三段式：
 *
 *   ┌──────────────────────────────────────────────────────┐
 *   │ ① 题材与法则基调（通栏总开关）                        │
 *   ├───────────────────────────┬──────────────────────────┤
 *   │ ② 区域风貌                │ ④ 空间尺度与社会秩序      │
 *   │ ③ 社会底层结构            │ ⑤ 经济、货币与物资        │
 *   │ ⑥ 时空、历法与天气        │ ⑦ 跨界通讯与「不见面」    │
 *   ├───────────────────────────┴──────────────────────────┤
 *   │ ⑧ 动态三件套：地点 / 事件 / 身边的人（横向三栏）      │
 *   └──────────────────────────────────────────────────────┘
 *
 * 为什么这样分：总开关必须**在最上面且通栏**（它改一切），
 * 主干（风貌/社会/时空）是"世界是什么"，法则（秩序/经济/通讯）是"世界怎么运作"，
 * 动态三件套是"世界正在发生什么"。三者性质不同，不该混在一条长列里。
 *
 * 画风与人设栏统一：卡片本体、折叠头 52px、玻璃底、`--pv2-*` 令牌全部复用
 * （见 `components.css` 的「世界观页」段，那里只写了**不同**的部分）。
 *
 * ── 为什么「不见面」不用硬规则 ───────────────────────────────────────────
 *
 * 那样容易聊出机械感。这里配的是她怎么想（认知阶段 + 主观态度）与她处在什么处境
 * （客观阻力），Bot 会自己组织说法，而不是复读"我不能见你"。
 */

import { useCallback, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react'
import { Button, CardList, Field, Input, Notice, Slider } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import type { PersonaApi } from '../../api/persona.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { worldviewSectionIcon } from '../../design-system/components/worldview-icons.tsx'
import {
  ADMIN_UNIT_LABEL, ALIGNMENT_LABEL, AWARENESS_LABEL, BELIEF_LABEL, BUILD_TONE_LABEL,
  CLIMATE_LABEL, DANGER_LABEL, DEFENSE_LABEL, EVENT_CATEGORY_LABEL, FLAVOR_TAG_BY_GENRE,
  FREQUENCY_LABEL, GENRE_LABEL, GENRE_PRESETS, INFO_CHANNEL_LABEL, MEDIUM_LABEL,
  MOBILITY_LABEL, NPC_STATE_LABEL, OBJECTIVE_LABEL, ORDER_LABEL, PLACE_CATEGORY_LABEL,
  PLACE_STATUS_LABEL, POWER_LABEL, POWER_SOURCE_LABEL, RELATION_LABEL, SCARCITY_LABEL,
  SEASON_LABEL, SETTLEMENT_LABEL, SUBJECTIVE_LABEL, TECH_LABEL, TERRAIN_LABEL,
  TRANSPORT_LABEL, WEATHER_LABEL, WORLDVIEW_DEFAULT, applyGenrePreset, normalizeWorldview,
  type BridgeMedium, type DangerLevel, type Genre, type MeetupAwareness, type MeetupDefense,
  type MeetupObjective, type MeetupSubjective, type NpcDynamics, type PlaceCategory,
  type PlaceDynamics, type PowerLevel, type Season, type SocialOrder, type TechLevel,
  type Transport, type WeatherMode, type WorldEvent, type WorldRelation, type WorldviewBase,
} from '../../design-system/worldview/worldview-schema.ts'

export interface WorldviewPageProps {
  readonly api: PersonaApi
}

/* ══════════════════════════════════════════════════════════════════════════
 * 小控件（只在本页用，所以不往 design-system 里搬）
 * ══════════════════════════════════════════════════════════════════════════ */

/** 一行「标签 + 控件 + 说明」。世界观的字段密度靠它撑住。 */
function Row({
  label,
  hint,
  children,
}: {
  readonly label: string
  readonly hint?: string
  readonly children: ReactNode
}): JSX.Element {
  return (
    <div className="dshc-wv-row">
      <span className="dshc-wv-row__label">{label}</span>
      <div className="dshc-wv-row__control">
        {children}
        {hint === undefined ? null : <span className="dshc-wv-row__hint">{hint}</span>}
      </div>
    </div>
  )
}

/** 二级标题（展开后才出现，把一格里的大块字段分段）。 */
function Sec({ children }: { readonly children: ReactNode }): JSX.Element {
  return <div className="dshc-wv-sec">{children}</div>
}

/** 下拉（原生 select，走 `.dshc-input` 的样式）。 */
function Pick<T extends string>({
  label,
  options,
  value,
  onChange,
  hint,
}: {
  readonly label: string
  readonly options: Readonly<Record<T, string>>
  readonly value: T
  readonly onChange: (next: T) => void
  readonly hint?: string
}): JSX.Element {
  return (
    <Row label={label} {...(hint === undefined ? {} : { hint })}>
      <select
        className="dshc-input"
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {(Object.keys(options) as T[]).map((key) => (
          <option key={key} value={key}>{options[key]}</option>
        ))}
      </select>
    </Row>
  )
}

/** 单行文本。 */
function Line({
  label,
  value,
  placeholder,
  hint,
  onChange,
}: {
  readonly label: string
  readonly value: string
  readonly placeholder?: string
  readonly hint?: string
  readonly onChange: (next: string) => void
}): JSX.Element {
  return (
    <Row label={label} {...(hint === undefined ? {} : { hint })}>
      <Input
        aria-label={label}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </Row>
  )
}

/** 逗号分隔的字符串数组（节庆、禁忌、传输限制、影响）。 */
function ListLine({
  label,
  values,
  placeholder,
  hint,
  onChange,
}: {
  readonly label: string
  readonly values: readonly string[]
  readonly placeholder?: string
  readonly hint?: string
  readonly onChange: (next: string[]) => void
}): JSX.Element {
  return (
    <Row label={label} {...(hint === undefined ? {} : { hint })}>
      <Input
        aria-label={label}
        value={values.join('、')}
        placeholder={placeholder}
        onChange={(event) =>
          onChange(event.target.value.split(/[、,，]/).map((s) => s.trim()).filter(Boolean))
        }
      />
    </Row>
  )
}

/** 多选 chip 组（稀缺资源、主观态度、客观阻力、应对策略）。 */
function MultiChips<T extends string>({
  label,
  options,
  value,
  onChange,
  hint,
}: {
  readonly label: string
  readonly options: Readonly<Record<T, string>>
  readonly value: readonly T[]
  readonly onChange: (next: T[]) => void
  readonly hint?: string
}): JSX.Element {
  const toggle = (key: T): void =>
    onChange(value.includes(key) ? value.filter((v) => v !== key) : [...value, key])
  return (
    <div className="dshc-pv2-chiprow">
      <span className="dshc-pv2-chiprow__label">{label}</span>
      <div className="dshc-pv2-chips" role="group" aria-label={label}>
        {(Object.keys(options) as T[]).map((key) => {
          const active = value.includes(key)
          return (
            <button
              key={key}
              type="button"
              className="dshc-pv2-chip"
              aria-pressed={active}
              data-active={active ? 'true' : undefined}
              onClick={() => toggle(key)}
            >
              {options[key]}
            </button>
          )
        })}
      </div>
      {hint === undefined ? null : <span className="dshc-pv2-chiprow__hint">{hint}</span>}
    </div>
  )
}

/**
 * 分组卡片。
 *
 * 为什么复用 `.dshc-pv2-card` 而不是自己写一套：用户要求"画风统一"。
 * 折叠头 52px、圆角 14/16px、玻璃底都是 `--pv2-*` 令牌定义的，
 * 自己再写一份必然漂移。
 *
 * 与人设卡的差别只有三处（都在 `.dshc-wv-card` 里）：
 *   ① 左侧 2px 色条（按 group 着色，滚动时能认出自己在哪一段）
 *   ② `badge` 放**图标**而不是圆圈数字（世界观八组的语义差异比人设大）
 *   ③ `purpose` 在窄屏会被省略号吃掉，所以它只写"这一组影响什么"
 */
function WvCard({
  index,
  badge,
  title,
  purpose,
  group,
  defaultOpen,
  children,
}: {
  readonly index: number
  /** 无障碍朗读用的序号文字（视觉上已被图标替代）。 */
  readonly badge: string
  readonly title: string
  readonly purpose: string
  /** 色条分组：主干 / 法则 / 动态。 */
  readonly group: 'bedrock' | 'law' | 'live'
  readonly defaultOpen?: boolean
  readonly children: ReactNode
}): JSX.Element {
  return (
    <details className="dshc-pv2-card dshc-wv-card" data-group={group} open={defaultOpen}>
      <summary className="dshc-pv2-card__head">
        <span className="dshc-pv2-card__badge">
          {worldviewSectionIcon(index)}
          <span className="dshc-sr-only">{badge}</span>
        </span>
        <span className="dshc-pv2-card__title">{title}</span>
        <span className="dshc-pv2-card__purpose">{purpose}</span>
      </summary>
      <div className="dshc-pv2-card__body">{children}</div>
    </details>
  )
}

/* ══════════════════════════════════════════════════════════════════════════
 * 页面
 * ══════════════════════════════════════════════════════════════════════════ */

export function WorldviewPage({ api }: WorldviewPageProps): JSX.Element {
  const [view, setView] = useState<WorldviewBase>(WORLDVIEW_DEFAULT)
  /**
   * 完整 worldbook 原文。
   *
   * 必须保留：worldbook.json 里还有 places / npcNetwork / rules / timeline /
   * careerTrack / livingSpace 等字段，本页只编辑"基座"那一小块。
   * 保存时合并回这份原文，不能整块替换 —— 否则一保存就把其他分区全删了。
   */
  const [full, setFull] = useState<Record<string, unknown>>({})
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | undefined>(undefined)

  const reload = useCallback(async (): Promise<void> => {
    try {
      const doc = await api.detail()
      const worldbook = (doc.worldbookFull ?? {}) as Record<string, unknown>
      setFull(worldbook)
      setView(normalizeWorldview(worldbook['worldview']))
      setDirty(false)
      setMessage(undefined)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '读取世界观失败')
    }
  }, [api])

  useEffect(() => {
    void reload()
  }, [reload])

  const patch = (next: Partial<WorldviewBase>): void => {
    setView((current) => ({ ...current, ...next }))
    setDirty(true)
  }

  /**
   * 切题材 = 总开关。
   *
   * `applyGenrePreset` 只覆盖"题材相关"的字段（风貌、社会底层、货币、媒介、
   * 天气、交通、秩序、关系），不动用户手填的（安全度、事件、地点、NPC、禁忌）。
   */
  const switchGenre = (genre: Genre): void => {
    setView((current) => applyGenrePreset(current, genre))
    setDirty(true)
  }

  const preset = GENRE_PRESETS[view.laws.genre]

  /**
   * 「不见面」效果预览。
   *
   * 用户填完一堆勾选项后最想知道"她到底会怎么说"。
   * 这里按当前配置拼一句示范台词 —— 不是硬编码回复，是让人一眼看出组合效果。
   */
  const preview = useMemo(() => {
    const { bridge, laws } = view
    const parts: string[] = []
    if (bridge.relation === 'parallel-modern') {
      parts.push('前几天我好奇在地图上搜过你说的那个地方，上面一片空白，连快递网点都查不到。')
    }
    if (bridge.relation === 'cross-realm') {
      parts.push(
        laws.genre === 'xianxia'
          ? '我试过用传音符寻你的方位，符纸烧完了都没有回响 —— 你大概不在这方天地里。'
          : '我翻遍了这卷旧纸，也找不到通往你那边的路。',
      )
    }
    if (bridge.subjective.includes('pure-confidant')) {
      parts.push('我们大概就像老旧古籍里夹着的两页错位残纸，凑巧能听见对方的声音。')
    }
    if (bridge.objective.includes('workplace-restricted')) {
      parts.push(
        laws.genre === 'xianxia'
          ? '丹房在内门后山，外门弟子都进不去，更别说外人了。'
          : '修复室在三楼，是内部库房区，门禁刷卡才能进。',
      )
    }
    if (bridge.objective.includes('family-shop-tied')) {
      parts.push('周末店里离不开我。')
    }
    if (parts.length === 0) return '（还没配置阻断理由，她会倾向于回避这个话题）'
    return parts.join('')
  }, [view])

  /**
   * 世界名片：把用户填的枚举拼成一段人话。
   *
   * 为什么值得做：用户填了二十个下拉，合上页面就忘了自己配的是什么世界。
   * 这一段是**推导**出来的（不是他填的原文），所以他一眼能看出"我配出来的
   * 世界到底长什么样"，配错了立刻发现。
   */
  const cardline = useMemo(() => {
    const { region, social, laws, time } = view
    const scarcity = social.scarcity.length === 0
      ? '什么都要争'
      : social.scarcity.map((k) => SCARCITY_LABEL[k]).join('、') + '最紧'
    return (
      `${GENRE_LABEL[laws.genre]}。` +
      `${TERRAIN_LABEL[region.terrain]}里的${SETTLEMENT_LABEL[region.settlement]}，` +
      `建筑多为${BUILD_TONE_LABEL[region.buildTone]}，${CLIMATE_LABEL[region.climateBand]}，归${ADMIN_UNIT_LABEL[region.adminUnit]}管。` +
      `说了算的是${POWER_SOURCE_LABEL[social.powerSource]}，往上走靠${MOBILITY_LABEL[social.mobility]}，${scarcity}。` +
      `人们${BELIEF_LABEL[social.belief]}，消息靠${INFO_CHANNEL_LABEL[social.infoChannel]}传。` +
      `现在是${time.eraLabel ?? '（未设纪年）'}的${SEASON_LABEL[view.phenology.season]}。`
    )
  }, [view])

  const save = async (): Promise<void> => {
    setSaving(true)
    setMessage(undefined)
    try {
      // 合并而不是替换：只写 worldview 一个键
      await api.save({ worldbook: { ...full, worldview: view } })
      setFull({ ...full, worldview: view })
      setDirty(false)
      setMessage('已保存。世界的规则变了，她的日程也会跟着变。')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  /* ── 动态三件套的增删改 ─────────────────────────────────────────────── */

  const addEvent = (): void =>
    patch({
      events: [
        ...view.events,
        { eventId: 'evt-' + Date.now().toString(36), category: 'municipal', title: '', progress: 0, durationDays: 7, impacts: [] },
      ],
    })
  const updateEvent = (id: string, next: Partial<WorldEvent>): void =>
    patch({ events: view.events.map((e) => (e.eventId === id ? { ...e, ...next } : e)) })
  const removeEvent = (id: string): void => patch({ events: view.events.filter((e) => e.eventId !== id) })

  const addPlace = (): void =>
    patch({ places: [...view.places, { placeId: '', status: 'normal', ambientTags: [] }] })
  const updatePlace = (i: number, next: Partial<PlaceDynamics>): void =>
    patch({ places: view.places.map((p, idx) => (idx === i ? { ...p, ...next } : p)) })
  const removePlace = (i: number): void => patch({ places: view.places.filter((_, idx) => idx !== i) })

  const addNpc = (): void =>
    patch({ npcs: [...view.npcs, { npcId: '', intimacy: 50, frequency: 'regular', state: 'normal' }] })
  const updateNpc = (i: number, next: Partial<NpcDynamics>): void =>
    patch({ npcs: view.npcs.map((n, idx) => (idx === i ? { ...n, ...next } : n)) })
  const removeNpc = (i: number): void => patch({ npcs: view.npcs.filter((_, idx) => idx !== i) })

  const flavorTags = FLAVOR_TAG_BY_GENRE[view.laws.genre]

  return (
    <PageShell
      title="世界观"
      purpose="勾勒她所处的时代、风物与生活秩序。"
      dataSource="worldbookFull（persona/detail）→ persona/save 的 worldbook 字段"
      ready={true}
      actions={
        <div className="dshc-wv-bar">
          {dirty ? <span className="dshc-wv-bar__dirty">有未保存的改动</span> : null}
          <Button variant="primary" size="sm" loading={saving} disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? '保存中…' : dirty ? '保存世界观' : '已保存'}
          </Button>
        </div>
      }
    >
      {message === undefined ? null : (
        <Notice kind={message.includes('失败') ? 'warn' : 'info'} variant="inline" title="状态">
          {message}
        </Notice>
      )}

      <div className="dshc-wv">
        {/* ══ ① 题材与法则基调：通栏总开关 ══════════════════════════════ */}
        <section className="dshc-wv-switch" aria-label="题材与法则基调">
          <div className="dshc-wv-switch__head">
            <span className="dshc-wv-switch__title">世界题材基调</span>
            <span className="dshc-wv-switch__note">
              总开关。切它，下面所有字段的预设跟着变 —— 通讯媒介、货币、天气、交通、秩序、风貌都会换一套。
              你手填的（安全度、事件、地点、人物、禁忌）不会被覆盖。
            </span>
          </div>

          <div className="dshc-wv-genres" role="group" aria-label="世界题材">
            {(Object.keys(GENRE_LABEL) as Genre[]).map((g) => (
              <button
                key={g}
                type="button"
                className="dshc-wv-genre"
                aria-pressed={view.laws.genre === g}
                onClick={() => switchGenre(g)}
              >
                <span className="dshc-wv-genre__dot" aria-hidden="true" />
                {GENRE_LABEL[g]}
              </button>
            ))}
          </div>

          <div className="dshc-wv-preset">
            <span className="dshc-wv-preset__label">当前预设</span>
            <span className="dshc-wv-preset__item">通讯 · {MEDIUM_LABEL[preset.medium]}</span>
            <span className="dshc-wv-preset__item">货币 · {preset.currency}</span>
            <span className="dshc-wv-preset__item">天气 · {WEATHER_LABEL[preset.weatherMode]}</span>
            <span className="dshc-wv-preset__item">交通 · {TRANSPORT_LABEL[preset.transport]}</span>
          </div>

          <div className="dshc-wv-grid2">
            <Pick
              label="超自然与能量法则"
              options={POWER_LABEL}
              value={view.laws.powerLevel}
              onChange={(next) => patch({ laws: { ...view.laws, powerLevel: next as PowerLevel } })}
              hint="无魔 = 按现实科学运转；高魔 = 灵气/魔法/义体融入日常"
            />
            <Pick
              label="核心科技与文明生产力"
              options={TECH_LABEL}
              value={view.laws.techLevel}
              onChange={(next) => patch({ laws: { ...view.laws, techLevel: next as TechLevel } })}
            />
          </div>

          <Line
            label="世界独有印记"
            value={view.laws.worldMark ?? ''}
            placeholder="例：灵气枯竭后的末法时代"
            hint="一句话补充该世界的特殊铁律 —— 生成器会把它当成不可违反的前提"
            onChange={(next) => patch({ laws: { ...view.laws, worldMark: next === '' ? undefined : next } })}
          />
        </section>

        {/* ══ 中段：左主干 / 右法则 ═════════════════════════════════════ */}
        <div className="dshc-wv__body">
          {/* ── 左栏：世界是什么 ─────────────────────────────────────── */}
          <div className="dshc-wv__col">
            {/* ② 区域风貌 */}
            <WvCard index={2} badge="②" title="区域风貌" purpose="脚下的风景与气息" group="bedrock" defaultOpen>
              <div className="dshc-wv-rows">
                <div className="dshc-wv-grid2">
                  <Pick
                    label="地形骨架"
                    options={TERRAIN_LABEL}
                    value={view.region.terrain}
                    onChange={(next) => patch({ region: { ...view.region, terrain: next } })}
                  />
                  <Pick
                    label="聚落形态"
                    options={SETTLEMENT_LABEL}
                    value={view.region.settlement}
                    onChange={(next) => patch({ region: { ...view.region, settlement: next } })}
                  />
                </div>
                <div className="dshc-wv-grid2">
                  <Pick
                    label="建筑与材质"
                    options={BUILD_TONE_LABEL}
                    value={view.region.buildTone}
                    onChange={(next) => patch({ region: { ...view.region, buildTone: next } })}
                  />
                  <Pick
                    label="气候带"
                    options={CLIMATE_LABEL}
                    value={view.region.climateBand}
                    onChange={(next) => patch({ region: { ...view.region, climateBand: next } })}
                    hint="决定天气生成器的概率基线"
                  />
                </div>
                <Pick
                  label="治理单元"
                  options={ADMIN_UNIT_LABEL}
                  value={view.region.adminUnit}
                  onChange={(next) => patch({ region: { ...view.region, adminUnit: next } })}
                  hint="这块地归谁管 —— 决定她遇到麻烦找谁、怕谁"
                />

                <Sec>感官层（生成器写环境描写时直接抄这三条）</Sec>
                <div className="dshc-wv-senses">
                  <label className="dshc-wv-sense">
                    <span className="dshc-wv-sense__label">气味</span>
                    <input
                      className="dshc-wv-sense__input"
                      aria-label="气味"
                      value={view.region.senses.smell ?? ''}
                      placeholder="潮气混着墨香"
                      onChange={(event) =>
                        patch({
                          region: {
                            ...view.region,
                            senses: { ...view.region.senses, smell: event.target.value === '' ? undefined : event.target.value },
                          },
                        })
                      }
                    />
                  </label>
                  <label className="dshc-wv-sense">
                    <span className="dshc-wv-sense__label">声音</span>
                    <input
                      className="dshc-wv-sense__input"
                      aria-label="声音"
                      value={view.region.senses.sound ?? ''}
                      placeholder="江水拍堤"
                      onChange={(event) =>
                        patch({
                          region: {
                            ...view.region,
                            senses: { ...view.region.senses, sound: event.target.value === '' ? undefined : event.target.value },
                          },
                        })
                      }
                    />
                  </label>
                  <label className="dshc-wv-sense">
                    <span className="dshc-wv-sense__label">光线</span>
                    <input
                      className="dshc-wv-sense__input"
                      aria-label="光线"
                      value={view.region.senses.light ?? ''}
                      placeholder="天光偏灰"
                      onChange={(event) =>
                        patch({
                          region: {
                            ...view.region,
                            senses: { ...view.region.senses, light: event.target.value === '' ? undefined : event.target.value },
                          },
                        })
                      }
                    />
                  </label>
                </div>

                <Line
                  label="风貌总述"
                  value={view.region.regionSummary ?? ''}
                  placeholder="例：临江的老城，雨多，石板路上常年湿着"
                  hint="留空就用上面几项拼；填了就以你写的为准"
                  onChange={(next) => patch({ region: { ...view.region, regionSummary: next === '' ? undefined : next } })}
                />

                <div className="dshc-pv2-chiprow">
                  <span className="dshc-pv2-chiprow__label">区域风貌标签（可多选）</span>
                  <div className="dshc-pv2-chips" role="group" aria-label="区域风貌标签">
                    {flavorTags.map((tag) => {
                      const active = view.flavorTags.includes(tag)
                      return (
                        <button
                          key={tag}
                          type="button"
                          className="dshc-pv2-chip"
                          aria-pressed={active}
                          data-active={active ? 'true' : undefined}
                          onClick={() =>
                            patch({
                              flavorTags: active
                                ? view.flavorTags.filter((t) => t !== tag)
                                : [...view.flavorTags, tag],
                            })
                          }
                        >
                          {tag}
                        </button>
                      )
                    })}
                  </div>
                  <span className="dshc-pv2-chiprow__hint">这批标签随题材换；已选中的不会被换掉</span>
                </div>
              </div>
            </WvCard>

            {/* ③ 社会底层结构 */}
            <WvCard index={3} badge="③" title="社会底层结构" purpose="城市的运转与规矩" group="bedrock">
              <div className="dshc-wv-rows">
                <Pick
                  label="权力来源"
                  options={POWER_SOURCE_LABEL}
                  value={view.social.powerSource}
                  onChange={(next) => patch({ social: { ...view.social, powerSource: next } })}
                  hint="谁说了算 —— 决定她遇到麻烦找谁、怕谁"
                />
                <Pick
                  label="阶层流动"
                  options={MOBILITY_LABEL}
                  value={view.social.mobility}
                  onChange={(next) => patch({ social: { ...view.social, mobility: next } })}
                  hint="她认命 / 她在拼 / 她随时可能掉下去 —— 三种心态台词完全不同"
                />
                <MultiChips
                  label="资源稀缺（可多选）"
                  options={SCARCITY_LABEL}
                  value={view.social.scarcity}
                  onChange={(next) => patch({ social: { ...view.social, scarcity: next } })}
                  hint="最紧的那样东西会反复出现在她的抱怨里"
                />
                <div className="dshc-wv-grid2">
                  <Pick
                    label="信仰与禁忌强度"
                    options={BELIEF_LABEL}
                    value={view.social.belief}
                    onChange={(next) => patch({ social: { ...view.social, belief: next } })}
                  />
                  <Pick
                    label="信息传播"
                    options={INFO_CHANNEL_LABEL}
                    value={view.social.infoChannel}
                    onChange={(next) => patch({ social: { ...view.social, infoChannel: next } })}
                  />
                </div>
                <ListLine
                  label="禁忌条目"
                  values={view.social.taboos}
                  placeholder="例：不可直呼长辈名讳、夜里不回头"
                  hint="写进生成器：这些事她绝不会主动提，被问到会绕开"
                  onChange={(next) => patch({ social: { ...view.social, taboos: next } })}
                />
                <Line
                  label="社会总述"
                  value={view.social.socialSummary ?? ''}
                  placeholder="例：明面上讲法治，实际上谁家有门路谁说话"
                  hint="留空就用上面几项拼"
                  onChange={(next) => patch({ social: { ...view.social, socialSummary: next === '' ? undefined : next } })}
                />
              </div>
            </WvCard>

            {/* ④ 时空、历法与天气 */}
            <WvCard index={4} badge="④" title="时空、历法与天气引擎" purpose="时间流向与天气变化" group="bedrock">
              <div className="dshc-wv-rows">
                <div className="dshc-wv-grid2">
                  <Line
                    label="纪年显示名"
                    value={view.time.eraLabel ?? ''}
                    placeholder="例：大盛朝 永和十二年"
                    hint="如「公元 2026 年」「星历 704 年」"
                    onChange={(next) => patch({ time: { ...view.time, eraLabel: next === '' ? undefined : next } })}
                  />
                  <Pick
                    label="时间对齐"
                    options={ALIGNMENT_LABEL}
                    value={view.time.alignment}
                    onChange={(next) => patch({ time: { ...view.time, alignment: next } })}
                  />
                </div>
                <div className="dshc-wv-grid2">
                  <Pick
                    label="天气生成"
                    options={WEATHER_LABEL}
                    value={view.time.weatherMode}
                    onChange={(next) => patch({ time: { ...view.time, weatherMode: next as WeatherMode } })}
                  />
                  {view.time.weatherMode === 'real-api' ? (
                    <Line
                      label="绑定现实城市"
                      value={view.time.weatherProxyCity ?? ''}
                      placeholder="例：江西九江"
                      hint="直接拉它的阴晴雨雪"
                      onChange={(next) => patch({ time: { ...view.time, weatherProxyCity: next === '' ? undefined : next } })}
                    />
                  ) : (
                    <Line
                      label="气候模板"
                      value={view.time.climateTemplate ?? ''}
                      placeholder="例：四季如春的灵山"
                      hint="系统按概率 roll 每日天气与特殊天象"
                      onChange={(next) => patch({ time: { ...view.time, climateTemplate: next === '' ? undefined : next } })}
                    />
                  )}
                </div>

                <Row label="现实节假日" hint="都市题材用；异世界关掉，改用下面的节庆">
                  <Button
                    variant={view.time.syncRealHolidays ? 'primary' : 'secondary'}
                    size="sm"
                    aria-pressed={view.time.syncRealHolidays}
                    onClick={() => patch({ time: { ...view.time, syncRealHolidays: !view.time.syncRealHolidays } })}
                  >
                    {view.time.syncRealHolidays ? '已同步现实法定节假日' : '同步现实法定节假日'}
                  </Button>
                </Row>

                <ListLine
                  label="节庆与天象"
                  values={view.time.festivals}
                  placeholder={view.laws.genre === 'modern-urban' ? '例：春节、中秋、梅雨季' : '例：上元灯会、宗门大比、百年血月潮汐'}
                  onChange={(next) => patch({ time: { ...view.time, festivals: next } })}
                />

                <Sec>季节与物候</Sec>
                <Row label="季节">
                  <div className="dshc-pv2-chips" role="radiogroup" aria-label="季节">
                    {(Object.keys(SEASON_LABEL) as Season[]).map((s) => (
                      <button
                        key={s}
                        type="button"
                        role="radio"
                        aria-checked={view.phenology.season === s}
                        className="dshc-pv2-chip"
                        data-active={view.phenology.season === s ? 'true' : undefined}
                        onClick={() => patch({ phenology: { ...view.phenology, season: s } })}
                      >
                        {SEASON_LABEL[s]}
                      </button>
                    ))}
                  </div>
                </Row>
                <Slider
                  label="物候进度"
                  value={view.phenology.progress}
                  unit="%"
                  poles={{ low: '季初', high: '季末' }}
                  hint="驱动生成器在日程里加入环境描写（「天黑得早了」「灵雾起来了」）"
                  onChange={(next) => patch({ phenology: { ...view.phenology, progress: next } })}
                />
              </div>
            </WvCard>
          </div>

          {/* ── 右栏：世界怎么运作 ───────────────────────────────────── */}
          <div className="dshc-wv__col">
            {/* ⑤ 空间尺度与社会秩序 */}
            <WvCard index={5} badge="⑤" title="空间尺度与社会秩序" purpose="生活半径与日常安宁" group="law">
              <div className="dshc-wv-rows">
                <Line
                  label="核心舞台"
                  value={view.society.stageName ?? ''}
                  placeholder="例：修真宗门青云宗外门"
                  hint="如「江南临江老城」「夜之城下层街区」"
                  onChange={(next) => patch({ society: { ...view.society, stageName: next === '' ? undefined : next } })}
                />
                <Pick
                  label="统治法则"
                  options={ORDER_LABEL}
                  value={view.society.order}
                  onChange={(next) => patch({ society: { ...view.society, order: next as SocialOrder } })}
                />
                <Pick
                  label="危险源"
                  options={DANGER_LABEL}
                  value={view.society.danger}
                  onChange={(next) => patch({ society: { ...view.society, danger: next as DangerLevel } })}
                />
                <Pick
                  label="交通方式"
                  options={TRANSPORT_LABEL}
                  value={view.society.transport}
                  onChange={(next) => patch({ society: { ...view.society, transport: next as Transport } })}
                />
                <Slider
                  label="安全度"
                  value={view.society.safety}
                  unit="%"
                  poles={{ low: '步步惊心', high: '夜不闭户' }}
                  onChange={(n) => patch({ society: { ...view.society, safety: n } })}
                />
                <Slider
                  label="生活节奏"
                  value={view.society.pace}
                  unit="%"
                  poles={{ low: '慢节奏安逸', high: '高压内卷' }}
                  onChange={(n) => patch({ society: { ...view.society, pace: n } })}
                />
                <Slider
                  label="人情冷暖"
                  value={view.society.anonymity}
                  unit="%"
                  poles={{ low: '熟人社会', high: '原子化陌生' }}
                  onChange={(n) => patch({ society: { ...view.society, anonymity: n } })}
                />
              </div>
            </WvCard>

            {/* ⑥ 经济、货币与物资 */}
            <WvCard index={6} badge="⑥" title="经济、货币与物资基准" purpose="市井物价与生活基准" group="law">
              <div className="dshc-wv-rows">
                <Line
                  label="流通货币"
                  value={view.economy.currency}
                  hint={'当前题材推荐：' + preset.currency}
                  onChange={(next) => patch({ economy: { ...view.economy, currency: next } })}
                />
                <Line
                  label="购买力基准"
                  value={view.economy.priceAnchor ?? ''}
                  placeholder={preset.priceAnchor}
                  hint="一句话锚定物价 —— 生成器算花费时按它换算"
                  onChange={(next) => patch({ economy: { ...view.economy, priceAnchor: next === '' ? undefined : next } })}
                />
              </div>
            </WvCard>

            {/* ⑦ 跨界通讯与不见面协议 */}
            <WvCard index={7} badge="⑦" title="跨界通讯与「不见面」协议" purpose="两个世界相连的方式" group="law">
              <div className="dshc-wv-rows">
                <Notice kind="info" variant="inline" title="为什么不用「禁止见面」的指令">
                  硬规则会让对话变机械。这里配的是她怎么想（认知阶段）与她处在什么处境（客观阻力），
                  Bot 会自己组织出自然的说法。
                </Notice>

                <Pick
                  label="与现实的关系"
                  options={RELATION_LABEL}
                  value={view.bridge.relation}
                  onChange={(next) => patch({ bridge: { ...view.bridge, relation: next as WorldRelation } })}
                />
                <Pick
                  label="她以为在用"
                  options={Object.fromEntries(preset.mediumOptions.map((m) => [m, MEDIUM_LABEL[m]])) as Record<BridgeMedium, string>}
                  value={view.bridge.medium}
                  onChange={(next) => patch({ bridge: { ...view.bridge, medium: next as BridgeMedium } })}
                  hint="选项随题材变化"
                />
                <ListLine
                  label="传输限制"
                  values={view.bridge.limits}
                  placeholder="例：仅限文字/语音/图片流、无法发送实时定位"
                  onChange={(next) => patch({ bridge: { ...view.bridge, limits: next } })}
                />
                <Line
                  label="信号波动"
                  value={view.bridge.signalFluctuation ?? ''}
                  placeholder="例：她进地下库房时消息会延迟半小时"
                  hint="绑定天气或特殊地点"
                  onChange={(next) =>
                    patch({ bridge: { ...view.bridge, signalFluctuation: next === '' ? undefined : next } })
                  }
                />

                <Sec>她的认知</Sec>
                <Row label="认知阶段" hint={AWARENESS_LABEL[view.bridge.awareness]}>
                  <div className="dshc-pv2-chips" role="radiogroup" aria-label="认知阶段">
                    {([
                      ['unaware', 'A 浑然不觉'],
                      ['aware', 'B 察觉异常'],
                      ['accepted', 'C 默契接纳'],
                    ] as const).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="radio"
                        aria-checked={view.bridge.awareness === key}
                        className="dshc-pv2-chip"
                        data-active={view.bridge.awareness === key ? 'true' : undefined}
                        onClick={() => patch({ bridge: { ...view.bridge, awareness: key as MeetupAwareness } })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </Row>

                <MultiChips
                  label="主观态度（她的说法）"
                  options={SUBJECTIVE_LABEL}
                  value={view.bridge.subjective}
                  onChange={(next) => patch({ bridge: { ...view.bridge, subjective: next as MeetupSubjective[] } })}
                  hint="可多选，组合成她拒绝奔现时的说辞"
                />
                <MultiChips
                  label="客观阻力（她的处境）"
                  options={OBJECTIVE_LABEL}
                  value={view.bridge.objective}
                  onChange={(next) => patch({ bridge: { ...view.bridge, objective: next as MeetupObjective[] } })}
                  hint="可多选，解释她为什么离不开"
                />
                <MultiChips
                  label="强行奔现时的应对（强度递增）"
                  options={DEFENSE_LABEL}
                  value={view.bridge.defense}
                  onChange={(next) => patch({ bridge: { ...view.bridge, defense: next as MeetupDefense[] } })}
                />
                <Field label="奔现解锁阈值（天）" hint="留空 = 永不解锁（默认）">
                  {({ inputId, describedBy }) => (
                    <Input
                      id={inputId}
                      aria-describedby={describedBy}
                      type="number"
                      min={0}
                      value={view.bridge.unlockAfterDays ?? ''}
                      placeholder="留空 = 永不解锁"
                      onChange={(event) =>
                        patch({
                          bridge: {
                            ...view.bridge,
                            unlockAfterDays: event.target.value === '' ? null : Number(event.target.value),
                          },
                        })
                      }
                    />
                  )}
                </Field>

                <div className="dshc-read">
                  <p className="dshc-read__meta">效果预览（按当前配置，她大概会这样说）</p>
                  <p className="dshc-read__body">{preview}</p>
                </div>
              </div>
            </WvCard>
          </div>
        </div>

        {/* ══ 世界名片（推导出来的一段人话）════════════════════════════ */}
        <div className="dshc-wv-cardline">
          <span className="dshc-wv-cardline__label">这个世界现在长这样（按你填的推导，不是你写的原文）</span>
          <p className="dshc-wv-cardline__text">{cardline}</p>
        </div>

        {/* ══ ⑧ 动态三件套：横向三栏 ═══════════════════════════════════ */}
        <div className="dshc-wv-live">
          <WvCard index={8} badge="⑧" title={'地点动态（' + String(view.places.length) + ' 处）'} purpose="常去的角落与去处" group="live">
            {view.places.length === 0 ? (
              <div className="dshc-empty">
                <EmptyArt id="worldview" />
                还没有配置地点动态。地点本身在 worldbook.json 的 places 里，这里只加「分类」「状态」和「氛围」
              </div>
            ) : (
              <CardList
                label="地点动态"
                items={view.places}
                keyOf={(place, index) => place.placeId + '-' + String(index)}
                titleOf={(place) => place.placeId || '（未命名地点）'}
                subtitleOf={(place) => PLACE_CATEGORY_LABEL[place.category ?? 'home'] + ' · ' + PLACE_STATUS_LABEL[place.status]}
                onAdd={addPlace}
                addLabel="+ 添加地点"
                removeLabel="删除这条"
                onRemove={(_place, index) => removePlace(index)}
                emptyText="还没有地点动态。"
                renderItem={(place, index) => (
                  <>
                    <Line
                      label="地点 ID"
                      value={place.placeId}
                      placeholder="例：museum-lab-3"
                      hint="对应 worldbook.json 的 placeId"
                      onChange={(next) => updatePlace(index, { placeId: next })}
                    />
                    <Pick
                      label="分类"
                      options={PLACE_CATEGORY_LABEL}
                      value={place.category ?? 'home'}
                      onChange={(next) => updatePlace(index, { category: next as PlaceCategory })}
                    />
                    <Pick
                      label="状态"
                      options={PLACE_STATUS_LABEL}
                      value={place.status}
                      onChange={(next) => updatePlace(index, { status: next as PlaceDynamics['status'] })}
                    />
                    <ListLine
                      label="氛围标签"
                      values={place.ambientTags}
                      placeholder="例：潮湿墨香、市井嘈杂"
                      hint="供生成器写环境描写"
                      onChange={(next) => updatePlace(index, { ambientTags: next })}
                    />
                  </>
                )}
              />
            )}
          </WvCard>

          <WvCard index={8} badge="⑧" title={'世界动态（' + String(view.events.length) + ' 条）'} purpose="正在发生的新鲜事" group="live">
            {view.events.length === 0 ? (
              <div className="dshc-empty">还没有正在发生的事。加一条试试，比如「南街集市路面翻修（30%）」</div>
            ) : (
              <CardList
                label="世界动态"
                items={view.events}
                keyOf={(event) => event.eventId}
                titleOf={(event) => event.title || '（未命名事件）'}
                subtitleOf={(event) => EVENT_CATEGORY_LABEL[event.category] + ' · ' + String(event.progress) + '%'}
                onAdd={addEvent}
                addLabel="+ 添加事件"
                removeLabel="删除这条"
                onRemove={(event) => removeEvent(event.eventId)}
                emptyText="还没有正在发生的事。"
                renderItem={(event) => (
                  <>
                    <Pick
                      label="分类"
                      options={EVENT_CATEGORY_LABEL}
                      value={event.category}
                      onChange={(next) => updateEvent(event.eventId, { category: next as WorldEvent['category'] })}
                    />
                    <Line
                      label="标题"
                      value={event.title}
                      placeholder="例：南街集市老街路面翻修"
                      onChange={(next) => updateEvent(event.eventId, { title: next })}
                    />
                    <Row label="持续天数">
                      <Input
                        aria-label="持续天数"
                        type="number"
                        min={1}
                        value={event.durationDays}
                        onChange={(e) => updateEvent(event.eventId, { durationDays: Number(e.target.value) })}
                      />
                    </Row>
                    <Slider
                      label="进度"
                      value={event.progress}
                      unit="%"
                      poles={{ low: '刚开始', high: '快结束' }}
                      onChange={(next) => updateEvent(event.eventId, { progress: next })}
                    />
                    <ListLine
                      label="自动影响"
                      values={event.impacts}
                      placeholder="例：去旧书摊通勤+10分钟、聊天时抱怨施工吵闹"
                      hint="写进日程/话题的具体后果"
                      onChange={(next) => updateEvent(event.eventId, { impacts: next })}
                    />
                  </>
                )}
              />
            )}
          </WvCard>

          <WvCard index={8} badge="⑧" title={'身边的人（' + String(view.npcs.length) + ' 位）'} purpose="她身边熟识的人" group="live">
            {view.npcs.length === 0 ? (
              <div className="dshc-empty">还没有配置人物动态。人物本身在 worldbook.json 的 npcNetwork 里</div>
            ) : (
              <CardList
                label="身边的人"
                items={view.npcs}
                keyOf={(npc, index) => npc.npcId + '-' + String(index)}
                titleOf={(npc) => npc.npcId || '（未命名人物）'}
                subtitleOf={(npc) => NPC_STATE_LABEL[npc.state] + ' · 亲密 ' + String(npc.intimacy)}
                onAdd={addNpc}
                addLabel="+ 添加人物"
                removeLabel="删除这条"
                onRemove={(_npc, index) => removeNpc(index)}
                emptyText="还没有人物动态。"
                renderItem={(npc, index) => (
                  <>
                    <Line
                      label="人物 ID"
                      value={npc.npcId}
                      placeholder="例：npc-ah-he"
                      hint="对应 worldbook.json 的 npcId"
                      onChange={(next) => updateNpc(index, { npcId: next })}
                    />
                    <Pick
                      label="联络频率"
                      options={FREQUENCY_LABEL}
                      value={npc.frequency}
                      onChange={(next) => updateNpc(index, { frequency: next as NpcDynamics['frequency'] })}
                    />
                    <Pick
                      label="状态"
                      options={NPC_STATE_LABEL}
                      value={npc.state}
                      onChange={(next) => updateNpc(index, { state: next as NpcDynamics['state'] })}
                    />
                    <Slider
                      label="亲密度"
                      value={npc.intimacy}
                      unit="%"
                      poles={{ low: '生疏', high: '亲密' }}
                      onChange={(next) => updateNpc(index, { intimacy: next })}
                    />
                  </>
                )}
              />
            )}
          </WvCard>
        </div>

        {/* ══ 右栏摘要（宽屏时才显示，窄屏已折进上面的卡片）══════════ */}
        <aside className="dshc-wv-aside">
          <h3 className="dshc-wv-aside__title">这个世界的底色</h3>
          <p className="dshc-wv-aside__note">
            左边填的每一项都会立刻反映在这里。这是生成器读到的「世界规则摘要」。
          </p>

          <div className="dshc-wv-sum">
            <span className="dshc-wv-sum__label">题材与法则</span>
            <p className="dshc-wv-sum__value">
              {GENRE_LABEL[view.laws.genre]} · {POWER_LABEL[view.laws.powerLevel]} · {TECH_LABEL[view.laws.techLevel]}
            </p>
          </div>

          <div className="dshc-wv-sum">
            <span className="dshc-wv-sum__label">区域风貌</span>
            <p className="dshc-wv-sum__value">
              {TERRAIN_LABEL[view.region.terrain]} · {SETTLEMENT_LABEL[view.region.settlement]}
              <br />
              {BUILD_TONE_LABEL[view.region.buildTone]} · {CLIMATE_LABEL[view.region.climateBand]}
              <br />
              {ADMIN_UNIT_LABEL[view.region.adminUnit]}
            </p>
          </div>

          <div className="dshc-wv-sum">
            <span className="dshc-wv-sum__label">社会底层</span>
            <p className="dshc-wv-sum__value">
              {POWER_SOURCE_LABEL[view.social.powerSource]}说了算 · 靠{MOBILITY_LABEL[view.social.mobility]}
              <br />
              {view.social.scarcity.length === 0
                ? '（未设稀缺资源）'
                : view.social.scarcity.map((k) => SCARCITY_LABEL[k]).join('、') + ' 最紧'}
              <br />
              {BELIEF_LABEL[view.social.belief]} · 消息走{INFO_CHANNEL_LABEL[view.social.infoChannel]}
            </p>
          </div>

          <div className="dshc-wv-sum">
            <span className="dshc-wv-sum__label">时空与天气</span>
            <p className="dshc-wv-sum__value">
              {view.time.eraLabel ?? '（未设纪年）'} · {SEASON_LABEL[view.phenology.season]} {String(view.phenology.progress)}%
              <br />
              {WEATHER_LABEL[view.time.weatherMode]}
              {view.time.weatherMode === 'real-api' && view.time.weatherProxyCity !== undefined
                ? '（' + view.time.weatherProxyCity + '）'
                : ''}
            </p>
          </div>

          <div className="dshc-wv-sum">
            <span className="dshc-wv-sum__label">社会与秩序</span>
            <p className="dshc-wv-sum__value">
              {view.society.stageName ?? '（未设舞台）'}
              <br />
              {ORDER_LABEL[view.society.order]} · {TRANSPORT_LABEL[view.society.transport]}
            </p>
          </div>

          <div className="dshc-wv-sum">
            <span className="dshc-wv-sum__label">经济基准</span>
            <p className="dshc-wv-sum__value">
              {view.economy.currency}
              {view.economy.priceAnchor === undefined ? '' : ' · ' + view.economy.priceAnchor}
            </p>
          </div>

          <div className="dshc-wv-sum">
            <span className="dshc-wv-sum__label">通讯与阻断</span>
            <p className="dshc-wv-sum__value">
              {MEDIUM_LABEL[view.bridge.medium]}
              <br />
              {RELATION_LABEL[view.bridge.relation]}
            </p>
            <p className="dshc-wv-sum__value" style={{ fontStyle: 'italic' }}>
              「{preview}」
            </p>
          </div>

          {view.events.length === 0 && view.places.length === 0 && view.npcs.length === 0 ? (
            <p className="dshc-wv-aside__note">
              还没有动态。在下面加一条世界事件、一个地点状态或一位人物，
              这里就会显示她身边正在发生什么。
            </p>
          ) : (
            <>
              {view.events.length === 0 ? null : (
                <div className="dshc-wv-sum">
                  <span className="dshc-wv-sum__label">正在发生（{view.events.length}）</span>
                  {view.events.slice(0, 3).map((e) => (
                    <p key={e.eventId} className="dshc-wv-sum__value">
                      {EVENT_CATEGORY_LABEL[e.category]} · {e.title || '（未命名）'} {String(e.progress)}%
                    </p>
                  ))}
                </div>
              )}
              {view.npcs.length === 0 ? null : (
                <div className="dshc-wv-sum">
                  <span className="dshc-wv-sum__label">身边的人（{view.npcs.length}）</span>
                  {view.npcs.slice(0, 4).map((n) => (
                    <p key={n.npcId} className="dshc-wv-sum__value">
                      {n.npcId || '（未命名）'} · 亲密 {String(n.intimacy)} · {FREQUENCY_LABEL[n.frequency]}
                      {n.state === 'normal' ? '' : ' · ' + NPC_STATE_LABEL[n.state]}
                    </p>
                  ))}
                </div>
              )}
            </>
          )}
        </aside>
      </div>
    </PageShell>
  )
}
