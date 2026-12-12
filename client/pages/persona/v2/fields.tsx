/**
 * 人设编辑页 v2 的公共零件。
 *
 * 七个分组各自一个文件，但它们的**排版节奏必须一致** —— 否则一屏里
 * 「生理」只有三个框、「性格」有十条滑杆，看起来忽胖忽瘦。
 *
 * 这个文件把三件事定死：
 * ```
 * ① 分组的容器形状（`Group`）
 * ② 字段的成对布局（`Pair`，窄字段两两并排）
 * ③ 标签编辑器（`TagEditor`，外貌标签/消费观/口癖这类）
 * ```
 *
 * 为什么单独一个文件而不是塞进各分组：`TagEditor` 在三个分组里都要用，
 * 复制三遍迟早会分叉（改了一处忘了另两处）。
 */

import { useState, type JSX, type ReactNode } from 'react'

import { Button, Input } from '../../../design-system/components/index.ts'

/** 分组容器：统一间距与标题层级。 */
/**
 * 分组的容器。
 *
 * **不收 `title`** —— 标题由外层 `<details>` 的折叠头渲染（规范要求固定 52px）。
 * 这里只管"这组影响什么"那一句说明，以及统一间距。
 */
export function Group({
  purpose,
  children,
}: {
  /** 一句话说明这组影响什么（生成器读它做什么）。 */
  readonly purpose: string
  readonly children: ReactNode
}): JSX.Element {
  return (
    <div className="dshc-pv2-group">
      <p className="dshc-read__meta" style={{ margin: 0 }}>
        {purpose}
      </p>
      {children}
    </div>
  )
}

/** 窄字段两两并排（身高 + 体型、性别 + 生日）。 */
export function Pair({ children }: { readonly children: ReactNode }): JSX.Element {
  return <div className="dshc-pv2-pair">{children}</div>
}

/**
 * 标签编辑器：一行一个的字符串数组。
 *
 * 只做**增删**，不做排序 —— 这些标签（外貌特征、消费观）没有先后语义，
 * 排序只会让用户多花时间。
 */
