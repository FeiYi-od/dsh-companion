/**
 * 页面外壳：统一标题、说明、只读/写操作标注与内容区
 *
 * 约定（§10.2 / §12.2）：每个页面顶部必须写清"这块数据来自谁、现在是否可用"，
 * 任何按钮都要标明是只读还是写操作；无数据时显示"等待某服务"，**不填假数据**。
 */

import type { ReactNode } from 'react'
import { Notice } from '../design-system/components/index.ts'

export interface PageShellProps {
  readonly title: string
  readonly hideTitle?: boolean
  readonly purpose: string
  /** 数据来源说明（例如"记忆服务 MemoryQueryService.list"）。 */
  readonly dataSource: string
  /**
   * 数据态（明确五态）：只有 `unconfigured`（根本没配数据层）才显示"未就绪"横幅。
   * **loading 不许显示成未就绪**——那会让人以为永远等不到数据。
   */
  readonly dataState?: 'loading' | 'ready' | 'empty' | 'error' | 'unconfigured'
  /**
   * 旧布尔口径（2026-11-07 修复）：十一处页面里有八处传的是 `ready={...}`，
   * 但本组件此前只认 `dataState` —— 那个 prop 被 React 丢掉，`dataState` 恒为
   * `undefined`，于是"数据层未就绪"横幅**永远不显示**，页面在接口挂了的时候
   * 看起来像"就是没数据"。现在两个口径都接受，内部统一折算成 `dataState`。
   */
  readonly ready?: boolean
  /** 未就绪时的原因（默认给 dev-contracts 口径）。 */
  readonly blockedReason?: string
  readonly actions?: ReactNode
  readonly children: ReactNode
}

export function PageShell({ title, hideTitle, purpose, dataSource, dataState, ready, blockedReason, actions, children }: PageShellProps) {
  // 两个口径并存时 `dataState` 优先（它信息更多）；只有 `ready` 时按布尔折算。
  const resolvedState = dataState ?? (ready === undefined ? undefined : ready ? 'ready' : 'unconfigured')
  const showUnconfigured = resolvedState === 'unconfigured'

  return (
    <section className="dshc-stack" aria-label={title}>
      {/*
       * 标题行：窄屏必须**换行**（2026-11-09 修）。
       *
       * 原来是 `display:flex` 不换行 + 左边 `dshc-grow`，标题说明一长就把
       * 右侧 `actions` 挤出容器 —— 实测 700px 宽时世界观页的「保存」按钮
       * 只露出半个「已保存」，**按钮还在，但点不到**。
       *
       * `flex-wrap: wrap` + 给 actions 一个 `margin-inline-start: auto`：
       * 宽屏时按钮仍靠右，窄屏时按钮整块折到下一行、右对齐，不会被裁。
       */}
      {!hideTitle || purpose.length > 0 || actions !== undefined ? (
        <div className="dshc-row dshc-page__head">
          <div className="dshc-grow">
            {hideTitle ? null : <h2 className="dshc-panel__title">{title}</h2>}
            {purpose.length > 0 ? <p className="dshc-read__meta">{purpose}</p> : null}
          </div>
          {actions === undefined ? null : <div className="dshc-page__actions">{actions}</div>}
        </div>
      ) : null}

      {dataSource.length > 0 ? (
        <p className={resolvedState === 'error' || showUnconfigured ? 'dshc-read__meta' : 'dshc-sr-only'}>数据来源：{dataSource}</p>
      ) : null}

      {showUnconfigured ? (
        <Notice kind="warn" variant="inline" title="数据层未就绪">
          {blockedReason ?? '宿主 API 路由与对应服务尚未定稿，本页按"无数据"呈现；布局与降级文案已按规范实现，接入后无需改结构。'}
        </Notice>
      ) : null}

      {children}
    </section>
  )
}
