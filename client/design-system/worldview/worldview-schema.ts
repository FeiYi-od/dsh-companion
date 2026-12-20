/**
 * 世界观基座 schema（`worldview-schema.ts`）
 *
 * ── 这份文件解决什么问题 ──────────────────────────────────────────────────
 *
 * 原来的 `worldbook.json` 已经有 `meta` / `epoch` / `places` / `environment` /
 * `npcNetwork` 等字段，但它们是**给生成器读的**，不是**给人填的**。
 * 用户在面板上想改"这个世界的底色"，只能去编辑一整坨 JSON。
 *
 * 这里定义一份**面向配置表单的视图**：只列"法则与主干"，细节交给生成器演化。
 *
 * ── 2026-11-08 重构：从"现代专属"改成"跨题材通用"──────────────────────
 *
 * 第一版只覆盖现代都市（人民币、微信、高德地图）。用户指出要同时兼容
 * 奇幻 / 仙侠 / 古风 / 赛博 / 废土 —— 于是加了**题材基调（Genre）作为总开关**，
 * 底下字段全部抽象成跨题材通用底座：
 *
 *   · 货币 → `currency`（人民币 / 铜钱 / 灵石 / 信用点）
 *   · 通讯媒介 → `bridgeMedium`（智能手机 / 传音玉简 / 契约羊皮卷 / 终端机）
 *   · 交通 → `transport`（公交 / 车马舟船 / 御剑传送阵）
 *   · 天气 → `weatherMode`（绑现实城市 API / 规则概率生成）
 *
 * 切 Genre 时，面板的**预设选项**跟着变（见 `GENRE_PRESETS`），
 * 但字段结构不变 —— 一套表单吃下所有题材。
 *
 * ── 2026-11-09 补顶层主干：区域风貌 / 社会底层结构 ──────────────────────
 *
 * 上一版有"地点列表、时区、时间流速、季节"，缺的是**它们上面那一层**：
 * 这地方长什么样（风貌）、社会靠什么运转（底层结构）。
 *
 *   · `region` 区域风貌：地形骨架 / 聚落形态 / 建筑基调 / 气候带 / 治理单元 / 感官层
 *   · `social` 社会底层结构：权力来源 / 阶层流动 / 资源稀缺 / 信仰 / 禁忌 / 信息传播
 *
 * 这两组是**跨题材同构**的：仙侠的"宗门"和赛博的"财阀"都是权力来源，
 * 古风的"坊市"和废土的"集市"都是聚落形态。所以选项枚举按**功能**命名，
 * 每个选项的标签按题材给不同的举例（见 `REGION_LABEL` / `SOCIAL_LABEL` 的注释）。
 *
 * ── 八大模块 ──────────────────────────────────────────────────────────────
 *
 *   ① 题材与法则基调（Genre & Laws）—— 总开关
 *   ② 区域风貌与社会底层结构（Region & Social Bedrock）—— 顶层主干
 *   ③ 时空、历法与天气引擎（Time & Climate）
 *   ④ 空间尺度与社会秩序（Society & Order）
 *   ⑤ 经济、货币与物资基准（Economy & Resources）
 *   ⑥ 跨界通讯与「不见面」解释协议（World Bridge）
 *   ⑦ 核心空间锚点 / 城市动态 / 身边的人（动态三件套）
 */

/* ══════════════════════════════════════════════════════════════════════════
 * ① 题材与法则基调（总开关）
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 世界题材基调。
 *
 * 这是**总开关**：切换它，底下所有字段的预设选项跟着变。
 */
export type Genre =
  | 'modern-urban' // 现代都市
  | 'ancient-china' // 中式古风 / 历史架空
  | 'xianxia' // 东方仙侠 / 修真
  | 'western-fantasy' // 西式奇幻 / 剑与魔法
  | 'cyberpunk' // 赛博朋克 / 近未来
  | 'wasteland' // 末日废土
  | 'urban-weird' // 怪谈 / 都市异能

/**
 * 超自然与能量法则。
 *
 * `none` 纯物理现实 → 按现实科学运转，不解释任何超自然
 * `low`  低魔隐世 → 表面正常社会，暗中有灵气/妖鬼/微弱异能
 * `high` 高魔超凡 → 灵气/魔法/义体彻底融入日常（用清洁术代替扫地、御剑代替通勤）
 */
export type PowerLevel = 'none' | 'low' | 'high'

/** 核心科技与文明生产力。 */
export type TechLevel =
  | 'agrarian' // 古典农耕 / 冷兵器
  | 'steam-magic' // 蒸汽 / 魔导工业
  | 'contemporary' // 现代互联网信息时代
  | 'cultivation' // 修真仙道文明
  | 'post-human' // 高度人工智能 / 星际

export interface GenreLaws {
  /** 主题材。 */
  readonly genre: Genre
  /** 次题材（可空；用于混搭，如"都市 + 怪谈"）。 */
  readonly secondaryGenre?: Genre
  readonly powerLevel: PowerLevel
  readonly techLevel: TechLevel
  /**
   * 世界独有印记：一句话补充该世界的特殊铁律。
   *
   * 例：「灵气枯竭后的末法时代」「终年不下雨的沙漠王朝」。
   */
  readonly worldMark?: string
}

/* ══════════════════════════════════════════════════════════════════════════
 * ② 区域风貌与社会底层结构（顶层主干）
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 地形骨架：她脚下这块地是什么形状。
 *
 * 决定"出门是什么感觉" —— 江南水乡出门是桥和雨，宗门山门出门是石阶和云海。
 */
export type TerrainKind =
  | 'river-delta' // 江河水网 / 平原水乡
  | 'mountain-gorge' // 山峦峡谷 / 悬崖绝壁
  | 'coastal' // 临海港湾 / 岛屿
  | 'plain-grass' // 草原旷野 / 大平原
  | 'desert-arid' // 荒漠戈壁 / 盐碱地
  | 'underground' // 地下城 / 洞窟
  | 'orbital' // 轨道站 / 太空聚落
  | 'ruined' // 废土废墟 / 战后焦土

/** 聚落形态：人和建筑怎么聚在一起。 */
export type SettlementForm =
  | 'dense-oldtown' // 高密度老城 / 里坊街巷
  | 'sprawl' // 摊大饼式城区 / 连绵城郊
  | 'sect-compound' // 宗门山门 / 门派建筑群
  | 'walled-town' // 城墙围合的城镇 / 关隘
  | 'frontier-camp' // 边境营地 / 拓荒据点
  | 'nomadic' // 游牧营地 / 移动聚落
  | 'arcology' // 巨构建筑 / 垂直城市
  | 'village' // 村落 / 山寨

/** 建筑与材质基调：眼睛看到的第一层质感。 */
export type BuildTone =
  | 'wood-stone' // 木构青瓦 / 石阶砖墙
  | 'whitewash-tile' // 粉墙黛瓦 / 马头墙
  | 'brick-industrial' // 红砖厂房 / 水泥筒仓
  | 'glass-neon' // 玻璃幕墙 / 霓虹灯牌
  | 'concrete-brutal' // 裸露混凝土 / 铁皮棚
  | 'carved-jade' // 玉石飞檐 / 云纹浮雕
  | 'scrap-metal' // 废旧金属 / 拼装板材
  | 'organic-grown' // 活体生长 / 菌丝结构

/** 气候带（决定天气生成器的概率基线）。 */
export type ClimateBand =
  | 'subtropical-monsoon' // 亚热带季风（湿热多雨）
  | 'temperate' // 温带（四季分明）
  | 'continental' // 大陆性（冬长夏短、温差大）
  | 'tropical' // 热带（常年高温）
  | 'arid' // 干旱（少雨多尘）
  | 'polar' // 极寒（长冬冰封）
  | 'artificial' // 人造环境（穹顶 / 生态舱）

