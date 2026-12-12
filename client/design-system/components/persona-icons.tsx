/**
 * 人设七组的图标（2026-11-09）。
 *
 * ## 设计来源
 *
 * 规范由 Gemini 给出，要点：
 * ```
 * 24×24 网格 · 笔画 1.75 · 圆头端点 · 单色 currentColor
 * 实心小面积（圆点/方块）统一控制在 2-3px —— 这是整组视觉重量一致的关键
 * 封闭图形（工牌/气泡）轮廓内收 1-2px 安全边距
 * 开放图形（心电波/雷达波）用长笔画撑满边界
 * ```
 *
 * ## 为什么手画 SVG 而不是用 Gemini 出图
 *
 * 图标必须**跟随主题变色**（亮暗两套），位图做不到。而且 7 个图标位图
 * 内联起来要十几 KB，SVG 加起来不到 2 KB。
 *
 * ## 为什么不用 Unicode 圆圈数字
 *
 * 原来用的是 ⑦ 这种（`&#9318;` 一类）。问题：字体一换就不一样大、
 * 而且**没有语义** —— 用户得记住"⑦ 是表达"，图形图标不用记。
 */

import { type JSX, type ReactNode } from 'react'

const GRID = 24
const STROKE = 1.75

function Frame({ children }: { readonly children: ReactNode }): JSX.Element {
  return (
    <svg
      viewBox={`0 0 ${String(GRID)} ${String(GRID)}`}
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth={STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

/** ① 生理 —— 心电波。只保留一个主波峰（规范里明确点出的易错点）。 */
function IconBiology(): JSX.Element {
  return (
    <Frame>
      <path d="M2.5 12.5h4.5l2.2-4.8 2.6 9.2 2.2-4.4h7.5" />
      <circle cx="19.5" cy="7" r="1.1" fill="currentColor" stroke="none" />
    </Frame>
  )
}

/**
 * ② 性格 —— 头部轮廓 + 脑内星芒。
 *
 * **没用 Gemini 建议的侧脸**：它自己也警告过「五官起伏过细会失真」，
 * 而侧脸要画出额头-鼻尖-下巴三段转折，在 18px 下必然糊。
 * 第一版就是照侧脸画的，实测看起来像一团乱线。
 *
 * 换成「圆头 + 颈肩线」的极简人形轮廓 —— 语义弱一点点（从"心智"退到"人"），
 * 但 18px 下能认出来。可读性优先于语义精度。
 */
function IconPsychology(): JSX.Element {
  return (
    <Frame>
      {/* 头：一个略扁的圆 */}
      <circle cx="12" cy="8.5" r="4.5" />
      {/* 肩：左右各一段弧，不画完整身体（否则重心偏下） */}
      <path d="M4.5 20a7.5 7.5 0 0 1 4.2-6.8" />
      <path d="M19.5 20a7.5 7.5 0 0 0-4.2-6.8" />
      {/* 脑内星芒：菱形，与外轮廓留足负空间（规范要求的 2-3px 实心面积） */}
      <path d="M12 6.6l1.6 1.9-1.6 1.9-1.6-1.9z" fill="currentColor" stroke="none" />
    </Frame>
  )
}

/** ③ 身份 —— 工牌。去掉挂绳只留卡扣（挂绳会让整体偏细偏长）。 */
function IconIdentity(): JSX.Element {
  return (
    <Frame>
      <rect x="6.5" y="5" width="11" height="16" rx="2.2" />
      {/* 顶端卡扣 */}
      <path d="M10.2 5V3.8a1.8 1.8 0 0 1 3.6 0V5" />
      {/* 一条横线 + 小方块（证件照位） */}
      <path d="M6.5 11.5h11" />
      <rect x="9.3" y="14" width="3" height="3" rx="0.6" fill="currentColor" stroke="none" />
    </Frame>
  )
}

/** ④ 爱好 —— 三层同心雷达波（45° 右上）+ 圆心实心点。 */
function IconInterest(): JSX.Element {
  return (
    <Frame>
      <circle cx="7" cy="17" r="1.2" fill="currentColor" stroke="none" />
      {/* 内弧 → 中弧 → 外弧，间距 ≥2.5px 保证缩小后不糊成实心 */}
      <path d="M10.2 13.8a4.5 4.5 0 0 1 3.4 3.4" />
      <path d="M13.4 10.6a9 9 0 0 1 6.4 6.4" />
      <path d="M16.6 7.4a13.5 13.5 0 0 1 9.4 9.4" opacity="0.45" />
    </Frame>
  )
}

/**
 * ⑤ 经济 —— 两枚错位叠放的硬币。
 *
 * 第一版把底层那枚画成「一段绕得过远的弧」，实测看起来像螺旋不像硬币。
 * 改成两枚几乎完整的圆、轻度重叠：底层先画（会被上层压住一部分），
 * 上层再画一个完整圆 + 方孔。这样"叠放"的语义靠**层次**表达，
 * 不靠切断线条 —— 18px 下切断处会糊成一团黑点。
 */
function IconResource(): JSX.Element {
  return (
    <Frame>
      {/*
        * 下层那枚：完整圆，半透明。
        *
        * 前两版都错在"切线条"上 —— 一版用大弧（large-arc-flag=1）绕了半圈，
        * 看起来像螺旋；一版切断处留了缺口，18px 下糊成黑点。
        * 最后改成**不切断**：两枚都是完整圆，靠透明度分层次。
        * 「叠放」的语义由"哪个在上"表达，不由线条断开表达。
        */}
      <circle cx="9.6" cy="9.6" r="5.2" opacity="0.4" />
      {/* 上层那枚：完整圆 + 方孔 */}
      <circle cx="14.4" cy="13.4" r="5.2" />
      <rect x="12.9" y="11.9" width="3" height="3" rx="0.6" />
    </Frame>
  )
}

/** ⑥ 履历与目标 —— 双层靶环 + 45° 斜向箭头。靶环最多两层（三层会闷）。 */
function IconStory(): JSX.Element {
  return (
    <Frame>
      <circle cx="11.5" cy="12.5" r="7" />
      <circle cx="11.5" cy="12.5" r="3.2" />
      {/* 箭轴：左下 → 右上，穿过圆心并伸出环外 */}
      <path d="M3.5 20.5L20 4" />
      {/* 箭羽：两笔，不做复杂羽毛纹理 */}
      <path d="M20 4l-0.4 3.6" />
      <path d="M20 4l-3.6 0.4" />
    </Frame>
  )
}

/** ⑦ 表达 —— 气泡 + 内部胶囊边界条。边界条镂空（实心会压重）。 */
function IconExpression(): JSX.Element {
  return (
    <Frame>
      <path d="M4.5 6.5h15v8.5a2.5 2.5 0 0 1-2.5 2.5h-6l-3.2 3v-3H7a2.5 2.5 0 0 1-2.5-2.5z" />
      {/* 边界条：内部透明镂空 */}
      <rect x="8.2" y="9.5" width="7.6" height="3" rx="1.5" />
    </Frame>
  )
}

/** 七组图标。键与 `PersonaPageV2` 里的 badge 对应。 */
export const PERSONA_SECTION_ICONS: Readonly<Record<string, () => JSX.Element>> = {
  '①': IconBiology,
  '②': IconPsychology,
  '③': IconIdentity,
  '④': IconInterest,
  '⑤': IconResource,
  '⑥': IconStory,
  '⑦': IconExpression,
}

/** 按序号（1-7）拿图标。 */
export function personaSectionIcon(index: number): JSX.Element | undefined {
  const key = ['①', '②', '③', '④', '⑤', '⑥', '⑦'][index - 1]
  if (key === undefined) return undefined
  const Icon = PERSONA_SECTION_ICONS[key]
  return Icon === undefined ? undefined : <Icon />
}
