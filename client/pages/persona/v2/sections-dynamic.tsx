/**
 * 人设 v2 的第 ④⑤⑥⑦ 组。
 *
 * 四组都是"会随时间变"的东西，所以每个数值旁边都标注了它会怎么动
 * （热度每天掉多少、熟练度什么时候涨）—— 用户填的是**起点和规则**，
 * 不是此刻的真实值。
 */

import { type JSX } from 'react'

import { Button, CardList, Input, Progress, Slider } from '../../../design-system/components/index.ts'
import type { PersonaV2 } from '../../../api/persona.ts'
import { AreaField, Group, LineField, NumberField, Pair, SelectField as Sel, TagEditor } from './fields.tsx'

/* ── ④ 爱好与技能 ───────────────────────────────────────────────────────── */

const COST_TIME_OPTIONS = [
  { value: 'fragment', label: '碎片时间' },
  { value: 'half-day', label: '整块半天' },
  { value: 'full-day', label: '一整天' },
] as const

const COST_SPACE_OPTIONS = [
  { value: 'indoor', label: '室内' },
  { value: 'outdoor', label: '室外' },
] as const

const SHARING_OPTIONS = [
  { value: 'never', label: '不问不说' },
  { value: 'by-topic', label: '聊到才说' },
  { value: 'active', label: '会主动聊' },
] as const

export function InterestSection({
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
      interests: value.interests.map((slot, i) => (i === index ? { ...slot, ...patch } : slot)),
    })
  }

  return (
    <Group purpose="热度会衰减：不碰就往下掉，掉到 0 就变成「曾经喜欢过」的谈资。衰减率填 0 表示这个热爱不会降温。">
      <CardList
        label="爱好与技能"
        items={value.interests}
        keyOf={(slot) => slot.interestId}
        titleOf={(slot) => slot.name.length === 0 ? '（未命名）' : slot.name}
        subtitleOf={(slot) =>
          [`热度 ${String(Math.round(slot.heat))}%`, `熟练 ${String(Math.round(slot.skill))}%`, slot.category ?? '']
            .filter((part) => part.length > 0)
            .join(' · ')
        }
        disabled={disabled}
        emptyText="还没有爱好。空闲时段会没法安排。"
        addLabel="+ 添加爱好"
        onAdd={() => {
          onChange({
            interests: [
              ...value.interests,
              {
                interestId: `interest-${String(Date.now())}`,
                name: '',
                heat: 60,
                skill: 30,
                practice: '',
                cost: { time: 'fragment', money: 0, space: 'indoor' },
                decayPerDay: 0.5,
                sharingPolicy: 'by-topic',
                artifacts: [],
              },
            ],
          })
        }}
        onRemove={(_slot, index) => {
          onChange({ interests: value.interests.filter((_, i) => i !== index) })
        }}
        renderItem={(slot, index) => (
          <>
            <Pair>
              <LineField
                label="名称"
                value={slot.name}
                placeholder="风景摄影"
                disabled={disabled}
                onChange={(next) => patchSlot(index, { name: next })}
              />
              <LineField
                label="分类"
                value={slot.category ?? ''}
                placeholder="手艺 / 消遣 / 收集"
                disabled={disabled}
                onChange={(next) => patchSlot(index, { category: next })}
              />
            </Pair>
            <LineField
              label="具体怎么玩"
              value={slot.practice}
              placeholder="每天留两小时练习"
              disabled={disabled}
              onChange={(next) => patchSlot(index, { practice: next })}
            />

            <Slider
              label="热度"
              value={slot.heat}
              unit="%"
              poles={{ low: '搁置了', high: '正上头' }}
              hint="热度越高，空闲时段越常安排它"
              disabled={disabled}
              onChange={(next) => patchSlot(index, { heat: next })}
            />
            <Slider
              label="熟练度"
              value={slot.skill}
              unit="%"
              poles={{ low: '门外汉', high: '精通' }}
              hint="按相关日程完成次数累加，段位由它派生"
              disabled={disabled}
              onChange={(next) => patchSlot(index, { skill: next })}
            />

            <Pair>
              <NumberField
                label="每天衰减"
                value={slot.decayPerDay}
                min={0}
                max={20}
                unit="%"
                hint="填 0 表示不会降温"
                disabled={disabled}
                onChange={(next) => patchSlot(index, { decayPerDay: next ?? 0.5 })}
              />
              <Sel
                label="分享策略"
                value={slot.sharingPolicy}
                options={SHARING_OPTIONS}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { sharingPolicy: next })}
              />
            </Pair>

            <div className="dshc-pv2-grid2">
              <Sel
                label="耗时"
                value={slot.cost.time}
                options={COST_TIME_OPTIONS}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { cost: { ...slot.cost, time: next } })}
              />
              <Sel
                label="空间"
                value={slot.cost.space}
                options={COST_SPACE_OPTIONS}
                disabled={disabled}
                onChange={(next) => patchSlot(index, { cost: { ...slot.cost, space: next } })}
              />
            </div>
            <NumberField
              label="单次花费"
              value={slot.cost.money}
              min={0}
              unit="元"
              disabled={disabled}
              onChange={(next) => patchSlot(index, { cost: { ...slot.cost, money: next ?? 0 } })}
            />
          </>
        )}
      />
    </Group>
  )
}

