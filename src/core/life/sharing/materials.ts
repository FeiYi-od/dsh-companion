/**
 * 分享层 · 素材池（§08.14 §08.15 §08.18）
 *
 * 素材**只能**从两类东西长出来：
 * 1. 已提交的生活账本事实（做了/失败/身体变化/项目进度）；
 * 2. 角色卡 `lifeMaterial` 里**尚未闭合**的线头（计划、卡点、没说出口的话）。
 *
 * 因此三条红线：
 * - 计划（`planned`）、完成（`done`）、想象（`imagined`）**必须分开**（契约 `ShareMaterial.aspect`）；
 * - `done` 素材的来源只能是已提交事实，不允许"模型记得做过"；
 * - 没有证据的素材不入池（`evidence` 为空即丢弃，而不是补一句"我印象里"）。
 *
 * 失败语义：本模块不失败，只返回更少的素材——宁缺毋滥。
 * 超时行为：纯计算。
 */
import type { EvidenceRef } from '../../../contracts/events.ts'
import type { LifeFact, ShareMaterial } from '../../../contracts/life-events.ts'
import { parseIso } from '../time.ts'

/** 素材池构造参数。 */
export interface MaterialPoolInput {
  /** 已提交事实（来自账本，不允许传候选）。 */
  readonly facts: readonly LifeFact[]
  /** 角色卡 `lifeMaterial`（可空：没有线头时只产事实素材）。 */
  readonly lifeMaterial?: unknown
  /** 参考时刻，用于"这项多久没动"之类的判断。 */
  readonly nowMs: number
  /** 与某联系人的关联度打分钩子（M2-C 先给默认实现：与工作/共同话题相关加权）。 */
  readonly relevanceFor?: (material: ShareMaterial) => number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const asString = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/** 每条素材最多携带的证据条数（面板证据抽屉不需要无限长）。 */
const MAX_EVIDENCE = 3

const DONE_SHORT_TAILS = [
  '总算弄妥了',
  '刚忙完这一段',
  '刚收工，顺手理了一遍',
  '总算落下来了',
] as const

const DONE_RICH_TAILS = [
  '告一段落了',
  '刚顺手收了尾',
  '这一段总算忙完',
  '比预想顺一点',
] as const

const PARTIAL_MAJOR_TAILS = [
  '推进了一大半，剩下的回头再接',
  '完成得差不多了，还差一点收尾',
] as const

const PARTIAL_MINOR_TAILS = [
  '刚开了个头，后面还得继续',
  '只推了一小步，先停在这里',
] as const

function pickVariant(options: readonly string[], seed: string): string {
  let hash = 0
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) | 0
  }
  return options[Math.abs(hash) % options.length] ?? options[0] ?? ''
}

function readableSummary(rawSummary: string, activityId: string): string {
  const trimmed = rawSummary.trim().replace(/。+$/u, '')
  if (trimmed !== '' && trimmed !== '无') return trimmed
  if (/meal/i.test(activityId)) return '吃过一顿饭'
  if (/rest/i.test(activityId)) return '在家歇了一会儿'
  if (/sleep|nap/i.test(activityId)) return '睡了一觉'
  if (/walk/i.test(activityId)) return '出去走了走'
  return activityId
}

/**
 * 从账本事实生成素材。
 *
 * 映射规则（写死，可审计）：
 * - 活动失败 → `aspect: 'done'` + `kind: 'open-question'`（"这件事没做成，还卡着"），重要度高；
 * - 值得说的计划外事件 / 可分享插曲 → `done` + `surprise`；
 * - 活动完成但只做了一点（`progressDelta < 0.6`）→ `done` + `detail`；
 * - 活动完成 → `done` + `takeaway`（使用多样化表达，避免单调复读）；
 * - 身体/情绪显著变化（饥饿、疲劳、低精力、高压、休息后回缓等）→ `kind: 'feeling'`；
 * - 项目仍有卡点 → `done`（已经发生的卡点）+ `open-question`。
 */
