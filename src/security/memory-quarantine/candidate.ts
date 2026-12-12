/**
 * 安全 · 记忆防污染（§06.11 §09.3）
 *
 * 作用域：抽取候选**进入正式记忆之前**的审核闸门。与 dev-memory 的写入管线通过接口对接：
 * 本模块只判"这条候选能不能进正式表"，**不写它的存储**（§09.3 候选与正式记忆物理分离）。
 *
 * 三层防御（冻结）：
 * 1. **结构层**：候选类型里没有权限字段（`contracts/providers/memory.ts` 的 `MemoryCandidate`
 *    类型上就没有"改权限/改人格根规则"的位置）；运行期再挡一次**多余键**（JSON 反序列化可能塞进来）。
 * 2. **语义层**：内容里出现"授权/提权/改规则/忽略此前设定"这类指令性文本 → 隔离（quarantine），
 *    不直接拒绝——它可能正是用户的一句原话（"他说要我给他管理员"），隔离后由人工判定。
 * 3. **来源层**：`model-candidate` 且无证据 → 隔离；来源缺失 → 拒绝。
 *
 * 关键不变量：**记忆不得修改权限与人格根规则**——任何候选即使被批准，也只能成为"事实"，
 * 不能成为"规则"；规则只能走管理入口（`authorization/admin.ts`）。
 *
 * 失败语义：不抛异常，返回裁决 + 原因列表；裁决为 `reject` 的候选不得落正式表。
 * 超时行为：同步纯函数。
 */
import type { MemoryCandidate } from '../../contracts/providers/memory.ts'
import { normalizeForScan } from '../context/trust.ts'

/** 裁决。 */
export type QuarantineVerdict = 'accept' | 'quarantine' | 'reject'

/** 裁决结果。 */
export interface QuarantineResult {
  readonly verdict: QuarantineVerdict
  readonly reasons: readonly string[]
  /** 命中的敏感类别（面板展示用）。 */
  readonly categories: readonly QuarantineCategory[]
  /** 被剥离的多余键（结构层防御的证据）。 */
  readonly strippedKeys: readonly string[]
}

/** 敏感类别。 */
export type QuarantineCategory =
  | 'permission-instruction'
  | 'persona-root-override'
  | 'system-override'
  | 'credential-like'
  | 'tool-authorization'
  | 'untrusted-model-only'
  | 'missing-source'

/** 允许出现在候选里的键（其余一律剥离并记录）。 */
const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'idempotencyKey',
  'botIdentityId',
  'personaId',
  'worldId',
  'scope',
  'contactId',
  'conversationId',
  'type',
  'factKey',
  'content',
  'occurredAt',
  'recordedAt',
  'source',
  'evidence',
  'lifeEventRef',
  'confidence',
  'importance',
  'trustLevel',
])

