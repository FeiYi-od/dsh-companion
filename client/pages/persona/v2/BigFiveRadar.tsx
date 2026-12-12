/**
 * 大五人格五边形图（只展示，不可拖）。
 *
 * ## 为什么图只读、调整还是滑杆
 *
 * 雷达图的强项是**一眼看出形状**（她是"开放性极高 + 宜人性极低"还是"五边均衡"），
 * 弱项是精确调整 —— 拖顶点要么拖不准，要么为了拖准把热区做大到把图糊掉。
 *
 * 所以分工：
 * ```
 * 图    形状直觉（有没有短板、偏哪一角）
 * 滑杆  精确数值（0-100 的每一位）
 * ```
 * 图上也标了数值，想看具体值不用回头找滑杆。
 *
 * ## 为什么手写 SVG 而不是引图表库
 *
 * 一个五边形雷达图 = 5 条轴 + 5 圈网格 + 1 个多边形。手写 60 行，引库 40 KB。
 * 而且颜色要走设计令牌（R1 规则不许出现颜色字面量），自己画才好控制。
 */

import { type JSX } from 'react'

import type { PersonaV2 } from '../../../api/persona.ts'

/** 五个维度的顺序与标签（从顶部顺时针）。 */
const AXES: readonly { readonly key: keyof PersonaV2['bigFive']; readonly label: string }[] = [
  { key: 'openness', label: '开放' },
  { key: 'conscientiousness', label: '尽责' },
  { key: 'extraversion', label: '外倾' },
  { key: 'agreeableness', label: '宜人' },
  { key: 'neuroticism', label: '神经质' },
]

/** 网格圈数（20% 一档）。 */
const RINGS = [20, 40, 60, 80, 100]

const CX = 118
const CY = 102
const R = 72

/** 第 index 个轴的方向（从正上方开始，顺时针每 72°）。 */
function angleOf(index: number): number {
  return (-90 + index * 72) * (Math.PI / 180)
}

function pointAt(index: number, ratio: number): { x: number; y: number } {
  const angle = angleOf(index)
  return {
    x: CX + Math.cos(angle) * R * ratio,
    y: CY + Math.sin(angle) * R * ratio,
  }
}

export interface BigFiveRadarProps {
  readonly five: PersonaV2['bigFive']
  /** 姓名，用于无障碍描述。 */
  readonly name?: string
}

export function BigFiveRadar({ five, name }: BigFiveRadarProps): JSX.Element {
  const values = AXES.map((axis) => Math.min(100, Math.max(0, five[axis.key])))
  const shape = values.map((value, index) => pointAt(index, value / 100))
  const polygon = shape.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ')

  const summary = AXES.map((axis, index) => `${axis.label} ${String(Math.round(values[index] ?? 0))}`).join('，')

  return (
    <svg
      className="dshc-radar"
      /* viewBox 左右各留 26 个单位给轴标签 —— 否则「神经质」会被裁成「经质」 */
      viewBox="-26 0 288 206"
      role="img"
      aria-label={`${name ?? '她'}的大五人格：${summary}`}
    >
      {/* 网格：五圈同心五边形 */}
      {RINGS.map((ring) => (
        <polygon
          key={ring}
          className="dshc-radar__grid"
          points={AXES.map((_, index) => {
            const point = pointAt(index, ring / 100)
            return `${point.x.toFixed(1)},${point.y.toFixed(1)}`
          }).join(' ')}
          /* 最外圈稍实一点，作为边界 */
          data-outer={ring === 100 ? 'true' : undefined}
        />
      ))}

      {/* 从中心到五个顶点的轴 */}
      {AXES.map((axis, index) => {
        const tip = pointAt(index, 1)
        return (
          <line
            key={axis.key}
            className="dshc-radar__axis"
            x1={CX}
            y1={CY}
            x2={tip.x.toFixed(1)}
            y2={tip.y.toFixed(1)}
          />
        )
      })}

      {/* 数据多边形：填充半透明，描边用强调色 */}
      <polygon className="dshc-radar__shape" points={polygon} />

      {/* 顶点小圆点 */}
      {shape.map((point, index) => (
        <circle
          key={AXES[index]?.key ?? String(index)}
          className="dshc-radar__dot"
          cx={point.x.toFixed(1)}
          cy={point.y.toFixed(1)}
          r="3"
        />
      ))}

      {/* 轴标签 + 数值：放在顶点外侧 */}
      {AXES.map((axis, index) => {
        const angle = angleOf(index)
        const labelR = R + 20
        const x = CX + Math.cos(angle) * labelR
        const y = CY + Math.sin(angle) * labelR
        const value = Math.round(values[index] ?? 0)
        /* 顶部/底部的标签居中对齐，左右的靠外侧对齐，避免压到图形 */
        const anchor = Math.abs(Math.cos(angle)) < 0.2 ? 'middle' : Math.cos(angle) > 0 ? 'start' : 'end'
        return (
          <text
            key={`label-${axis.key}`}
            className="dshc-radar__label"
            x={x.toFixed(1)}
            y={y.toFixed(1)}
            textAnchor={anchor}
            dominantBaseline="middle"
          >
            {axis.label}
            <tspan className="dshc-radar__num" dx="3">
              {value}
            </tspan>
          </text>
        )
      })}
    </svg>
  )
}
