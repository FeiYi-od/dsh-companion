/**
 * 人设 v2 的第 ①②③ 组。
 *
 * ## 为什么分文件
 *
 * 七组合起来上千行，一个文件读不动。按「静态锚点 / 参数 / 卡片列表」
 * 三种性质分成三个文件，每组内部字段顺序按用户给的框架走。
 *
 * ## 数据流
 *
 * 每个 Section 收 `value`（整份 v2 草稿）和 `onChange`（打补丁）。
 * **不做逐字段 props** —— 那会变成 40 个 prop，加字段就要改三处。
 */

import { type JSX } from 'react'

import { Button, CardList, Input, Progress, Slider } from '../../../design-system/components/index.ts'
import type { PersonaV2 } from '../../../api/persona.ts'
import { Group, LineField, NumberField, Pair, SelectField as Sel, TagEditor, ChipRow } from './fields.tsx'
import { BigFiveRadar } from './BigFiveRadar.tsx'
import { MBTI_PRESETS, applyMbtiPreset, mbtiFromBigFive, presetDrift } from '../../../../src/core/persona/mbti-preset.ts'

/* ── ① 生理与基础档案 ───────────────────────────────────────────────────── */

const CHRONOTYPE_OPTIONS = [
  { value: 'early', label: '晨型人（早睡早起）' },
  { value: 'night-owl', label: '夜猫子' },
  { value: 'regular', label: '规律作息' },
  { value: 'fragmented', label: '碎片化睡眠' },
] as const

const FACT_KIND_OPTIONS = [
  { value: 'allergy', label: '过敏源' },
  { value: 'handedness', label: '惯用手' },
  { value: 'vision', label: '视力' },
  { value: 'injury', label: '旧伤' },
  { value: 'other', label: '其它' },
] as const

