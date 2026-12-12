/**
 * 表面类组件（C01 侧栏、C02 顶栏、C03 工具条、C09 面板、C10 抽屉、C11 模态）
 *
 * 规格来源：docs/liquid-glass-design-system.md §5.3、§10.7（浮层挂载）、§10.8（默认面板内挂）。
 * 浮层默认渲染在调用方的面板容器内部（不挂 body）；只有显式 `escape` 才提到整屏层级，
 * 且 z-index 用 `--dshc-z-escape`（= 宿主模态带，禁止 ≥1100）。
 */

import type { ReactNode } from 'react'
import { cx, hostHasForeignModal, stateAttrs, useDshcId, useFocusTrap, type DshcState } from './base.tsx'
import { Button } from './controls.tsx'

/* ────────────────────────── C01 玻璃侧栏（面板内二级导航） ────────────────────────── */

export interface NavItem {
  readonly key: string
  readonly label: string
  readonly icon?: ReactNode
  readonly disabled?: boolean
  readonly disabledReason?: string
}

export interface SidebarProps {
  readonly label: string
  readonly items: ReadonlyArray<NavItem>
  readonly activeKey: string
  readonly onSelect: (key: string) => void
  /** 形态由面板宽度决定（ResizeObserver 写入），不按视口。 */
  readonly nav?: 'full' | 'rail' | 'tabs'
  readonly brand?: ReactNode
  readonly footer?: ReactNode
  readonly state?: DshcState
  readonly glass?: 1 | 2 | 3
}

export function Sidebar({ label, items, activeKey, onSelect, nav = 'full', brand, footer, state, glass = 2 }: SidebarProps) {
  return (
    <div className={cx('dshc-sidebar', 'dshc-glass', `dshc-glass--${glass}`)} data-dshc-nav={nav} {...stateAttrs(state)}>
      {brand ? <div className="dshc-sidebar__brand">{brand}</div> : null}
      <nav className="dshc-sidebar__nav" aria-label={label}>
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            className="dshc-sidebar__item dshc-interactive"
            aria-current={item.key === activeKey ? 'page' : undefined}
            aria-disabled={item.disabled === true ? 'true' : undefined}
            title={nav === 'rail' || item.disabled === true ? (item.disabledReason ?? item.label) : undefined}
            onClick={() => (item.disabled === true ? undefined : onSelect(item.key))}
          >
            {item.icon}
            {nav === 'rail' ? <span className="dshc-sr-only">
                {item.icon === undefined ? null : <span className="dshc-nav-icon">{item.icon}</span>}
                {item.label}</span> : <span>{item.label}</span>}
            {item.disabled === true && nav !== 'rail' ? <span className="dshc-field__hint">未启用</span> : null}
          </button>
        ))}
      </nav>
      {footer ? <div className="dshc-sidebar__footer">{footer}</div> : null}
      {items.length === 0 ? <div className="dshc-empty">没有可显示的页面</div> : null}
    </div>
  )
}

/* ────────────────────────── C02 顶部导航 ────────────────────────── */

export interface TopNavProps {
  readonly title: string
  readonly crumbs?: ReadonlyArray<{ readonly label: string; readonly onClick?: () => void }>
  readonly actions?: ReactNode
  readonly compact?: boolean
  readonly glass?: 1 | 2 | 3
}

export function TopNav({ title, crumbs = [], actions, compact, glass = 2 }: TopNavProps) {
  const titleId = useDshcId('page-title')
  return (
    <header className={cx('dshc-topnav', 'dshc-glass', `dshc-glass--${glass}`)} data-dshc-compact={compact === true ? 'true' : 'false'}>
      <div className="dshc-grow">
        {crumbs.length > 0 ? (
          <nav className="dshc-topnav__crumbs" aria-label="面包屑">
            {crumbs.map((crumb, index) => (
              <span key={`${crumb.label}-${index}`}>
                {crumb.onClick ? (
                  <button type="button" className="dshc-btn--ghost dshc-btn--sm" onClick={crumb.onClick}>
                    {crumb.label}
                  </button>
                ) : (
                  crumb.label
                )}
                {index < crumbs.length - 1 ? <span aria-hidden="true"> / </span> : null}
              </span>
            ))}
          </nav>
        ) : null}
        <h1 className="dshc-topnav__title" id={titleId} tabIndex={-1}>
          {title}
        </h1>
      </div>
      {actions ? <div className="dshc-topnav__actions">{actions}</div> : null}
    </header>
  )
}

/* ────────────────────────── C03 工具条 ────────────────────────── */

export interface ToolbarProps {
  readonly label: string
  readonly children: ReactNode
  readonly sticky?: boolean
  readonly floating?: boolean
  readonly loading?: boolean
  readonly glass?: 1 | 2 | 3
}

export function Toolbar({ label, children, sticky, floating, loading, glass = 1 }: ToolbarProps) {
  return (
    <div
      className={cx('dshc-toolbar', 'dshc-glass', `dshc-glass--${glass}`, sticky === true && 'dshc-toolbar--sticky', floating === true && 'dshc-toolbar--floating')}
      role="toolbar"
      aria-label={label}
      {...stateAttrs(undefined, false, loading)}
    >
      {children}
    </div>
  )
}

/* ────────────────────────── C09 面板 ────────────────────────── */

export interface PanelProps {
  readonly title?: string
  /*
   * 图标：`Panel` 的实现一直在解构它（`({ title, icon, ... })`），
   * 但 props 类型里从来没声明过 —— 也就是说这个能力**写了三年没人能用**，
   * 传 `icon` 会被 TS 拒（以前 client 不做类型检查，所以没人发现）。
   */
  readonly icon?: ReactNode
  readonly subtitle?: ReactNode
  readonly actions?: ReactNode
  readonly variant?: 'read' | 'plain' | 'glass'
  readonly flush?: boolean
  readonly state?: DshcState
  readonly emptyText?: string
  readonly errorText?: string
  readonly children?: ReactNode
  readonly as?: 'section' | 'article'
}

