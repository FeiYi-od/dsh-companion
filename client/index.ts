/**
 * DSH client 插件入口（`dsh.client` → `lib/client.js`）
 *
 * 这份入口的每一行都是探针实测换来的，别再"顺手"改结构：
 *   1. `inject` **只能有 `slots`** —— 写成 `['slots','theme','locale']` 会让入口激活失败；
 *      `ctx.inject([...], cb)` 子级注入实测同样会失败。
 *   2. `ctx.slots.register(options, component)` —— **component 是第二个参数**。
 *   3. `ctx.slots` 不 inject 就是 `undefined` → apply 里访问即 TypeError →
 *      宿主吞成一行 `dsh-companion: failed`（无堆栈）。
 *   4. 样式在 apply 里注入（实测生效，且首帧就有样式）。
 *   5. apply 必须**返回 disposer**，卸载时清掉 style 与 slot 条目。
 *
 * ## 2026-11-09：从"自动弹出"改成"侧栏入口"
 *
 * 原来这里有一行 `layout.selectPanel(PANEL_KEY)` —— 它让**打开 DSH 就直接
 * 进陪伴面板**。用户要的是「把这个陪伴插件做一个入口，而不是一打开 dsh
 * 就自动弹出，入口在 dsh 新会话的下面」。
 *
 * 侧栏入口的注册方式取自 `dsh-client-ui-sidebar` 的 README（§全局面板入口）：
 * ```
 * 插件在 root 作用域的 sidebar.panellist list 中注册图标组件，
 * 提供 id、可选 order、以及字符串或 locale-aware 的 label。
 * 同一个 id 寻址布局中 root 作用域 main keyed slot 的组件。
 * ```
 * 也就是说：**只要在这个 list 里注册，侧栏就自动出现一行，点了自动
 * selectPanel(id)** —— 不需要我们自己调 selectPanel，也不该在启动时调。
 *
 * `order` 控制位置：宿主的「插件」是 0、「自动化任务」大概是 1，
 * 所以这里用 10，排在它们后面（也就是用户说的"新会话下面"那一组的最末）。
 */

import { DESIGN_SYSTEM_CSS } from './design-system/styles.generated.ts'
import { injectDesignSystemStyles } from './design-system/index.ts'
import { CompanionPanelIcon } from './nav-icon.tsx'
import { ProbePanel } from './panel.tsx'

export const name = 'dsh-companion-client'

/** 面板在宿主 `main` slot 里的 key（同时是侧栏条目的 `id`）。 */
export const PANEL_KEY = 'dsh-companion'

/**
 * 侧栏条目在 panellist 里的位置。
 *
 * 宿主自带的「插件」是 0，实测「自动化任务」也在个位数 —— 第一版用 10
 * 结果插在两者**中间**了。用户要的是「在新会话下面」这一组的最末，
 * 所以给一个明显更大的值。
 */
const SIDEBAR_ORDER = 100

export const inject = ['slots']

interface ClientContextLike {
  readonly slots: {
    register: (entry: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown) => () => void
    /**
     * 声明感知注入（2026-11-09 加）。
     *
     * 侧栏包可能比我们晚激活 —— 直接 `register` 到它声明的 slot 会静默丢弃。
     * `inject(name, cb)` 让注册跟着 slot 的生命周期走：slot 上线时才注册，
     * 下线时回调返回的 disposer 自动执行。
     */
    inject?: (name: string, factory: () => () => void) => void
  }
  /** 可选服务读取：**不声明 inject**，缺失即 undefined（声明会拖垮激活，见文件头）。 */
  readonly get?: (name: string) => unknown
}

/** layout 服务的形状（只声明用到的）。 */
interface LayoutServiceLike {
  readonly selectPanel?: (key: string) => void
}


export function apply(ctx: ClientContextLike): () => void {
  try {
    const disposers: Array<() => void> = []

    disposers.push(injectDesignSystemStyles(DESIGN_SYSTEM_CSS))

    /* 主面板：注册到 `main` slot，key 必须和侧栏条目的 id 一致 */
    disposers.push(
      ctx.slots.register({ name: 'main', key: PANEL_KEY, locale: 'common' }, (props: Record<string, unknown>) =>
        ProbePanel({ ...props, css: DESIGN_SYSTEM_CSS }),
      ),
    )

    /*
     * 侧栏入口（2026-11-09）。
     *
     * 之前没有这一段 —— 面板只能靠启动时 `selectPanel` 强切进去，
     * 所以"一打开 DSH 就自动弹出"。现在靠这个 list 提供入口。
     */
    const navRegister = (): (() => void) =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_KEY,
          order: SIDEBAR_ORDER,
          label: '陪伴',
          locale: 'common',
        },
        CompanionPanelIcon as unknown as (props: Record<string, unknown>) => unknown,
      )

    if (typeof ctx.slots.inject === 'function') {
      /* 声明感知：侧栏包晚激活也能注册上 */
      ctx.slots.inject('sidebar.panellist', navRegister)
      disposers.push(() => {
        /* inject 的 disposer 由宿主管；这里只记一笔，便于将来需要时接管 */
      })
    } else {
      /* 老宿主没有 slots.inject：直接注册，失败也不影响主面板 */
      try {
        disposers.push(navRegister())
      } catch {
        /* 侧栏不可用不是致命错误 —— 主面板仍然注册成功了 */
      }
    }

    /*
     * 探针：把服务能力记进内存（只写 globalThis，不落盘）。
     * 侧栏入口的 API 在本机 asar 里是压缩的，出问题时靠这个定位。
     */
    try {
      const probe: Record<string, unknown> = {}
      for (const [label, service] of [
        ['layout', ctx.get?.('layout')],
        ['slots', ctx.slots],
      ] as const) {
        if (service === undefined || service === null) {
          probe[label] = null
          continue
        }
        const keys = new Set<string>()
        for (const key in service as Record<string, unknown>) keys.add(key)
        const proto = Object.getPrototypeOf(service as object) as object | null
        if (proto !== null) {
          for (const key of Object.getOwnPropertyNames(proto)) if (key !== 'constructor') keys.add(key)
        }
        probe[label] = [...keys]
      }
      globalThis.__dshcServiceProbe = probe
    } catch {
      /* 探针失败不影响功能 */
    }

    const disposeAll = (): void => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // 卸载阶段不允许抛错中断其余清理（§02.9）
        }
      }
    }

    // 探针钩子：让"卸载后 DOM 干净"可被自动化验证（只放内存，不落盘）。
    ;(globalThis as { __dshcDispose?: () => void }).__dshcDispose = disposeAll
    return disposeAll
  } catch (error) {
    // 宿主会吞掉激活期异常，这里先留一份现场（浏览器侧只能放内存）
    globalThis.__dshcProbeError = String(error && (error as Error).stack ? (error as Error).stack : error)
    throw error
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __dshcProbeError: string | undefined
  /** 服务能力探针（2026-11-09）。 */
  // eslint-disable-next-line no-var
  var __dshcServiceProbe: Record<string, unknown> | undefined
}

/* 说明：`LayoutServiceLike` 保留但暂未使用 —— 侧栏入口由 panellist 自带
 * selectPanel，启动时不该调它。留着是为了将来需要"从代码跳到面板"时用。 */
export type { LayoutServiceLike }
