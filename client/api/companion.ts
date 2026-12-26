/**
 * 五页只读接口（m15 起可用）：人设摘要 / 平台身份 / 生活日程 / 生活项目 / 分享记录
 *
 * 设计原则（来自反复踩的坑）：
 *   1. **三态必须齐全**：loading / empty / error，`empty` 不许与 `loading` 混淆；
 *   2. `empty` 时把**后端给的 `reason` 原文**显示出来——为什么空，比"暂无数据"有用；
 *   3. 字段容错：后端不同版本字段名不同（`name` 可能是 `null`、`platformCount` 与 `keys` 并存），
 *      这里统一归一化，页面只读归一化后的模型。
 */

import { call, PanelApiError, type AnyTransport } from './transport.ts'
import { routeUrl } from './routes.ts'
import type { LanguageChange, LanguageMonitor } from '../../src/contracts/providers/language-learning.ts'
import type { CapabilityToggle, QuickCapabilities, RuntimeCheckReport } from '../../src/contracts/providers/panel-capabilities.ts'

// ─────────────────────────── 归一化后的模型 ───────────────────────────

/**
 * 人设编辑快照（P1-C）。
 *
 * 分层是**后端给的**，前端不自己判断：`stable`（她是谁）/ `growth`（她的兴趣/习惯）/
 * `worldbook`（世界书条目）三块分开，面板据此做"二次确认"与视觉区分。
 */
import type { LifeSchedulePreview, LifeScheduleSettings } from '../../src/core/life/generation-settings.ts'
export type { LeisureWeights, LifeSchedulePreview, LifeScheduleSettings } from '../../src/core/life/generation-settings.ts'

export interface PersonaDetail {
  readonly displayName: string
  readonly stable: Readonly<Record<string, unknown>>
  readonly growth: Readonly<Record<string, unknown>>
  readonly worldbook: readonly { readonly id: string; readonly title: string; readonly body: string }[]
  readonly revisionNumber: number
  /** 生效时机：`restart` = 重启 DSH 后生效（插件在装配时读人设）。 */
  readonly effective: string
}

/** 一个归档版本。 */
export interface PersonaRevision {
  readonly number: number
  readonly fileName: string
  readonly note?: string
  readonly updatedAt?: string
  readonly updatedBy?: string
}

export interface PersonaRevisions {
  readonly current: number | undefined
  readonly items: readonly PersonaRevision[]
  readonly effective: string
}

export interface PersonaSaveResult {
  readonly revision: number
  readonly previousRevision?: number
  readonly changed: readonly string[]
  readonly layers: readonly string[]
  readonly effective: string
  readonly unchanged?: boolean
}

export interface PersonaSummary {
  readonly personaId: string
  /** 显示名：`null` 时给"未命名"，不留空白。 */
  readonly displayName: string
  readonly nameIsMissing: boolean
  readonly version: number | undefined
  readonly worldId: string | undefined
  readonly worldbookEntries: number
  readonly revisionUpdatedAt: string | undefined
  readonly reason?: string
}

export interface PlatformKey {
  readonly kind: string
  readonly externalId: string
  readonly boundAt: string | undefined
}

export interface ContactModel {
  readonly contactId: string
  readonly displayName: string
  readonly platformCount: number
  readonly keys: readonly PlatformKey[]
  readonly unboundPlatforms: readonly string[]
  readonly verification: string | undefined
  readonly revision: number | undefined
  readonly revoked: boolean
}

/** 头像目标（M42）：平台 + 可寻址的账号 id；`null` = 没有任何可抓的账号。 */
export interface AvatarTarget {
  readonly platform: string
  readonly accountId: string
}

/** 逐平台绑定明细（M42）。 */
export interface PlatformBinding {
  readonly platform: string
  readonly accountId: string | undefined
  /** 核验态（当前粒度是联系人级）。 */
  readonly state: string | undefined
}

/**
 * 8 平台联系人视图（M42，`identity/contact-list`）。
 *
 * 与 `ContactModel` 的关系：字段是**超集**，`unbound` 与 `unboundPlatforms` 同值
 * （后者是旧端点的字段名，面板两处都能读）。`platforms` 是后端给的完整 8 平台清单 ——
 * 前端**不要**自己再写一份，否则"漏掉一个平台"就是必然。
 */
export interface ContactListModel extends ContactModel {
  readonly isOwner?: boolean
  readonly avatar: AvatarTarget | undefined
  readonly bindings: readonly PlatformBinding[]
  readonly unbound: readonly string[]
  readonly platforms: readonly string[]
}

export interface OwnerBindInput {
  readonly platform: string
  readonly accountId: string
  readonly nickname?: string
  readonly peerId?: string
}

export interface OwnerBindResult {
  readonly bindings: readonly PlatformBinding[]
  readonly mergedCount?: number
}

export interface GpuDeviceModel {
  readonly name: string
  readonly vendor?: string
  readonly utilizationPercent?: number
  readonly memoryUsedBytes?: number
  readonly memoryTotalBytes?: number
  readonly temperatureC?: number
  readonly currentFrequencyMhz?: number
  readonly maxFrequencyMhz?: number
}

export type GpuStatusModel =
  | { readonly available: true; readonly devices: readonly GpuDeviceModel[] }
  | { readonly available: false; readonly reason: string }

export interface SystemResourceSample {
  readonly collectedAt: string
  readonly process: {
    readonly pid: number
    readonly uptimeSec: number
    readonly cpuPercent: number
    readonly cpuNormalizedPercent: number
    readonly rssBytes: number
    readonly heapUsedBytes: number
    readonly heapTotalBytes: number
    readonly externalBytes: number
    readonly eventLoopLagMs: number
    readonly dbBytes: number | null
  }
  readonly system: {
    readonly platform: string
    readonly arch: string
    readonly cpuCores: number
    readonly cpuModel: string | null
    readonly loadAvg1m: number
    readonly loadAvg5m: number
    readonly loadAvg15m: number
    readonly systemCpuPercent: number | null
    readonly memTotalBytes: number
    readonly memUsedBytes: number
    readonly memFreeBytes: number
    readonly memUsedPercent: number | null
  }
  readonly gpu: GpuStatusModel
}

export interface SystemResourcesSnapshot {
  readonly current: SystemResourceSample
  readonly history: readonly SystemResourceSample[]
  readonly collectedAt: string
}

export interface PluginSourceModel {
  readonly owner: string
  readonly repo: string
  readonly branch: string
}

import type { VersionStatus } from '../../src/contracts/providers/version.ts'