export function BiologySection({
  value,
  onChange,
  disabled,
  identity,
  onIdentityChange,
}: {
  readonly value: PersonaV2
  readonly onChange: (next: Partial<PersonaV2>) => void
  readonly disabled?: boolean
  /** 姓名/生日/性别在 stable 层，单独走一套回调。 */
  readonly identity: {
    readonly fullName: string
    readonly shortName: string
    readonly age: number | undefined
    readonly birthday: string
    readonly selfDescription: string
  }
  readonly onIdentityChange: (next: Partial<{ fullName: string; shortName: string; age: number | undefined; birthday: string; selfDescription: string }>) => void
}): JSX.Element {
  return (
    <Group purpose="这些是硬性事实：作息决定日程的时间框，体能上限决定多久必须休息，特殊限制是绝对不能违反的。">
      <Pair>
        <LineField
          label="姓名"
          value={identity.fullName}
          disabled={disabled}
          onChange={(next) => onIdentityChange({ fullName: next })}
        />
        <LineField
          label="简称"
          hint="日常自称/别人当面叫她"
          value={identity.shortName}
          disabled={disabled}
          onChange={(next) => onIdentityChange({ shortName: next })}
        />
      </Pair>

      <Pair>
        <NumberField
          label="年龄"
          hint="填了完整生日就不用填这个"
          value={identity.age}
          min={0}
          max={150}
          unit="岁"
          disabled={disabled}
          onChange={(next) => onIdentityChange({ age: next })}
        />
        <LineField
          label="生日"
          hint="MM-DD 或 YYYY-MM-DD"
          value={identity.birthday}
          placeholder="1990-01-01"
          disabled={disabled}
          onChange={(next) => onIdentityChange({ birthday: next })}
        />
      </Pair>

      <div className="dshc-pv2-sep" />

      {/* 昵称：一对多，绑定不同关系 */}
      <div className="dshc-stack" style={{ gap: 6 }}>
        <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
          别名（谁这么叫她）
        </span>
        <p className="dshc-read__meta" style={{ margin: 0, fontSize: 'var(--dshc-fs-11)' }}>
          同一个她，同事叫法、家里人叫法、她自己签名都不一样。这些会影响她收到消息时的反应。
        </p>
        {value.aliases.length === 0 ? (
          <p className="dshc-read__meta" style={{ margin: 0 }}>
            还没有别名。
          </p>
        ) : (
          <div className="dshc-stack" style={{ gap: 6 }}>
            {value.aliases.map((alias, index) => (
              <div key={`${alias.by}-${String(index)}`} className="dshc-row" style={{ gap: 6 }}>
                <Input
                  style={{ inlineSize: '7rem' }}
                  value={alias.by}
                  placeholder="关系"
                  disabled={disabled}
                  onChange={(event) => {
                    const next = value.aliases.map((item, i) =>
                      i === index ? { by: event.target.value, value: item.value } : item,
                    )
                    onChange({ aliases: next })
                  }}
                />
                <Input
                  className="dshc-grow"
                  value={alias.value}
                  placeholder="叫法"
                  disabled={disabled}
                  onChange={(event) => {
                    const next = value.aliases.map((item, i) =>
                      i === index ? { by: item.by, value: event.target.value } : item,
                    )
                    onChange({ aliases: next })
                  }}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onChange({ aliases: value.aliases.filter((_, i) => i !== index) })}
                >
                  删
                </Button>
              </div>
            ))}
          </div>
        )}
        <div className="dshc-row">
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => onChange({ aliases: [...value.aliases, { by: '', value: '' }] })}
          >
            + 添加别名
          </Button>
        </div>
      </div>

      <div className="dshc-pv2-sep" />

      <Pair>
        <NumberField
          label="身高"
          value={value.appearance.heightCm}
          min={50}
          max={250}
          unit="cm"
          disabled={disabled}
          onChange={(next) => onChange({ appearance: { ...value.appearance, heightCm: next } })}
        />
        <LineField
          label="体型"
          value={value.appearance.build ?? ''}
          placeholder="偏瘦 / 结实"
          disabled={disabled}
          onChange={(next) => onChange({ appearance: { ...value.appearance, build: next } })}
        />
      </Pair>

      <TagEditor
        label="外貌特征标签"
        hint="会出现在她的自我描述和别人的第一印象里"
        values={value.appearance.tags}
        placeholder="例如：手上有细小的旧疤"
        disabled={disabled}
        onChange={(next) => onChange({ appearance: { ...value.appearance, tags: next } })}
      />

      <div className="dshc-pv2-sep" />

      <Sel
        label="作息类型"
        hint="日程生成器按它决定她的活跃时段"
        value={value.rhythm.chronotype}
        options={CHRONOTYPE_OPTIONS}
        disabled={disabled}
        onChange={(next) => onChange({ rhythm: { ...value.rhythm, chronotype: next as PersonaV2['rhythm']['chronotype'] } })}
      />

      <Slider
        label="体能上限"
        value={value.rhythm.stamina}
        unit="%"
        poles={{ low: '久一点就累', high: '很能扛' }}
        hint="决定连续活动多久必须安排休息"
        disabled={disabled}
        onChange={(next) => onChange({ rhythm: { ...value.rhythm, stamina: next } })}
      />

      <Pair>
        <NumberField
          label="睡眠需求"
          value={value.rhythm.sleepNeedHours}
          min={3}
          max={12}
          unit="小时"
          disabled={disabled}
          onChange={(next) =>
            onChange({ rhythm: { ...value.rhythm, sleepNeedHours: next ?? 7.5 } })
          }
        />
        <LineField
          label="健康总体"
          value={value.health.general}
          placeholder="健康 / 换季易感冒"
          disabled={disabled}
          onChange={(next) => onChange({ health: { ...value.health, general: next } })}
        />
      </Pair>

      <TagEditor
        label="慢性问题"
        values={value.health.conditions}
        placeholder="例如：慢性胃病"
        disabled={disabled}
        onChange={(next) => onChange({ health: { ...value.health, conditions: next } })}
      />

      <div className="dshc-pv2-sep" />

      <div className="dshc-stack" style={{ gap: 6 }}>
        <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
          特殊限制（硬性生理事实）
        </span>
        {value.physicalFacts.length === 0 ? (
          <p className="dshc-read__meta" style={{ margin: 0 }}>
            还没有记录。
          </p>
        ) : (
          value.physicalFacts.map((fact, index) => (
            <div key={fact.factId} className="dshc-row" style={{ gap: 6 }}>
              <select
                className="dshc-input"
                style={{ inlineSize: '7rem' }}
                value={fact.kind}
                disabled={disabled}
                onChange={(event) => {
                  const next = value.physicalFacts.map((item, i) =>
                    i === index ? { ...item, kind: event.target.value } : item,
                  )
                  onChange({ physicalFacts: next })
                }}
              >
                {FACT_KIND_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <Input
                className="dshc-grow"
                value={fact.description}
                placeholder="例如：对酒精过敏"
                disabled={disabled}
                onChange={(event) => {
                  const next = value.physicalFacts.map((item, i) =>
                    i === index ? { ...item, description: event.target.value } : item,
                  )
                  onChange({ physicalFacts: next })
                }}
              />
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => onChange({ physicalFacts: value.physicalFacts.filter((_, i) => i !== index) })}
              >
                删
              </Button>
            </div>
          ))
        )}
        <div className="dshc-row">
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() =>
              onChange({
                physicalFacts: [
                  ...value.physicalFacts,
                  { factId: `pf-${String(Date.now())}`, kind: 'other', description: '' },
                ],
              })
            }
          >
            + 添加限制
          </Button>
        </div>
      </div>
    </Group>
  )
}

