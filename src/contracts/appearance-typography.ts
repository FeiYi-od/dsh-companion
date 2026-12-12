/** 面板允许选择和持久化的字体族标识。 */
export const APPEARANCE_FONT_FAMILIES = ['sans', 'rounded', 'serif', 'system'] as const
/** 面板字号档位，按从小到大的顺序排列。 */
export const APPEARANCE_FONT_SCALES = ['compact', 'standard', 'comfortable', 'large'] as const

/** 外观设置中的字体族。 */
export type AppearanceFontFamily = (typeof APPEARANCE_FONT_FAMILIES)[number]
/** 外观设置中的字号档位。 */
export type AppearanceFontScale = (typeof APPEARANCE_FONT_SCALES)[number]

/** 用户未指定字体或字号时使用的默认值。 */
export const DEFAULT_APPEARANCE_FONT = { fontFamily: 'sans', fontScale: 'standard' } as const

/** 提取合法的字体和字号设置，缺失或无效的字段交由调用方补全。 */
export function readAppearanceTypography(record: Record<string, unknown>) {
  const fontFamily = APPEARANCE_FONT_FAMILIES.find(value => value === record.fontFamily)
  const fontScale = APPEARANCE_FONT_SCALES.find(value => value === record.fontScale)
  return {
    ...(fontFamily === undefined ? {} : { fontFamily }),
    ...(fontScale === undefined ? {} : { fontScale }),
  }
}