export interface CatalogPluginItem {
  readonly downloaded?: boolean
  readonly installable?: boolean
  readonly configured?: boolean
  readonly id: string
  readonly name: string
  readonly platform?: string
  readonly version?: string
  readonly description?: string
  readonly downloadUrl: string
  readonly sha256?: string
  readonly installed: boolean | null
  readonly running: boolean
  readonly installedVersion: string | null
}

export interface PluginCatalogResponse {
  readonly source: PluginSourceModel
  readonly collectedAt: string
  readonly plugins: readonly CatalogPluginItem[]
}

export type LifeBlockPhase = 'planned' | 'in-progress' | 'completed' | 'replanned' | 'skipped'
export type LifeReplanTrigger = 'owner-chat' | 'shared-link' | 'disruption' | 'whim'

export interface LifeBlock {
  readonly blockId: string
  readonly title: string
  readonly note?: string
  readonly sources?: readonly { readonly title: string; readonly url: string }[]
  readonly description?: string
  readonly dateKey?: string
  readonly state?: string
  readonly status?: string
  readonly phase?: LifeBlockPhase
  readonly plannedTitle?: string
  readonly actualSummary?: string
  readonly replanReason?: string
  readonly replanTrigger?: LifeReplanTrigger
  readonly replacedTitle?: string
  /** 排定的块用这两个（`blocks`）。 */
  readonly startIso: string | undefined
  readonly endIso: string | undefined
  /**
   * 已发生的活动用这两个（`activities`）。
   *
   * 服务端对两种行返回**不同的字段名**：块是 `startIso/endIso`，活动是 `startedAt/endedAt`
   * （见 `src/index.ts` 的 `activities` 映射）。类型里两个都声明，
   * 渲染时按"谁有值用谁"取 —— 否则活动行的时间列会恒为 `—`。
   */
  readonly startedAt?: string | null
  readonly endedAt?: string | null
  readonly kind: string | undefined
  readonly place: string | undefined
}

export interface LifeCalendarModel {
  readonly blocks: readonly LifeBlock[]
  /** 已发生的活动（与"排定的块"语义不同，不能共用一个空态）。 */
  readonly activities: readonly LifeBlock[]
  readonly dateKey?: string
  readonly dateKeys?: readonly string[]
  readonly weather?: string
  readonly reason: string | undefined
  readonly now: {
    readonly localTime?: string
    readonly placeName?: string
    readonly activity?: string
    readonly dateKey?: string
    readonly engineNowIso?: string
    readonly activityState?: string
    readonly replanReason?: string
    readonly replanTrigger?: LifeReplanTrigger
    readonly replacedTitle?: string
    readonly nextBlockTitle?: string
    readonly nextBlockAtIso?: string
  } | undefined
  readonly body: { readonly energy?: number; readonly sleepDebtMin?: number; readonly mood?: string; readonly stress?: number; readonly runningLow?: boolean } | undefined
}

export interface MilestoneModel {
  readonly id: string
  readonly title: string
  readonly done: boolean
  readonly dueAt: string | undefined
}

export interface ProjectModel {
  readonly projectId: string
  readonly title: string
  readonly kind: string | undefined
  readonly source?: 'career' | 'creative' | 'loop' | 'goal'
  readonly format?: string
  readonly artifactKind?: CreativeArtifactKind
  readonly completedChapters?: number
  readonly nextScheduledAt?: string
  readonly progress: number | undefined
  readonly blockers: readonly string[]
  readonly milestones: readonly MilestoneModel[]
  readonly collaborators: readonly string[]
}

export interface ActivityPulseItem {
  readonly attempts?: number
  readonly recentCount: number
  readonly lastAt?: string
  readonly lastTitle?: string
  readonly nextAt?: string
  readonly shelfCount?: number
}

export interface LifeActivityPulse {
  readonly study: ActivityPulseItem
  readonly novel: ActivityPulseItem
  readonly news: ActivityPulseItem
  readonly douyin: ActivityPulseItem
  readonly zhihu: ActivityPulseItem
  readonly tieba: ActivityPulseItem
  readonly xiaoheihe: ActivityPulseItem
  readonly bilibili: ActivityPulseItem
  readonly creative: ActivityPulseItem
}

export interface NovelShelfItem {
  readonly bookId: string
  readonly title: string
  readonly totalChapters: number
  readonly readChapters: number
  readonly status: 'reading' | 'finished' | 'waiting'
  readonly sourceLabel: string
  readonly updatedAt: string
}

export interface StudyNoteItem {
  readonly dateKey: string
  readonly title: string
  readonly sourceLabel: string
  readonly atIso: string
}

export interface LifeProjectsOverview {
  readonly projects: readonly ProjectModel[]
  readonly novelShelf?: readonly NovelShelfItem[]
  readonly recentStudy?: readonly StudyNoteItem[]
  readonly pulse?: LifeActivityPulse
  readonly reason?: string
}

export interface CreativePlanSummary {
  readonly projectId: string
  readonly title: string
  readonly format: string
  readonly artifactKind: CreativeArtifactKind
  readonly purpose: string
  readonly outline: readonly string[]
  readonly sessionsPerWeek: number
  readonly sessionMinutes: number
  readonly completedChapters: number
  readonly nextScheduledAt?: string
}

export interface CreativeJobModel {
  readonly jobId: string
  readonly projectId: string
  readonly projectTitle: string
  readonly mode: 'next' | 'continue'
  readonly status: 'running' | 'succeeded' | 'failed'
  readonly stage: string
  readonly startedAt: string
  readonly updatedAt: string
  readonly finishedAt: string | null
  readonly elapsedMs: number
  readonly model: string | null
  readonly tokenLimit: number
  readonly tokensUsed: number | null
  readonly workId: string | null
  readonly errorReason: string | null
}

export interface CreativeSettingsModel {
  readonly perRunTokenLimit: number
  readonly defaultPerRunTokenLimit: number
  readonly minPerRunTokenLimit: number
  readonly maxPerRunTokenLimit: number
}

export interface CreativeWorksOverview {
  readonly items: readonly CreativeWorkModel[]
  readonly plans: readonly CreativePlanSummary[]
  readonly activeJobs?: readonly CreativeJobModel[]
  readonly recentJobs?: readonly CreativeJobModel[]
  readonly settings?: CreativeSettingsModel
  readonly writingModel?: string
  readonly pulse?: LifeActivityPulse
}

export interface CreativeRunInput {
  readonly projectId?: string
  readonly mode?: 'next' | 'continue'
  readonly perRunTokenLimit?: number
  readonly async?: boolean
}

export interface CreativeRunOutcome {
  readonly ok: boolean
  readonly state: string
  readonly job?: CreativeJobModel
  readonly work?: CreativeWorkModel
  readonly reason?: string
}