export function TagEditor({
  label,
  hint,
  values,
  placeholder,
  disabled,
  onChange,
}: {
  readonly label: string
  readonly hint?: string
  readonly values: readonly string[]
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly onChange: (next: readonly string[]) => void
}): JSX.Element {
  const [draft, setDraft] = useState('')

  const add = (): void => {
    const text = draft.trim()
    if (text.length === 0) return
    // 去重：同一个标签加两次没有意义
    if (values.includes(text)) {
      setDraft('')
      return
    }
    onChange([...values, text])
    setDraft('')
  }

  return (
    <div className="dshc-stack">
      <div className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
        {label}
      </div>
      {values.length === 0 ? null : (
        <div className="dshc-pv2-tags">
          {values.map((value, index) => (
            <span key={`${value}-${String(index)}`} className="dshc-pv2-tag">
              {value}
              <button
                type="button"
                disabled={disabled}
                aria-label={`删除标签 ${value}`}
                onClick={() => onChange(values.filter((_, i) => i !== index))}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="dshc-row" style={{ gap: 'var(--dshc-s-2)' }}>
        <Input
          className="dshc-grow"
          value={draft}
          placeholder={placeholder ?? '输入后回车添加'}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              add()
            }
          }}
        />
        <Button variant="secondary" size="sm" disabled={disabled} onClick={add}>
          添加
        </Button>
      </div>
      {hint === undefined ? null : (
        <p className="dshc-read__meta" style={{ margin: 0 }}>
          {hint}
        </p>
      )}
    </div>
  )
}

/**
 * 数字输入 + 单位。
 *
 * 不用 `type="number"` 的原生步进器 —— 它在不同浏览器里长得不一样，
 * 而且对这个面板来说「点一下加 1」的效率低于直接打字。
 */
export function NumberField({
  label,
  hint,
  value,
  min,
  max,
  unit,
  disabled,
  onChange,
}: {
  readonly label: string
  readonly hint?: string
  readonly value: number | undefined
  readonly min?: number
  readonly max?: number
  readonly unit?: string
  readonly disabled?: boolean
  readonly onChange: (next: number | undefined) => void
}): JSX.Element {
  return (
    <label className="dshc-stack" style={{ gap: 2 }}>
      <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
        {label}
        {unit === undefined ? '' : `（${unit}）`}
      </span>
      <input
        className="dshc-input"
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        disabled={disabled}
        value={value === undefined ? '' : String(value)}
        onChange={(event) => {
          const raw = event.target.value.trim()
          if (raw.length === 0) {
            onChange(undefined)
            return
          }
          const parsed = Number(raw)
          if (!Number.isFinite(parsed)) return
          const clamped =
            min !== undefined && parsed < min
              ? min
              : max !== undefined && parsed > max
                ? max
                : parsed
          onChange(clamped)
        }}
      />
      {hint === undefined ? null : (
        <span className="dshc-read__meta" style={{ fontSize: 'var(--dshc-fs-11)' }}>
          {hint}
        </span>
      )}
    </label>
  )
}

/** 下拉选择（枚举字段：性别、作息类型、幽默类型……）。 */
export function SelectField<T extends string>({
  label,
  hint,
  value,
  options,
  disabled,
  onChange,
}: {
  readonly label: string
  readonly hint?: string
  readonly value: T | undefined
  readonly options: readonly { readonly value: T; readonly label: string }[]
  readonly disabled?: boolean
  readonly onChange: (next: T) => void
}): JSX.Element {
  return (
    <label className="dshc-stack" style={{ gap: 2 }}>
      <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
        {label}
      </span>
      <select
        className="dshc-input"
        disabled={disabled}
        value={value ?? ''}
        onChange={(event) => {
          const next = event.target.value
          const hit = options.find((option) => option.value === next)
          if (hit !== undefined) onChange(hit.value)
        }}
      >
        {value === undefined ? <option value="">（未选）</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {hint === undefined ? null : (
        <span className="dshc-read__meta" style={{ fontSize: 'var(--dshc-fs-11)' }}>
          {hint}
        </span>
      )}
    </label>
  )
}

/** 多行文本（自述、描述）。 */
export function AreaField({
  label,
  hint,
  value,
  rows = 3,
  disabled,
  onChange,
}: {
  readonly label: string
  readonly hint?: string
  readonly value: string
  readonly rows?: number
  readonly disabled?: boolean
  readonly onChange: (next: string) => void
}): JSX.Element {
  return (
    <label className="dshc-stack" style={{ gap: 2 }}>
      <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
        {label}
      </span>
      <textarea
        className="dshc-input"
        rows={rows}
        disabled={disabled}
        value={value}
        style={{ resize: 'vertical' }}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint === undefined ? null : (
        <span className="dshc-read__meta" style={{ fontSize: 'var(--dshc-fs-11)' }}>
          {hint}
        </span>
      )}
    </label>
  )
}

/** 单行文本。 */
export function LineField({
  label,
  hint,
  value,
  placeholder,
  disabled,
  onChange,
}: {
  readonly label: string
  readonly hint?: string
  readonly value: string
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly onChange: (next: string) => void
}): JSX.Element {
  return (
    <label className="dshc-stack" style={{ gap: 2 }}>
      <span className="dshc-kv__key" style={{ fontSize: 'var(--dshc-fs-12)' }}>
        {label}
      </span>
      <Input
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint === undefined ? null : (
        <span className="dshc-read__meta" style={{ fontSize: 'var(--dshc-fs-11)' }}>
          {hint}
        </span>
      )}
    </label>
  )
}

/**
 * 单选 chip 行（表达风格用）。
 *
 * ## 为什么不用下拉
 *
 * 一个下拉占一整行、还要点开才知道有哪些选项。五个下拉就是一屏。
 * chip 组一行放得下 3-5 个候选，**扫一眼就知道全部可能** ——
 * 对「幽默感」「说话节奏」这种本来就没几个值、但用户需要先看见才能选的字段，
 * 展开式比收起着好。
 *
 * ## 为什么是单选不是多选
 *
 * 幽默感可以是"冷幽默 + 自嘲"混用，但**主风格只有一个** —— 那段文本的底色是哪种。
 * 多选会让生成器拿到互相冲突的指令（"俏皮"和"严肃"同时生效，她到底怎么说话）。
 */
export function ChipRow<T extends string>({
  label,
  hint,
  value,
  options,
  disabled,
  onChange,
}: {
  readonly label: string
  readonly hint?: string
  readonly value: T
  readonly options: readonly { readonly value: T; readonly label: string }[]
  readonly disabled?: boolean
  readonly onChange: (next: T) => void
}): JSX.Element {
  return (
    <div className="dshc-pv2-chiprow">
      <span className="dshc-pv2-chiprow__label">{label}</span>
      <div className="dshc-pv2-chips" role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            className="dshc-pv2-chip"
            data-active={value === option.value ? 'true' : undefined}
            disabled={disabled}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
      {hint === undefined ? null : <span className="dshc-pv2-chiprow__hint">{hint}</span>}
    </div>
  )
}