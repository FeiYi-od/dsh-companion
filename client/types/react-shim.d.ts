/**
 * 最小化的 React 类型声明。
 *
 * ## 为什么手写而不是装 `@types/react`
 *
 * 这台机器上没有可用的包管理器（pnpm / npm 都不在 PATH），而 `client/`
 * 从来没有被 `tsc` 检查过 —— 所以也从来不需要 `@types/react`。
 *
 * ## 这个 shim 能抓住什么
 *
 * ```
 * ✓ 用了但没定义的标识符      （TS2304）← WorldbookEditor 那个 bug 就属于这类
 * ✓ 导入了但没用              （TS6133）
 * ✓ 组件 props 写了不存在的字段（TS2322，前提是那个组件有显式 props 类型）
 * ✓ 函数参数漏标注            （TS7006）
 * ✓ JSX 标签名拼错            （TS2339，IntrinsicElements 里没有那个标签）
 * ```
 *
 * ## 抓不住什么
 *
 * ```
 * ✗ 原生标签的 props 精确类型   （`<div className={42}>` 不会报 —— className 声明成了 string，会报）
 * ✗ 事件对象的完整字段          （只声明了 target / currentTarget / preventDefault 等常用的）
 * ✗ React 内部的类型推导细节
 * ```
 *
 * **总的来说：它能防止"页面必然崩"那一类错误，不能替代真正的 `@types/react`。**
 * 哪天真装了 `@types/react`，直接删掉这个文件即可（两者的 `declare module 'react'`
 * 只留一个才不冲突）。
 */

declare module 'react' {
  /* ── 基础类型 ─────────────────────────────────────────────────────────── */

  export type ReactNode = ReactElement | string | number | boolean | null | undefined | readonly ReactNode[]

  export interface ReactElement<P = unknown> {
    readonly type: unknown
    readonly props: P
    readonly key: string | null
  }

  /** 事件：只保留 client 实际用到的成员。 */
  export interface SyntheticEvent<T = Element> {
    readonly target: T
    readonly currentTarget: T
    readonly type: string
    preventDefault(): void
    stopPropagation(): void
    readonly defaultPrevented: boolean
  }

  export type ChangeEvent<T = Element> = SyntheticEvent<T>