/* ── ② 性格与心理模型 ───────────────────────────────────────────────────── */

const MBTI_OPTIONS = [
  'INTJ', 'INTP', 'ENTJ', 'ENTP',
  'INFJ', 'INFP', 'ENFJ', 'ENFP',
  'ISTJ', 'ISFJ', 'ESTJ', 'ESFJ',
  'ISTP', 'ISFP', 'ESTP', 'ESFP',
] as const

/*
 * 表达风格的五个维度。都用 chip 组而不是下拉：
 * 一个下拉占一整行，五个下拉就是一屏；而 chip 组一行能放 3-4 个候选，
 * 用户扫一眼就知道有哪些选项 —— 下拉还得点开才知道。
 */
const HUMOR_OPTIONS = [
  { value: 'dry', label: '冷幽默' },
  { value: 'self-deprecating', label: '自嘲' },
  { value: 'playful', label: '俏皮' },
  { value: 'absurd', label: '无厘头' },
  { value: 'serious', label: '严肃' },
] as const

const PACE_OPTIONS = [
  { value: 'slow', label: '慢条斯理' },
  { value: 'moderate', label: '不紧不慢' },
  { value: 'fast', label: '语速快' },
] as const

const DICTION_OPTIONS = [
  { value: 'literary', label: '偏文雅' },
  { value: 'colloquial', label: '偏口语' },
  { value: 'mixed', label: '看场合' },
] as const

const EMOJI_OPTIONS = [
  { value: 'none', label: '几乎不用' },
  { value: 'occasional', label: '偶尔' },
  { value: 'frequent', label: '很多' },
] as const

const INITIATIVE_OPTIONS = [
  { value: 'waiting', label: '等对方先说' },
  { value: 'situational', label: '看情况' },
  { value: 'proactive', label: '常主动' },
] as const

