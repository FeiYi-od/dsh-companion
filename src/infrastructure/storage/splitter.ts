/**
 * 基础设施 · 中文检索切分器
 *
 * 依据：`docs/memory-provider-and-ui.md` §1.4 §1.5（本机实测结论）。
 *
 * **为什么必须有这个东西**（实测，见 `tests/memory/probe-final2.mjs`）：
 * - 宿主 SQLite 3.53.4 **未编译 ICU**，没有 `icu` 分词器；
 * - `unicode61` 把整段连续 CJK 当成**一个 token**，只在标点处断开 → 中文子串查询全灭（11/11 查询 0 命中）；
 * - `trigram` 只在查询长度 ≥3 时有效，而中文最常见的检索词是 2 字词（电影/加班/天气）→ 不能作主方案。
 *
 * 因此：**写入前自建 1-gram + 2-gram 切分**，索引用 `unicode61`，查询侧用同一函数切分。
 * 这是 §09.5「中文分词／字符切分一致性」的落地——索引侧与查询侧**必须**共用本文件，不得各写一份。
 *
 * 作用域：`memory.search_seg` 的唯一生成器；FTS5 `MATCH` 表达式的唯一构造器。
 * 失败语义：空输入返回空数组，**不抛错**（空查询等价于"不按文本过滤"，由调用方处理）。
 * 性能：单条 60 字中文约 120 个 gram；去重后通常 80–110 个，属可接受量级。
 */

/**
 * 切段模式：连续 CJK 段，或连续拉丁/数字/下划线段。
 *
 * 覆盖：CJK 基本区、扩展 A、兼容表意文字、扩展 B–F（`\u{20000}-\u{2FA1F}`）。
 * 使用 `u` 标志以便用码点转义；`Array.from()` 迭代可保证不切开代理对。
 */
const RUN_PATTERN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2FA1F}]+|[A-Za-z0-9_]+/gu

/** 拉丁段判定（非全局，避免 `lastIndex` 状态残留）。 */
const LATIN_RUN_PATTERN = /^[A-Za-z0-9_]+$/u

/**
 * 切分文本为检索 gram（去重保序）。
 *
 * 规则：
 * - 拉丁段：整段小写后作为 1 个 gram（不切 bigram，避免 `json` → `js/so/on` 噪声）；
 * - CJK 段：长度 n 的段产出 n 个 1-gram + (n-1) 个 2-gram；
 * - 标点、空白、emoji、其他文字一律当分隔符丢弃（emoji 不参与检索）。
 *
 * @param text 待切分文本（正文或查询），可为空。
 * @returns gram 数组；空输入返回 `[]`。
 */
export function splitSearchGrams(text: string): readonly string[] {
  if (text.length === 0) return []
  const grams: string[] = []
  const seen = new Set<string>()

  const push = (gram: string): void => {
    if (gram.length === 0 || seen.has(gram)) return
    seen.add(gram)
    grams.push(gram)
  }

  for (const run of text.match(RUN_PATTERN) ?? []) {
    if (LATIN_RUN_PATTERN.test(run)) {
      push(run.toLowerCase())
      continue
    }
    const points = Array.from(run)
    for (let i = 0; i < points.length; i += 1) {
      const single = points[i]
      if (single === undefined) continue
      push(single)
      const next = points[i + 1]
      if (next !== undefined) push(single + next)
    }
  }
  return grams
}

/**
 * 生成写入 `memory.search_seg` 的索引串。
 *
 * 空格分隔是 `unicode61` 的分词边界，也是 external content FTS5 的索引入口。
 *
 * @param text 记忆正文（第一人称短句）。
 * @returns 空格分隔的 gram 串；空输入返回空串。
 */
export function toSearchSeg(text: string): string {
  return splitSearchGrams(text).join(' ')
}

/** 查询 gram 之间的连接符。**两侧空格必须都在**：`' OR'` 会拼成 `OR电影` 造成词法粘连。 */
const MATCH_JOINER = ' OR '