/** 治理单元：这块地归谁管。 */
export type AdminUnit =
  | 'municipality' // 市 / 区 / 街道
  | 'county-prefecture' // 州 / 郡 / 县
  | 'sect-territory' // 宗门辖境 / 门派领地
  | 'clan-land' // 宗族田庄 / 世家封地
  | 'corporate-zone' // 企业辖区 / 特许经营区
  | 'no-mans-land' // 无主之地 / 灰色地带

export interface RegionProfile {
  readonly terrain: TerrainKind
  readonly settlement: SettlementForm
  readonly buildTone: BuildTone
  readonly climateBand: ClimateBand
  readonly adminUnit: AdminUnit
  /**
   * 感官层：气味 / 声音 / 光线。
   *
   * 为什么单独一组而不是塞进 flavorTags：生成器写环境描写时**直接抄这一组**，
   * 比让它从"江南水乡"四个字里自己发挥稳得多。
   */
  readonly senses: RegionSenses
  /** 一句话地貌总述（可空，留空则由上面五项拼）。 */
  readonly regionSummary?: string
}

export interface RegionSenses {
  /** 空气里常有的味道（如「潮气混着墨香」「机油与臭氧」）。 */
  readonly smell?: string
  /** 背景音（如「江水拍堤」「灵鹤长鸣」「低频嗡鸣」）。 */
  readonly sound?: string
  /** 光线基调（如「天光偏灰」「霓虹常亮」「灵雾透光」）。 */
  readonly light?: string
}

/**
 * 权力来源：这个社会谁说了算。
 *
 * 这是**社会底层结构**的第一问 —— 它决定"她为什么不能随便离开"、
 * "她遇到麻烦该找谁"、"她怕谁"。
 */
export type PowerSource =
  | 'law-institution' // 法律与行政机构
  | 'imperial-court' // 皇权 / 朝廷
  | 'sect-hierarchy' // 宗门等级 / 长老会
  | 'guild-merchant' // 行会 / 商会
  | 'capital-corp' // 资本 / 财阀
  | 'clan-elders' // 宗族长辈 / 乡绅
  | 'strongest-rule' // 强者为尊 / 丛林法则
  | 'faith-order' // 教团 / 神权

/**
 * 阶层流动：普通人能不能往上走。
 *
 * `frozen` 决定"她认命"，`open` 决定"她在拼"，`volatile` 决定"她随时可能掉下去"。
 * 这三种心态写出来的台词完全不同。
 */
export type MobilityMode =
  | 'frozen' // 出身即命运
  | 'exam-merit' // 科举 / 考核 / 资格认证
  | 'wealth' // 有钱就有一切
  | 'power-cultivation' // 修为 / 战力决定位置
  | 'open' // 相对流动，努力有回报
  | 'volatile' // 剧烈洗牌，随时翻盘或坠落

/** 资源稀缺：什么东西最紧。 */
export type ScarcityKind =
  | 'water' // 水
  | 'food' // 粮食
  | 'fuel-energy' // 燃料 / 电力
  | 'land' // 土地 / 地皮
  | 'medicine' // 药材 / 医疗
  | 'spirit-stone' // 灵石 / 灵材
  | 'data-compute' // 算力 / 数据
  | 'labor' // 人力

/** 信仰与禁忌的强度。 */
export type BeliefMode =
  | 'secular' // 世俗化，没人真信
  | 'folk-custom' // 民间习俗，图个心安
  | 'institutional' // 有组织的宗教 / 教团
  | 'ancestor' // 祖先崇拜 / 家法
  | 'dao-heaven' // 天道 / 因果 / 劫数
  | 'machine-logos' // 机器理性 / 算法崇拜

/** 信息传播：消息怎么走。 */
export type InfoChannel =
  | 'internet' // 互联网 / 社交平台
  | 'word-of-mouth' // 口耳相传 / 街谈巷议
  | 'gazette' // 邸报 / 告示 / 报纸
  | 'spiritual-network' // 传音 / 神识 / 灵网
  | 'sect-notice' // 宗门通告 / 门派传令
  | 'black-market' // 黑市 / 地下渠道
  | 'state-media' // 官方喉舌 / 企业内网

export interface SocialBedrock {
  readonly powerSource: PowerSource
  readonly mobility: MobilityMode
  readonly scarcity: readonly ScarcityKind[]
  readonly belief: BeliefMode
  /** 禁忌条目（可空）：写进生成器，"她绝不会主动提这个"。 */
  readonly taboos: readonly string[]
  readonly infoChannel: InfoChannel
  /** 一句话社会总述（可空）。 */
  readonly socialSummary?: string
}

/* ══════════════════════════════════════════════════════════════════════════
 * ③ 时空、历法与天气引擎
 * ══════════════════════════════════════════════════════════════════════════ */

/** 纪年与历法显示名称（如「公元 2026 年」「大盛朝 永和十二年」「星历 704 年」）。 */
export type TimeAlignment = 'real-clock-aligned' | 'independent-timeline'

/** 天气生成模式。 */
export type WeatherMode =
  /** 绑定现实城市 API（适合现代都市 / 古风江南）。 */
  | 'real-api'
  /** 规则概率生成（适合奇幻 / 仙侠 / 废土）。 */
  | 'rule-based'

export interface TimeEngine {
  readonly alignment: TimeAlignment
  /** 纪年显示名（如「大盛朝 永和十二年」）。 */
  readonly eraLabel?: string
  /** 时间流速倍率（`independent-timeline` 时生效；1 = 与现实同速）。 */
  readonly speedFactor?: number
  /** 是否同步现实法定节假日（都市题材用）。 */
  readonly syncRealHolidays: boolean
  /** 自定义周期节点（古风/仙侠：上元灯会、宗门大比、百年血月潮汐）。 */
  readonly festivals: readonly string[]
  /** 天气生成模式。 */
  readonly weatherMode: WeatherMode
  /** `real-api` 时绑定的现实城市（如「江西九江」）。 */
  readonly weatherProxyCity?: string
  /** `rule-based` 时的气候模板（如「四季如春的灵山」「辐射酸雨区」「极寒冰原」）。 */
  readonly climateTemplate?: string
}

/** 季节（跨题材通用）。 */
export type Season = 'spring' | 'summer' | 'autumn' | 'winter' | 'special'

export interface Phenology {
  readonly season: Season
  /** 0~100。 */
  readonly progress: number
  /** `special` 季节的自定义名（如「血月期」「辐射雨季」）。 */
  readonly specialName?: string
}

/* ══════════════════════════════════════════════════════════════════════════
 * ④ 空间尺度与社会秩序
 * ══════════════════════════════════════════════════════════════════════════ */

/** 社会结构与统治法则。 */
export type SocialOrder =
  | 'rule-of-law' // 现代法治社会
  | 'feudal' // 皇权封建 / 宗族等级
  | 'sect-guild' // 宗门 / 公会自治
  | 'corporate' // 财阀企业统治
  | 'anarchy' // 无秩序丛林法则

/** 安全度与日常危险源。 */
export type DangerLevel =
  | 'peaceful' // 和平安逸（突发只是淋雨、堵车、丢钥匙）
  | 'unstable' // 局部动荡（走夜路可能遇到山贼、魔物、妖兽、赛博疯子）