  /** 元素属性基类：`[key: string]: unknown` 让未知属性不至于全报错。 */
  export interface HTMLAttributes<T = Element> {
    readonly className?: string
    readonly id?: string
    readonly title?: string
    readonly role?: string
    readonly hidden?: boolean
    readonly style?: Record<string, string | number | undefined>
    readonly children?: ReactNode
    /*
     * 表单类通用属性放在基类里。
     *
     * 这些属性跨标签复用（`htmlFor` 在 label/field，`value`/
ame` 在
     * input/option/select），而 `IntrinsicElements` 的 fallback 是通用基类 ——
     * 不放在这里的话 `<label htmlFor>` / `<option value>` 会报「属性不存在」。
     * 子类（Input/Textarea）里再声明的同名属性会正常覆盖。
     */
    readonly htmlFor?: string
    /**
     * `<optgroup label>` 用（2026-11-09 加）。
     *
     * 模型选择页把全部 provider 的模型分组列出，`<optgroup label="DeepSeek">`
     * 的 label 和 `<label htmlFor>` 的 label 不是一回事 —— 前者是分组标题字符串。
     */
    readonly label?: string
    readonly value?: string | number | readonly string[]
    readonly name?: string
    readonly placeholder?: string
    readonly rows?: number
    readonly disabled?: boolean
    readonly readOnly?: boolean
    readonly required?: boolean
    readonly tabIndex?: number
    readonly min?: number | string
    readonly max?: number | string
    readonly step?: number | string
    readonly inputMode?: 'none' | 'text' | 'tel' | 'url' | 'email' | 'numeric' | 'decimal' | 'search'
    readonly spellCheck?: boolean | 'true' | 'false'
    readonly autoComplete?: string
    readonly dateTime?: string
    /** <input type="file"> 用 */
    readonly accept?: string
    readonly multiple?: boolean
    readonly files?: globalThis.FileList | null
    readonly checked?: boolean
    readonly open?: boolean
    readonly defaultChecked?: boolean
    readonly capture?: string | boolean
    readonly htmlFor?: string
    readonly autoFocus?: boolean
    readonly contentEditable?: boolean | 'true' | 'false'
    readonly draggable?: boolean | 'true' | 'false'
    /* 通用事件：不放在这里的话 `<select onChange>` / `<div onKeyDown>` 全报错 */
    readonly onClick?: (event: SyntheticEvent<Element>) => void
    readonly onChange?: (event: ChangeEvent<globalThis.HTMLInputElement>) => void
    readonly onKeyDown?: (event: globalThis.KeyboardEvent) => void
    readonly onKeyUp?: (event: globalThis.KeyboardEvent) => void
    readonly onDragEnter?: (event: globalThis.DragEvent) => void
    readonly onDragOver?: (event: globalThis.DragEvent) => void
    readonly onDragLeave?: (event: globalThis.DragEvent) => void
    readonly onDrop?: (event: globalThis.DragEvent) => void
    readonly onFocus?: (event: SyntheticEvent<Element>) => void
    readonly onBlur?: (event: SyntheticEvent<Element>) => void
    readonly onSubmit?: (event: SyntheticEvent<Element>) => void
    readonly onInput?: (event: ChangeEvent<globalThis.HTMLInputElement>) => void
    readonly onMouseEnter?: (event: SyntheticEvent<Element>) => void
    readonly onMouseLeave?: (event: SyntheticEvent<Element>) => void
    readonly 'aria-label'?: string
    readonly 'aria-labelledby'?: string
    readonly 'aria-hidden'?: boolean | 'true' | 'false'
    readonly 'aria-describedby'?: string
    /*
     * aria-current（日记页 2026-12-06 加）：列表里"当前那篇"的语义标记，
     * 和 data-active 平行 —— 后者管样式，前者读给辅助技术。
     */
    readonly 'aria-current'?: boolean | 'true' | 'false' | 'page' | 'step' | 'location' | 'date' | 'time'
    readonly 'data-testid'?: string
    /** JSX 特殊属性：列表 key。不写的话 <li key={...}> 会报错。 */
    readonly key?: string | number
    /** React 18 的 ref 是特殊 prop，不写在具体 Attributes 里。 */
    readonly ref?: unknown
    /*
     * 只放开 `data-*` 自定义属性，**不用 `[key: string]: unknown`**。
     *
     * 原因是 `Omit` 的经典陷阱：带 `[key: string]` 时 `keyof T` 会塌成 `string`，
     * 于是 `Omit<ButtonHTMLAttributes, 'disabled'>` 把 `className`/`children`
     * 这些显式属性**全部吃掉**，`...rest` 里每个字段都变成 `unknown` ——
     * 实测直接让 `controls.tsx` 冒出 6 个「unknown 不能赋值给 string」的假错误。
     *
     * 模板字面量 index signature 没有这个问题：`keyof` 会同时保留
     * 字面量属性名和 `data-${string}`，`Omit` 之后两边都还在。
     */
    readonly [key: `data-${string}`]: unknown
  }

  export interface ButtonHTMLAttributes<T = globalThis.HTMLButtonElement> extends HTMLAttributes<T> {
    readonly type?: 'button' | 'submit' | 'reset'
    readonly disabled?: boolean
    readonly onClick?: (event: SyntheticEvent<T>) => void
    readonly onKeyDown?: (event: globalThis.KeyboardEvent) => void
  }

  export interface InputHTMLAttributes<T = globalThis.HTMLInputElement> extends HTMLAttributes<T> {
    readonly maxLength?: number
    readonly value?: string | number | readonly string[]
    readonly placeholder?: string
    readonly disabled?: boolean
    readonly type?: string
    readonly name?: string
    readonly readOnly?: boolean
    readonly onChange?: (event: ChangeEvent<T>) => void
    readonly onKeyDown?: (event: globalThis.KeyboardEvent) => void
    readonly onFocus?: (event: SyntheticEvent<T>) => void
    readonly onBlur?: (event: SyntheticEvent<T>) => void
  }

