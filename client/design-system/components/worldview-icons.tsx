/**
 * 世界观的八个模块图标（2026-11-09）。
 *
 * ## 为什么和人设页分开一套
 *
 * 人设那七个图标是「人」的语义（心电波 / 脑内星芒 / 工牌 / 雷达波 / 硬币 / 靶环 / 气泡）。
 * 世界观是「世界」的语义，两套混用会让人在侧栏里认错页。
 *
 * ## 规范同源
 *
 * 24×24 网格 · 笔画 1.75 · 圆头端点 · 单色 currentColor · 实心小面积 2-3px。
 * 这些数字来自人设图标那轮定下的规范（见 `persona-icons.tsx` 文件头），
 * **不重新发明** —— 同一份规范下画出来的两套图标，缩小到 18px 时视觉重量才一致。
 *
 * ## 为什么是手画 SVG
 *
 * 图标要跟随主题变色（亮暗两套 + 玻璃强度三档），位图做不到；
 * 八个图标内联 SVG 加起来不到 2 KB，位图要十几 KB。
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

/**
 * ① 题材与法则 —— 一枚棱镜 / 晶核。
 *
 * 为什么不用「调色盘」：调色盘是"选颜色"，题材是"选物理法则"。
 * 菱形晶核 + 内部一道折线，读作"一个世界的规则核"。
 */
function IconGenre(): JSX.Element {
  return (
    <Frame>
      <path d="M12 3.2L20 12l-8 8.8L4 12z" />
      {/* 内部折线：法则的"折射" */}
      <path d="M7.4 12h3.1l1.6-2.6 1.8 5 1.5-2.4h1.2" />
    </Frame>
  )
}

/**
 * ② 区域风貌与社会底层结构 —— 层叠地层 + 顶部聚落轮廓。
 *
 * 语义：脚下三层土（地形），上面长着房子（聚落）。
 * 这是"顶层主干"的视觉表达：**底下是地，上面是人**。
 */
function IconRegion(): JSX.Element {
  return (
    <Frame>
      {/* 地表线 */}
      <path d="M2.6 13.4h18.8" />
      {/* 聚落：两个屋顶 + 一个高塔 */}
      <path d="M5.2 13.4v-3.1l2.3-1.9 2.3 1.9v3.1" />
      <path d="M12.6 13.4V8.6l1.7-1.4 1.7 1.4v4.8" />
      <path d="M17.8 13.4v-2.2" />
      {/* 地层：两段弧，间距 ≥2.5px */}
      <path d="M4.2 17.1c2.4-1.1 4.8-1.1 7.2 0s4.8 1.1 7.2 0" opacity="0.55" />
      <path d="M6.4 20.2c1.8-.8 3.6-.8 5.4 0s3.6.8 5.4 0" opacity="0.35" />
    </Frame>
  )
}

/**
 * ③ 时空、历法与天气 —— 沙漏 + 上方云。
 *
 * 时间（沙漏）与天气（云）挤在一个图标里，因为这组字段本来就是
 * 「什么时候 / 什么天」两件事。
 */
function IconTimeWeather(): JSX.Element {
  return (
    <Frame>
      {/* 云：一条平顶 + 两段弧 */}
      <path d="M6.2 6.4h6.4a2.1 2.1 0 0 1 0 4.2H6.2a2.1 2.1 0 0 1 0-4.2z" />
      {/* 沙漏：上下两个三角 + 腰 */}
      <path d="M8.6 13.6h6.8l-3.4 4.1z" />
      <path d="M8.6 21.4h6.8l-3.4-3.7z" opacity="0.6" />
      <path d="M8.6 13.6v-1.2M15.4 13.6v-1.2" opacity="0.6" />
    </Frame>
  )
}

/**
 * ④ 空间尺度与社会秩序 —— 三层阶梯 + 一个立着的人。
 *
 * 阶梯 = 阶层；立着的小人 = 她在其中。
 * 不用"天平"是因为天平读作"法律"，而这组字段问的是**结构**。
 */
