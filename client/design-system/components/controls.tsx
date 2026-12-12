/**
 * 控件类组件（C04 分段、C05 按钮、C06 输入、C07 搜索、C08 筛选、C12 菜单、C13 通知）
 *
 * 规格来源：docs/liquid-glass-design-system.md §5.3。
 * 约束：不带颜色/尺寸字面量；样式全在 components.css；状态经 `data-dshc-state` 可强制。
 */

import { useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { cx, stateAttrs, useDshcId, type DshcState } from './base.tsx'

/* ────────────────────────── C05 按钮 ────────────────────────── */

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'disabled'> {
  readonly variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon'
  readonly size?: 'sm' | 'md' | 'lg'
  readonly loading?: boolean
  readonly disabled?: boolean
  /** 强制渲染某状态（快照/文档用）。 */
  readonly state?: DshcState
  readonly label?: string
}

export function Button({ variant = 'secondary', size = 'md', loading, disabled, state, label, className, children, ...rest }: ButtonProps) {
  const isDisabled = disabled === true || loading === true
  return (
    <button
      type="button"
      className={cx('dshc-btn', `dshc-btn--${variant}`, size !== 'md' && `dshc-btn--${size}`, 'dshc-interactive', 'dshc-press', className)}
      aria-label={variant === 'icon' ? label : undefined}
      aria-busy={loading === true ? true : undefined}
      disabled={isDisabled}
      {...stateAttrs(state, disabled, loading)}
      {...rest}
    >
      {loading ? <span className="dshc-skeleton" aria-hidden="true" data-dshc-size="inline" /> : null}
      {children}
    </button>
  )
}

/* ────────────────────────── C06 输入框 ────────────────────────── */

export interface FieldProps {
  readonly label: string
  readonly hint?: string
  readonly error?: string
  readonly required?: boolean
  readonly children: (ids: { inputId: string; describedBy?: string }) => ReactNode
}

/** 字段壳：标签 + 控件 + 提示/错误（错误用 aria-describedby 关联，不只变色）。 */
export function Field({ label, hint, error, required, children }: FieldProps) {
  const inputId = useDshcId('field')
  const hintId = hint ? `${inputId}-hint` : undefined
  const errorId = error ? `${inputId}-error` : undefined
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined
  return (
    <div className="dshc-field">
      <label className="dshc-field__label" htmlFor={inputId}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      {children({ inputId, describedBy })}
      {hint ? (
        <span className="dshc-field__hint" id={hintId}>
          {hint}
        </span>
      ) : null}
      {error ? (
        <span className="dshc-field__error" id={errorId} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  )
}

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'disabled'> {
  readonly disabled?: boolean
  readonly loading?: boolean
  readonly state?: DshcState
}

export function Input({ disabled, loading, state, className, ...rest }: InputProps) {
  return <input className={cx('dshc-input', className)} disabled={disabled} {...stateAttrs(state, disabled, loading)} {...rest} />
}

export interface TextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'disabled'> {
  readonly disabled?: boolean
  readonly state?: DshcState
}

/** 正文用文本域：走阅读行高与阅读字体（记忆正文/人设正文编辑）。 */
export function Textarea({ disabled, state, className, rows = 6, ...rest }: TextareaProps) {
  return <textarea className={cx('dshc-input', className)} rows={rows} disabled={disabled} {...stateAttrs(state, disabled)} {...rest} />
}

/* ────────────────────────── C07 搜索框 ────────────────────────── */

export interface SearchFieldProps {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly placeholder?: string
  readonly label: string
  readonly scope?: { readonly value: string; readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>; readonly onChange: (value: string) => void }
  readonly loading?: boolean
  readonly empty?: boolean
}

export function SearchField({ value, onChange, placeholder, label, scope, loading, empty }: SearchFieldProps) {
  const id = useDshcId('search')
  return (
    <div className="dshc-search" {...stateAttrs(undefined, false, loading)}>
      <label className="dshc-sr-only" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="dshc-search__field"
        type="search"
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        aria-describedby={empty ? `${id}-empty` : undefined}
      />
      {scope ? (
        <select className="dshc-search__scope" value={scope.value} onChange={(event) => scope.onChange(event.target.value)} aria-label="搜索范围">
          {scope.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : null}
      {empty ? (
        <span className="dshc-sr-only" id={`${id}-empty`} aria-live="polite">
          没有匹配结果
        </span>
      ) : null}
    </div>
  )
}

/* ────────────────────────── C08 筛选器 ────────────────────────── */

export interface FilterChip {
  readonly key: string
  readonly label: string
  readonly pressed: boolean
  readonly disabled?: boolean
  readonly disabledReason?: string
  readonly count?: number
}

export interface FilterBarProps {
  readonly chips: ReadonlyArray<FilterChip>
  readonly onToggle: (key: string) => void
  readonly onClear?: () => void
  readonly empty?: boolean
}

export function FilterBar({ chips, onToggle, onClear, empty }: FilterBarProps) {
  return (
    <div className="dshc-filter" role="group" aria-label="筛选条件" {...(empty ? { 'data-dshc-state': 'empty' } : {})}>
      {chips.map((chip) => (
        <button
          key={chip.key}
          type="button"
          className="dshc-filter__chip dshc-interactive"
          aria-pressed={chip.pressed}
          aria-disabled={chip.disabled === true ? 'true' : undefined}
          title={chip.disabled === true ? chip.disabledReason : undefined}
          onClick={() => (chip.disabled === true ? undefined : onToggle(chip.key))}
        >
          {chip.pressed ? (
            <span aria-hidden="true">✓</span>
          ) : (
            <span aria-hidden="true">＋</span>
          )}
          {chip.label}
          {typeof chip.count === 'number' ? <span className="dshc-filter__count">{chip.count}</span> : null}
        </button>
      ))}
      {onClear ? (
        <Button variant="ghost" size="sm" onClick={onClear}>
          清除筛选
        </Button>
      ) : null}
      {empty ? <div className="dshc-empty">没有可用的筛选维度</div> : null}
    </div>
  )
}

/* ────────────────────────── C04 分段控件 ────────────────────────── */

export interface SegmentedOption {
  readonly value: string
  readonly label: string
}

export interface SegmentedProps {
  readonly label: string
  readonly options: ReadonlyArray<SegmentedOption>
  readonly value: string
  readonly onChange: (value: string) => void
  readonly as?: 'tablist' | 'radiogroup'
  readonly size?: 'sm' | 'md'
  readonly loading?: boolean
  readonly state?: DshcState
}

export function Segmented({ label, options, value, onChange, as = 'tablist', size = 'md', loading, state }: SegmentedProps) {
  const ref = useRef<HTMLDivElement | null>(null)
  const index = Math.max(0, options.findIndex((option) => option.value === value))

  const move = (delta: number): void => {
    const next = options[(index + delta + options.length) % options.length]
    if (next) onChange(next.value)
  }

  return (
    <div
      ref={ref}
      className={cx('dshc-seg', size === 'sm' && 'dshc-seg--sm')}
      role={as}
      aria-label={label}
      {...stateAttrs(state, false, loading)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          event.preventDefault()
          move(1)
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          event.preventDefault()
          move(-1)
        }
      }}
    >
      {options.map((option) => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            className="dshc-seg__item"
            role={as === 'tablist' ? 'tab' : 'radio'}
            aria-selected={as === 'tablist' ? selected : undefined}
            aria-checked={as === 'radiogroup' ? selected : undefined}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/* ────────────────────────── C12 菜单 ────────────────────────── */

export interface MenuItemSpec {
  readonly key: string
  readonly label: string
  readonly danger?: boolean
  readonly disabled?: boolean
  readonly disabledReason?: string
  readonly onSelect?: () => void
}

export interface MenuProps {
  readonly label: string
  readonly items: ReadonlyArray<MenuItemSpec>
  readonly separatorAfter?: ReadonlyArray<string>
  readonly state?: DshcState
  readonly emptyText?: string
}

export function Menu({ label, items, separatorAfter = [], state, emptyText = '没有可用操作' }: MenuProps) {
  if (items.length === 0) {
    return (
      <div className="dshc-menu" role="menu" aria-label={label} data-dshc-state="empty">
        <div className="dshc-empty">{emptyText}</div>
      </div>
    )
  }
  return (
    <div className="dshc-menu" role="menu" aria-label={label} {...stateAttrs(state)}>
      {items.map((item) => (
        <div key={item.key}>
          <button
            type="button"
            className={cx('dshc-menu__item', item.danger === true && 'dshc-menu__item--danger')}
            role="menuitem"
            aria-disabled={item.disabled === true ? 'true' : undefined}
            title={item.disabled === true ? item.disabledReason : undefined}
            onClick={() => (item.disabled === true ? undefined : item.onSelect?.())}
          >
            {item.label}
          </button>
          {separatorAfter.includes(item.key) ? <div className="dshc-menu__sep" role="separator" /> : null}
        </div>
      ))}
    </div>
  )
}

/* ────────────────────────── C13 通知 ────────────────────────── */

export interface NoticeProps {
  readonly kind?: 'info' | 'success' | 'warn' | 'danger'
  readonly variant?: 'toast' | 'banner' | 'inline'
  readonly title?: string
  readonly children: ReactNode
  readonly onClose?: () => void
  readonly closeLabel?: string
}

export function Notice({ kind = 'info', variant = 'inline', title, children, onClose, closeLabel = '关闭通知' }: NoticeProps) {
  const assertive = kind === 'danger'
  return (
    <div
      className={cx('dshc-notice', `dshc-notice--${variant}`, kind !== 'info' && `dshc-notice--${kind}`)}
      role={assertive ? 'alert' : 'status'}
      aria-live={assertive ? 'assertive' : 'polite'}
    >
      <div className="dshc-notice__text">
        {title ? <strong>{title}</strong> : null}
        {title ? ' ' : null}
        {children}
      </div>
      {onClose ? (
        <button type="button" className="dshc-notice__close" onClick={onClose} aria-label={closeLabel}>
          <span aria-hidden="true">✕</span>
        </button>
      ) : null}
    </div>
  )
}

/* ────────────────────────── C14 滑杆 ────────────────────────── */

export interface SliderProps {
  readonly label: string
  readonly value: number
  readonly min?: number
  readonly max?: number
  readonly step?: number
  /** 值后缀，例如 `%`。 */
  readonly unit?: string
  /** 两端语义：`{ low: '守旧恋旧', high: '猎奇探索' }`。 */
  readonly poles?: { readonly low: string; readonly high: string }
  readonly hint?: string
  readonly disabled?: boolean
  readonly onChange: (next: number) => void
}

/**
 * 滑杆（0-100 或自定义区间）。
 *
 * ## 为什么用 range 而不是数字框
 *
 * 大五人格、爱好热度、熟练度这些值的意义在**区间和位置**，不在精确数字 ——
 * 用户看到滑杆停在 70% 的位置，比看到「70」更容易判断"她算不算高"。
 *
 * ## 两端语义必须写出来
 *
 * 只给「开放性 70%」用户不知道 70 是高还是低。所以 `poles` 强制写两端
 * （「守旧恋旧 ↔ 猎奇探索」）—— 那才是这个值真正的含义。
 *
 * ## a11y
 *
 * 用原生 `<input type="range">`：键盘方向键、Home/End 都免费得到，
 * 屏幕阅读器也认。不自己造 div 拖动。
 */
export function Slider({
  label,
  value,
  min = 0,
  max = 100,
  step = 1,
  unit = '',
  poles,
  hint,
  disabled,
  onChange,
}: SliderProps) {
  const id = useDshcId('slider')
  const safe = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min
  const percent = max > min ? ((safe - min) / (max - min)) * 100 : 0

  return (
    <div className="dshc-slider" {...stateAttrs(undefined, disabled)}>
      <div className="dshc-slider__head">
        <label className="dshc-slider__label" htmlFor={id}>
          {label}
        </label>
        <output className="dshc-slider__value" htmlFor={id}>
          {safe}
          {unit}
        </output>
      </div>
      <input
        id={id}
        className="dshc-slider__input"
        type="range"
        min={min}
        max={max}
        step={step}
        value={safe}
        disabled={disabled}
        /* 已填充部分靠 CSS 变量画，不用额外 DOM */
        style={{ '--dshc-slider-fill': `${String(percent)}%` }}
        aria-valuetext={`${String(safe)}${unit}${poles === undefined ? '' : `（${poles.low} → ${poles.high}）`}`}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      {poles === undefined ? null : (
        <div className="dshc-slider__poles" aria-hidden="true">
          <span>{poles.low}</span>
          <span>{poles.high}</span>
        </div>
      )}
      {hint === undefined ? null : <p className="dshc-slider__hint">{hint}</p>}
    </div>
  )
}

/* ────────────────────────── C15 进度条 ────────────────────────── */

export interface ProgressProps {
  readonly label?: string
  readonly value: number
  readonly max?: number
  /** 值后缀，例如 `%`。 */
  readonly unit?: string
  /**
   * 颜色语义（对应 Gemini 规范的四色）。
   *
   * `warmth` 是"热度"专用（爱好热度），和 `warning` 分开是刻意的：
   * 热度低不是警告，只是"她最近没碰这个"；边界/消耗才是警告。
   */
  readonly tone?: 'normal' | 'success' | 'warmth' | 'warning'
  /** 数值旁的小字（例如「40% · 还差 6000」）。 */
  readonly note?: string
  /**
   * 起点（人填的基座值）。给了就渲染成 `起点 → 当前` 两段式。
   *
   * 为什么需要它：只显示「75%」时用户分不清这是自己设定的还是生成器推出来的。
   */
  readonly baseline?: number
  /** 校准入口：给了才显示 ⚡ 按钮（生成器跑偏时的逃生舱）。 */
  readonly onCalibrate?: () => void
  readonly calibrateLabel?: string
}

/**
 * 进度条（只读展示）。
 *
 * **不做成可拖动的**：进度是生成器算出来的（完成了几次相关日程），
 * 人拖它等于伪造事实。要改初始值请改基座里的字段，不要在这里拖。
 */
export function Progress({
  label,
  value,
  max = 100,
  unit = '%',
  tone = 'normal',
  note,
  baseline,
  onCalibrate,
  calibrateLabel = '校准',
}: ProgressProps) {
  const safeMax = max > 0 ? max : 100
  const safe = Number.isFinite(value) ? Math.min(safeMax, Math.max(0, value)) : 0
  const percent = (safe / safeMax) * 100
  const base =
    baseline === undefined ? undefined : Math.min(safeMax, Math.max(0, Number.isFinite(baseline) ? baseline : 0))
  const basePercent = base === undefined ? 0 : (base / safeMax) * 100
  /*
   * 起落相同时**不画箭头**。
   *
   * 生成器还没接线时 value === baseline，显示「60% → 60%」只是噪音 ——
   * 两段式要传达的是"有变化"，没变化时它不该占位置。
   */
  const showBaseline = base !== undefined && Math.abs(base - safe) > 0.05

  return (
    <div className="dshc-progress" data-tone={tone}>
      {label === undefined && note === undefined && !showBaseline ? null : (
        <div className="dshc-progress__head">
          {label === undefined ? null : <span className="dshc-progress__label">{label}</span>}
          <span className="dshc-progress__value">
            {/*
              * 两段式「起点 → 当前」。
              *
              * 这是整个面板里最重要的一个信息设计：用户看到 75% 时，
              * 必须能立刻分清哪部分是自己填的（基座）、哪部分是生成器推的（演化）。
              * 显示成 `30% → 75%` 就一句话说完，比小折线省地方、比纯只读有控制感。
              */}
            {showBaseline ? (
              <>
                <span className="dshc-progress__base">
                  {Number.isInteger(base) ? base : base.toFixed(1)}
                  {unit}
                </span>
                <span aria-hidden="true"> → </span>
                {Number.isInteger(safe) ? safe : safe.toFixed(1)}
                {unit}
              </>
            ) : (
              <>
                {Number.isInteger(safe) ? safe : safe.toFixed(1)}
                {unit}
              </>
            )}
            {note === undefined ? '' : ` · ${note}`}
          </span>
          {/*
            * 校准入口（逃生舱）。
            *
            * 生成器把关系演化成「冷战」而用户不同意时，没有这个按钮他就只能去改
            * JSON。做成小图标而不是按钮，是为了不让它抢走"这是只读状态"的信号。
            */}
          {onCalibrate === undefined ? null : (
            <button
              type="button"
              className="dshc-progress__calibrate"
              aria-label={`${calibrateLabel}${label === undefined ? '' : label}`}
              title={calibrateLabel}
              onClick={onCalibrate}
            >
              ⚡
            </button>
          )}
        </div>
      )}
      <div
        className="dshc-progress__track"
        role="progressbar"
        aria-valuenow={safe}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        aria-label={label ?? '进度'}
        aria-valuetext={showBaseline ? `起点 ${String(base)}，当前 ${String(safe)}` : undefined}
      >
        {/* 起点部分：浅一档，表示"这是我填的" */}
        {showBaseline ? (
          <div className="dshc-progress__baseline" style={{ inlineSize: `${String(basePercent)}%` }} />
        ) : null}
        <div className="dshc-progress__fill" style={{ inlineSize: `${String(percent)}%` }} />
      </div>
    </div>
  )
}

/* ────────────────────────── C16 卡片列表 ────────────────────────── */

export interface CardListProps<T> {
  readonly label: string
  readonly items: readonly T[]
  /** 每条的唯一键。 */
  readonly keyOf: (item: T, index: number) => string
  /** 卡片标题（收起时可见）。 */
  readonly titleOf: (item: T) => string
  /** 卡片副标题（收起时可见）。 */
  readonly subtitleOf?: (item: T) => string
  readonly renderItem: (item: T, index: number) => ReactNode
  readonly onAdd?: () => void
  readonly onRemove?: (item: T, index: number) => void
  readonly addLabel?: string
  readonly removeLabel?: string
  readonly emptyText?: string
  readonly disabled?: boolean
}

/**
 * 可增删的卡片列表（身份槽 / 爱好 / 持有物 / NPC）。
 *
 * ## 为什么默认收起
 *
 * 身份卡有 8 个字段、爱好卡有 7 个 —— 全展开的话一屏塞不下两张。
 * 平时只看标题（「设计师 · 某设计工作室 · 进行中」），点开才编辑。
 *
 * ## 删除要二次确认吗
 *
 * 不要。这些东西**删了能再填**（不像人设的稳定层会归档版本）。
 * 二次确认堆太多会让"整理列表"变成苦差事。
 */
export function CardList<T>({
  label,
  items,
  keyOf,
  titleOf,
  subtitleOf,
  renderItem,
  onAdd,
  onRemove,
  addLabel = '+ 添加',
  removeLabel = '删除',
  emptyText = '还没有条目。',
  disabled,
}: CardListProps<T>) {
  return (
    <div className="dshc-cardlist" role="group" aria-label={label}>
      {items.length === 0 ? <p className="dshc-cardlist__empty">{emptyText}</p> : null}
      {items.map((item, index) => (
        <details key={keyOf(item, index)} className="dshc-cardlist__item">
          <summary className="dshc-cardlist__head">
            <span className="dshc-cardlist__title">{titleOf(item)}</span>
            {subtitleOf === undefined ? null : (
              <span className="dshc-cardlist__sub">{subtitleOf(item)}</span>
            )}
          </summary>
          <div className="dshc-cardlist__body">{renderItem(item, index)}</div>
          {onRemove === undefined ? null : (
            <div className="dshc-cardlist__foot">
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => onRemove(item, index)}
              >
                {removeLabel}
              </Button>
            </div>
          )}
        </details>
      ))}
      {onAdd === undefined ? null : (
        <div className="dshc-cardlist__add">
          <Button variant="secondary" size="sm" disabled={disabled} onClick={onAdd}>
            {addLabel}
          </Button>
        </div>
      )}
    </div>
  )
}