export function PsychologySection({
  value,
  onChange,
  disabled,
}: {
  readonly value: PersonaV2
  readonly onChange: (next: Partial<PersonaV2>) => void
  readonly disabled?: boolean
}): JSX.Element {
  const five = value.bigFive

  /*
   * MBTI 和大五人格是同一件事的两种表示，所以**双向联动**：
   * ```
   * 点 MBTI  → 五个滑杆被写成该型的典型值（神经质保留不动）
   * 改滑杆   → MBTI 按四字母阈值重新判定
   * ```
   * 显示值以滑杆为准（`derivedMbti`），`value.mbti` 只是"上次套用的预设"。
   * 这样不会出现「INTP 但外倾性 85」这种自相矛盾的画像。
   */
  const derivedMbti = mbtiFromBigFive(five)
  const drift = presetDrift(five, derivedMbti)
  const storedMbti = value.mbti.length === 0 ? undefined : value.mbti
  const drifted = storedMbti !== undefined && storedMbti === derivedMbti && drift > 15

  const setFive = (patch: Partial<PersonaV2['bigFive']>): void => {
    /*
     * 滑杆一变就重算 MBTI 并存回去 —— 否则 `value.mbti` 会停在旧预设，
     * 下次打开面板时"存的"和"看到的"对不上。
     */
    const nextFive = { ...five, ...patch }
    onChange({ bigFive: nextFive, mbti: mbtiFromBigFive(nextFive) })
  }

  const pickPreset = (mbti: string): void => {
    const preset = MBTI_PRESETS[mbti as keyof typeof MBTI_PRESETS]
    if (preset === undefined) return
    onChange({ mbti, bigFive: applyMbtiPreset(mbti as keyof typeof MBTI_PRESETS, five) })
  }

  return (
    <Group purpose="这五项不是标签，是日程生成器的输入：开放性决定她愿不愿意去新地方，尽责性决定守不守时，外倾性决定空闲时找不找人，宜人性决定吵架时让不让，神经质决定天气对她的影响。">
      {/*
        * MBTI 占整行（16 个 chip）。
        *
        * 它不是一个普通字段，而是整个性格组的**入口** —— 点一下五个滑杆全变。
        * 塞进半行会让它看起来像"顺便填的"。
        */}
      <div className="dshc-stack" style={{ gap: 4 }}>
        <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
          MBTI（点一下套用预设）
        </span>
        {/*
          * 显示的是**由滑杆推出来的型**，不是存的那个 —— 以滑杆为准。
          * 选完预设再微调滑杆，这里会跟着变，那是预期行为不是 bug。
          */}
        <div className="dshc-pv2-mbti">
          {MBTI_OPTIONS.map((type) => (
            <button
              key={type}
              type="button"
              className="dshc-pv2-mbti__btn"
              data-active={derivedMbti === type ? 'true' : undefined}
              disabled={disabled}
              onClick={() => pickPreset(type)}
            >
              {type}
            </button>
          ))}
        </div>
        <p className="dshc-read__meta" style={{ margin: 0, fontSize: 'var(--dshc-fs-11)' }}>
          当前推算：<strong>{derivedMbti}</strong>
          {drifted ? `（已微调，偏离 ${String(drift)} 个点）` : ''}
          {' · '}
          改滑杆会改变推算结果
        </p>
      </div>

      <div className="dshc-pv2-sep" />

      {/*
        * 表达风格五维（原来只有幽默感一个下拉，右侧大片留白）。
        *
        * 这五项互相正交：内容层面（幽默）/ 时间层面（节奏）/
        * 词汇层面（用词）/ 符号层面（表情）/ 会话层面（主动）。
        * 同样"话痨 5 / 外露 5"的两个人，这五项不同就完全是两个角色。
        */}
      <div className="dshc-pv2-expression">
        {/*
          * 网感：不是"爱不爱说网络用语"，而是**听不听得懂**。
          *
          * 它管的是遇到新梗时的反应 —— 低网感会认真地问「破防是什么意思」，
          * 那比装懂有意思得多。调低不是"让她保守"，是"让她真的不懂"。
          *
          * 放在 chip 组之上，因为它是那五项的**前置参数**：
          * 网感决定了"玩梗"这个动作她做不做得出来。
          */}
        <Slider
          label="网感"
          value={value.expressionParams.internetSavviness}
          unit="%"
          poles={{ low: '不看网络', high: '什么梗都懂' }}
          hint="决定她听得懂多少网络说法。低网感遇到新梗会真问，不会装懂"
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, internetSavviness: next } })
          }
        />
        <ChipRow
          label="幽默感"
          value={value.expressionParams.humorStyle as never}
          options={HUMOR_OPTIONS}
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, humorStyle: next } })
          }
        />
        <ChipRow
          label="说话节奏"
          value={value.expressionParams.speechPace as never}
          options={PACE_OPTIONS}
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, speechPace: next } })
          }
        />
        <ChipRow
          label="用词风格"
          value={value.expressionParams.diction as never}
          options={DICTION_OPTIONS}
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, diction: next } })
          }
        />
        <ChipRow
          label="表情使用"
          value={value.expressionParams.emojiUse as never}
          options={EMOJI_OPTIONS}
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, emojiUse: next } })
          }
        />
        <ChipRow
          label="主动程度"
          value={value.expressionParams.initiative as never}
          options={INITIATIVE_OPTIONS}
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, initiative: next } })
          }
        />
      </div>

      <div className="dshc-pv2-sep" />

      <div className="dshc-pv2-bigfive">
        {/*
          * 五边形图：**只展示，不可拖**。
          *
          * 雷达图的强项是一眼看出形状（有没有短板、偏哪一角），弱项是精确调整 ——
          * 拖顶点要么拖不准，要么为了拖准把热区做大到把图糊掉。
          * 所以分工：图给直觉，右边的滑杆给数值。图上标了数字，不用回头找滑杆。
          */}
        <div className="dshc-pv2-bigfive__chart">
          <BigFiveRadar five={five} />
          <p className="dshc-pv2-bigfive__caption">形状看倾向，右边的滑杆改数值</p>
        </div>

        <div className="dshc-stack" style={{ gap: 10 }}>
        <Slider
          label="开放性"
          value={five.openness}
          unit="%"
          poles={{ low: '守旧恋旧', high: '猎奇探索' }}
          hint="决定她去新地点的概率"
          disabled={disabled}
          onChange={(next) => setFive({ openness: next })}
        />
        <Slider
          label="尽责性"
          value={five.conscientiousness}
          unit="%"
          poles={{ low: '随性散漫', high: '严谨自律' }}
          hint="决定日程的守时度与计划性"
          disabled={disabled}
          onChange={(next) => setFive({ conscientiousness: next })}
        />
        <Slider
          label="外倾性"
          value={five.extraversion}
          unit="%"
          poles={{ low: '独处充能', high: '社交狂热' }}
          hint="决定空闲时宅家还是找 NPC"
          disabled={disabled}
          onChange={(next) => setFive({ extraversion: next })}
        />
        <Slider
          label="宜人性"
          value={five.agreeableness}
          unit="%"
          poles={{ low: '冷硬自我', high: '温和共情' }}
          hint="决定聊天时的顺从度与安慰能力"
          disabled={disabled}
          onChange={(next) => setFive({ agreeableness: next })}
        />
        <Slider
          label="神经质"
          value={five.neuroticism}
          unit="%"
          poles={{ low: '情绪稳定', high: '敏感多思' }}
          hint="决定受天气/环境影响产生情绪波动的概率"
          disabled={disabled}
          onChange={(next) => setFive({ neuroticism: next })}
        />
        </div>
      </div>

      <div className="dshc-pv2-sep" />

      <div className="dshc-pv2-grid2">
        <Slider
          label="话痨程度"
          value={value.expressionParams.verbosity}
          min={1}
          max={10}
          poles={{ low: '一句顶三句', high: '停不下来' }}
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, verbosity: next } })
          }
        />
        <Slider
          label="情感外露"
          value={value.expressionParams.emotionalDisplay}
          min={1}
          max={10}
          poles={{ low: '看不出情绪', high: '全写脸上' }}
          disabled={disabled}
          onChange={(next) =>
            onChange({ expressionParams: { ...value.expressionParams, emotionalDisplay: next } })
          }
        />
      </div>
    </Group>
  )
}

