/**
 * 题材（Genre）。放在单独文件里避免循环 import。
 *
 * 这五个不是"风格标签"，而是**一整套词汇与常识的挂载点** ——
 * 选定之后会决定：能用哪些词、哪些词必须转译、加载哪个常识包。
 */

export type Genre = 'modern' | 'ancient' | 'xianxia' | 'western-fantasy' | 'cyber'

export const GENRES: readonly Genre[] = ['modern', 'ancient', 'xianxia', 'western-fantasy', 'cyber']

export const GENRE_LABELS: Readonly<Record<Genre, string>> = {
  modern: '现代都市',
  ancient: '中式古风',
  xianxia: '东方仙侠',
  'western-fantasy': '西式奇幻',
  cyber: '赛博／近未来',
}

/** 认不出的题材退回现代（最宽容的一套，不会因为数据坏了就把话说死）。 */
export function normalizeGenre(value: unknown): Genre {
  return typeof value === 'string' && (GENRES as readonly string[]).includes(value) ? (value as Genre) : 'modern'
}

/**
 * 从整份 `worldbook.json` 里解析题材。
 *
 * ## 为什么要认这么多路径
 *
 * 题材在数据结构里搬过几次家：
 * ```
 * ① worldbook.laws.genre        新版（面板上的下拉框写这里）
 * ② worldbook.genre             曾经用过的顶层写法
 * ③ worldbook.meta.genre        最早放在 meta 里
 * ④ worldbook.epoch.techLevel   推断兜底（旧数据根本没有 genre 字段）
 * ```
 *
 * 只认其中一条的后果是真实发生过的：面板上选了题材、存进 `laws.genre`，
 * 而自动挂载读的是顶层 `genre` —— 两个字段永远对不上，
 * 用户改了题材但常识包一个都没换。
 *
 * ## 为什么最后要退回 techLevel
 *
 * 旧数据（包括 NAS 上跑着的那份）**完全没有 genre 字段**，
 * 但它有 `epoch.techLevel: 'contemporary'`。那个字段足够判断"是不是现代"，
 * 比默认成 `modern` 更诚实 —— 至少 `medieval` 的世界不会被当成现代。
 */
export function genreOfWorldbook(worldbook: unknown): Genre {
  const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

  const root = asRecord(worldbook)

  /*
   * ①②③ 显式字段，按新到旧。
   *
   * **不能写成 `a ?? b ?? c`**：`??` 只跳过 null/undefined，
   * 而数据里的 `genre: ""` 是空串 —— 它会被当成有效值短路掉后面两条，
   * 然后整个函数走到 techLevel 推断，`meta.genre` 永远读不到。
   * 必须逐个判空串。
   */
  for (const candidate of [asRecord(root['laws'])['genre'], root['genre'], asRecord(root['meta'])['genre']]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return normalizeGenre(candidate)
    /* 非字符串但非空（比如数字）也交给 normalizeGenre 去兜底 */
    if (candidate !== undefined && candidate !== null && candidate !== '') return normalizeGenre(candidate)
  }

  /* ④ 从技术等级推断 */
  const techLevel = asRecord(root['epoch'])['techLevel']
  if (typeof techLevel === 'string') {
    const text = techLevel.toLowerCase()
    if (/cyber|post.?human|neon|future/.test(text)) return 'cyber'
    if (/medieval|ancient|pre.?industrial|primitive|agrarian/.test(text)) return 'ancient'
    if (/contemporary|modern|industrial|present/.test(text)) return 'modern'
  }

  /*
   * 都没有就退回 modern。
   *
   * 这是 `normalizeGenre` 的同一个默认值，但**这里是有意的**：
   * 认不出的世界排现代日程比排古风日程安全 —— 至少手机和地铁是通用意象。
   */
  return 'modern'
}