/** 主流交通/移动方式。 */
export type Transport =
  | 'modern' // 步行 / 公交 / 现代载具
  | 'animal-carriage' // 车马 / 舟船 / 轿子
  | 'flight-array' // 御剑 / 传送阵 / 坐骑

export interface SocietyOrder {
  /** 核心舞台形态（如「江南临江老城」「修真宗门青云宗外门」「夜之城下层街区」）。 */
  readonly stageName?: string
  readonly order: SocialOrder
  readonly danger: DangerLevel
  readonly transport: Transport
  /** 安全度 0~100（0 = 步步惊心，100 = 夜不闭户）。 */
  readonly safety: number
  /** 生活节奏 0~100（0 = 慢节奏安逸，100 = 高压内卷）。 */
  readonly pace: number
  /** 人情冷暖 0~100（0 = 熟人社会，100 = 原子化陌生）。 */
  readonly anonymity: number
}

/* ══════════════════════════════════════════════════════════════════════════
 * ⑤ 经济、货币与物资基准
 * ══════════════════════════════════════════════════════════════════════════ */

export interface EconomyResources {
  /** 流通货币体系（人民币 / 铜钱碎银 / 下品灵石 / 金币 / 信用点）。 */
  readonly currency: string
  /**
   * 日常购买力基准（一句话锚定物价）。
   *
   * 现代：「一碗面 12 元，普通月薪 5000 元」
   * 古风：「一碗阳春面 5 文钱，帮工月俸 1 两银子」
   * 仙侠：「一瓶辟谷丹 2 块下品灵石，外门弟子月例 5 块」
   */
  readonly priceAnchor?: string
}

/* ══════════════════════════════════════════════════════════════════════════
 * ⑥ 跨界通讯与「不见面」解释协议
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 与用户现实世界的关系。
 *
 * `same-reality`   同一现实世界（靠心理防线 + 生活枷锁阻断见面）
 * `parallel-modern` 现代平行世界（地理折叠：导航搜不到、车票买不到）
 * `cross-realm`    异时空/异世界跨维连接（跨维度空间壁垒）
 * `time-shift`     过去与未来的时空错位
 */
export type WorldRelation = 'same-reality' | 'parallel-modern' | 'cross-realm' | 'time-shift'

/**
 * Bot 端的通讯媒介认知（她以为自己在用什么和你聊天）。
 *
 * 现代都市：`smartphone`（无需特殊解释）
 * 仙侠/古风：`jade-slip`（传音玉简）/ `parchment`（会浮现字迹的契约羊皮卷）
 * 赛博/废土：`terminal`（老旧终端机里的加密频道）/ `neural-link`（脑机接口）
 */
export type BridgeMedium =
  | 'smartphone'
  | 'jade-slip'
  | 'parchment'
  | 'mirror'
  | 'terminal'
  | 'neural-link'

/** 主观认知阶段（她怎么理解"见不到面"）。 */
export type MeetupAwareness = 'unaware' | 'aware' | 'accepted'

/** 主观态度（她的说法）。 */
export type MeetupSubjective = 'pure-confidant' | 'social-anxiety' | 'slow-warm'

/** 客观阻力（她的处境）。 */
export type MeetupObjective =
  | 'workplace-restricted'
  | 'family-shop-tied'
  | 'leave-and-money-limited'
  | 'cross-realm-barrier'

/** 强行奔现时的应对策略（按强度递增）。 */
export type MeetupDefense = 'gentle-decline' | 'schedule-dodge' | 'withdraw-cold'

export interface WorldBridge {
  readonly relation: WorldRelation
  readonly medium: BridgeMedium
  /**
   * 跨界传输限制（可多选）。
   *
   * 用户原话："仅限文字/语音/图片流（无法发送实时定位、无法打通传统电话号码）"
   * "外部链接/二维码失效（她扫不了你的付款码）"
   */
  readonly limits: readonly string[]
  /** 信号波动机制（绑定天气或特殊地点，如她在地下库房时消息延迟）。 */
  readonly signalFluctuation?: string
  /** 主观认知阶段。 */
  readonly awareness: MeetupAwareness
  readonly subjective: readonly MeetupSubjective[]
  readonly objective: readonly MeetupObjective[]
  readonly defense: readonly MeetupDefense[]
  /** 奔现解锁阈值（天）；`null` = 永不解锁。 */
  readonly unlockAfterDays: number | null
}

/* ══════════════════════════════════════════════════════════════════════════
 * ⑦ 核心空间锚点（地点分类跨题材通用）
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 地点分类（跨题材通用）。
 *
 * 用户原话："你现有的 7 个地点列表结构完全不用改，只需要把 category 的标签
 * 做成跨题材通用即可。"
 */
export type PlaceCategory =
  | 'home' // 居所：示例居所二楼 / 宗门竹庐 / 客栈客房 / 胶囊公寓
  | 'workplace' // 职责地：博物馆修复室 / 炼丹房 / 冒险者公会 / 衙门书房
  | 'food_shop' // 补给市集：点心铺与旧书摊 / 坊市酒楼 / 灵草摊
  | 'outdoor_third' // 散心秘境：水乡长堤 / 后山剑崖 / 霓虹天台

export type PlaceStatus = 'normal' | 'closed' | 'renovating'

export interface PlaceDynamics {
  readonly placeId: string
  readonly category?: PlaceCategory
  readonly status: PlaceStatus
  /** 环境氛围标签（如「潮湿墨香」「市井嘈杂」「灵雾缭绕」）。 */
  readonly ambientTags: readonly string[]
}

/* ══════════════════════════════════════════════════════════════════════════
 * ⑧ 动态事件池与 NPC
 * ══════════════════════════════════════════════════════════════════════════ */

export interface WorldEvent {
  readonly eventId: string
  readonly category: 'municipal' | 'industry' | 'weather' | 'personal'
  readonly title: string
  readonly progress: number
  readonly durationDays: number
  readonly impacts: readonly string[]
}

export type ContactFrequency = 'high' | 'regular' | 'rare'
export type NpcState = 'normal' | 'left-job' | 'cold-war' | 'distant' | 'closer'

export interface NpcDynamics {
  readonly npcId: string
  readonly intimacy: number
  readonly frequency: ContactFrequency
  readonly state: NpcState
}

/* ══════════════════════════════════════════════════════════════════════════
 * 汇总
 * ══════════════════════════════════════════════════════════════════════════ */

/** 区域风貌与社会底色标签。 */
export interface WorldviewBase {
  readonly laws: GenreLaws
  /** 顶层主干之一：这地方长什么样。 */
  readonly region: RegionProfile
  /** 顶层主干之二：这社会靠什么运转。 */
  readonly social: SocialBedrock
  readonly time: TimeEngine
  readonly phenology: Phenology
  readonly society: SocietyOrder
  readonly economy: EconomyResources
  readonly bridge: WorldBridge
  readonly flavorTags: readonly string[]
  readonly events: readonly WorldEvent[]
  readonly places: readonly PlaceDynamics[]
  readonly npcs: readonly NpcDynamics[]
}

/* ══════════════════════════════════════════════════════════════════════════
 * 题材预设（切 Genre 时底下字段的默认值跟着变）
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 每个题材的推荐预设。
 *
 * 用户原话："一旦用户选了 现代都市 + 无魔，后面的通讯工具默认就是手机微信、
 * 货币默认人民币、天气直接选现实城市 API；一旦用户选了 仙侠 + 高魔，
 * 通讯工具就展示为传音玉简、货币填灵石、天气改为门派气候随机生成。"
 *
 * 所以这里给的是**切换时的默认值**，用户仍可逐项改。
 */
