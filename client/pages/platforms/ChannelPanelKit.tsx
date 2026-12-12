/**
 * 接入插件管理面板 · 共用外壳（2026-11-10）。
 *
 * ## 为什么要抽这一层
 *
 * 用户要求「平台这栏集成几个接入插件的管理页面」。
 *
 * 如果每个平台各写一套 `<section>` 骨架，会出现两个问题：
 *
 * ```
 * 1. 视觉漂移：B 站的分节头是粉色、QQ 的是灰色，看着像两个产品的
 * 2. 修一处要改七处：改个间距得翻所有面板
 * ```
 *
 * 所以把「一块带标题/提示/右侧动作的卡片」抽成 `ChannelSection`，
 * 各平台面板只写内容。
 *
 * ## 和各平台面板的关系
 *
 * ```
 * ChannelSection        这一层：外观、间距、标题层级
 *   BilibiliPanel       B 站：六块真实内容
 *   QqPanel             QQ：连接态 + 外部管理指引
 * ```
 *
 * ## 视觉口径
 *
 * 全部走 `--pv2-bili-*` 令牌（见 `tokens/pv2-tokens.css`）。
 * 那组 token 的名字带 `bili` 是历史原因，但语义是「接入插件」通用 ——
 * 所以 QQ 面板也用同一组，两边的粉色调才是一致的。
 */

import { type JSX, type ReactNode } from 'react'

/** 状态四态。 */
export type ChannelTone = 'ok' | 'warn' | 'idle' | 'danger'

/** 分节（标题 + 提示 + 右侧动作 + 内容）。 */
export function ChannelSection({
  title,
  hint,
  actions,
  children,
}: {
  readonly title: string
  readonly hint?: string
  readonly actions?: JSX.Element | null
  /*
   * 用 `ReactNode` 而不是 `JSX.Element | ...`：
   * `Notice` 这类组件的返回类型被推断成 `ReactElement<unknown> | null`，
   * 和 `JSX.Element`（= `ReactElement<any>`）不兼容 —— 而 `ReactNode` 两者都收。
   */
  readonly children: ReactNode
}): JSX.Element {
  return (
    <section className="dshc-bili-section">
      <div className="dshc-bili-section__head">
        <div className="dshc-bili-section__title-wrap">
          <h4 className="dshc-bili-section__title">{title}</h4>
          {hint === undefined ? null : <p className="dshc-bili-section__hint">{hint}</p>}
        </div>
        {actions ?? null}
      </div>
      <div className="dshc-bili-section__body">{children}</div>
    </section>
  )
}

/** 状态点 + 文字。 */
export function ChannelStatus({ tone, text }: { readonly tone: ChannelTone; readonly text: string }): JSX.Element {
  return (
    <span className="dshc-bili-status" data-tone={tone}>
      <i className="dshc-bili-status__dot" />
      {text}
    </span>
  )
}

/** 大数字指标。 */
export function ChannelMetric({
  value,
  label,
  tone = 'idle',
}: {
  readonly value: string | number
  readonly label: string
  readonly tone?: ChannelTone | 'accent'
}): JSX.Element {
  return (
    <div className="dshc-bili-metric" data-tone={tone}>
      <span className="dshc-bili-metric__value">{value}</span>
      <span className="dshc-bili-metric__label">{label}</span>
    </div>
  )
}

/** 键值行。 */
export function ChannelRow({ label, value }: { readonly label: string; readonly value: string }): JSX.Element {
  return (
    <div className="dshc-bili-account__row">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

/** 面板根容器 —— 统一的外边距与纵向节奏。 */
export function ChannelShell({ children }: { readonly children: ReactNode }): JSX.Element {
  return <div className="dshc-bili">{children}</div>
}