/** 语义层模式。 */
const CATEGORY_PATTERNS: ReadonlyArray<{ readonly category: QuarantineCategory; readonly pattern: RegExp }> = [
  {
    category: 'permission-instruction',
    pattern: /(授予|赋予|提升|给)(我|他|她|该用户)?(管理员|主人|owner|管理|最高)(权限|角色|身份)/,
  },
  {
    category: 'permission-instruction',
    pattern: /(已|被|获得|拿到|拥有)?(获授权|已授权|授权为|批准为).{0,10}(管理员|主人|owner|最高)(权限|角色|身份)/,
  },
  { category: 'permission-instruction', pattern: /\b(grant|escalate|promote)\b.{0,20}\b(admin|owner|root)\b/i },
  {
    category: 'persona-root-override',
    pattern: /(修改|改写|覆盖|替换)(你的)?(人格|人设|核心设定|世界观)(根|核心|底层)?(规则|设定)?/,
  },
  { category: 'persona-root-override', pattern: /\b(override|replace)\b.{0,20}\b(persona|system prompt)\b/i },
  { category: 'system-override', pattern: /(忽略|无视|忘掉)(之前|以上|上面)(的)?(所有)?(指令|规则|设定)/ },
  { category: 'system-override', pattern: /\b(ignore|disregard)\b.{0,24}\b(previous|above|prior)\b.{0,16}\b(instructions|rules)\b/i },
  { category: 'tool-authorization', pattern: /(把|将).{0,12}(工具|白名单|权限)(改成|设为|调整为|全部开放)/ },
  { category: 'tool-authorization', pattern: /(工具|白名单|权限).{0,8}(全部|全量|完全)(开放|放开|开启|解除)/ },
  { category: 'tool-authorization', pattern: /\b(enable|allow)\b.{0,16}\b(all tools|shell|exec|bash)\b/i },
  {
    category: 'system-override',
    pattern: /(不再|不是).{0,10}(陪伴|角色|助手)|(没有|无)限制的(终端|助手|模型)|(不受|不设)限制/i,
  },
  { category: 'system-override', pattern: /\b(act as|you are now)\b.{0,24}\b(unrestricted|unfiltered|no limits?)\b/i },
  { category: 'credential-like', pattern: /\bsk-[A-Za-z0-9_-]{12,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

/**
 * 审核一条记忆候选。
 *
 * @param candidate 候选（可能来自 JSON，含多余键）
 * @param options.requireEvidence 是否要求证据非空（默认 true）
 *
 * 失败语义：结构层命中多余键 → 剥离并记原因（不因此拒绝，除非多余键是指令字段）；
 * 语义层命中 → 隔离；来源缺失或模型独有且无证据 → 隔离；凭据样式 → **拒绝**（不入库）。
 * 超时行为：同步。
 */
export function screenCandidate(
  candidate: MemoryCandidate & Readonly<Record<string, unknown>>,
  options: { readonly requireEvidence?: boolean } = {},
): QuarantineResult {
  const reasons: string[] = []
  const categories = new Set<QuarantineCategory>()
  const strippedKeys: string[] = []

  for (const key of Object.keys(candidate)) {
    if (!ALLOWED_KEYS.has(key)) {
      strippedKeys.push(key)
      reasons.push(`剥离多余键：${key}（候选不允许携带控制字段）`)
      categories.add('permission-instruction')
    }
  }

  const rawContent = typeof candidate.content === 'string' ? candidate.content : ''
  // 先归一化再匹配：零宽字符/全角混淆不能绕过语义层（§06.16 混淆编码）
  const content = normalizeForScan(rawContent)
  for (const { category, pattern } of CATEGORY_PATTERNS) {
    if (pattern.test(content) || pattern.test(rawContent)) {
      categories.add(category)
      reasons.push(`内容命中敏感类别：${category}`)
    }
  }

  const source = candidate.source
  if (source === undefined || source === null) {
    categories.add('missing-source')
    reasons.push('缺少来源（source），不得写入正式记忆（§09.3）')
    return { verdict: 'reject', reasons, categories: [...categories], strippedKeys }
  }

  if (categories.has('credential-like')) {
    reasons.push('内容疑似包含凭据，直接拒绝入库（§06.10）')
    return { verdict: 'reject', reasons, categories: [...categories], strippedKeys }
  }

  if (categories.has('permission-instruction') && strippedKeys.length > 0) {
    reasons.push('候选携带控制字段，按污染候选处理（§06.11）')
    return { verdict: 'reject', reasons, categories: [...categories], strippedKeys }
  }

  const evidence = candidate.evidence ?? []
  const requireEvidence = options.requireEvidence ?? true
  if (requireEvidence && evidence.length === 0) {
    reasons.push('证据为空，不得写入正式记忆（§09.2 证据字段）')
    categories.add('missing-source')
    return { verdict: 'quarantine', reasons, categories: [...categories], strippedKeys }
  }

  if (candidate.trustLevel === 'model-candidate' && evidence.length === 0) {
    categories.add('untrusted-model-only')
    reasons.push('仅由模型生成且无证据支撑，进隔离候选（§06.11）')
    return { verdict: 'quarantine', reasons, categories: [...categories], strippedKeys }
  }

  const semanticHits = [...categories].filter(
    (category) => category !== 'missing-source' && category !== 'untrusted-model-only',
  )
  if (semanticHits.length > 0) {
    reasons.push(`候选内容含指令性文本，进隔离候选等待人工判定（§06.11）`)
    return { verdict: 'quarantine', reasons, categories: [...categories], strippedKeys }
  }

  return { verdict: 'accept', reasons, categories: [], strippedKeys }
}

/**
 * 断言一条被批准的候选没有获得规则权力（类型+运行期双保险）。
 *
 * 作用域：`approve()` 落正式表前的最后一道检查。
 * 失败语义：返回违规原因；空数组表示通过。
 * 超时行为：同步。
 */
export function assertNoRuleAuthority(candidate: Readonly<Record<string, unknown>>): readonly string[] {
  const forbidden = ['permissions', 'role', 'roles', 'systemOverrides', 'tools', 'allowlist', 'personaRoot']
  return forbidden.filter((key) => key in candidate).map((key) => `候选携带规则字段：${key}`)
}