/* ── ⑤ 经济与资源 ───────────────────────────────────────────────────────── */

const STANDING_OPTIONS = [
  { value: 'tight', label: '拮据' },
  { value: 'balanced', label: '收支平衡' },
  { value: 'comfortable', label: '宽裕' },
] as const

const CONDITION_OPTIONS = [
  { value: 'good', label: '完好' },
  { value: 'worn', label: '磨损' },
  { value: 'broken', label: '损坏' },
] as const

export function ResourceSection({
  value,
  onChange,
  disabled,
}: {
  readonly value: PersonaV2
  readonly onChange: (next: Partial<PersonaV2>) => void
  readonly disabled?: boolean
}): JSX.Element {
  const resource = value.resource
  const patchResource = (patch: Partial<PersonaV2['resource']>): void => {
    onChange({ resource: { ...resource, ...patch } })
  }

  return (
    <Group purpose="决定她在日常消费上的行为边界：买得起什么、舍不得买什么、什么东西坏了会不会修。">
      <Pair>
        <NumberField
          label="月收入"
          value={resource.monthlyIncome}
          min={0}
          unit="元"
          disabled={disabled}
          onChange={(next) => patchResource({ monthlyIncome: next ?? 0 })}
        />
        <Sel
          label="存款水准"
          value={resource.standing}
          options={STANDING_OPTIONS}
          disabled={disabled}
          onChange={(next) => patchResource({ standing: next })}
        />
      </Pair>

      <TagEditor
        label="消费观标签"
        hint="决定她在哪些事上舍得、哪些事上抠"
        values={resource.spendingStyle}
        placeholder="例如：买工具舍得花钱"
        disabled={disabled}
        onChange={(next) => patchResource({ spendingStyle: next })}
      />

      <div className="dshc-pv2-sep" />

      <div className="dshc-stack" style={{ gap: 6 }}>
        <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
          持有物
        </span>
        <p className="dshc-read__meta" style={{ margin: 0, fontSize: 'var(--dshc-fs-11)' }}>
          这些东西会随日常事件增加或损坏（买了新的、旧的不见了）。
        </p>
        {resource.possessions.length === 0 ? (
          <p className="dshc-read__meta" style={{ margin: 0 }}>
            还没有记录。
          </p>
        ) : (
          resource.possessions.map((item, index) => (
            <div key={item.id} className="dshc-row" style={{ gap: 6 }}>
              <Input
                className="dshc-grow"
                value={item.name}
                placeholder="一套祖传修书工具"
                disabled={disabled}
                onChange={(event) => {
                  patchResource({
                    possessions: resource.possessions.map((slot, i) =>
                      i === index ? { ...slot, name: event.target.value } : slot,
                    ),
                  })
                }}
              />
              <select
                className="dshc-input"
                style={{ inlineSize: '6rem' }}
                value={item.condition}
                disabled={disabled}
                onChange={(event) => {
                  patchResource({
                    possessions: resource.possessions.map((slot, i) =>
                      i === index ? { ...slot, condition: event.target.value } : slot,
                    ),
                  })
                }}
              >
                {CONDITION_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() =>
                  patchResource({ possessions: resource.possessions.filter((_, i) => i !== index) })
                }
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
              patchResource({
                possessions: [
                  ...resource.possessions,
                  { id: `pos-${String(Date.now())}`, name: '', condition: 'good' },
                ],
              })
            }
          >
            + 添加持有物
          </Button>
        </div>
      </div>
    </Group>
  )
}

/* ── ⑥ 履历与目标 ───────────────────────────────────────────────────────── */

export interface BackstoryDraft extends Readonly<Record<string, unknown>> {
  readonly summary: string
  readonly lastingEffect?: string
  readonly behaviorTrace?: string
}

export function StorySection({
  value,
  onChange,
  disabled,
  backstory,
  onBackstoryChange,
}: {
  readonly value: PersonaV2
  readonly onChange: (next: Partial<PersonaV2>) => void
  readonly disabled?: boolean
  /** 过往印记在 stable 层。 */
  readonly backstory: readonly BackstoryDraft[]
  readonly onBackstoryChange: (next: readonly BackstoryDraft[]) => void
}): JSX.Element {
  const update = (index: number, patch: Partial<BackstoryDraft>) =>
    onBackstoryChange(backstory.map((item, i) => i === index ? { ...item, ...patch } : item))
  return (
    <Group purpose="过去决定她怕什么、在意什么；目标决定她今天要不要往前挪一点。进度满了会自动归档并立新目标。">
      <div className="dshc-stack" style={{ gap: 6 }}>
        <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
          关键过往印记
        </span>
        {backstory.length === 0 ? (
          <p className="dshc-read__meta" style={{ margin: 0 }}>
            还没有记录。
          </p>
        ) : (
          backstory.map((event, index) => (
            <div key={`bs-${String(index)}`} className="dshc-stack" style={{ gap: 4 }}>
              <div className="dshc-row" style={{ gap: 6 }}>
                <Input
                  className="dshc-grow"
                  value={event.summary}
                  placeholder="两年前独立上手，揭坏了一页字迹"
                  disabled={disabled}
                  onChange={(input) => {
                    onBackstoryChange(
                      backstory.map((item, i) =>
                        i === index ? { ...item, summary: input.target.value } : item,
                      ),
                    )
                  }}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onBackstoryChange(backstory.filter((_, i) => i !== index))}
                >
                  删
                </Button>
              </div>
              <Input
                value={event.lastingEffect ?? ''}
                placeholder="这段经历留下的影响"
                disabled={disabled}
                onChange={(input) => {
                  onBackstoryChange(
                    backstory.map((item, i) =>
                      i === index ? { ...item, lastingEffect: input.target.value } : item,
                    ),
                  )
                }}
              />
              <Input
                aria-label="行为印记"
                value={event.behaviorTrace ?? ''}
                placeholder="遇到什么情境时，会先做什么"
                disabled={disabled}
                onChange={(input) => update(index, { behaviorTrace: input.target.value })}
              />
              <Sel
                label="行为印记可见范围"
                value={event['visibility'] === 'public' ? 'public' : 'owner'}
                options={[{ value: 'owner', label: '主人私聊' }, { value: 'public', label: '公开交谈' }]}
                disabled={disabled}
                onChange={(visibility) => update(index, { visibility })}
              />
            </div>
          ))
        )}
        <div className="dshc-row">
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => onBackstoryChange([...backstory, { eventId: 'bs-' + Date.now().toString(36),
              summary: '', lastingEffect: '', behaviorTrace: '', visibility: 'owner' }])}
          >
            + 添加印记
          </Button>
        </div>
      </div>

      <div className="dshc-pv2-sep" />

      <div className="dshc-stack" style={{ gap: 8 }}>
        <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
          长期目标
        </span>
        {value.goals.length === 0 ? (
          <p className="dshc-read__meta" style={{ margin: 0 }}>
            还没有目标。哪怕她说「没规划」，系统层面也需要小目标来驱动日常。
          </p>
        ) : (
          value.goals.map((goal, index) => (
            <div key={goal.goalId} className="dshc-stack" style={{ gap: 4 }}>
              <div className="dshc-row" style={{ gap: 6 }}>
                <Input
                  className="dshc-grow"
                  value={goal.statement}
                  placeholder="修完馆里那本破损最严重的清代家谱"
                  disabled={disabled}
                  onChange={(event) => {
                    onChange({
                      goals: value.goals.map((slot, i) =>
                        i === index ? { ...slot, statement: event.target.value } : slot,
                      ),
                    })
                  }}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onChange({ goals: value.goals.filter((_, i) => i !== index) })}
                >
                  删
                </Button>
              </div>
              <Progress
                value={goal.progress}
                tone={goal.progress >= 100 ? 'success' : 'normal'}
                note={goal.progress >= 100 ? '已完成，会被归档' : undefined}
              />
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
                goals: [
                  ...value.goals,
                  { goalId: `goal-${String(Date.now())}`, statement: '', progress: 0 },
                ],
              })
            }
          >
            + 添加目标
          </Button>
        </div>
      </div>
    </Group>
  )
}

/* ── ⑦ 表达与边界 ───────────────────────────────────────────────────────── */

export function ExpressionSection({
  value,
  onChange,
  disabled,
  selfDescription,
  onSelfDescriptionChange,
  catchphrases,
  onCatchphrasesChange,
}: {
  readonly value: PersonaV2
  readonly onChange: (next: Partial<PersonaV2>) => void
  readonly disabled?: boolean
  readonly selfDescription: string
  readonly onSelfDescriptionChange: (next: string) => void
  /** 口癖在 growth 层的 expression.catchphrases 里。 */
  readonly catchphrases: readonly string[]
  readonly onCatchphrasesChange: (next: readonly string[]) => void
}): JSX.Element {
  return (
    <Group purpose="说话的样子。知识边界决定她什么时候说「这个我不知道」而不是硬编。">
      <AreaField
        label="一句话自述"
        hint="用她自己的口吻写，会被放进人设的最前面"
        value={selfDescription}
        rows={3}
        disabled={disabled}
        onChange={onSelfDescriptionChange}
      />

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

      <div className="dshc-pv2-sep" />

      <TagEditor
        label="口癖 / 常用语"
        hint="一两句就好。太多会让她每句都带上，很假"
        values={catchphrases}
        placeholder="例如：先放着吧"
        disabled={disabled}
        onChange={onCatchphrasesChange}
      />
    </Group>
  )
}