/**
 * 用给定的 gram 列表拼装安全的 FTS5 `MATCH` 表达式。
 *
 * 与 `toMatchExpr()` 的区别：这个函数**不重新切分**，让调用方能显式控制用哪批 gram
 * （召回候选生成必须用"有区分度"的 gram，见 `splitDiscriminativeGrams` 的说明）。
 *
 * 空列表返回空串 —— 调用方必须据此跳过 MATCH 子句（空串喂给 MATCH 会报错）。
 */
export function toMatchExprFromGrams(grams: readonly string[]): string {
  return grams
    .map((gram) => `"${gram.replaceAll('"', '""')}"`)
    .join(MATCH_JOINER)
}

/**
 * 把用户查询文本转成安全的 FTS5 `MATCH` 表达式（全量 gram）。
 *
 * 安全要点（实测踩过，见文档 §1.5）：
 * 1. 每个 gram 用双引号包裹，内部 `"` 按 FTS5 规则双写（`""`）；
 *    否则正文/查询里的 `OR` / `NEAR` / `AND` / `*` 会改变查询语义或直接抛错。
 * 2. gram 之间用 `' OR '` 连接；**少一个空格会静默命中 0 条且不报错**。
 *
 * ⚠️ 召回候选生成**不要**用它 —— 单字 gram 会把候选窗口塞满高频噪声行
 * （实测：2000 条语料里"次""那"几乎每条都有，真正相关的那条被挤出 200 条候选窗口）。
 * 用 `splitDiscriminativeGrams()` + `toMatchExprFromGrams()`。
 */
export function toMatchExpr(query: string): string {
  return toMatchExprFromGrams(splitSearchGrams(query))
}

/**
 * 只取"有区分度"的 gram：CJK 2-gram + 拉丁整词，**丢弃单字**。
 *
 * 为什么需要它（实测出来的）：单字 gram 会让无关提问也命中 —— 问"量子力学的形式化证明"
 * 时，单字「的」「学」在语料里遍地都是，于是任何提问都能召回一批无关记忆
 * （实测误召率 100%）。而 2-gram 是自然的中文词边界近似，区分度高得多。
 *
 * 用途：召回的相关性门禁与命中词高亮都用它；**索引侧仍写全量 1+2-gram**
 * （单字保留是为了"搜一个字也能搜到"的召回率，门禁另用本函数）。
 */
export function splitDiscriminativeGrams(text: string): readonly string[] {
  return splitSearchGrams(text).filter((gram) => Array.from(gram).length >= 2)
}

/**
 * 计算查询 gram 覆盖率（召回打分的 `coverage` 项）。
 *
 * @param queryGrams 查询切分结果（`splitSearchGrams(query)`）。
 * @param indexedSeg 候选记忆落库的 `search_seg`。
 * @returns `0..1`；`queryGrams` 为空时返回 `0`（由调用方决定是否跳过覆盖率打分）。
 */
export function computeCoverage(
  queryGrams: readonly string[],
  indexedSeg: string,
): number {
  if (queryGrams.length === 0) return 0
  const indexed = new Set(indexedSeg.split(' '))
  let hit = 0
  for (const gram of queryGrams) {
    if (indexed.has(gram)) hit += 1
  }
  return hit / queryGrams.length
}

/**
 * 找出命中的 gram（用于 `matchedTerms`，面板要高亮这些词）。
 *
 * 必须基于**召回当时落库的 `matched_seg` / `search_seg`** 计算，不得事后按当前正文重算，
 * 否则正文被纠正后会与历史召回原因不一致（等于篡改历史，见设计文档 §12.2.3）。
 */
export function intersectGrams(
  queryGrams: readonly string[],
  indexedSeg: string,
): readonly string[] {
  const indexed = new Set(indexedSeg.split(' '))
  const hits: string[] = []
  for (const gram of queryGrams) {
    if (indexed.has(gram)) hits.push(gram)
  }
  return hits
}