  /**
   * `<audio>` / `<video>` 共用属性（m114 · 文件存储页加）。
   *
   * 之前这两个标签落到通用基类上，`src` / `controls` / `preload` 全被
   * `[tagName: string]: HTMLAttributes<Element>` 当成未知属性拒掉 ——
   * 而存储页的内嵌预览正好靠它们。
   */
  export interface MediaHTMLAttributes<T = globalThis.HTMLMediaElement> extends HTMLAttributes<T> {
    readonly src?: string
    readonly controls?: boolean
    readonly preload?: 'none' | 'metadata' | 'auto'
    readonly loop?: boolean
    readonly muted?: boolean
    readonly autoPlay?: boolean
    readonly onError?: (event: SyntheticEvent<T>) => void
  }

  export interface TextareaHTMLAttributes<T = globalThis.HTMLTextAreaElement> extends HTMLAttributes<T> {
    readonly value?: string
    readonly placeholder?: string
    readonly rows?: number
    readonly disabled?: boolean
    readonly readOnly?: boolean
    readonly onChange?: (event: ChangeEvent<T>) => void
  }

  /* ── Hooks ────────────────────────────────────────────────────────────── */

  export function useState<S>(initial: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void]

  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void

  export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void

  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T

  export function useCallback<T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]): T

  export function useRef<T>(initial: T): { current: T }

  export function useId(): string

  export function useContext<T>(context: Context<T>): T

  /* ── 其它 ─────────────────────────────────────────────────────────────── */

  export interface Context<T> {
    Provider: (props: { value: T; children?: ReactNode }) => ReactElement
  }
  export function createContext<T>(defaultValue: T): Context<T>

  export function memo<T>(component: T): T

  export const Fragment: (props: { readonly children?: ReactNode }) => ReactElement

  /** `jsx: react-jsx` 下组件返回值的类型。 */
  export namespace JSX {
    type Element = ReactElement
    interface ElementClass {
      render: unknown
    }
    interface ElementAttributesProperty {
      props: unknown
    }
    /*
     * SVG 元素单独一类。
     *
     * 不分类的话 `<path d="...">` 会因为 `d` 不在 `HTMLAttributes` 里而报错 ——
     * 设计系统里一堆图标全是手写 SVG path，那一整片都会假红。
     */
    /*
     * SVG 用**宽松** index signature。
     *
     * 和 `HTMLAttributes` 不同，这里可以放心用 `[key: string]` ——
     * 因为 SVG 标签（path / stop / linearGradient…）永远不会被 `Omit<>` 包，
     * 那条「Omit 塌成 string」的陷阱在这里不成立。
     *
     * 手写 SVG 属性清单是白费力气：`stop-color` / `text-anchor` / `font-family`
     * 这类属性几十个，而且 branding 图标的 path 千变万化。宽松是对的。
     */
    interface SVGAttributes {
      readonly children?: ReactNode
      readonly [key: string]: unknown
    }
    interface IntrinsicElements {
      readonly button: ButtonHTMLAttributes
      readonly input: InputHTMLAttributes
      readonly textarea: TextareaHTMLAttributes
      readonly img: HTMLAttributes<globalThis.HTMLImageElement> & {
        readonly src?: string
        readonly alt?: string
        readonly width?: number | string
        readonly height?: number | string
        readonly loading?: 'eager' | 'lazy'
        readonly decoding?: 'sync' | 'async' | 'auto'
        readonly onError?: (event: SyntheticEvent<globalThis.HTMLImageElement>) => void
        readonly onLoad?: (event: SyntheticEvent<globalThis.HTMLImageElement>) => void
      }
      /* 媒体与链接（m114 · 文件存储页加）：内嵌预览需要它们。 */
      readonly audio: MediaHTMLAttributes<globalThis.HTMLAudioElement>
      readonly video: MediaHTMLAttributes<globalThis.HTMLVideoElement> & {
        readonly poster?: string
        readonly playsInline?: boolean
      }
      readonly a: HTMLAttributes<globalThis.HTMLAnchorElement> & {
        readonly href?: string
        /**
         * 字符串表示"另存为"的建议文件名；布尔用于让浏览器自己从
         * `content-disposition` 取名 —— 两种都是常规写法。
         */
        readonly download?: string | boolean
        /** 空格组合（`noreferrer noopener`）很常见，别写成枚举。 */
        readonly rel?: string
        readonly target?: string
      }
      readonly iframe: HTMLAttributes<globalThis.HTMLIFrameElement> & {
        readonly src?: string
        readonly srcDoc?: string
        readonly sandbox?: string
        readonly allow?: string
        readonly loading?: 'eager' | 'lazy'
      }
      readonly svg: SVGAttributes
      readonly path: SVGAttributes
      readonly circle: SVGAttributes
      readonly ellipse: SVGAttributes
      readonly line: SVGAttributes
      readonly rect: SVGAttributes
      readonly polyline: SVGAttributes
      readonly polygon: SVGAttributes
      readonly g: SVGAttributes
      readonly defs: SVGAttributes
      readonly use: SVGAttributes
      readonly th: HTMLAttributes<globalThis.HTMLTableCellElement> & {
        readonly scope?: 'col' | 'row' | 'colgroup' | 'rowgroup'
        readonly colSpan?: number
        readonly rowSpan?: number
      }
      readonly td: HTMLAttributes<globalThis.HTMLTableCellElement> & {
        readonly scope?: 'col' | 'row' | 'colgroup' | 'rowgroup'
        readonly colSpan?: number
        readonly rowSpan?: number
      }
      readonly details: HTMLAttributes<Element> & {
        readonly onToggle?: (event: SyntheticEvent<globalThis.HTMLDetailsElement>) => void
      }
      readonly ol: HTMLAttributes<Element> & {
        readonly start?: number
      }
      readonly text: SVGAttributes
      readonly tspan: SVGAttributes
      readonly linearGradient: SVGAttributes
      readonly radialGradient: SVGAttributes
      readonly stop: SVGAttributes
      readonly clipPath: SVGAttributes
      readonly mask: SVGAttributes
      readonly pattern: SVGAttributes
      readonly symbol: SVGAttributes
      readonly filter: SVGAttributes
      readonly title: SVGAttributes
      /** 其余标签退回通用基类（div / span / ul / li / label / details……） */
      readonly [tagName: string]: HTMLAttributes<Element>
    }
  }
}

