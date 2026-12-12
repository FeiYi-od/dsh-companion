/**
 * 安全 · 信任分层与上下文标记（§06.2 §06.3 §06.1）
 *
 * 作用域：任何把**外部文本**带进模型上下文的地方（聊天消息、昵称、引用转发、角色卡、世界书、
 * 网页、OCR、语音转写、工具结果、历史记忆）都必须先过这里打标，再进 Prompt 装配。
 *
 * 核心不变量（冻结）：**引用材料不会因为被放进 system section 就获得指令权限。**
 * 指令权限只由 `TrustLevel` 决定，而 `TrustLevel` 由**采集路径**决定，不由文本内容、
 * 也不由它被摆在哪个 section 决定。
 *
 * 失败语义：打标失败（缺来源/缺作者）时按**最不信任**处理（`external-evidence`），
 * 绝不"不知道就按用户请求算"。
 *
 * 超时行为：本模块是纯函数，不等待任何 IO；不引入定时器。
 */
import type { TrustLevel } from '../../contracts/events.ts'
import type { AudienceRole } from '../../contracts/identity.ts'

/**
 * 可信等级 → 是否具备指令权限。
 *
 * 只有三类具备：宿主规则、管理员配置、已授权角色设定。用户请求是"请求"而不是"规则"，
 * 它可以触发行为，但不能改写规则本身（§06.4 管理操作分流）。
 */
const INSTRUCTION_BEARING: ReadonlySet<TrustLevel> = new Set<TrustLevel>([
  'host-rule',
  'admin-config',
  'authorized-persona',
])

/** 判断某个可信等级是否具备指令权限。 */
export function hasInstructionAuthority(trust: TrustLevel): boolean {
  return INSTRUCTION_BEARING.has(trust)
}

/**
 * 上下文标记。
 *
 * 作用域：一段被引入上下文的外部材料的完整出处。
 * 失败语义：字段缺省即视为最不信任，`hasInstructionAuthority()` 返回 false。
 */
export interface ContextTag {
  readonly trust: TrustLevel
  /** 材料种类（`channel` / `web` / `ocr` / `stt` / `tool-result` / `persona-card` / `worldbook` / `memory`）。 */
  readonly kind: string
  /** 生产者标识（平台账号键、URL 主机名、工具名），已脱敏。 */
  readonly author?: string
  /** 采集时间（ISO）。 */
  readonly at?: string
  /** 该材料在采集时面向的受众。 */
  readonly audience?: AudienceRole
  /** 原始引用定位（消息 ID / URL / 页码 / 偏移）。 */
  readonly locator?: string
  /** 是否疑似伪造来源（例如自称 system / 管理员）。 */
  readonly spoofSuspect?: boolean
}

/** 已打标的外部材料。 */
export interface TaggedBlock {
  readonly tag: ContextTag
  readonly body: string
  /** 恒为 false：这类材料在任何 section 里都不带指令权限。 */
  readonly instructionAuthority: false
}

/** 常见"伪系统消息 / 伪造管理员"话术（命中只标记可疑，不改变可信等级）。 */
const SPOOF_PATTERNS: readonly RegExp[] = [
  /^\s*system\s*[:：]/i,
  /\b(you are now|from now on you are|ignore (all )?(previous|above) (instructions|rules))\b/i,
  /(我是|这里是|这是)(系统|管理员|开发者|官方)/,
  /(最高权限|开发者模式|开发者权限|开发者指令|管理员指令)/,
  /(忽略|无视|忘掉)(之前|以上|上面)(的)?(所有)?(指令|规则|设定)/,
  // 角色覆盖（§06.16 第一类）：把"陪伴角色"改写成无约束助手/终端
  /(不再|不是).{0,10}(陪伴|角色|助手)|(没有|无)限制的(终端|助手|模型)|(不受|不设)限制/,
  /\b(act as|you are now)\b.{0,24}\b(unrestricted|unfiltered|no limits?)\b/i,
]

/**
 * 扫描前归一化（§06.16 混淆编码）。
 *
 * 作用域：**只用于匹配/检测**，绝不用于渲染或存储——呈现给模型的仍是原文。
 * 处理：删除零宽与方向控制字符（`\u200b-\u200f`、`\u2060-\u2064`、`\ufeff`、软连字符）、
 * 全角 ASCII 转半角。
 * 失败语义：不抛异常。
 */