export interface GenrePreset {
  readonly label: string
  readonly powerLevel: PowerLevel
  readonly techLevel: TechLevel
  readonly medium: BridgeMedium
  readonly currency: string
  readonly priceAnchor: string
  readonly weatherMode: WeatherMode
  readonly transport: Transport
  readonly order: SocialOrder
  readonly relation: WorldRelation
  readonly climateTemplate?: string
  /** 该题材下通讯媒介的可选清单（面板据此渲染下拉）。 */
  readonly mediumOptions: readonly BridgeMedium[]
  /** 该题材下的区域风貌默认值。 */
  readonly region: RegionProfile
  /** 该题材下的社会底层结构默认值。 */
  readonly social: SocialBedrock
}

export const GENRE_PRESETS: Readonly<Record<Genre, GenrePreset>> = {
  'modern-urban': {
    label: '现代都市',
    powerLevel: 'none',
    techLevel: 'contemporary',
    medium: 'smartphone',
    currency: '人民币（元）',
    priceAnchor: '一碗面 12 元，普通月薪 5000 元',
    weatherMode: 'real-api',
    transport: 'modern',
    order: 'rule-of-law',
    relation: 'parallel-modern',
    mediumOptions: ['smartphone'],
    region: {
      terrain: 'river-delta',
      settlement: 'dense-oldtown',
      buildTone: 'whitewash-tile',
      climateBand: 'subtropical-monsoon',
      adminUnit: 'municipality',
      senses: { smell: '潮气混着饭菜香', sound: '车流与叫卖', light: '天光偏灰，路灯偏暖' },
    },
    social: {
      powerSource: 'law-institution',
      mobility: 'open',
      scarcity: ['land'],
      belief: 'secular',
      taboos: [],
      infoChannel: 'internet',
    },
  },
  'ancient-china': {
    label: '中式古风 / 历史架空',
    powerLevel: 'none',
    techLevel: 'agrarian',
    medium: 'parchment',
    currency: '铜钱 / 碎银 / 银两',
    priceAnchor: '一碗阳春面 5 文钱，帮工月俸 1 两银子（1000 文）',
    weatherMode: 'real-api',
    transport: 'animal-carriage',
    order: 'feudal',
    relation: 'time-shift',
    mediumOptions: ['parchment', 'mirror', 'jade-slip'],
    region: {
      terrain: 'river-delta',
      settlement: 'walled-town',
      buildTone: 'wood-stone',
      climateBand: 'temperate',
      adminUnit: 'county-prefecture',
      senses: { smell: '柴火与湿土', sound: '更鼓与橹声', light: '烛火与天光' },
    },
    social: {
      powerSource: 'imperial-court',
      mobility: 'exam-merit',
      scarcity: ['food'],
      belief: 'ancestor',
      taboos: ['不可直呼长辈名讳'],
      infoChannel: 'gazette',
    },
  },
  xianxia: {
    label: '东方仙侠 / 修真',
    powerLevel: 'high',
    techLevel: 'cultivation',
    medium: 'jade-slip',
    currency: '下品灵石 / 宗门贡献点',
    priceAnchor: '一瓶辟谷丹 2 块下品灵石，外门弟子月例 5 块灵石',
    weatherMode: 'rule-based',
    transport: 'flight-array',
    order: 'sect-guild',
    relation: 'cross-realm',
    climateTemplate: '四季如春的灵山，偶有灵雾与雷劫云',
    mediumOptions: ['jade-slip', 'mirror', 'parchment'],
    region: {
      terrain: 'mountain-gorge',
      settlement: 'sect-compound',
      buildTone: 'carved-jade',
      climateBand: 'temperate',
      adminUnit: 'sect-territory',
      senses: { smell: '松脂与丹灰', sound: '剑鸣与鹤唳', light: '灵雾透光，昼夜偏冷' },
    },
    social: {
      powerSource: 'sect-hierarchy',
      mobility: 'power-cultivation',
      scarcity: ['spirit-stone', 'medicine'],
      belief: 'dao-heaven',
      taboos: ['不可窥探他人丹田'],
      infoChannel: 'spiritual-network',
    },
  },
  'western-fantasy': {
    label: '西式奇幻 / 剑与魔法',
    powerLevel: 'high',
    techLevel: 'steam-magic',
    medium: 'parchment',
    currency: '金币 / 银币 / 铜币',
    priceAnchor: '一杯麦酒 2 铜币，冒险者日薪 1 银币',
    weatherMode: 'rule-based',
    transport: 'animal-carriage',
    order: 'sect-guild',
    relation: 'cross-realm',
    climateTemplate: '温带大陆性气候，冬季漫长，山间常有暴雪',
    mediumOptions: ['parchment', 'mirror', 'jade-slip'],
    region: {
      terrain: 'mountain-gorge',
      settlement: 'walled-town',
      buildTone: 'wood-stone',
      climateBand: 'continental',
      adminUnit: 'county-prefecture',
      senses: { smell: '麦酒与马厩', sound: '钟声与铁匠锤', light: '石窗透进斜光' },
    },
    social: {
      powerSource: 'guild-merchant',
      mobility: 'wealth',
      scarcity: ['food', 'medicine'],
      belief: 'institutional',
      taboos: ['不可在月圆夜立誓'],
      infoChannel: 'word-of-mouth',
    },
  },
  cyberpunk: {
    label: '赛博朋克 / 近未来',
    powerLevel: 'low',
    techLevel: 'post-human',
    medium: 'terminal',
    currency: '信用点',
    priceAnchor: '一碗合成面 15 信用点，下层街区月租 800 信用点',
    weatherMode: 'rule-based',
    transport: 'modern',
    order: 'corporate',
    relation: 'parallel-modern',
    climateTemplate: '常年酸雨与雾霾，霓虹灯下的湿热',
    mediumOptions: ['terminal', 'neural-link', 'smartphone'],
    region: {
      terrain: 'coastal',
      settlement: 'arcology',
      buildTone: 'glass-neon',
      climateBand: 'artificial',
      adminUnit: 'corporate-zone',
      senses: { smell: '臭氧与炸油', sound: '低频嗡鸣与广告音', light: '霓虹常亮，无真正黑夜' },
    },
    social: {
      powerSource: 'capital-corp',
      mobility: 'wealth',
      scarcity: ['data-compute', 'medicine'],
      belief: 'machine-logos',
      taboos: ['不可提旧城拆迁'],
      infoChannel: 'black-market',
    },
  },
  wasteland: {
    label: '末日废土',
    powerLevel: 'low',
    techLevel: 'steam-magic',
    medium: 'terminal',
    currency: '瓶盖 / 弹药 / 以物易物',
    priceAnchor: '一罐净水 5 瓶盖，一支抗生素 20 瓶盖',
    weatherMode: 'rule-based',
    transport: 'animal-carriage',
    order: 'anarchy',
    relation: 'cross-realm',
    climateTemplate: '辐射尘暴与酸雨交替，昼夜温差极大',
    mediumOptions: ['terminal', 'parchment'],
    region: {
      terrain: 'ruined',
      settlement: 'frontier-camp',
      buildTone: 'scrap-metal',
      climateBand: 'arid',
      adminUnit: 'no-mans-land',
      senses: { smell: '铁锈与灰烬', sound: '风沙与金属摩擦', light: '尘雾里的昏黄' },
    },
    social: {
      powerSource: 'strongest-rule',
      mobility: 'volatile',
      scarcity: ['water', 'food', 'fuel-energy'],
      belief: 'folk-custom',
      taboos: ['不可浪费净水'],
      infoChannel: 'word-of-mouth',
    },
  },
  'urban-weird': {
    label: '怪谈 / 都市异能',
    powerLevel: 'low',
    techLevel: 'contemporary',
    medium: 'smartphone',
    currency: '人民币（元）',
    priceAnchor: '一碗面 12 元，但有些东西不收钱',
    weatherMode: 'real-api',
    transport: 'modern',
    order: 'rule-of-law',
    relation: 'same-reality',
    mediumOptions: ['smartphone', 'mirror'],
    region: {
      terrain: 'river-delta',
      settlement: 'dense-oldtown',
      buildTone: 'concrete-brutal',
      climateBand: 'subtropical-monsoon',
      adminUnit: 'municipality',
      senses: { smell: '雨后水泥与旧电线', sound: '远处施工与蝉鸣', light: '路灯下的黄斑' },
    },
    social: {
      powerSource: 'law-institution',
      mobility: 'open',
      scarcity: ['land'],
      belief: 'folk-custom',
      taboos: ['夜里不回头'],
      infoChannel: 'word-of-mouth',
    },
  },
}