/*
 * `jsx: react-jsx` 模式下，编译器找的是 **`react/jsx-runtime` 导出的 JSX 命名空间**，
 * 不是全局那个、也不是 `react` 模块里那个。
 *
 * 所以必须在这里 extends 过去 —— 少了这一段，`IntrinsicElements` 用的还是
 * 旧的宽松定义，`<path d>` / `<input value>` 会一直报「属性不存在」，
 * 而你会以为是别的地方写错了。
 */
declare module 'react/jsx-runtime' {
  export const Fragment: unknown
  export function jsx(type: unknown, props: unknown, key?: unknown): unknown
  export function jsxs(type: unknown, props: unknown, key?: unknown): unknown

  export namespace JSX {
    type Element = import('react').ReactElement
    interface ElementClass {
      render: unknown
    }
    interface ElementAttributesProperty {
      props: unknown
    }
    /*
     * 用 **type alias** 直接传递，不能写成 `interface IntrinsicElements extends ... {}`。
     *
     * 空继承一个「全部由 index signature 构成」的 interface 时，TypeScript
     * 不会把那条 index signature 带过来 —— 结果是 `<div>` 报
     * 「Property 'div' does not exist on type 'JSX.IntrinsicElements'」，
     * 满屏假红。type alias 是引用，不受这个限制。
     */
    type IntrinsicElements = import('react').JSX.IntrinsicElements
    /*
     * 同样必须在这里重挂 `IntrinsicAttributes`。
     *
     * 它是「所有 JSX 元素都会先合并的公共属性」的载体，`key` 就住在里面。
     * 只写在 `react` 那份 JSX 命名空间里是不够的 —— 编译器用的是
     * `react/jsx-runtime` 这份，于是 `<MyComp key={...} />` 会报
     * 「Property 'key' does not exist」。
     */
    interface IntrinsicAttributes {
      readonly key?: string | number
    }
  }
}

declare module 'react-dom/client' {
  export interface Root {
    render(children: unknown): void
    unmount(): void
  }
  export function createRoot(container: Element | null): Root
}