export type CreativeArtifactKind = 'fiction' | 'essay' | 'cultivation' | 'script' | 'game'

export interface CreativeWorkModel {
  readonly workId: string
  readonly projectId: string
  readonly projectTitle: string
  readonly chapter: number
  readonly revision?: number
  readonly title: string
  readonly body: string
  readonly createdAt: string
  readonly model?: string
  readonly artifactKind?: CreativeArtifactKind
  readonly filename?: string
  readonly reservedTokens?: number
  readonly tokenBudget?: number
}

export interface SharingItemModel {
  readonly eventId: string
  readonly sentAt: string | undefined
  readonly channel: string | undefined
  readonly contactName: string | undefined
  readonly contentPreview: string
  readonly deliveredState: string | undefined
  readonly replyAt: string | undefined
  readonly feedback?: string
  readonly shareKind?: 'discovery' | 'novel' | 'loop' | 'life'
  readonly attempts?: number
  readonly note?: string
}

export interface SharingHistoryModel {
  readonly items: readonly SharingItemModel[]
  readonly today: { readonly count?: number; readonly deliveries?: number; readonly replied?: number } | undefined
  readonly summary?: {
    readonly total: number
    readonly acked: number
    readonly failed: number
    readonly pending: number
    readonly outboundReady: boolean
  }
  readonly reason: string | undefined
}

export type WatchQueuePlatform = 'bilibili' | 'douyin' | 'zhihu' | 'web'
export type WatchQueueStatus = 'queued' | 'scheduled' | 'watching' | 'watched' | 'failed'
export type WatchQueueSource = 'chat' | 'panel-drop' | 'schedule'

export interface WatchQueueItemModel {
  readonly queueId: string
  readonly platform: WatchQueuePlatform | (string & {})
  readonly url: string
  readonly titleHint?: string
  readonly senderNote?: string
  readonly source: WatchQueueSource | (string & {})
  readonly status: WatchQueueStatus
  readonly scheduledBlockId?: string
  readonly scheduledForIso?: string
  readonly createdAt: string
  readonly watchedAt?: string
  readonly resolvedTitle?: string
  readonly summary?: string
  readonly errorReason?: string
}

export interface WatchQueueStatsModel {
  readonly queued: number
  readonly scheduled: number
  readonly watching: number
  readonly watched: number
  readonly failed: number
}

export interface WatchQueueViewModel {
  readonly items: readonly WatchQueueItemModel[]
  readonly stats: WatchQueueStatsModel
  readonly reason?: string
}

export interface WatchQueueAddPayload {
  readonly retryId?: string
  readonly nextId?: string
  readonly text?: string
  readonly url?: string
  readonly note?: string
}

// ─────────────────────────── 容错读取小工具 ───────────────────────────

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {})
const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined)
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const creativeArtifactKind = (value: unknown): CreativeArtifactKind | undefined =>
  value === 'fiction' || value === 'essay' || value === 'cultivation' || value === 'script' || value === 'game'
    ? value : undefined
const tokenCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/** 平台展示名（后端用小写标识符，界面给人话）。 */
export const platformLabel = (kind: string): string => {
  const map: Record<string, string> = {
    qq: 'QQ',
    bilibili: 'B站',
    wechat: '微信',
    napcat: 'NapCat',
    xiaohongshu: '小红书',
    douyin: '抖音',
    zhihu: '知乎',
    xiaoheihe: '小黑盒',
    tieba: '贴吧',
    web: '网页',
    // 旧数据里出现过 `kind` 缺失的键（见 src/index.ts 的历史注释）：显示成"未知"而不是 QQ
    unknown: '未知平台',
    'pending-platform': '未接入平台',
  }
  return map[kind.toLowerCase()] ?? kind
}

/**
 * 头像出图地址（M42）。
 *
 * **不要**把第三方 CDN 地址写进 `src`：后端会把图抓到本地再出字节，
 * 抓不到就 404 —— 前端据此退回 `AvatarArt` 中性占位。
 * `apiBase()` 覆盖有效（无宿主开发/探针环境也能指向别的服务）。
 */
export const avatarUrl = (target: AvatarTarget): string =>
  routeUrl('identityAvatar', { platform: target.platform, accountId: target.accountId })

export interface PluginInstallation {
  readonly enabled: boolean
  readonly pending: boolean
  readonly phase: string
  readonly id?: string
  readonly message?: string
  readonly timestamp?: number
}

// ─────────────────────────── 取数 ───────────────────────────

export interface PanelApi {
  readonly versionStatus?: (refresh?: boolean) => Promise<VersionStatus>
  readonly versionApply?: (version: string) => Promise<VersionStatus>
  readonly languageMonitor?: () => Promise<LanguageMonitor>
  readonly languageChange?: (action: LanguageChange) => Promise<LanguageMonitor>
  readonly quickCapabilities?: () => Promise<QuickCapabilities>
  readonly saveQuickCapability?: (toggle: CapabilityToggle) => Promise<QuickCapabilities>
  readonly inspectRuntime?: () => Promise<RuntimeCheckReport>
  readonly repairRuntime?: () => Promise<RuntimeCheckReport>
  readonly personaSummary: () => Promise<PersonaSummary>
  /** 人设编辑快照（稳定层/成长层/世界书分开）。 */
  readonly personaDetail: () => Promise<PersonaDetail>
  /** 版本历史（归档在 `persona/revisions/`）。 */
  readonly personaRevisions: () => Promise<PersonaRevisions>
  /** 保存补丁：`stable`/`growth`/`worldbook` 三类字段，服务端做校验与归档。 */
  readonly personaSave: (patch: Record<string, unknown>) => Promise<PersonaSaveResult>
  /** 回滚到某个归档版本（**回滚本身产生新版本号**）。 */
  readonly personaRollback: (revision: number) => Promise<PersonaSaveResult>
  readonly identityContacts: () => Promise<readonly ContactModel[]>
  /**
   * 8 平台联系人视图（M42）：带头像目标、逐平台绑定、8 减已绑定的未绑定清单。
   *
   * 后端未装配时该端点会退回旧形状并附 `reason` —— 本函数照样能解析
   * （缺少的三块给安全默认值），页面据 `reason` 说明"头像不可用"。
   */
  readonly identityContactList: () => Promise<readonly ContactListModel[]>
  readonly bindOwnerIdentity?: (input: OwnerBindInput) => Promise<OwnerBindResult>
  readonly unbindOwnerIdentity?: (input: { readonly platform: string; readonly accountId?: string }) => Promise<OwnerBindResult>
  readonly systemResources?: () => Promise<SystemResourcesSnapshot>
  readonly installPlugin?: (plugin: CatalogPluginItem) => Promise<PluginInstallation>
  readonly pluginInstallation?: () => Promise<PluginInstallation>
  readonly platformsPluginsCatalog?: (refresh?: boolean) => Promise<PluginCatalogResponse>
  readonly savePlatformsPluginsSource?: (source: PluginSourceModel) => Promise<{ readonly source: PluginSourceModel }>
  readonly lifeCalendar: (range?: 'today' | 'week', date?: string) => Promise<LifeCalendarModel>
  readonly lifeScheduleSettings?: () => Promise<LifeScheduleSettings>
  readonly previewLifeScheduleSettings?: (settings: LifeScheduleSettings) => Promise<LifeSchedulePreview>
  readonly saveLifeScheduleSettings?: (settings: LifeScheduleSettings) => Promise<LifeScheduleSettings>
  readonly lifeProjects: () => Promise<readonly ProjectModel[]>
  readonly lifeProjectsOverview?: () => Promise<LifeProjectsOverview>
  readonly lifeCreativeWorks?: (limit?: number) => Promise<readonly CreativeWorkModel[]>
  readonly lifeCreativeOverview?: (limit?: number) => Promise<CreativeWorksOverview>
  readonly lifeCreativeJobs?: () => Promise<{ activeJobs: readonly CreativeJobModel[]; recentJobs: readonly CreativeJobModel[] }>
  readonly runLifeCreative?: (input?: string | CreativeRunInput) => Promise<CreativeRunOutcome>
  readonly saveLifeCreativeSettings?: (perRunTokenLimit: number) => Promise<CreativeSettingsModel>
  readonly sharingHistory: (limit?: number) => Promise<SharingHistoryModel>
  readonly sharingWatchQueue?: () => Promise<WatchQueueViewModel>
  readonly addSharingWatchLink?: (input: WatchQueueAddPayload) => Promise<WatchQueueViewModel>
  readonly removeSharingWatchLink?: (queueId: string) => Promise<WatchQueueViewModel>
}