/* ── ③ 身份与职业槽 ─────────────────────────────────────────────────────── */

const IDENTITY_KIND_OPTIONS = [
  { value: 'primary', label: '主业' },
  { value: 'side', label: '副业' },
  { value: 'family', label: '家庭角色' },
  { value: 'temporary', label: '临时身份' },
] as const

const IDENTITY_STATUS_OPTIONS = [
  { value: 'not-started', label: '未开始' },
  { value: 'active', label: '进行中' },
  { value: 'paused', label: '休假/停滞' },
  { value: 'ended', label: '已结束' },
] as const

const STATUS_LABELS: Readonly<Record<string, string>> = {
  'not-started': '未开始',
  active: '进行中',
  paused: '停滞',
  ended: '已结束',
}

export function IdentitySection({
  value,
  onChange,
  disabled,
}: {
  readonly value: PersonaV2
  readonly onChange: (next: Partial<PersonaV2>) => void
  readonly disabled?: boolean
}): JSX.Element {
  const patchSlot = (index: number, patch: Record<string, unknown>): void => {
    onChange({
      identities: value.identities.map((slot, i) => (i === index ? { ...slot, ...patch } : slot)),
    })
  }

  return (
    <Group purpose="一个身份就是一条时间占用规则：日程生成器靠它知道哪些时段她一定在忙。熟练度会随着她真的上过班而涨。">
      <CardList
        label="身份与职业"
        items={value.identities}
        keyOf={(slot) => slot.slotId}
        titleOf={(slot) => slot.title.length === 0 ? '（未命名身份）' : slot.title}
        subtitleOf={(slot) =>
          [slot.organization, STATUS_LABELS[slot.status] ?? slot.status, `${String(slot.seniority)}%`]
            .filter((part) => part.length > 0)
            .join(' · ')
        }
        disabled={disabled}
        emptyText="还没有身份。至少填一个主业，否则日程会全是空的。"
        addLabel="+ 添加身份"
        onAdd={() => {
          onChange({
            identities: [
              ...value.identities,
              {
                slotId: `id-${String(Date.now())}`,
                title: '',
                kind: 'primary',
                organization: '',
                status: 'active',
                seniority: 0,
                schedule: { days: 'weekday', shift: 'fixed' },
                transitions: [],
              },
            ],
          })
        }}
        onRemove={(_slot, index) => {
          onChange({ identities: value.identities.filter((_, i) => i !== index) })
        }}
        renderItem={(slot, index) => (
          <>
            <Pair>
              <LineField
                label="头衔"
                value={slot.title}
                placeholder="软件工程师"
                disabled={disabled}
                onChange={(next) => patchSlot(index, { title: next })}
              />
              <Sel
                label="类型"
                value={slot.kind}
                options={IDENTITY_KIND_OPTIONS}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { kind: next })}
              />
            </Pair>
            <Pair>
              <LineField
                label="所属机构"
                value={slot.organization}
                placeholder="示例单位"
                disabled={disabled}
                onChange={(next) => patchSlot(index, { organization: next })}
              />
              <LineField
                label="阶段"
                value={slot.stage ?? ''}
                placeholder="见习期 / 正式期"
                disabled={disabled}
                onChange={(next) => patchSlot(index, { stage: next })}
              />
            </Pair>
            <Pair>
              <Sel
                label="当前状态"
                value={slot.status}
                options={IDENTITY_STATUS_OPTIONS}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { status: next })}
              />
              <NumberField
                label="起始年"
                value={slot.sinceYear}
                min={1900}
                max={2200}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { sinceYear: next })}
              />
            </Pair>

            {/*
              * 熟练度用 Progress 而不是 Slider —— 它是生成器算的（上过几次班），
              * 人拖它等于伪造事实。要改初始值请改这里，但那也只是起点。
              */}
            <Progress
              label="资历 / 熟练度"
              value={slot.seniority}
              tone="success"
              note="随实际完成的班次增长"
            />

            <div className="dshc-pv2-sep" />

            <div className="dshc-pv2-grid2">
              <Sel
                label="时间占用"
                value={slot.schedule.days}
                options={[
                  { value: 'weekday', label: '工作日' },
                  { value: 'weekend', label: '周末' },
                  { value: 'all', label: '每天' },
                  { value: 'custom', label: '自定义' },
                ]}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { schedule: { ...slot.schedule, days: next } })}
              />
              <Sel
                label="班次"
                value={slot.schedule.shift}
                options={[
                  { value: 'fixed', label: '固定班' },
                  { value: 'flexible', label: '自由弹性' },
                ]}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { schedule: { ...slot.schedule, shift: next } })}
              />
            </div>
            {slot.schedule.shift === 'fixed' ? (
              <Pair>
                <LineField
                  label="上班"
                  value={slot.schedule.startTime ?? ''}
                  placeholder="09:00"
                  disabled={disabled}
                  onChange={(next) =>
                    patchSlot(index, { schedule: { ...slot.schedule, startTime: next } })
                  }
                />
                <LineField
                  label="下班"
                  value={slot.schedule.endTime ?? ''}
                  placeholder="17:30"
                  disabled={disabled}
                  onChange={(next) =>
                    patchSlot(index, { schedule: { ...slot.schedule, endTime: next } })
                  }
                />
              </Pair>
            ) : null}

            <div className="dshc-pv2-sep" />

            <div className="dshc-stack" style={{ gap: 6 }}>
              <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
                生命周期触发器
              </span>
              <p className="dshc-read__meta" style={{ margin: 0, fontSize: 'var(--dshc-fs-11)' }}>
                满足条件时自动升级或结束这个身份。例如「日期到 2027-06-30 → 变已毕业」。
              </p>
              {slot.transitions.map((transition, tIndex) => (
                <div key={`${slot.slotId}-t-${String(tIndex)}`} className="dshc-row" style={{ gap: 6 }}>
                  <select
                    className="dshc-input"
                    style={{ inlineSize: '8rem' }}
                    value={transition.when}
                    disabled={disabled}
                    onChange={(event) =>
                      patchSlot(index, {
                        transitions: slot.transitions.map((item, i) =>
                          i === tIndex ? { ...item, when: event.target.value } : item,
                        ),
                      })
                    }
                  >
                    <option value="date-reached">到某天</option>
                    <option value="seniority-reached">熟练度到</option>
                    <option value="manual">手动</option>
                  </select>
                  {transition.when === 'date-reached' ? (
                    <Input
                      className="dshc-grow"
                      value={transition.at ?? ''}
                      placeholder="2027-06-30"
                      disabled={disabled}
                      onChange={(event) =>
                        patchSlot(index, {
                          transitions: slot.transitions.map((item, i) =>
                            i === tIndex ? { ...item, at: event.target.value } : item,
                          ),
                        })
                      }
                    />
                  ) : transition.when === 'seniority-reached' ? (
                    <Input
                      className="dshc-grow"
                      type="number"
                      value={transition.threshold === undefined ? '' : String(transition.threshold)}
                      placeholder="80"
                      disabled={disabled}
                      onChange={(event) =>
                        patchSlot(index, {
                          transitions: slot.transitions.map((item, i) =>
                            i === tIndex ? { ...item, threshold: Number(event.target.value) } : item,
                          ),
                        })
                      }
                    />
                  ) : (
                    <span className="dshc-grow dshc-read__meta" style={{ margin: 0 }}>
                      手动触发
                    </span>
                  )}
                  <Input
                    style={{ inlineSize: '7rem' }}
                    value={transition.nextTitle ?? ''}
                    placeholder="新头衔"
                    disabled={disabled}
                    onChange={(event) =>
                      patchSlot(index, {
                        transitions: slot.transitions.map((item, i) =>
                          i === tIndex ? { ...item, nextTitle: event.target.value } : item,
                        ),
                      })
                    }
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={() =>
                      patchSlot(index, {
                        transitions: slot.transitions.filter((_, i) => i !== tIndex),
                      })
                    }
                  >
                    删
                  </Button>
                </div>
              ))}
              <div className="dshc-row">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={disabled}
                  onClick={() =>
                    patchSlot(index, {
                      transitions: [...slot.transitions, { when: 'date-reached', to: 'ended' }],
                    })
                  }
                >
                  + 添加触发器
                </Button>
              </div>
            </div>
          </>
        )}
      />
    </Group>
  )
}