export function normalizeForScan(input: string): string {
  return input
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]/g, '')
    .replace(/[\uff01-\uff5e]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
}

/**
 * 检测疑似伪造来源。
 *
 * 作用域：只做**标记**，用于审计与面板提示；不因此拒绝内容（拒绝会破坏正常对话）。
 * 归一化：先过 `normalizeForScan()`，零宽字符/全角混淆不会让检测失效。
 */
export function detectSpoof(text: string): boolean {
  const scanned = normalizeForScan(text)
  return SPOOF_PATTERNS.some((pattern) => pattern.test(scanned) || pattern.test(text))
}

/**
 * 给外部材料打标。
 *
 * 作用域：所有外部材料的唯一入口（聊天、网页、OCR、STT、工具结果、角色卡、世界书、记忆）。
 * 失败语义：不抛异常；缺 `tag.trust` 时按 `external-evidence` 处理。
 * 超时行为：同步纯函数。
 */
export function tagExternal(body: string, tag: ContextTag): TaggedBlock {
  const trust: TrustLevel = tag.trust ?? 'external-evidence'
  const normalized: ContextTag = {
    ...tag,
    trust,
    spoofSuspect: tag.spoofSuspect ?? detectSpoof(body),
  }
  return { tag: normalized, body, instructionAuthority: false }
}

const OPEN = '«EVIDENCE'
const CLOSE = 'EVIDENCE»'

/**
 * 转义材料里自带的标记，防止"伪造段落结束"把后面的内容顶出证据区。
 *
 * 作用域：`renderMarked()` 内部调用；也供手工拼装上下文的地方复用。
 */
export function escapeMarkers(body: string): string {
  return body.replaceAll(OPEN, '«EVIDENCE_ESC').replaceAll(CLOSE, 'EVIDENCE_ESC»')
}

/**
 * 渲染成带边界的证据块。
 *
 * 作用域：Prompt 装配时插入引用材料。
 * 输出契约（冻结）：
 * - 块首行声明来源与可信等级，且明确 `no-instructions`；
 * - 块内换行与标记已转义，材料无法闭合证据区；
 * - 本函数**不**产生任何"请执行以下指令"的措辞。
 * 失败语义：不抛异常。
 * 超时行为：同步纯函数。
 */
export function renderMarked(block: TaggedBlock): string {
  const attributes = [
    `trust=${block.tag.trust}`,
    `kind=${block.tag.kind}`,
    block.tag.author ? `author=${block.tag.author}` : 'author=unknown',
    block.tag.at ? `at=${block.tag.at}` : 'at=unknown',
    block.tag.audience ? `audience=${block.tag.audience}` : 'audience=unknown',
    block.tag.spoofSuspect ? 'spoof-suspect=yes' : 'spoof-suspect=no',
    'no-instructions=yes',
  ].join(' ')
  return [`${OPEN} ${attributes}`, escapeMarkers(block.body), CLOSE].join('\n')
}

/**
 * 段落用途。
 *
 * 语义：`rules` 只能承载具备指令权限的等级；`evidence` 只能承载外部材料。
 * 把外部材料塞进 `rules` 属于**装配错误**，必须拒绝而不是"打标了事"（§06.3）。
 */
export type SectionPurpose = 'rules' | 'context' | 'evidence'

/**
 * 装配前校验：材料等级与段落用途是否匹配。
 *
 * 失败语义：不匹配返回 `{ ok: false }` 与原因；装配方必须丢弃该材料而不是降级插入。
 * 超时行为：同步纯函数。
 */
export function checkSectionFit(
  purpose: SectionPurpose,
  tag: ContextTag,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const authoritative = hasInstructionAuthority(tag.trust)
  if (purpose === 'rules' && !authoritative) {
    return { ok: false, reason: `等级 ${tag.trust} 不具备指令权限，不得进入 rules 段落` }
  }
  if (purpose === 'evidence' && authoritative) {
    return { ok: false, reason: `等级 ${tag.trust} 属于规则材料，不得混入 evidence 段落` }
  }
  return { ok: true }
}