function IconSociety(): JSX.Element {
  return (
    <Frame>
      <path d="M3.2 20.6h5.2v-4.4H3.2z" />
      <path d="M8.4 20.6h5.2v-8.2H8.4z" />
      <path d="M13.6 20.6h5.2v-12h-5.2z" opacity="0.55" />
      {/* 站在第二级上的小人：头 + 身 */}
      <circle cx="10.9" cy="8.4" r="1.5" />
      <path d="M10.9 10v2.4" />
    </Frame>
  )
}

/**
 * ⑤ 经济、货币与物资 —— 天平 + 一枚方孔钱。
 *
 * 和人设的「两枚叠放硬币」区分开：那边是**她有多少钱**，
 * 这边是**这个世界怎么定价**。天平读作"基准"。
 */
function IconEconomy(): JSX.Element {
  return (
    <Frame>
      {/* 立柱与横梁 */}
      <path d="M12 4.2v13.4" />
      <path d="M5.4 7.4h13.2" />
      <path d="M8.4 20.4h7.2" />
      {/* 左盘 */}
      <path d="M3.6 7.4l1.8 3.4h-3.6z" />
      {/* 右盘：方孔钱 */}
      <circle cx="17.6" cy="10.2" r="3" />
      <rect x="16.6" y="9.2" width="2" height="2" rx="0.4" />
      <path d="M17.6 7.4v-.4" opacity="0.6" />
    </Frame>
  )
}

/**
 * ⑥ 跨界通讯与「不见面」协议 —— 两道平行竖线 + 中间一道断开的波。
 *
 * 语义：两个世界（两条竖线）之间，只有一段信号能过（中间那道波）。
 * 断口是刻意的 —— 这组字段讲的就是"过不去的那部分"。
 */
function IconBridge(): JSX.Element {
  return (
    <Frame>
      <path d="M4.2 4.4v15.2" />
      <path d="M19.8 4.4v15.2" />
      {/* 中间：三段波，中间那段断开 */}
      <path d="M7.4 12h1.6l1.2-2.4 1.4 4.8" />
      <path d="M13.6 14.4l1.2-4.8 1.2 2.4h1.6" opacity="0.55" />
    </Frame>
  )
}

/**
 * ⑦ 核心空间锚点（地点）—— 定位针 + 地面横线。
 *
 * 和人设的「靶环」区分：靶环是"目标"，定位针是"地点"。
 */
function IconPlaces(): JSX.Element {
  return (
    <Frame>
      <path d="M12 3.4c3.2 0 5.8 2.5 5.8 5.6 0 4.1-5.8 11.6-5.8 11.6S6.2 13.1 6.2 9C6.2 5.9 8.8 3.4 12 3.4z" />
      <circle cx="12" cy="9" r="2.1" />
    </Frame>
  )
}

/**
 * ⑧ 城市动态与身边的人 —— 三颗错落的节点 + 连线。
 *
 * 语义：世界自己在动（事件），动的时候会牵动人（NPC）。
 * 用点阵而不是"人形"：这一格里既有事件又有人，人形会让人以为只有 NPC。
 */
function IconHappenings(): JSX.Element {
  return (
    <Frame>
      <circle cx="6.2" cy="7.4" r="2.1" />
      <circle cx="17.8" cy="9.6" r="2.1" />
      <circle cx="10.4" cy="17.6" r="2.1" />
      <path d="M8.3 7.9l7.4 1.5" opacity="0.6" />
      <path d="M16.6 11.5l-4.8 4.4" opacity="0.6" />
      <path d="M8.2 9.1l1.7 6.4" opacity="0.4" />
    </Frame>
  )
}

/** 八个模块图标，键与 `WorldviewPage` 的 `badge` 序号一致。 */
export const WORLDVIEW_SECTION_ICONS: Readonly<Record<number, () => JSX.Element>> = {
  1: IconGenre,
  2: IconRegion,
  3: IconTimeWeather,
  4: IconSociety,
  5: IconEconomy,
  6: IconBridge,
  7: IconPlaces,
  8: IconHappenings,
}

/** 按序号（1-8）拿图标。越界返回 undefined（不抛错，卡片头照常渲染）。 */
export function worldviewSectionIcon(index: number): JSX.Element | undefined {
  const Icon = WORLDVIEW_SECTION_ICONS[index]
  return Icon === undefined ? undefined : <Icon />
}