function parseProjectsList(raw: unknown): readonly ProjectModel[] {
  return asArray(raw).map((entry) => {
    const project = asRecord(entry)
    const rawSource = str(project.source)
    const source = rawSource === 'career' || rawSource === 'creative' || rawSource === 'loop' || rawSource === 'goal'
      ? rawSource : undefined
    const artifactKind = creativeArtifactKind(project.artifactKind)
    return {
      projectId: str(project.projectId) ?? str(project.id) ?? '—',
      title: str(project.title) ?? '（未命名项目）',
      kind: str(project.kind),
      ...(source === undefined ? {} : { source }),
      ...(str(project.format) === undefined ? {} : { format: str(project.format) }),
      ...(artifactKind === undefined ? {} : { artifactKind }),
      ...(num(project.completedChapters) === undefined ? {} : { completedChapters: num(project.completedChapters) }),
      ...(str(project.nextScheduledAt) === undefined ? {} : { nextScheduledAt: str(project.nextScheduledAt) }),
      progress: num(project.progress),
      blockers: asArray(project.blockers).map((value) => String(value)),
      milestones: asArray(project.milestones).map((milestone) => {
        const item = asRecord(milestone)
        return {
          id: str(item.id) ?? str(item.milestoneId) ?? '—',
          title: str(item.title) ?? '（未命名里程碑）',
          done: item.done === true,
          dueAt: str(item.dueAt),
        }
      }),
      collaborators: asArray(project.collaborators).map((value) => String(value)),
    }
  })
}

function parsePulseItem(raw: unknown): ActivityPulseItem {
  const rec = asRecord(raw)
  return {
    recentCount: num(rec.recentCount) ?? 0,
    ...(num(rec.attempts) === undefined ? {} : { attempts: num(rec.attempts) }),
    ...(str(rec.lastAt) === undefined ? {} : { lastAt: str(rec.lastAt) }),
    ...(str(rec.lastTitle) === undefined ? {} : { lastTitle: str(rec.lastTitle) }),
    ...(str(rec.nextAt) === undefined ? {} : { nextAt: str(rec.nextAt) }),
    ...(num(rec.shelfCount) === undefined ? {} : { shelfCount: num(rec.shelfCount) }),
  }
}

function parsePulse(raw: unknown): LifeActivityPulse | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const rec = asRecord(raw)
  if (rec.study === undefined && rec.creative === undefined) return undefined
  return {
    study: parsePulseItem(rec.study),
    novel: parsePulseItem(rec.novel),
    news: parsePulseItem(rec.news),
    douyin: parsePulseItem(rec.douyin),
    zhihu: parsePulseItem(rec.zhihu),
    tieba: parsePulseItem(rec.tieba),
    xiaoheihe: parsePulseItem(rec.xiaoheihe),
    bilibili: parsePulseItem(rec.bilibili),
    creative: parsePulseItem(rec.creative),
  }
}

function parseCreativeJob(entry: unknown): CreativeJobModel | undefined {
  const j = asRecord(entry)
  const jobId = str(j.jobId)
  const projectId = str(j.projectId)
  if (!jobId || !projectId) return undefined
  const status = j.status === 'succeeded' || j.status === 'failed' ? j.status : 'running'
  return {
    jobId,
    projectId,
    projectTitle: str(j.projectTitle) ?? projectId,
    mode: j.mode === 'continue' ? 'continue' : 'next',
    status,
    stage: str(j.stage) ?? (status === 'succeeded' ? 'done' : status === 'failed' ? 'failed' : 'preparing'),
    startedAt: str(j.startedAt) ?? '',
    updatedAt: str(j.updatedAt) ?? '',
    finishedAt: str(j.finishedAt) ?? null,
    elapsedMs: num(j.elapsedMs) ?? 0,
    model: str(j.model) ?? null,
    tokenLimit: num(j.tokenLimit) ?? 24_000,
    tokensUsed: num(j.tokensUsed) ?? null,
    workId: str(j.workId) ?? null,
    errorReason: str(j.errorReason) ?? null,
  }
}

function parseCreativeJobs(raw: Record<string, unknown>) {
  const jobs = (items: unknown) => asArray(items).map(parseCreativeJob).filter((job): job is CreativeJobModel => job !== undefined)
  return { activeJobs: jobs(raw.activeJobs), recentJobs: jobs(raw.recentJobs) }
}