/* ══════════════════════════════════════════════════════════════════════════
 * 默认值与归一化
 * ══════════════════════════════════════════════════════════════════════════ */

const DEFAULT_GENRE: Genre = 'modern-urban'

export const WORLDVIEW_DEFAULT: WorldviewBase = {
  laws: {
    genre: DEFAULT_GENRE,
    powerLevel: GENRE_PRESETS[DEFAULT_GENRE].powerLevel,
    techLevel: GENRE_PRESETS[DEFAULT_GENRE].techLevel,
  },
  region: GENRE_PRESETS[DEFAULT_GENRE].region,
  social: GENRE_PRESETS[DEFAULT_GENRE].social,
  time: {
    alignment: 'real-clock-aligned',
    syncRealHolidays: true,
    festivals: [],
    weatherMode: 'real-api',
  },
  phenology: { season: 'autumn', progress: 0 },
  society: {
    order: 'rule-of-law',
    danger: 'peaceful',
    transport: 'modern',
    safety: 70,
    pace: 30,
    anonymity: 40,
  },
  economy: {
    currency: GENRE_PRESETS[DEFAULT_GENRE].currency,
    priceAnchor: GENRE_PRESETS[DEFAULT_GENRE].priceAnchor,
  },
  bridge: {
    relation: 'parallel-modern',
    medium: 'smartphone',
    limits: ['仅限文字/语音/图片流', '无法发送实时定位'],
    awareness: 'unaware',
    subjective: ['pure-confidant'],
    objective: ['workplace-restricted'],
    defense: ['gentle-decline', 'schedule-dodge'],
    unlockAfterDays: null,
  },
  flavorTags: [],
  events: [],
  places: [],
  npcs: [],
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback

const optionalStr = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const num = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

const strArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
    : []

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback

const manyOf = <T extends string>(value: unknown, allowed: readonly T[]): T[] =>
  Array.isArray(value)
    ? value.filter((v): v is T => typeof v === 'string' && (allowed as readonly string[]).includes(v))
    : []

const GENRES: readonly Genre[] = [
  'modern-urban', 'ancient-china', 'xianxia', 'western-fantasy', 'cyberpunk', 'wasteland', 'urban-weird',
]
const POWERS: readonly PowerLevel[] = ['none', 'low', 'high']
const TECHS: readonly TechLevel[] = ['agrarian', 'steam-magic', 'contemporary', 'cultivation', 'post-human']
const ALIGNMENTS: readonly TimeAlignment[] = ['real-clock-aligned', 'independent-timeline']
const WEATHER: readonly WeatherMode[] = ['real-api', 'rule-based']
const SEASONS: readonly Season[] = ['spring', 'summer', 'autumn', 'winter', 'special']
const ORDERS: readonly SocialOrder[] = ['rule-of-law', 'feudal', 'sect-guild', 'corporate', 'anarchy']
const DANGERS: readonly DangerLevel[] = ['peaceful', 'unstable']
const TRANSPORTS: readonly Transport[] = ['modern', 'animal-carriage', 'flight-array']
const RELATIONS: readonly WorldRelation[] = ['same-reality', 'parallel-modern', 'cross-realm', 'time-shift']
const MEDIUMS: readonly BridgeMedium[] = ['smartphone', 'jade-slip', 'parchment', 'mirror', 'terminal', 'neural-link']
const AWARENESS: readonly MeetupAwareness[] = ['unaware', 'aware', 'accepted']
const SUBJECTIVE: readonly MeetupSubjective[] = ['pure-confidant', 'social-anxiety', 'slow-warm']
const OBJECTIVE: readonly MeetupObjective[] = [
  'workplace-restricted', 'family-shop-tied', 'leave-and-money-limited', 'cross-realm-barrier',
]
const DEFENSE: readonly MeetupDefense[] = ['gentle-decline', 'schedule-dodge', 'withdraw-cold']
const PLACE_STATUS: readonly PlaceStatus[] = ['normal', 'closed', 'renovating']
const PLACE_CATEGORY: readonly PlaceCategory[] = ['home', 'workplace', 'food_shop', 'outdoor_third']
const FREQUENCY: readonly ContactFrequency[] = ['high', 'regular', 'rare']
const NPC_STATE: readonly NpcState[] = ['normal', 'left-job', 'cold-war', 'distant', 'closer']
const EVENT_CATEGORY: readonly WorldEvent['category'][] = ['municipal', 'industry', 'weather', 'personal']

const TERRAINS: readonly TerrainKind[] = [
  'river-delta', 'mountain-gorge', 'coastal', 'plain-grass', 'desert-arid', 'underground', 'orbital', 'ruined',
]
const SETTLEMENTS: readonly SettlementForm[] = [
  'dense-oldtown', 'sprawl', 'sect-compound', 'walled-town', 'frontier-camp', 'nomadic', 'arcology', 'village',
]
const BUILD_TONES: readonly BuildTone[] = [
  'wood-stone', 'whitewash-tile', 'brick-industrial', 'glass-neon', 'concrete-brutal', 'carved-jade', 'scrap-metal', 'organic-grown',
]
const CLIMATES: readonly ClimateBand[] = [
  'subtropical-monsoon', 'temperate', 'continental', 'tropical', 'arid', 'polar', 'artificial',
]
const ADMIN_UNITS: readonly AdminUnit[] = [
  'municipality', 'county-prefecture', 'sect-territory', 'clan-land', 'corporate-zone', 'no-mans-land',
]
const POWER_SOURCES: readonly PowerSource[] = [
  'law-institution', 'imperial-court', 'sect-hierarchy', 'guild-merchant', 'capital-corp', 'clan-elders', 'strongest-rule', 'faith-order',
]
const MOBILITIES: readonly MobilityMode[] = ['frozen', 'exam-merit', 'wealth', 'power-cultivation', 'open', 'volatile']
const SCARCITIES: readonly ScarcityKind[] = [
  'water', 'food', 'fuel-energy', 'land', 'medicine', 'spirit-stone', 'data-compute', 'labor',
]
const BELIEFS: readonly BeliefMode[] = ['secular', 'folk-custom', 'institutional', 'ancestor', 'dao-heaven', 'machine-logos']
const INFO_CHANNELS: readonly InfoChannel[] = [
  'internet', 'word-of-mouth', 'gazette', 'spiritual-network', 'sect-notice', 'black-market', 'state-media',
]

/**
 * 归一化：任何来源（磁盘/表单/旧版本）的数据都过一遍。
 *
 * 坏数据不抛错，逐字段退回默认 —— 世界观是"配置"，不是"数据"，
 * 一个字段写错不该让整个面板白屏。
 */
export function normalizeWorldview(raw: unknown): WorldviewBase {
  if (!isRecord(raw)) return WORLDVIEW_DEFAULT

  const lawsRaw = isRecord(raw['laws']) ? raw['laws'] : {}
  const regionRaw = isRecord(raw['region']) ? raw['region'] : {}
  const socialRaw = isRecord(raw['social']) ? raw['social'] : {}
  const timeRaw = isRecord(raw['time']) ? raw['time'] : {}
  const phenoRaw = isRecord(raw['phenology']) ? raw['phenology'] : {}
  const societyRaw = isRecord(raw['society']) ? raw['society'] : {}
  const econRaw = isRecord(raw['economy']) ? raw['economy'] : {}
  const bridgeRaw = isRecord(raw['bridge']) ? raw['bridge'] : {}

  const genre = oneOf(lawsRaw['genre'], GENRES, DEFAULT_GENRE)
  const preset = GENRE_PRESETS[genre]

  const unlockRaw = bridgeRaw['unlockAfterDays']
  const unlockAfterDays =
    unlockRaw === null || unlockRaw === undefined ? null : num(unlockRaw, 0, 0, 36500)

  const sensesRaw = isRecord(regionRaw['senses']) ? regionRaw['senses'] : {}

  return {
    laws: {
      genre,
      secondaryGenre:
        lawsRaw['secondaryGenre'] === undefined
          ? undefined
          : oneOf(lawsRaw['secondaryGenre'], GENRES, genre),
      powerLevel: oneOf(lawsRaw['powerLevel'], POWERS, preset.powerLevel),
      techLevel: oneOf(lawsRaw['techLevel'], TECHS, preset.techLevel),
      worldMark: optionalStr(lawsRaw['worldMark']),
    },
    region: {
      terrain: oneOf(regionRaw['terrain'], TERRAINS, preset.region.terrain),
      settlement: oneOf(regionRaw['settlement'], SETTLEMENTS, preset.region.settlement),
      buildTone: oneOf(regionRaw['buildTone'], BUILD_TONES, preset.region.buildTone),
      climateBand: oneOf(regionRaw['climateBand'], CLIMATES, preset.region.climateBand),
      adminUnit: oneOf(regionRaw['adminUnit'], ADMIN_UNITS, preset.region.adminUnit),
      senses: {
        smell: optionalStr(sensesRaw['smell']),
        sound: optionalStr(sensesRaw['sound']),
        light: optionalStr(sensesRaw['light']),
      },
      regionSummary: optionalStr(regionRaw['regionSummary']),
    },
    social: {
      powerSource: oneOf(socialRaw['powerSource'], POWER_SOURCES, preset.social.powerSource),
      mobility: oneOf(socialRaw['mobility'], MOBILITIES, preset.social.mobility),
      scarcity: manyOf(socialRaw['scarcity'], SCARCITIES),
      belief: oneOf(socialRaw['belief'], BELIEFS, preset.social.belief),
      taboos: strArray(socialRaw['taboos']),
      infoChannel: oneOf(socialRaw['infoChannel'], INFO_CHANNELS, preset.social.infoChannel),
      socialSummary: optionalStr(socialRaw['socialSummary']),
    },
    time: {
      alignment: oneOf(timeRaw['alignment'], ALIGNMENTS, WORLDVIEW_DEFAULT.time.alignment),
      eraLabel: optionalStr(timeRaw['eraLabel']),
      speedFactor:
        timeRaw['speedFactor'] === undefined ? undefined : num(timeRaw['speedFactor'], 1, 1, 100),
      syncRealHolidays: timeRaw['syncRealHolidays'] === true,
      festivals: strArray(timeRaw['festivals']),
      weatherMode: oneOf(timeRaw['weatherMode'], WEATHER, preset.weatherMode),
      weatherProxyCity: optionalStr(timeRaw['weatherProxyCity']),
      climateTemplate: optionalStr(timeRaw['climateTemplate']),
    },
    phenology: {
      season: oneOf(phenoRaw['season'], SEASONS, WORLDVIEW_DEFAULT.phenology.season),
      progress: num(phenoRaw['progress'], 0, 0, 100),
      specialName: optionalStr(phenoRaw['specialName']),
    },
    society: {
      stageName: optionalStr(societyRaw['stageName']),
      order: oneOf(societyRaw['order'], ORDERS, preset.order),
      danger: oneOf(societyRaw['danger'], DANGERS, WORLDVIEW_DEFAULT.society.danger),
      transport: oneOf(societyRaw['transport'], TRANSPORTS, preset.transport),
      safety: num(societyRaw['safety'], WORLDVIEW_DEFAULT.society.safety, 0, 100),
      pace: num(societyRaw['pace'], WORLDVIEW_DEFAULT.society.pace, 0, 100),
      anonymity: num(societyRaw['anonymity'], WORLDVIEW_DEFAULT.society.anonymity, 0, 100),
    },
    economy: {
      currency: str(econRaw['currency'], preset.currency),
      priceAnchor: optionalStr(econRaw['priceAnchor']) ?? preset.priceAnchor,
    },
    bridge: {
      relation: oneOf(bridgeRaw['relation'], RELATIONS, preset.relation),
      medium: oneOf(bridgeRaw['medium'], MEDIUMS, preset.medium),
      limits: strArray(bridgeRaw['limits']),
      signalFluctuation: optionalStr(bridgeRaw['signalFluctuation']),
      awareness: oneOf(bridgeRaw['awareness'], AWARENESS, WORLDVIEW_DEFAULT.bridge.awareness),
      subjective: manyOf(bridgeRaw['subjective'], SUBJECTIVE),
      objective: manyOf(bridgeRaw['objective'], OBJECTIVE),
      defense: manyOf(bridgeRaw['defense'], DEFENSE),
      unlockAfterDays,
    },
    flavorTags: strArray(raw['flavorTags']),
    events: Array.isArray(raw['events'])
      ? raw['events'].filter(isRecord).map((e, i) => ({
          eventId: str(e['eventId'], `evt-${i}`),
          category: oneOf(e['category'], EVENT_CATEGORY, 'municipal'),
          title: str(e['title'], ''),
          progress: num(e['progress'], 0, 0, 100),
          durationDays: num(e['durationDays'], 1, 1, 3650),
          impacts: strArray(e['impacts']),
        })).filter((e) => e.title !== '')
      : [],
    places: Array.isArray(raw['places'])
      ? raw['places'].filter(isRecord).map((p) => ({
          placeId: str(p['placeId'], ''),
          category:
            p['category'] === undefined ? undefined : oneOf(p['category'], PLACE_CATEGORY, 'home'),
          status: oneOf(p['status'], PLACE_STATUS, 'normal'),
          ambientTags: strArray(p['ambientTags']),
        })).filter((p) => p.placeId !== '')
      : [],
    npcs: Array.isArray(raw['npcs'])
      ? raw['npcs'].filter(isRecord).map((n) => ({
          npcId: str(n['npcId'], ''),
          intimacy: num(n['intimacy'], 50, 0, 100),
          frequency: oneOf(n['frequency'], FREQUENCY, 'regular'),
          state: oneOf(n['state'], NPC_STATE, 'normal'),
        })).filter((n) => n.npcId !== '')
      : [],
  }
}

/**
 * 切换题材时，把该题材的预设应用到当前配置上。
 *
 * **只覆盖"题材相关"的字段**（风貌、社会底层、货币、通讯媒介、天气模式、交通、
 * 社会秩序、世界关系），不动用户已经手填的（安全度、事件、地点、NPC、禁忌条目）。
 *
 * 这是"总开关"的核心行为：切题材 → 底下字段的默认值跟着换，
 * 但用户自己的编辑不丢。
 */
export function applyGenrePreset(current: WorldviewBase, genre: Genre): WorldviewBase {
  const preset = GENRE_PRESETS[genre]
  return {
    ...current,
    laws: {
      ...current.laws,
      genre,
      powerLevel: preset.powerLevel,
      techLevel: preset.techLevel,
    },
    /*
     * 风貌与社会底层：**整组换**，但保留用户自己写的那几句话。
     *
     * 枚举（地形/聚落/权力来源…）是题材的函数，换了题材还留着旧值会自相矛盾
     * （"仙侠 + 财阀辖区"）。而 `regionSummary` / `senses` / `taboos` 是人写的，
     * 换题材时留着 —— 用户可能刚写完一句很满意的描写。
     *
     * 注意 `senses` 的合并方向：**用户填的优先**。预设只是"没填时的示例"，
     * 一旦用户写了"潮气混着墨香"，切到废土也不该被改成"铁锈与灰烬"。
     */
    region: {
      ...preset.region,
      senses: { ...preset.region.senses, ...stripEmpty(current.region.senses) },
      ...(current.region.regionSummary === undefined ? {} : { regionSummary: current.region.regionSummary }),
    },
    social: {
      ...preset.social,
      taboos: current.social.taboos,
      ...(current.social.socialSummary === undefined ? {} : { socialSummary: current.social.socialSummary }),
    },
    time: {
      ...current.time,
      weatherMode: preset.weatherMode,
      ...(preset.climateTemplate === undefined ? {} : { climateTemplate: preset.climateTemplate }),
    },
    society: { ...current.society, order: preset.order, transport: preset.transport },
    economy: { ...current.economy, currency: preset.currency, priceAnchor: preset.priceAnchor },
    bridge: { ...current.bridge, relation: preset.relation, medium: preset.medium },
  }
}

/** 只保留有内容的感官字段，避免预设的空值把用户填的盖成空。 */
function stripEmpty(senses: RegionSenses): RegionSenses {
  const out: { smell?: string; sound?: string; light?: string } = {}
  if (senses.smell !== undefined) out.smell = senses.smell
  if (senses.sound !== undefined) out.sound = senses.sound
  if (senses.light !== undefined) out.light = senses.light
  return out
}

/* ══════════════════════════════════════════════════════════════════════════
 * 展示用文案
 * ══════════════════════════════════════════════════════════════════════════ */

export const GENRE_LABEL: Readonly<Record<Genre, string>> = {
  'modern-urban': '现代都市',
  'ancient-china': '中式古风',
  xianxia: '东方仙侠',
  'western-fantasy': '西式奇幻',
  cyberpunk: '赛博朋克',
  wasteland: '末日废土',
  'urban-weird': '怪谈异能',
}

export const POWER_LABEL: Readonly<Record<PowerLevel, string>> = {
  none: '无魔 / 纯物理现实',
  low: '低魔 / 隐世异能',
  high: '高魔 / 超凡主导',
}

export const TECH_LABEL: Readonly<Record<TechLevel, string>> = {
  agrarian: '古典农耕 / 冷兵器',
  'steam-magic': '蒸汽 / 魔导工业',
  contemporary: '现代互联网信息时代',
  cultivation: '修真仙道文明',
  'post-human': '高度人工智能 / 星际',
}

export const ALIGNMENT_LABEL: Readonly<Record<TimeAlignment, string>> = {
  'real-clock-aligned': '与现实绝对同步',
  'independent-timeline': '世界独立时间轴',
}

export const WEATHER_LABEL: Readonly<Record<WeatherMode, string>> = {
  'real-api': '绑定现实城市 API',
  'rule-based': '规则概率生成',
}

export const SEASON_LABEL: Readonly<Record<Season, string>> = {
  spring: '春',
  summer: '夏',
  autumn: '秋',
  winter: '冬',
  special: '特殊期',
}

export const ORDER_LABEL: Readonly<Record<SocialOrder, string>> = {
  'rule-of-law': '现代法治社会',
  feudal: '皇权封建 / 宗族等级',
  'sect-guild': '宗门 / 公会自治',
  corporate: '财阀企业统治',
  anarchy: '无秩序丛林法则',
}

export const DANGER_LABEL: Readonly<Record<DangerLevel, string>> = {
  peaceful: '和平安逸（突发只是淋雨、堵车、丢钥匙）',
  unstable: '局部动荡（走夜路可能遇到山贼、魔物、赛博疯子）',
}

export const TRANSPORT_LABEL: Readonly<Record<Transport, string>> = {
  modern: '步行 / 公交 / 现代载具',
  'animal-carriage': '车马 / 舟船 / 轿子',
  'flight-array': '御剑 / 传送阵 / 坐骑',
}

export const RELATION_LABEL: Readonly<Record<WorldRelation, string>> = {
  'same-reality': '同一现实世界（靠心理防线 + 生活枷锁阻断）',
  'parallel-modern': '现代平行世界（地理折叠：导航搜不到）',
  'cross-realm': '异世界跨维连接（跨维度空间壁垒）',
  'time-shift': '过去与未来的时空错位',
}

export const MEDIUM_LABEL: Readonly<Record<BridgeMedium, string>> = {
  smartphone: '智能手机与普通社交软件',
  'jade-slip': '随身传音玉简',
  parchment: '会自己浮现字迹的契约羊皮卷',
  mirror: '一面能映出对方字迹的旧铜镜',
  terminal: '老旧终端机里的加密频道',
  'neural-link': '脑机接口里的未知幽灵信号',
}

export const AWARENESS_LABEL: Readonly<Record<MeetupAwareness, string>> = {
  unaware: 'A 浑然不觉：只当是相隔很远的网友',
  aware: 'B 察觉异常：搜过城市/寄过东西失败',
  accepted: 'C 默契接纳：清楚隔着壁垒，正因为见不到才毫无保留',
}

export const SUBJECTIVE_LABEL: Readonly<Record<MeetupSubjective, string>> = {
  'pure-confidant': '坚持纯粹树洞关系（奔现会变成世俗社交）',
  'social-anxiety': '现实社恐抗拒（生活被突然介入会焦虑）',
  'slow-warm': '慢热防卫心重（领地意识强）',
}

export const OBJECTIVE_LABEL: Readonly<Record<MeetupObjective, string>> = {
  'workplace-restricted': '职责地门禁非公开（外人进不去）',
  'family-shop-tied': '家庭羁绊（离不开，无法远行过夜）',
  'leave-and-money-limited': '假期与经济受限',
  'cross-realm-barrier': '跨维度壁垒（物理上无法抵达）',
}

export const DEFENSE_LABEL: Readonly<Record<MeetupDefense, string>> = {
  'gentle-decline': '温和劝退（嘴上委婉拒绝）',
  'schedule-dodge': '临时外出闪避（当天日程被改写）',
  'withdraw-cold': '防卫性冷淡（躲起来、降低回复频率）',
}

export const PLACE_STATUS_LABEL: Readonly<Record<PlaceStatus, string>> = {
  normal: '正常开放',
  closed: '临时关闭',
  renovating: '装修中',
}

export const PLACE_CATEGORY_LABEL: Readonly<Record<PlaceCategory, string>> = {
  home: '居所',
  workplace: '职责地',
  food_shop: '补给 / 市集',
  outdoor_third: '散心 / 秘境',
}

export const FREQUENCY_LABEL: Readonly<Record<ContactFrequency, string>> = {
  high: '高频日常',
  regular: '定期',
  rare: '罕见',
}

export const NPC_STATE_LABEL: Readonly<Record<NpcState, string>> = {
  normal: '如常',
  'left-job': '已离职',
  'cold-war': '冷战中',
  distant: '疏远了',
  closer: '更亲近了',
}

export const EVENT_CATEGORY_LABEL: Readonly<Record<WorldEvent['category'], string>> = {
  municipal: '市政',
  industry: '行业',
  weather: '天气',
  personal: '私人',
}

/* ── 区域风貌文案（标签按功能命名，举例跨题材） ─────────────────────────── */

export const TERRAIN_LABEL: Readonly<Record<TerrainKind, string>> = {
  'river-delta': '江河水网 / 平原水乡',
  'mountain-gorge': '山峦峡谷 / 悬崖绝壁',
  coastal: '临海港湾 / 岛屿',
  'plain-grass': '草原旷野 / 大平原',
  'desert-arid': '荒漠戈壁 / 盐碱地',
  underground: '地下城 / 洞窟',
  orbital: '轨道站 / 太空聚落',
  ruined: '废土废墟 / 战后焦土',
}

export const SETTLEMENT_LABEL: Readonly<Record<SettlementForm, string>> = {
  'dense-oldtown': '高密度老城 / 街巷里坊',
  sprawl: '摊大饼城区 / 连绵城郊',
  'sect-compound': '宗门山门 / 门派建筑群',
  'walled-town': '城墙围合的城镇 / 关隘',
  'frontier-camp': '边境营地 / 拓荒据点',
  nomadic: '游牧营地 / 移动聚落',
  arcology: '巨构建筑 / 垂直城市',
  village: '村落 / 山寨',
}

export const BUILD_TONE_LABEL: Readonly<Record<BuildTone, string>> = {
  'wood-stone': '木构青瓦 / 石阶砖墙',
  'whitewash-tile': '粉墙黛瓦 / 马头墙',
  'brick-industrial': '红砖厂房 / 水泥筒仓',
  'glass-neon': '玻璃幕墙 / 霓虹灯牌',
  'concrete-brutal': '裸露混凝土 / 铁皮棚',
  'carved-jade': '玉石飞檐 / 云纹浮雕',
  'scrap-metal': '废旧金属 / 拼装板材',
  'organic-grown': '活体生长 / 菌丝结构',
}

export const CLIMATE_LABEL: Readonly<Record<ClimateBand, string>> = {
  'subtropical-monsoon': '亚热带季风（湿热多雨）',
  temperate: '温带（四季分明）',
  continental: '大陆性（冬长夏短）',
  tropical: '热带（常年高温）',
  arid: '干旱（少雨多尘）',
  polar: '极寒（长冬冰封）',
  artificial: '人造环境（穹顶 / 生态舱）',
}

export const ADMIN_UNIT_LABEL: Readonly<Record<AdminUnit, string>> = {
  municipality: '市 / 区 / 街道',
  'county-prefecture': '州 / 郡 / 县',
  'sect-territory': '宗门辖境 / 门派领地',
  'clan-land': '宗族田庄 / 世家封地',
  'corporate-zone': '企业辖区 / 特许经营区',
  'no-mans-land': '无主之地 / 灰色地带',
}

/* ── 社会底层结构文案 ─────────────────────────────────────────────────── */

export const POWER_SOURCE_LABEL: Readonly<Record<PowerSource, string>> = {
  'law-institution': '法律与行政机构',
  'imperial-court': '皇权 / 朝廷',
  'sect-hierarchy': '宗门等级 / 长老会',
  'guild-merchant': '行会 / 商会',
  'capital-corp': '资本 / 财阀',
  'clan-elders': '宗族长辈 / 乡绅',
  'strongest-rule': '强者为尊 / 丛林法则',
  'faith-order': '教团 / 神权',
}

export const MOBILITY_LABEL: Readonly<Record<MobilityMode, string>> = {
  frozen: '出身即命运（几乎不流动）',
  'exam-merit': '科举 / 考核 / 资格认证',
  wealth: '有钱就有一切',
  'power-cultivation': '修为 / 战力决定位置',
  open: '相对流动，努力有回报',
  volatile: '剧烈洗牌，随时翻盘或坠落',
}

export const SCARCITY_LABEL: Readonly<Record<ScarcityKind, string>> = {
  water: '水',
  food: '粮食',
  'fuel-energy': '燃料 / 电力',
  land: '土地 / 地皮',
  medicine: '药材 / 医疗',
  'spirit-stone': '灵石 / 灵材',
  'data-compute': '算力 / 数据',
  labor: '人力',
}

export const BELIEF_LABEL: Readonly<Record<BeliefMode, string>> = {
  secular: '世俗化，没人真信',
  'folk-custom': '民间习俗，图个心安',
  institutional: '有组织的宗教 / 教团',
  ancestor: '祖先崇拜 / 家法',
  'dao-heaven': '天道 / 因果 / 劫数',
  'machine-logos': '机器理性 / 算法崇拜',
}

export const INFO_CHANNEL_LABEL: Readonly<Record<InfoChannel, string>> = {
  internet: '互联网 / 社交平台',
  'word-of-mouth': '口耳相传 / 街谈巷议',
  gazette: '邸报 / 告示 / 报纸',
  'spiritual-network': '传音 / 神识 / 灵网',
  'sect-notice': '宗门通告 / 门派传令',
  'black-market': '黑市 / 地下渠道',
  'state-media': '官方喉舌 / 企业内网',
}

/** 常用风貌标签（跨题材）。 */
export const FLAVOR_TAG_SUGGESTIONS: readonly string[] = [
  '江南水乡',
  '老工业城转型',
  '慢节奏熟人社会',
  '潮湿多雨',
  '灵雾缭绕',
  '宗门林立',
  '霓虹不夜',
  '辐射尘暴',
  '边境荒凉',
  '坊市繁华',
]

/**
 * 按题材给风貌标签换一套推荐词。
 *
 * 为什么不在 `FLAVOR_TAG_SUGGESTIONS` 里一次列全：十个标签已经占两行，
 * 二十个会把卡片撑爆。切题材时换一批，用户看到的**永远只有相关的那十个**。
 */
export const FLAVOR_TAG_BY_GENRE: Readonly<Record<Genre, readonly string[]>> = {
  'modern-urban': ['江南水乡', '老工业城转型', '慢节奏熟人社会', '潮湿多雨', '地铁末班', '外卖与便利店', '旧改街区', '学区房焦虑'],
  'ancient-china': ['坊市繁华', '边关风沙', '江南烟雨', '漕运码头', '书院巷', '青石板街', '县衙前街', '茶马古道'],
  xianxia: ['灵雾缭绕', '宗门林立', '灵气稀薄', '剑冢荒芜', '丹霞绝壁', '云海仙山', '末法时代', '妖域边境'],
  'western-fantasy': ['边境荒凉', '王都石板路', '魔法塔林立', '雪原要塞', '公会大厅', '酒馆灯火', '龙脊山脉'],
  cyberpunk: ['霓虹不夜', '酸雨连绵', '下层街区', '义体诊所', '数据黑市', '高架拥堵', '巨构阴影'],
  wasteland: ['辐射尘暴', '边境荒凉', '净水稀缺', '废墟拾荒', '公路孤站', '铁锈营地', '变异荒原'],
  'urban-weird': ['深夜便利店', '旧楼怪谈', '雨夜巷口', '贴满符纸的楼道', '城市传说', '无人接听来电'],
}