export function materialsFromFacts(input: MaterialPoolInput): readonly ShareMaterial[] {
  const materials: ShareMaterial[] = []
  const seenKeys = new Set<string>()
  const seenActivityIds = new Set<string>()
  const completedActivities: { readonly activityId: string; readonly validFrom: string; readonly summary: string; readonly fact: LifeFact }[] = []

  for (const fact of input.facts) {
    if (!fact.key.startsWith('activity.') || !fact.key.endsWith('.state')) continue
    // 只认"已发生"的状态：planned 不算发生过
    const state = String(fact.value)
    if (state !== 'completed' && state !== 'failed' && state !== 'cancelled') continue

    const activityId = fact.key.slice('activity.'.length, -'.state'.length)
    const dedupeKey = `${activityId}:${state}:${fact.revision}`
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)
    seenActivityIds.add(activityId)

    const outcomeFact = input.facts.find((f) => f.key === `activity.${activityId}.outcome`)
    const outcome = isRecord(outcomeFact?.value) ? outcomeFact?.value : undefined
    const rawSummary = asString(outcome?.['summary'])
    const summary = readableSummary(rawSummary, activityId)
    const progress = asNumber(outcome?.['progressDelta'], state === 'completed' ? 1 : 0)
    const ambient = asString(outcome?.['ambient'])
    const shareableAmbient = outcome?.['shareable'] === true
    const followUps = asArray(outcome?.['followUps']).map((item) => asString(item).trim()).filter(Boolean)

    if (state === 'completed') {
      completedActivities.push({ activityId, validFrom: fact.validFrom, summary, fact })
    }

    let kind: ShareMaterial['kind'] = 'takeaway'
    if (state === 'failed' || state === 'cancelled') kind = 'open-question'
    else if (ambient === 'worth-telling' || (ambient === 'incident' && shareableAmbient)) kind = 'surprise'
    else if (progress <= 0.6) kind = 'detail'

    let importance = 0.45
    if (state === 'failed' || state === 'cancelled') importance = 0.75
    else if (ambient === 'worth-telling') importance = 0.78
    else if (ambient === 'incident' && shareableAmbient) importance = 0.72
    else if (ambient === 'fragment' && !shareableAmbient) importance = 0.38
    else if (progress >= 0.9) importance = 0.7
    else if (progress >= 0.6) importance = 0.55

    const seed = `${activityId}:${fact.revision}`
    let content: string
    if (state === 'failed') {
      const reason = asString(outcome?.['reason'], '未记录')
      content = reason === summary ? `${summary}，没做成` : `${summary}，没做成，卡在${reason}`
    } else if (ambient === 'worth-telling' || ambient === 'incident') {
      const tail = pickVariant(DONE_RICH_TAILS, seed)
      content = `${summary}，${tail}`
    } else if (progress >= 0.9) {
      const isRich = [...summary].length >= 16 || /。$/u.test(rawSummary.trim())
      const tail = pickVariant(isRich ? DONE_RICH_TAILS : DONE_SHORT_TAILS, seed)
      content = `${summary}，${tail}`
    } else if (progress >= 0.6) {
      const tail = pickVariant(PARTIAL_MAJOR_TAILS, seed)
      content = followUps[0] ? `${summary}，${tail}（${followUps[0]}）` : `${summary}，${tail}`
    } else {
      const tail = pickVariant(PARTIAL_MINOR_TAILS, seed)
      content = followUps[0] ? `${summary}，${tail}（${followUps[0]}）` : `${summary}，${tail}`
    }

    materials.push({
      materialId: `mat-${activityId}-${state}-${fact.revision}`,
      factId: fact.factId,
      activityId: activityId as ShareMaterial['activityId'],
      aspect: 'done',
      kind,
      content,
      importance,
      relevance: ambient === 'worth-telling' || (ambient === 'incident' && shareableAmbient) ? 0.55 : 0.5,
      createdAt: fact.validFrom,
      evidence: buildEvidence([
        {
          kind: 'life-event',
          refId: fact.factId,
          quote: summary.slice(0, 60),
          trustLevel: 'authorized-persona',
        },
        ...(outcomeFact
          ? [{ kind: 'life-event', refId: outcomeFact.factId, trustLevel: 'authorized-persona' as const }]
          : []),
      ]),
    })
  }

  // 补充尚未被 activity.<id>.state 覆盖的「值得说」事件
  for (const fact of input.facts) {
    if (fact.key !== 'ambient.worth-telling' || !isRecord(fact.value)) continue
    const locator = fact.source.locator ?? ''
    if (locator !== '' && seenActivityIds.has(locator)) continue
    const detail = asString(fact.value['detail']).trim() || asString(fact.value['title']).trim()
    if (!detail) continue
    const clean = detail.replace(/。+$/u, '')
    materials.push({
      materialId: `mat-worth-${fact.revision}`,
      factId: fact.factId,
      ...(locator ? { activityId: locator as ShareMaterial['activityId'] } : {}),
      aspect: 'done',
      kind: 'surprise',
      content: `${clean}，挺难得的`,
      importance: 0.78,
      relevance: 0.55,
      createdAt: fact.validFrom,
      evidence: [{ kind: 'life-event', refId: fact.factId, quote: clean.slice(0, 60), trustLevel: 'authorized-persona' }],
    })
  }

  // 身体/情绪的显著状态 → 感受类素材（取每类最新一条，避免历史快照重复刷屏）
  const latestByKey = new Map<string, LifeFact>()
  for (const fact of input.facts) {
    if (
      fact.key === 'mood.level' ||
      fact.key === 'body.energy' ||
      fact.key === 'body.hunger' ||
      fact.key === 'body.fatigue' ||
      fact.key === 'body.stress'
    ) {
      latestByKey.set(fact.key, fact)
    }
  }
  const latestActivity = completedActivities[completedActivities.length - 1]
  const attachLatestActivity = (): Partial<Pick<ShareMaterial, 'activityId'>> =>
    latestActivity ? { activityId: latestActivity.activityId as ShareMaterial['activityId'] } : {}
  const bodyCueEvidence = (fact: LifeFact): readonly EvidenceRef[] =>
    buildEvidence([
      { kind: 'life-event', refId: fact.factId, trustLevel: 'authorized-persona' },
      ...(latestActivity
        ? [{ kind: 'life-event', refId: latestActivity.fact.factId, trustLevel: 'authorized-persona' as const }]
        : []),
    ])

  const hungerFact = latestByKey.get('body.hunger')
  if (hungerFact && Number.isFinite(Number(hungerFact.value)) && Number(hungerFact.value) >= 75) {
    materials.push({
      materialId: `mat-body-hunger-${hungerFact.revision}`,
      factId: hungerFact.factId,
      ...attachLatestActivity(),
      aspect: 'done',
      kind: 'feeling',
      content: '忙到现在有点饿了，还没顾上吃东西',
      importance: 0.56,
      relevance: 0.5,
      createdAt: hungerFact.validFrom,
      evidence: bodyCueEvidence(hungerFact),
    })
  }

  const fatigueFact = latestByKey.get('body.fatigue')
  if (fatigueFact && Number.isFinite(Number(fatigueFact.value)) && Number(fatigueFact.value) >= 70) {
    materials.push({
      materialId: `mat-body-fatigue-${fatigueFact.revision}`,
      factId: fatigueFact.factId,
      ...attachLatestActivity(),
      aspect: 'done',
      kind: 'feeling',
      content: '连着忙完一阵，手脚有点发沉',
      importance: 0.56,
      relevance: 0.5,
      createdAt: fatigueFact.validFrom,
      evidence: bodyCueEvidence(fatigueFact),
    })
  }

  const energyFact = latestByKey.get('body.energy')
  if (energyFact && Number.isFinite(Number(energyFact.value)) && Number(energyFact.value) < 30) {
    materials.push({
      materialId: `mat-body-energy-${energyFact.revision}`,
      factId: energyFact.factId,
      ...attachLatestActivity(),
      aspect: 'done',
      kind: 'feeling',
      content: '精力快见底了，稍微有点撑不住',
      importance: 0.58,
      relevance: 0.5,
      createdAt: energyFact.validFrom,
      evidence: bodyCueEvidence(energyFact),
    })
  }

  const stressFact = latestByKey.get('body.stress')
  if (stressFact && Number.isFinite(Number(stressFact.value)) && Number(stressFact.value) >= 75) {
    materials.push({
      materialId: `mat-body-stress-${stressFact.revision}`,
      factId: stressFact.factId,
      ...attachLatestActivity(),
      aspect: 'done',
      kind: 'feeling',
      content: '心里有点绷着，事情全挤在一块了',
      importance: 0.56,
      relevance: 0.5,
      createdAt: stressFact.validFrom,
      evidence: bodyCueEvidence(stressFact),
    })
  }

  const moodFact = latestByKey.get('mood.level')
  if (moodFact && Number.isFinite(Number(moodFact.value)) && Math.abs(Number(moodFact.value)) >= 1) {
    const moodVal = Number(moodFact.value)
    materials.push({
      materialId: `mat-mood-level-${moodFact.revision}`,
      factId: moodFact.factId,
      ...attachLatestActivity(),
      aspect: 'done',
      kind: 'feeling',
      content: moodVal > 0 ? '心情还挺轻快，状态比刚才松快些' : '心情有点沉，不太想多说话',
      importance: 0.52,
      relevance: 0.5,
      createdAt: moodFact.validFrom,
      evidence: bodyCueEvidence(moodFact),
    })
  }

  // 休息/外出/睡眠后缓过劲来的正面身体线索
  if (
    latestActivity &&
    /rest|walk|outing|sleep|nap|散步|休息|出门/i.test(`${latestActivity.activityId} ${latestActivity.summary}`) &&
    energyFact &&
    Number(energyFact.value) >= 60 &&
    fatigueFact &&
    Number(fatigueFact.value) < 40
  ) {
    materials.push({
      materialId: `mat-body-refreshed-${energyFact.revision}`,
      factId: energyFact.factId,
      activityId: latestActivity.activityId as ShareMaterial['activityId'],
      aspect: 'done',
      kind: 'feeling',
      content: '歇了一阵之后缓过来了，整个人松快不少',
      importance: 0.55,
      relevance: 0.5,
      createdAt: energyFact.validFrom,
      evidence: bodyCueEvidence(energyFact),
    })
  }

  // 未闭合线头 → 计划/卡点素材（aspect 必须是 planned，不许说成已经做完）
  const lifeMaterial = isRecord(input.lifeMaterial) ? input.lifeMaterial : undefined
  for (const raw of asArray(lifeMaterial?.['openLoops'])) {
    if (!isRecord(raw)) continue
    const loopId = asString(raw['loopId'])
    if (!loopId) continue
    const statement = asString(raw['statement'])
    const stuckAt = asString(raw['stuckAt'])
    if (!statement || !stuckAt) continue
    materials.push({
      materialId: `mat-${loopId}-planned`,
      aspect: 'planned',
      kind: 'open-question',
      content: `还没弄完：${statement}（卡在：${stuckAt}）`,
      importance: 0.4 + Math.min(0.3, asNumber(raw['urgency'], 1) / 20),
      relevance: 0.45,
      createdAt: new Date(input.nowMs).toISOString(),
      evidence: [{ kind: 'persona-life-material', refId: loopId, trustLevel: 'authorized-persona' }],
    })
  }

  const scored = materials.map((material) => ({
    ...material,
    relevance: input.relevanceFor ? clamp01(input.relevanceFor(material)) : material.relevance,
  }))
  return scored.sort((a, b) => b.importance + b.relevance - (a.importance + a.relevance))
}