export function Panel({ title, icon, subtitle, actions, variant = 'read', flush, state, emptyText, errorText, children, as = 'section' }: PanelProps) {
  const titleId = useDshcId('panel-title')
  const Tag = as
  return (
    <Tag className={cx('dshc-panel', `dshc-panel--${variant}`)} aria-labelledby={title ? titleId : undefined} {...stateAttrs(state)}>
      {title ? (
        <div className="dshc-panel__head">
          {icon === undefined ? null : <span className="dshc-panel__icon">{icon}</span>}
          <h2 className="dshc-panel__title" id={titleId}>
            {title}
          </h2>
          {subtitle ? <span className="dshc-read__meta">{subtitle}</span> : null}
          {actions ? <div className="dshc-grow" /> : null}
          {actions}
        </div>
      ) : null}
      <div className={cx('dshc-panel__body', flush === true && 'dshc-panel__body--flush')}>
        {state === 'empty' && (emptyText ?? children) ? <div className="dshc-empty">{emptyText ?? children}</div> : null}
        {state === 'error' && errorText ? <div className="dshc-empty" role="alert">{errorText}</div> : null}
        {state !== 'empty' ? children : null}
      </div>
    </Tag>
  )
}

/* ────────────────────────── C10 抽屉（证据抽屉） ────────────────────────── */

export interface DrawerProps {
  readonly open: boolean
  readonly title: string
  readonly onClose: () => void
  readonly side?: 'right' | 'bottom'
  readonly actions?: ReactNode
  readonly footer?: ReactNode
  readonly state?: DshcState
  readonly emptyText?: string
  readonly errorText?: string
  readonly escape?: boolean
  readonly children?: ReactNode
}

export function Drawer({ open, title, onClose, side = 'right', actions, footer, state, emptyText, errorText, escape, children }: DrawerProps) {
  const titleId = useDshcId('drawer-title')
  const containerRef = useFocusTrap(open, { onEscape: onClose })
  const foreignModal = open && typeof document !== 'undefined' ? hostHasForeignModal(document.querySelector<HTMLElement>('.dshc-root')) : false

  if (!open) return null

  return (
    <div className="dshc-drawer-layer" data-dshc-portal={escape === true ? 'escape' : undefined}>
      <div className="dshc-scrim" aria-hidden="true" onClick={onClose} />
      <div
        ref={containerRef}
        className={cx('dshc-drawer', side === 'bottom' && 'dshc-drawer--bottom')}
        role="dialog"
        aria-modal={foreignModal ? undefined : 'true'}
        aria-labelledby={titleId}
        tabIndex={-1}
        {...stateAttrs(state)}
      >
        <div className="dshc-drawer__head">
          <h2 className="dshc-drawer__title" id={titleId} tabIndex={-1}>
            {title}
          </h2>
          <div className="dshc-grow" />
          {actions}
          <Button variant="icon" label="关闭抽屉" onClick={onClose}>
            ✕
          </Button>
        </div>
        <div className="dshc-drawer__body dshc-scroll">
          {state === 'loading' ? (
            <div className="dshc-stack" aria-busy="true">
              <div className="dshc-skeleton" data-dshc-size="block" />
              <div className="dshc-skeleton" data-dshc-size="block" />
            </div>
          ) : null}
          {state === 'empty' ? <div className="dshc-empty">{emptyText ?? '暂无内容'}</div> : null}
          {state === 'error' ? (
            <div className="dshc-empty" role="alert">
              {errorText ?? '读取失败'}
            </div>
          ) : null}
          {state !== 'empty' && state !== 'error' ? children : null}
        </div>
        {footer ? <div className="dshc-drawer__foot">{footer}</div> : null}
      </div>
    </div>
  )
}

/* ────────────────────────── C11 模态框 ────────────────────────── */

export interface ModalProps {
  readonly open: boolean
  readonly title: string
  readonly onClose: () => void
  readonly size?: 'sm' | 'md' | 'lg'
  readonly danger?: boolean
  readonly footer?: ReactNode
  readonly state?: DshcState
  readonly errorText?: string
  readonly escape?: boolean
  readonly children?: ReactNode
}

export function Modal({ open, title, onClose, size = 'md', danger, footer, state, errorText, escape, children }: ModalProps) {
  const titleId = useDshcId('modal-title')
  const containerRef = useFocusTrap(open, { onEscape: onClose })

  if (!open) return null

  return (
    <div className="dshc-modal-layer" data-dshc-portal={escape === true ? 'escape' : undefined}>
      <div className="dshc-scrim" aria-hidden="true" onClick={onClose} />
      <div
        ref={containerRef}
        className={cx('dshc-modal', size !== 'md' && `dshc-modal--${size}`)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        {...stateAttrs(state)}
      >
        <div className="dshc-modal__head">
          <h2 className="dshc-modal__title" id={titleId}>
            {title}
          </h2>
        </div>
        <div className="dshc-modal__body dshc-scroll">
          {state === 'error' ? (
            <div className="dshc-field__error" role="alert">
              {errorText ?? '操作失败'}
            </div>
          ) : null}
          {children}
        </div>
        <div className="dshc-modal__foot">
          {/* 破坏性操作时初始焦点落在"取消"（§5.3 C11），因此取消放前面并 autoFocus */}
          <Button variant="ghost" onClick={onClose} autoFocus={danger === true}>
            取消
          </Button>
          {footer}
        </div>
      </div>
    </div>
  )
}