function parseCreativeWork(entry: unknown): CreativeWorkModel {
  const work = asRecord(entry)
  const workId = str(work.workId)
  const projectId = str(work.projectId)
  const projectTitle = str(work.projectTitle)
  const chapter = num(work.chapter)
  const title = str(work.title)
  const body = str(work.body)
  const createdAt = str(work.createdAt)
  const model = str(work.model)
  const artifactKind = creativeArtifactKind(work.artifactKind)
  const filename = str(work.filename)
  const reservedTokens = tokenCount(work.reservedTokens)
  const tokenBudget = tokenCount(work.tokenBudget)
  if (!workId || !projectId || !projectTitle || !title || !body || !createdAt ||
    chapter === undefined || !Number.isInteger(chapter) || chapter < 1) {
    throw new PanelApiError('BACKEND_ERROR', '一条创作成果缺少标题、章节、正文或来源信息。')
  }
  return {
    workId, projectId, projectTitle, chapter, title, body, createdAt,
    ...(model === undefined ? {} : { model }),
    ...(artifactKind === undefined ? {} : { artifactKind }),
    ...(filename === undefined ? {} : { filename }),
    ...(reservedTokens === undefined ? {} : { reservedTokens }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
  }
}

const watchQueueStatus = (value: unknown): WatchQueueStatus =>
  value === 'queued' || value === 'scheduled' || value === 'watching' || value === 'watched' || value === 'failed'
    ? value
    : 'queued'

function parseWatchQueueView(rawValue: unknown): WatchQueueViewModel {
  const raw = asRecord(rawValue)
  const items: WatchQueueItemModel[] = asArray(raw.items).flatMap((entry) => {
    const item = asRecord(entry)
    const queueId = str(item.queueId)
    const url = str(item.url)
    if (!queueId || !url) return []
    const titleHint = str(item.titleHint)
    const senderNote = str(item.senderNote)
    const scheduledBlockId = str(item.scheduledBlockId)
    const scheduledForIso = str(item.scheduledForIso)
    const watchedAt = str(item.watchedAt)
    const resolvedTitle = str(item.resolvedTitle)
    const summary = str(item.summary)
    const errorReason = str(item.errorReason)
    return [{
      queueId,
      platform: str(item.platform) ?? 'web',
      url,
      ...(titleHint === undefined ? {} : { titleHint }),
      ...(senderNote === undefined ? {} : { senderNote }),
      source: str(item.source) ?? 'panel-drop',
      status: watchQueueStatus(item.status),
      ...(scheduledBlockId === undefined ? {} : { scheduledBlockId }),
      ...(scheduledForIso === undefined ? {} : { scheduledForIso }),
      createdAt: str(item.createdAt) ?? '',
      ...(watchedAt === undefined ? {} : { watchedAt }),
      ...(resolvedTitle === undefined ? {} : { resolvedTitle }),
      ...(summary === undefined ? {} : { summary }),
      ...(errorReason === undefined ? {} : { errorReason }),
    }]
  })
  const rawStats = asRecord(raw.stats)
  const stats: WatchQueueStatsModel = {
    queued: num(rawStats.queued) ?? items.filter((i) => i.status === 'queued').length,
    scheduled: num(rawStats.scheduled) ?? items.filter((i) => i.status === 'scheduled').length,
    watching: num(rawStats.watching) ?? items.filter((i) => i.status === 'watching').length,
    watched: num(rawStats.watched) ?? items.filter((i) => i.status === 'watched').length,
    failed: num(rawStats.failed) ?? items.filter((i) => i.status === 'failed').length,
  }
  const reason = str(raw.reason)
  return {
    items,
    stats,
    ...(reason === undefined ? {} : { reason }),
  }
}

export function createPanelApi(transport: AnyTransport): PanelApi {
  return {
    personaSummary: async () => {
      const raw = asRecord(await call(transport, 'personaSummary'))
      const name = str(raw.name) ?? str(raw.shortName)
      const worldbook = asArray(raw.worldbookEntries).length > 0 ? asArray(raw.worldbookEntries).length : num(raw.worldbookEntries)
      return {
        personaId: str(raw.personaId) ?? '（未返回 personaId）',
        displayName: name ?? '未命名',
        nameIsMissing: name === undefined,
        version: num(raw.version),
        worldId: str(raw.worldId),
        worldbookEntries: worldbook ?? 0,
        revisionUpdatedAt: str(raw.revisionUpdatedAt) ?? str(raw.updatedAt),
        reason: str(raw.reason),
      }
    },

    // ── 人设编辑（P1-C）───────────────────────────────────────────────
    // 全部走 `call()`：POST 时自动带 CSRF 双提交头（服务端没给人设写端点任何豁免）。
    personaDetail: async () => {
      const raw = asRecord(await call(transport, 'personaDetail'))
      const revision = asRecord(raw.revision)
      return {
        displayName: str(raw.displayName) ?? '',
        stable: asRecord(raw.stable),
        growth: asRecord(raw.growth),
        worldbook: asArray(raw.worldbook).map((entry) => {
          const item = asRecord(entry)
          return { id: str(item.id) ?? '', title: str(item.title) ?? '', body: str(item.body) ?? '' }
        }),
        revisionNumber: num(revision.number) ?? 0,
        effective: str(raw.effective) ?? 'restart',
      }
    },

    personaRevisions: async () => {
      const raw = asRecord(await call(transport, 'personaRevisions'))
      return {
        current: num(raw.current),
        items: asArray(raw.items).map((entry) => {
          const item = asRecord(entry)
          const note = str(item.note)
          const updatedAt = str(item.updatedAt)
          const updatedBy = str(item.updatedBy)
          return {
            number: num(item.number) ?? 0,
            fileName: str(item.fileName) ?? '',
            ...(note === undefined ? {} : { note }),
            ...(updatedAt === undefined ? {} : { updatedAt }),
            ...(updatedBy === undefined ? {} : { updatedBy }),
          }
        }),
        effective: str(raw.effective) ?? 'restart',
      }
    },

    personaSave: async (patch) => {
      const raw = asRecord(await call(transport, 'personaSave', patch))
      return {
        revision: num(raw.revision) ?? 0,
        ...(num(raw.previousRevision) === undefined ? {} : { previousRevision: num(raw.previousRevision) }),
        changed: asArray(raw.changed).map((item) => String(item)),
        layers: asArray(raw.layers).map((item) => String(item)),
        effective: str(raw.effective) ?? 'restart',
        ...(raw.unchanged === true ? { unchanged: true } : {}),
      }
    },

    personaRollback: async (revision) => {
      const raw = asRecord(await call(transport, 'personaRollback', { revision }))
      return {
        revision: num(raw.revision) ?? 0,
        ...(num(raw.previousRevision) === undefined ? {} : { previousRevision: num(raw.previousRevision) }),
        changed: [] as string[],
        layers: [] as string[],
        effective: str(raw.effective) ?? 'restart',
      }
    },

    identityContacts: async () => {
      const raw = asRecord(await call(transport, 'identityContacts'))
      return asArray(raw.contacts).map((entry) => {
        const contact = asRecord(entry)
        const keys = asArray(contact.keys).map((key) => {
          const item = asRecord(key)
          return {
            kind: str(item.kind) ?? str(item.platform) ?? 'unknown',
            externalId: str(item.externalId) ?? str(item.identityKey) ?? '—',
            boundAt: str(item.boundAt),
          }
        })
        const unbound = asArray(contact.unboundPlatforms).map((value) => String(value))
        return {
          contactId: str(contact.contactId) ?? '—',
          isOwner: contact.isOwner === true,
          displayName: str(contact.displayName) ?? '（未命名联系人）',
          // platformCount 缺失时用 keys.length 兜底，两者都不要用 0 冒充"没有"
          platformCount: num(contact.platformCount) ?? keys.length,
          keys,
          unboundPlatforms: unbound,
          verification: str(contact.verification),
          revision: num(contact.revision),
          revoked: contact.revoked === true,
        }
      })
    },

    identityContactList: async () => {
      const raw = asRecord(await call(transport, 'identityContactList'))
      return asArray(raw.contacts).map((entry) => {
        const contact = asRecord(entry)
        const keys = asArray(contact.keys).map((key) => {
          const item = asRecord(key)
          return {
            kind: str(item.kind) ?? str(item.platform) ?? 'unknown',
            externalId: str(item.externalId) ?? str(item.identityKey) ?? '—',
            boundAt: str(item.boundAt),
          }
        })
        // 两套字段名都认：`unbound`（M42）优先，`unboundPlatforms`（旧）兜底
        const unboundRaw = asArray(contact.unbound).length > 0 ? asArray(contact.unbound) : asArray(contact.unboundPlatforms)
        const unbound = unboundRaw.map((value) => String(value))
        const avatar = asRecord(contact.avatar)
        const avatarTarget =
          str(avatar.platform) !== undefined && str(avatar.accountId) !== undefined
            ? { platform: str(avatar.platform) as string, accountId: str(avatar.accountId) as string }
            : undefined
        const bindings = asArray(contact.bindings).map((binding) => {
          const item = asRecord(binding)
          return {
            platform: str(item.platform) ?? str(item.kind) ?? 'unknown',
            accountId: str(item.accountId) ?? str(item.externalId),
            state: str(item.state) ?? str(item.verification),
          }
        })
        const platforms = asArray(contact.platforms).map((value) => String(value))
        return {
          contactId: str(contact.contactId) ?? '—',
          isOwner: contact.isOwner === true,
          displayName: str(contact.displayName) ?? '（未命名联系人）',
          platformCount: num(contact.platformCount) ?? keys.length,
          keys,
          unboundPlatforms: unbound,
          verification: str(contact.verification),
          revision: num(contact.revision),
          revoked: contact.revoked === true,
          avatar: avatarTarget,
          bindings,
          unbound,
          platforms,
        }
      })
    },

    versionStatus: (refresh = false) => call<VersionStatus>(transport, 'versionStatus', undefined, refresh ? { refresh: '1' } : undefined),
    versionApply: version => call<VersionStatus>(transport, 'versionApply', { version }),
    languageMonitor: () => call<LanguageMonitor>(transport, 'languageMonitor'),
    languageChange: (action) => call<LanguageMonitor>(transport, 'languageChange', action),
    quickCapabilities: () => call<QuickCapabilities>(transport, 'quickCapabilities'),
    saveQuickCapability: (toggle) => call<QuickCapabilities>(transport, 'saveQuickCapability', toggle),
    inspectRuntime: () => call<RuntimeCheckReport>(transport, 'inspectRuntime'),
    repairRuntime: () => call<RuntimeCheckReport>(transport, 'repairRuntime', {}),
    lifeScheduleSettings: () => call<LifeScheduleSettings>(transport, 'lifeScheduleSettings'),
    previewLifeScheduleSettings: (settings) => call<LifeSchedulePreview>(transport, 'previewLifeScheduleSettings', settings),
    saveLifeScheduleSettings: (settings) => call<LifeScheduleSettings>(transport, 'saveLifeScheduleSettings', settings),
    lifeCalendar: async (range = 'today', date) => {
      const raw = asRecord(await call(transport, 'lifeCalendar', undefined, { range, date }))
      const toBlock = (entry: unknown): LifeBlock => {
        const block = asRecord(entry)
        /**
         * 时间字段**四套写法都认**（2026-11-07 修复）。
         *
         * 服务端对两种行返回不同字段名：
         *   · 排定的块（blocks）→ `startIso` / `endIso`
         *   · 已发生的活动（activities）→ `startedAt` / `endedAt`
         *
         * 这里原来只映射了 `startIso`/`start` —— 活动行的两个时间字段被**白名单丢掉**，
         * 于是"已发生的活动"时间列恒为 `—`，页面看起来像活动记录坏了。
         * 修 UI 层没用，因为数据在这一层就已经没了。
         */
        const startedAt = str(block.startedAt) ?? str(block.startIso) ?? str(block.start)
        const endedAt = str(block.endedAt) ?? str(block.endIso) ?? str(block.end)
        const sources = asArray(block.sources).slice(0, 3).flatMap((entry) => {
          const source = asRecord(entry)
          const title = str(source.title)
          const url = str(source.url)
          return title && url && (/^https:\/\/www\.bilibili\.com\/video\/BV[0-9A-Za-z]{10}\/$/u.test(url) ||
            /^https:\/\/www\.chinanews\.com\.cn\/[a-z0-9-]+\/\d{4}\/\d{2}-\d{2}\/\d+\.shtml$/iu.test(url) ||
            /^https:\/\/(?:www\.)?36kr\.com\/(?:p|newsflashes)\/\d+\/?$/iu.test(url) ||
            /^https:\/\/(?:www\.)?sspai\.com\/post\/\d+\/?$/iu.test(url) ||
            /^https:\/\/www\.ithome\.com\/0\/\d+\/\d+\.htm$/iu.test(url) ||
            /^https:\/\/(?:www\.zhihu\.com\/question\/\d+(?:\/answer\/\d+)?|zhuanlan\.zhihu\.com\/p\/\d+)\/?$/iu.test(url) ||
            /^https:\/\/(?:www\.|api\.)?xiaoheihe\.cn\/[^\s"'<>]+$/iu.test(url))
            ? [{ title, url }] : []
        })
        const rawPhase = str(block.phase)
        const phase: LifeBlockPhase | undefined =
          rawPhase === 'planned' || rawPhase === 'in-progress' || rawPhase === 'completed' ||
          rawPhase === 'replanned' || rawPhase === 'skipped'
            ? rawPhase : undefined
        const rawTrigger = str(block.replanTrigger)
        const replanTrigger: LifeReplanTrigger | undefined =
          rawTrigger === 'owner-chat' || rawTrigger === 'shared-link' ||
          rawTrigger === 'disruption' || rawTrigger === 'whim'
            ? rawTrigger : undefined
        const plannedTitle = str(block.plannedTitle)
        const actualSummary = str(block.actualSummary)
        const replanReason = str(block.replanReason)
        const replacedTitle = str(block.replacedTitle)
        return {
          blockId: str(block.blockId) ?? str(block.id) ?? str(block.activityId) ?? '—',
          title: str(block.title) ?? str(block.activityKind) ?? str(block.kind) ?? '（未命名活动）',
          note: str(block.note),
          ...(sources.length === 0 ? {} : { sources }),
          description: str(block.description),
          dateKey: str(block.dateKey) ?? str(block.dateIso),
          state: str(block.state) ?? str(asRecord(block.activity).state),
          status: str(block.status),
          ...(phase === undefined ? {} : { phase }),
          ...(plannedTitle === undefined ? {} : { plannedTitle }),
          ...(actualSummary === undefined ? {} : { actualSummary }),
          ...(replanReason === undefined ? {} : { replanReason }),
          ...(replanTrigger === undefined ? {} : { replanTrigger }),
          ...(replacedTitle === undefined ? {} : { replacedTitle }),
          startIso: startedAt,
          endIso: endedAt,
          startedAt,
          endedAt,
          kind: str(block.kind) ?? str(block.activityKind),
          place: str(block.placeName) ?? str(block.place) ?? str(block.placeRef),
        }
      }
      const now = asRecord(raw.now)
      const nowTriggerRaw = str(now.replanTrigger)
      const nowReplanTrigger: LifeReplanTrigger | undefined =
        nowTriggerRaw === 'owner-chat' || nowTriggerRaw === 'shared-link' ||
        nowTriggerRaw === 'disruption' || nowTriggerRaw === 'whim'
          ? nowTriggerRaw : undefined
      const nowReplanReason = str(now.replanReason)
      const nowReplacedTitle = str(now.replacedTitle)
      return {
        blocks: asArray(raw.blocks).map(toBlock),
        activities: asArray(raw.activities).map(toBlock),
        dateKey: str(raw.dateKey),
        dateKeys: asArray(raw.dateKeys).filter((item): item is string => typeof item === 'string'),
        weather: str(raw.weather),
        reason: str(raw.reason),
        now: Object.keys(now).length === 0 ? undefined : {
          localTime: str(now.localTime),
          placeName: str(now.placeName),
          activity: str(now.activity),
          dateKey: str(now.dateKey),
          engineNowIso: str(now.engineNowIso),
          activityState: str(now.activityState),
          ...(nowReplanReason === undefined ? {} : { replanReason: nowReplanReason }),
          ...(nowReplanTrigger === undefined ? {} : { replanTrigger: nowReplanTrigger }),
          ...(nowReplacedTitle === undefined ? {} : { replacedTitle: nowReplacedTitle }),
          nextBlockTitle: str(now.nextBlockTitle),
          nextBlockAtIso: str(now.nextBlockAtIso),
        },
        body: typeof raw.body === 'object' && raw.body !== null ? (raw.body as LifeCalendarModel['body']) : undefined,
      }
    },

    lifeProjects: async () => {
      const raw = asRecord(await call(transport, 'lifeProjects'))
      return parseProjectsList(raw.projects)
    },

    lifeProjectsOverview: async () => {
      const raw = asRecord(await call(transport, 'lifeProjects'))
      const novelShelf: NovelShelfItem[] = asArray(raw.novelShelf).flatMap((entry) => {
        const b = asRecord(entry)
        const bookId = str(b.bookId)
        const title = str(b.title)
        if (!bookId || !title) return []
        return [{
          bookId,
          title,
          totalChapters: num(b.totalChapters) ?? 0,
          readChapters: num(b.readChapters) ?? 0,
          status: b.status === 'finished' || b.status === 'waiting' ? b.status : 'reading',
          sourceLabel: bookId.startsWith('web-') ? '在线来源' : str(b.sourceLabel) ?? '书架',
          updatedAt: str(b.updatedAt) ?? '',
        }]
      })
      const recentStudy: StudyNoteItem[] = asArray(raw.recentStudy).flatMap((entry) => {
        const s = asRecord(entry)
        const title = str(s.title)
        if (!title) return []
        return [{
          dateKey: str(s.dateKey) ?? '',
          title,
          sourceLabel: str(s.sourceLabel) ?? '',
          atIso: str(s.atIso) ?? '',
        }]
      })
      return {
        projects: parseProjectsList(raw.projects),
        novelShelf,
        recentStudy,
        ...(parsePulse(raw.pulse) === undefined ? {} : { pulse: parsePulse(raw.pulse) }),
        ...(str(raw.reason) === undefined ? {} : { reason: str(raw.reason) }),
      }
    },

    lifeCreativeWorks: async (limit = 20) => {
      const raw = asRecord(await call(transport, 'lifeCreativeWorks', undefined, { limit }))
      if (!Array.isArray(raw.items)) throw new PanelApiError('BACKEND_ERROR', '创作成果的返回格式有误。')
      return raw.items.map(parseCreativeWork)
    },

    bindOwnerIdentity: async (input) => {
      const raw = asRecord(await call(transport, 'identityOwnerBind', input))
      const bindings = asArray(raw.bindings).map((binding) => {
        const item = asRecord(binding)
        return {
          platform: str(item.platform) ?? 'unknown',
          accountId: str(item.accountId),
          state: str(item.state),
        }
      })
      return { bindings, ...(num(raw.mergedCount) === undefined ? {} : { mergedCount: num(raw.mergedCount) }) }
    },

    unbindOwnerIdentity: async (input) => {
      const raw = asRecord(await call(transport, 'identityOwnerUnbind', input))
      const bindings = asArray(raw.bindings).map((binding) => {
        const item = asRecord(binding)
        return {
          platform: str(item.platform) ?? 'unknown',
          accountId: str(item.accountId),
          state: str(item.state),
        }
      })
      return { bindings }
    },

    systemResources: () => call<SystemResourcesSnapshot>(transport, 'systemResources'),

    installPlugin: ({ id, version, sha256 }) => call<PluginInstallation>(transport, 'platformsPluginsInstall', {id, version, sha256}),
    pluginInstallation: () => call<PluginInstallation>(transport, 'platformsPluginsInstallation'),
    platformsPluginsCatalog: (refresh = false) =>
      call<PluginCatalogResponse>(transport, 'platformsPluginsCatalog', undefined, refresh ? { refresh: '1' } : undefined),

    savePlatformsPluginsSource: (source) =>
      call<{ readonly source: PluginSourceModel }>(transport, 'platformsPluginsSource', source),

    lifeCreativeJobs: async () => {
      const raw = asRecord(await call(transport, 'lifeCreativeWorks', undefined, { view: 'jobs' }))
      return parseCreativeJobs(raw)
    },
    lifeCreativeOverview: async (limit = 20) => {
      const raw = asRecord(await call(transport, 'lifeCreativeWorks', undefined, { limit }))
      if (!Array.isArray(raw.items)) throw new PanelApiError('BACKEND_ERROR', '创作成果的返回格式有误。')
      const items = raw.items.map((entry) => {
        const parsed = parseCreativeWork(entry)
        const rev = num(asRecord(entry).revision)
        return rev === undefined ? parsed : { ...parsed, revision: rev }
      })
      const { activeJobs, recentJobs } = parseCreativeJobs(raw)
      const rawSettings = asRecord(raw.settings)
      const settings: CreativeSettingsModel | undefined = typeof rawSettings.perRunTokenLimit === 'number'
        ? {
            perRunTokenLimit: rawSettings.perRunTokenLimit,
            defaultPerRunTokenLimit: num(rawSettings.defaultPerRunTokenLimit) ?? 24_000,
            minPerRunTokenLimit: num(rawSettings.minPerRunTokenLimit) ?? 4_000,
            maxPerRunTokenLimit: num(rawSettings.maxPerRunTokenLimit) ?? 128_000,
          }
        : undefined
      const plans: CreativePlanSummary[] = asArray(raw.plans).flatMap((entry) => {
        const p = asRecord(entry)
        const projectId = str(p.projectId)
        const title = str(p.title)
        if (!projectId || !title) return []
        return [{
          projectId,
          title,
          format: str(p.format) ?? '原创作品',
          artifactKind: creativeArtifactKind(p.artifactKind) ?? 'fiction',
          purpose: str(p.purpose) ?? '',
          outline: asArray(p.outline).map((o) => String(o)),
          sessionsPerWeek: num(p.sessionsPerWeek) ?? 1,
          sessionMinutes: num(p.sessionMinutes) ?? 30,
          completedChapters: num(p.completedChapters) ?? 0,
          ...(str(p.nextScheduledAt) === undefined ? {} : { nextScheduledAt: str(p.nextScheduledAt) }),
        }]
      })
      const pulse = parsePulse(raw.pulse)
      return {
        items,
        plans,
        activeJobs,
        recentJobs,
        ...(settings === undefined ? {} : { settings }),
        ...(str(raw.writingModel) === undefined ? {} : { writingModel: str(raw.writingModel) }),
        ...(pulse === undefined ? {} : { pulse }),
      }
    },

    runLifeCreative: async (input) => {
      const payload: Record<string, unknown> = typeof input === 'string'
        ? { projectId: input, async: true }
        : input === undefined
          ? { async: true }
          : { ...input, async: input.async ?? true }
      const raw = asRecord(await call(transport, 'lifeCreativeRun', payload))
      const work = raw.work !== undefined && typeof raw.work === 'object' && raw.work !== null
        ? parseCreativeWork(raw.work)
        : undefined
      const job = parseCreativeJob(raw.job)
      return {
        ok: raw.ok === true,
        state: str(raw.state) ?? (raw.ok === true ? 'running' : 'failed'),
        ...(job === undefined ? {} : { job }),
        ...(work === undefined ? {} : { work }),
        ...(str(raw.reason) === undefined ? {} : { reason: str(raw.reason) }),
      }
    },

    saveLifeCreativeSettings: async (perRunTokenLimit) => {
      const raw = asRecord(await call(transport, 'lifeCreativeSettings', { perRunTokenLimit }))
      const s = asRecord(raw.settings)
      return {
        perRunTokenLimit: num(s.perRunTokenLimit) ?? perRunTokenLimit,
        defaultPerRunTokenLimit: num(s.defaultPerRunTokenLimit) ?? 24_000,
        minPerRunTokenLimit: num(s.minPerRunTokenLimit) ?? 4_000,
        maxPerRunTokenLimit: num(s.maxPerRunTokenLimit) ?? 128_000,
      }
    },

    sharingHistory: async (limit = 50) => {
      const raw = asRecord(await call(transport, 'sharingHistory', undefined, { limit }))
      const rawSummary = asRecord(raw.summary)
      const hasSummary = typeof rawSummary.total === 'number'
      return {
        items: asArray(raw.items).map((entry) => {
          const item = asRecord(entry)
          const rawKind = str(item.shareKind)
          const shareKind = rawKind === 'discovery' || rawKind === 'novel' || rawKind === 'loop' || rawKind === 'life'
            ? rawKind : undefined
          return {
            eventId: str(item.eventId) ?? str(item.intentKey) ?? '—',
            sentAt: str(item.sentAt) ?? str(item.queuedAt),
            channel: str(item.channel),
            contactName: str(item.contactName),
            contentPreview: str(item.contentPreview) ?? '主动分享了一条近况',
            deliveredState: str(item.deliveredState) ?? str(item.state),
            replyAt: str(item.replyAt),
            ...(str(item.feedback) === undefined ? {} : { feedback: str(item.feedback) }),
            ...(shareKind === undefined ? {} : { shareKind }),
            ...(num(item.attempts) === undefined ? {} : { attempts: num(item.attempts) }),
            ...(str(item.note) === undefined ? {} : { note: str(item.note) }),
          }
        }),
        today: typeof raw.today === 'object' && raw.today !== null ? (raw.today as SharingHistoryModel['today']) : undefined,
        ...(hasSummary ? {
          summary: {
            total: num(rawSummary.total) ?? 0,
            acked: num(rawSummary.acked) ?? 0,
            failed: num(rawSummary.failed) ?? 0,
            pending: num(rawSummary.pending) ?? 0,
            outboundReady: rawSummary.outboundReady === true,
          },
        } : {}),
        reason: str(raw.reason),
      }
    },

    sharingWatchQueue: async () => parseWatchQueueView(await call(transport, 'sharingWatchQueue')),

    addSharingWatchLink: async (input) => parseWatchQueueView(await call(transport, 'sharingWatchQueueAdd', input)),

    removeSharingWatchLink: async (queueId) =>
      parseWatchQueueView(await call(transport, 'sharingWatchQueueRemove', { queueId })),
  }
}

export { PanelApiError }