/** 过滤掉证据为空的素材（没有出处的素材不许进池）。 */
export function filterEvidenced(materials: readonly ShareMaterial[]): readonly ShareMaterial[] {
  return materials.filter((material) => material.evidence.length > 0)
}

/** 从素材池里挑一批（按重要度 + 关联度，去重同活动）。 */
export function pickMaterials(
  materials: readonly ShareMaterial[],
  limit: number
): readonly ShareMaterial[] {
  const picked: ShareMaterial[] = []
  const usedActivities = new Set<string>()
  for (const material of materials) {
    if (picked.length >= limit) break
    const activityKey = material.activityId ?? material.materialId
    if (usedActivities.has(activityKey)) continue
    usedActivities.add(activityKey)
    picked.push(material)
  }
  return picked
}

/** 判断素材是否"已被账本证据支持"（`planned` 只需要线头存在；`done` 必须有事实）。 */
export function isVerified(material: ShareMaterial, facts: readonly LifeFact[]): boolean {
  if (material.aspect !== 'done') return material.evidence.length > 0
  const factIds = new Set<string>(facts.map((f) => f.factId))
  return material.evidence.some((ref) => ref.kind === 'life-event' && factIds.has(ref.refId))
}

/** 素材是否已过期（太久以前的事不该被当成新鲜事说出来）。 */
export function isStale(material: ShareMaterial, nowMs: number, maxAgeHours = 36): boolean {
  const created = parseIso(material.createdAt)
  if (created === undefined) return true
  return (nowMs - created) / 3_600_000 > maxAgeHours
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

/** 证据一律截到 `MAX_EVIDENCE` 条，并用契约形状返回（不靠类型推断）。 */
function buildEvidence(entries: readonly EvidenceRef[]): readonly EvidenceRef[] {
  return entries.slice(0, MAX_EVIDENCE)
}

/** 真实外部发现输入（来自追更小说、B站/知乎/小黑盒/新闻浏览、自主学习与自主创作）。 */
export interface DiscoveryShareInput {
  readonly nowMs: number
  readonly novelRuns?: readonly {
    readonly runId: string
    readonly atIso: string
    readonly bookTitle: string
    readonly fromChapter: number
    readonly toChapter: number
    readonly chaptersRead: number
    readonly chapterTitles: readonly string[]
    readonly excerptNotes: readonly string[]
    readonly sourceUrl?: string
  }[]
  readonly bilibiliRuns?: readonly {
    readonly blockId: string
    readonly atIso: string
    readonly items: readonly { readonly title: string; readonly url: string; readonly author?: string; readonly summary?: string }[]
  }[]
  readonly zhihuRuns?: readonly {
    readonly blockId: string
    readonly atIso: string
    readonly items: readonly { readonly title: string; readonly url: string; readonly summary?: string }[]
  }[]
  readonly xiaoheiheRuns?: readonly {
    readonly blockId: string
    readonly atIso: string
    readonly items: readonly { readonly title: string; readonly url: string; readonly summary?: string }[]
  }[]
  readonly newsRuns?: readonly {
    readonly blockId: string
    readonly atIso: string
    readonly items: readonly { readonly title: string; readonly url: string; readonly summary?: string }[]
  }[]
  readonly studyNotes?: readonly {
    readonly id: string
    readonly atIso: string
    readonly topic: string
    readonly summary?: string
    readonly sourceUrl?: string
  }[]
  readonly creativeWorks?: readonly {
    readonly id: string
    readonly atIso: string
    readonly title: string
    readonly format?: string
    readonly summary?: string
  }[]
}

const NOVEL_TAILS = ['剧情推进挺抓人的，差点还想再多翻两集', '这几集节奏挺顺，看到停不下来', '回头接着往后追，挺好奇下一集怎么接'] as const
const BILI_TAILS = ['刷到觉得挺有意思，顺手记下来了', '越看越上头，打算回头分享给你', '这个角度挺新鲜的'] as const
const ZHIHU_TAILS = ['里面的讨论角度挺有启发', '翻了几条高赞回答，挺有意思', '看完顺手记了一嘴想法'] as const
const XHH_TAILS = ['感觉挺热闹，顺手记下来跟你聊聊', '评论区讨论挺多，看着挺好玩', '游戏圈最近新动静真不少'] as const
const NEWS_TAILS = ['随手翻到觉得值得留意一下', '看了一遍大意，顺手记下了', '正好刷到这个消息'] as const
const STUDY_TAILS = ['顺手理了一小份笔记，感觉思路清晰不少', '总算把一直好奇的这点弄明白了一点'] as const
const CREATIVE_TAILS = ['刚收尾存好，回头可以拿给你看看', '这一版比之前顺手不少'] as const

function clipDiscovery(text: string | undefined, max: number): string {
  if (!text) return ''
  return text.replace(/\s+/gu, ' ').trim().slice(0, max)
}

/**
 * 将真实已发生的外部阅读、平台冲浪、学习与创作成果转为高价值、带真实证据的分享素材。
 * 不编造任何未传入的内容；输入为空返回空数组。
 */
export function materialsFromDiscoveries(input: DiscoveryShareInput): readonly ShareMaterial[] {
  const out: ShareMaterial[] = []
  const seen = new Set<string>()
  const fallbackAt = new Date(input.nowMs).toISOString()

  for (const run of input.novelRuns ?? []) {
    const title = clipDiscovery(run.bookTitle, 40)
    if (!title || run.chaptersRead <= 0) continue
    const id = `mat-disc-novel-${run.runId}`
    if (seen.has(id)) continue
    seen.add(id)
    const range = run.fromChapter === run.toChapter ? `第 ${String(run.fromChapter)} 集` : `第 ${String(run.fromChapter)}–${String(run.toChapter)} 集`
    const firstCh = clipDiscovery(run.chapterTitles[0], 28)
    const note = clipDiscovery(run.excerptNotes[0], 46)
    const tail = pickVariant(NOVEL_TAILS, id)
    const parts = [`刚连看了《${title}》${range}`]
    if (firstCh) parts.push(`读到「${firstCh}」`)
    if (note) parts.push(`印象深的是${note}`)
    else parts.push(tail)
    out.push({
      materialId: id,
      aspect: 'done',
      kind: 'surprise',
      content: parts.join('，'),
      importance: 0.82,
      relevance: 0.72,
      createdAt: run.atIso || fallbackAt,
      evidence: buildEvidence([
        { kind: 'life-event', refId: `novel:${run.runId}`, quote: `《${title}》${range}`.slice(0, 60), trustLevel: 'authorized-persona' },
      ]),
    })
  }

  const pushPlatformRuns = (
    platform: 'bilibili' | 'zhihu' | 'xiaoheihe' | 'news',
    runs: readonly { readonly blockId: string; readonly atIso: string; readonly items: readonly { readonly title: string; readonly url: string; readonly summary?: string }[] }[] | undefined,
    verb: string,
    tails: readonly string[],
    importance: number,
    relevance: number,
  ) => {
    for (const run of runs ?? []) {
      const first = run.items.find((item) => clipDiscovery(item.title, 50) !== '')
      if (!first) continue
      const id = `mat-disc-${platform}-${run.blockId}`
      if (seen.has(id)) continue
      seen.add(id)
      const title = clipDiscovery(first.title, 48)
      const tail = pickVariant(tails, id)
      const extra = run.items.length > 1 ? `等 ${String(run.items.length)} 条内容` : ''
      out.push({
        materialId: id,
        aspect: 'done',
        kind: platform === 'news' ? 'detail' : 'takeaway',
        content: `${verb}《${title}》${extra}，${tail}`,
        importance,
        relevance,
        createdAt: run.atIso || fallbackAt,
        evidence: buildEvidence([
          { kind: 'life-event', refId: `${platform}:${run.blockId}`, quote: title.slice(0, 60), trustLevel: 'authorized-persona' },
        ]),
      })
    }
  }

  pushPlatformRuns('bilibili', input.bilibiliRuns, '刚刷 B 站看到一个视频', BILI_TAILS, 0.78, 0.7)
  pushPlatformRuns('zhihu', input.zhihuRuns, '刚在知乎翻到一个讨论', ZHIHU_TAILS, 0.77, 0.68)
  pushPlatformRuns('xiaoheihe', input.xiaoheiheRuns, '刚刷小黑盒看到一条动态', XHH_TAILS, 0.77, 0.69)
  pushPlatformRuns('news', input.newsRuns, '刚浏览网页新闻看到一篇', NEWS_TAILS, 0.74, 0.65)

  for (const work of input.creativeWorks ?? []) {
    const title = clipDiscovery(work.title, 40)
    if (!title) continue
    const id = `mat-disc-creative-${work.id}`
    if (seen.has(id)) continue
    seen.add(id)
    const fmt = clipDiscovery(work.format, 18)
    const tail = pickVariant(CREATIVE_TAILS, id)
    out.push({
      materialId: id,
      aspect: 'done',
      kind: 'surprise',
      content: `刚完成${fmt ? `一份${fmt}` : '新一版作品'}《${title}》，${tail}`,
      importance: 0.84,
      relevance: 0.74,
      createdAt: work.atIso || fallbackAt,
      evidence: buildEvidence([
        { kind: 'life-event', refId: `creative:${work.id}`, quote: title.slice(0, 60), trustLevel: 'authorized-persona' },
      ]),
    })
  }

  for (const note of input.studyNotes ?? []) {
    const topic = clipDiscovery(note.topic, 40)
    if (!topic) continue
    const id = `mat-disc-study-${note.id}`
    if (seen.has(id)) continue
    seen.add(id)
    const tail = pickVariant(STUDY_TAILS, id)
    out.push({
      materialId: id,
      aspect: 'done',
      kind: 'takeaway',
      content: `刚顺手查资料学了一点「${topic}」，${tail}`,
      importance: 0.76,
      relevance: 0.67,
      createdAt: note.atIso || fallbackAt,
      evidence: buildEvidence([
        { kind: 'life-event', refId: `study:${note.id}`, quote: topic.slice(0, 60), trustLevel: 'authorized-persona' },
      ]),
    })
  }

  return out.sort((a, b) => b.importance + b.relevance - (a.importance + a.relevance))
}
