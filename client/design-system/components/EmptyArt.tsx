/**
 * 装饰性插图 / 头像（素材来自 `docs/design/assets/`，已由 token 生成器内联进 tokens.css）
 *
 * 两条约定，改动前先读：
 *   1. `aria-hidden="true"` 由组件自己给死 —— 插图**不承载任何信息**，
 *      空态到底"空在哪"必须由旁边那句文字说清楚（图标+文字+颜色三重编码）。
 *   2. `data-dshc-art` 是给样式层的钩子：每张原图比例不同（720×451 / 640×400 / 1:1），
 *      样式层按 id 校准 `aspect-ratio`，避免 `contain` 留白或踩到拉伸。
 *      也用于降级规则（`avatar-default` 没有 alpha，需要 multiply）。
 */
/**
 * 空态插图 id。
 *
 * 2026-11-08 新增三个：`knowledge` / `persona` / `worldview`。
 * 对应素材在 `docs/design/assets/gen/gemini/`，由 `build-empty-assets.mjs`
 * 编码进 `assets-generated.css`（覆盖 tokens.css 里那批坏图）。
 *
 * 每张都是**淡紫细线 + 白底 + 大留白**的同一套语言，
 * 和首批六张（memory-jar 等）看不出是两批做的。
 */
export type EmptyArtId =
  | 'memory-jar'
  | 'memory-timeline'
  | 'sharing'
  | 'life-calendar'
  | 'security-ok'
  | 'platforms'
  | 'knowledge'
  | 'persona'
  | 'worldview'

export function EmptyArt({ id, width = 240 }: { id: EmptyArtId; width?: number }) {
  return (
    <span
      aria-hidden="true"
      className="dshc-empty-art"
      data-dshc-art={id}
      style={{ width, backgroundImage: `var(--dshc-asset-empty-${id})` }}
    />
  )
}

export function AvatarArt({ id, width = 72 }: { id: 'default' | 'unbound' | 'group'; width?: number }) {
  return (
    <span
      aria-hidden="true"
      className="dshc-avatar-art"
      data-dshc-art={id}
      style={{ width, backgroundImage: `var(--dshc-asset-avatar-${id})` }}
    />
  )
}
