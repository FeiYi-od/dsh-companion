import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

/** Severity buckets kept intentionally small so the host panel can reason about them. */
export type AnomalySeverity = 'low' | 'medium' | 'high'
/** Lifecycle of an aggregated incident row. */
export type IncidentStatus = 'open' | 'diagnosed' | 'resolved' | 'ignored'
/** Stable failure families emitted by the diagnosis step. */
export type DiagnosisCategory = 'video-pipeline' | 'platform-browse' | 'storage-db' | 'clock-drift' | 'model-endpoint' | 'sandbox' | 'unknown'
/** How risky the recommended action is for the local host. */
export type RiskLevel = 'low' | 'medium' | 'high'
/** Outcome of an isolated repair trial. */
export type RepairStatus = 'verified' | 'rolled_back' | 'rejected'

/** Raw anomaly report accepted from any host subsystem; every field is scrubbed before storage. */
export interface AnomalyInput {
  readonly module?: string
  readonly code?: string
  readonly message?: string
  readonly severity?: string
}

/** Structured diagnosis persisted alongside the incident. */
export interface MaintenanceDiagnosis {
  readonly incidentId: string
  readonly category: DiagnosisCategory
  readonly likelyCause: string
  readonly recommendedAction: string
  readonly autoFixable: boolean
  readonly riskLevel: RiskLevel
  readonly diagnosedAt: number
}

/** Aggregated incident returned by listIncidents. */
export interface MaintenanceIncident {
  readonly incidentId: string
  readonly fingerprint: string
  readonly module: string
  readonly code: string
  readonly severity: AnomalySeverity
  readonly sampleMessage: string
  readonly count: number
  readonly firstSeenAt: number
  readonly lastSeenAt: number
  readonly status: IncidentStatus
  readonly diagnosis?: MaintenanceDiagnosis
}

/** Repair trial record returned by listRepairs/summary. */
export interface MaintenanceRepair {
  readonly repairId: string
  readonly incidentId: string
  readonly targetRelPath: string
  readonly status: RepairStatus
  readonly summary: string
  readonly testOutput?: string
  readonly backupSha256?: string
  readonly patchedSha256?: string
  readonly rolledBack: boolean
  readonly createdAt: number
  readonly finishedAt?: number
}

/** Input for an isolated, sandboxed repair trial. */
export interface RepairTrialInput {
  readonly incidentId: string
  readonly sandboxRoot: string
  readonly relPath: string
  readonly patchText: string
  readonly verify: (ctx: { readonly sandboxRoot: string; readonly filePath: string }) => Promise<{ readonly ok: boolean; readonly output: string }>
}

/** Outcome of an isolated repair trial, including explicit rollback confirmation. */
export interface RepairTrialResult {
  readonly repairId: string
  readonly incidentId: string
  readonly targetRelPath: string
  readonly status: RepairStatus
  readonly summary: string
  readonly rolledBack: boolean
  readonly restoredVerified: boolean
  readonly testOutput: string
  readonly backupSha256?: string
  readonly patchedSha256?: string
  readonly reason?: string
}

/** Aggregate view consumed by the host panel and runtimeDoctor. */
export interface MaintenanceSummary {
  readonly openCount: number
  readonly diagnosedCount: number
  readonly verifiedRepairs: number
  readonly rolledBackRepairs: number
  readonly recentIncidents: readonly MaintenanceIncident[]
  readonly recentRepairs: readonly MaintenanceRepair[]
}

export interface SelfMaintenanceOptions {
  readonly db: DatabaseSync
  readonly now?: () => number
  readonly workspaceRoot?: string
}

const SEVERITIES: readonly AnomalySeverity[] = ['low', 'medium', 'high']
const INCIDENT_STATUSES: readonly IncidentStatus[] = ['open', 'diagnosed', 'resolved', 'ignored']
const PATCH_LIMIT_BYTES = 256 * 1024
const SAMPLE_LIMIT = 280
const OUTPUT_LIMIT = 2_000
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 500

const BLOCKED_SEGMENTS = new Set(['node_modules', '.git', 'config', 'data', 'credentials', 'secrets'])
const BLOCKED_NAMES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', '.env'])
const BLOCKED_SUFFIXES: readonly string[] = ['.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3', '.pem', '.key', '.p12', '.env']

const SCHEMA = `
CREATE TABLE IF NOT EXISTS companion_maintenance_incidents (
  incident_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  module TEXT NOT NULL,
  code TEXT NOT NULL,
  severity TEXT NOT NULL,
  sample_message TEXT NOT NULL,
  count INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  diagnosis_json TEXT
);
CREATE TABLE IF NOT EXISTS companion_maintenance_repairs (
  repair_id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  target_rel_path TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  test_output TEXT,
  backup_sha256 TEXT,
  patched_sha256 TEXT,
  rolled_back INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);`

interface IncidentRow {
  readonly incident_id: string
  readonly fingerprint: string
  readonly module: string
  readonly code: string
  readonly severity: string
  readonly sample_message: string
  readonly count: number
  readonly first_seen_at: number
  readonly last_seen_at: number
  readonly status: string
  readonly diagnosis_json: string | null
}

interface RepairRow {
  readonly repair_id: string
  readonly incident_id: string
  readonly target_rel_path: string
  readonly status: string
  readonly summary: string
  readonly test_output: string | null
  readonly backup_sha256: string | null
  readonly patched_sha256: string | null
  readonly rolled_back: number
  readonly created_at: number
  readonly finished_at: number | null
}

/** Redaction rules applied before anything touches the ledger. Order matters: containers first, ids last. */
const REDACTION_RULES: readonly (readonly [RegExp, string])[] = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/giu, '<url>'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/gu, '<ip>'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '<email>'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/gu, '<secret>'],
  [/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '<secret>'],
  [/((?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|cookie|set-cookie|secret|password|passwd|pwd|api[_-]?key|apikey|authorization|session(?:[_-]?id)?|signature)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&"']+)/giu, '$1<secret>'],
  [/(?:[A-Za-z]:\\|\\\\)[^\s"'`<>]+/gu, '<path>'],
  [/(?<![\w.])(?:\/[\w.@+-]+){2,}\/?/gu, '<path>'],
  [/\b\d{5,}\b/gu, '<id>'],
  [/\s+/gu, ' '],
]

const sanitizeText = (input: unknown, limit: number): string => {
  const raw = typeof input === 'string' ? input : ''
  let text = raw
  for (const [pattern, replacement] of REDACTION_RULES) text = text.replace(pattern, replacement)
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed
}

const cleanIdentifier = (input: unknown, fallback: string): string => {
  const raw = typeof input === 'string' ? input.trim() : ''
  const cleaned = raw.replace(/[^A-Za-z0-9_.:/-]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 64)
  return cleaned === '' ? fallback : cleaned
}

const normalizeSeverity = (input: unknown): AnomalySeverity => {
  if (typeof input !== 'string') return 'medium'
  const lower = input.trim().toLowerCase()
  if ((SEVERITIES as readonly string[]).includes(lower)) return lower as AnomalySeverity
  if (lower === 'info' || lower === 'debug' || lower === 'trace') return 'low'
  if (lower === 'warn' || lower === 'warning') return 'medium'
  if (lower === 'error' || lower === 'fatal' || lower === 'critical' || lower === 'emergency') return 'high'
  return 'medium'
}

const maxSeverity = (left: AnomalySeverity, right: AnomalySeverity): AnomalySeverity => {
  const rank = (value: AnomalySeverity): number => SEVERITIES.indexOf(value)
  return rank(left) >= rank(right) ? left : right
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

interface DiagnosisRule {
  readonly category: DiagnosisCategory
  readonly pattern: RegExp
  readonly likelyCause: string
  readonly recommendedAction: string
  readonly autoFixable: boolean
  readonly riskLevel: RiskLevel
}

const DIAGNOSIS_RULES: readonly DiagnosisRule[] = [
  {
    category: 'clock-drift',
    pattern: /clock|drift|skew|ntp|时钟|时间偏移/u,
    likelyCause: '本地时钟与世界时钟的偏移超出了容忍阈值',
    recommendedAction: '先校正系统时间同步，再重新对齐世界时钟并复检偏差',
    autoFixable: true,
    riskLevel: 'low',
  },
  {
    category: 'storage-db',
    pattern: /sqlite|database|db[_-]|_db\b|storage|disk|enospc|corrupt|\bwal\b|sql|数据库|磁盘/u,
    likelyCause: '本地持久化层异常：数据库文件损坏、锁等待或磁盘写入受限',
    recommendedAction: '先备份数据库并执行完整性校验，确认磁盘余量后重建索引并重开连接',
    autoFixable: true,
    riskLevel: 'medium',
  },
  {
    category: 'video-pipeline',
    pattern: /video|ffmpeg|transcod|codec|frame|\bstream\b|\bstream[_-]|pipeline|render|视频|解码/u,
    likelyCause: '视频处理流水线超时或解码环节阻塞，任务未在预期时间内收敛',
    recommendedAction: '在隔离副本中重跑视频任务并放宽超时，确认转码器可用后重启流水线',
    autoFixable: true,
    riskLevel: 'medium',
  },
  {
    category: 'platform-browse',
    pattern: /browse|platform|risk|captcha|rate[_-]?limit|too[_-]?many|429|login|cookie|credential|风控|验证码|限流|平台/u,
    likelyCause: '平台侧风控或会话失效拦截了自动浏览请求',
    recommendedAction: '降低请求频率并暂停自动浏览，待人工完成平台验证后再恢复',
    autoFixable: false,
    riskLevel: 'high',
  },
  {
    category: 'model-endpoint',
    pattern: /model|llm|endpoint|provider|openai|anthropic|gemini|gateway|upstream|completion|inference|5\d\d|模型|上游/u,
    likelyCause: '模型端点返回服务端错误或上游网关不可用',
    recommendedAction: '切换备用端点并退避重试，核对额度与端点健康后再恢复调用',
    autoFixable: false,
    riskLevel: 'medium',
  },
  {
    category: 'sandbox',
    pattern: /sandbox|repair|patch|permission|eacces|eperm|enoent|escape|symlink|隔离|沙箱|修复/u,
    likelyCause: '隔离沙箱内的写入、路径校验或权限检查拒绝了本次操作',
    recommendedAction: '核对沙箱根目录与白名单路径，仅对允许的应用文件重试隔离试跑',
    autoFixable: true,
    riskLevel: 'high',
  },
]

const UNKNOWN_DIAGNOSIS = {
  likelyCause: '脱敏摘要不足以定位根因',
  recommendedAction: '补充一条带模块与错误码的复核记录，再触发自动诊断',
  autoFixable: false,
  riskLevel: 'medium' as RiskLevel,
}

type TargetResolution =
  | { readonly ok: true; readonly root: string; readonly filePath: string; readonly normalizedRel: string }
  | { readonly ok: false; readonly reason: string; readonly message: string }

const reject = (reason: string, message: string): TargetResolution => ({ ok: false, reason, message })

/** Resolve a sandbox-relative path, rejecting traversal, absolute paths, symlink escapes and blocked targets. */
const resolveSandboxTarget = (sandboxRoot: unknown, relPath: unknown): TargetResolution => {
  if (typeof sandboxRoot !== 'string' || sandboxRoot.trim() === '') return reject('SANDBOX_ROOT_INVALID', '沙箱根目录无效')
  if (typeof relPath !== 'string' || relPath.trim() === '') return reject('PATH_EMPTY', '目标相对路径为空')
  if (relPath.includes('\0')) return reject('PATH_INVALID', '目标路径包含非法字符')
  if (isAbsolute(relPath) || /^[A-Za-z]:/u.test(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    return reject('PATH_ABSOLUTE', '拒绝绝对路径')
  }
  const segments = relPath.split(/[\\/]+/u).filter((item) => item !== '' && item !== '.')
  if (segments.length === 0) return reject('PATH_EMPTY', '目标相对路径为空')
  for (const segment of segments) {
    if (segment === '..') return reject('PATH_TRAVERSAL', '拒绝路径穿越')
    const lower = segment.toLowerCase()
    if (BLOCKED_SEGMENTS.has(lower) || BLOCKED_NAMES.has(lower) || lower.startsWith('.env')
      || BLOCKED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
      return reject('PATH_BLOCKED', '命中禁止修改的敏感路径黑名单')
    }
  }
  let root: string
  try {
    root = realpathSync(resolve(sandboxRoot))
    if (!statSync(root).isDirectory()) return reject('SANDBOX_ROOT_NOT_DIRECTORY', '沙箱根目录不是目录')
  } catch {
    return reject('SANDBOX_ROOT_MISSING', '沙箱根目录不存在')
  }
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  const filePath = resolve(root, segments.join(sep))
  if (filePath === root || !filePath.startsWith(prefix)) return reject('PATH_ESCAPE', '目标路径越出沙箱根目录')
  let cursor = root
  for (const segment of segments) {
    cursor = join(cursor, segment)
    if (!existsSync(cursor)) break
    try {
      if (lstatSync(cursor).isSymbolicLink()) return reject('PATH_SYMLINK', '拒绝经由符号链接访问')
    } catch {
      return reject('PATH_INVALID', '目标路径状态不可读')
    }
  }
  if (existsSync(filePath)) {
    try {
      const real = realpathSync(filePath)
      if (real !== filePath && !real.startsWith(prefix)) return reject('PATH_SYMLINK', '拒绝经由符号链接访问')
    } catch {
      return reject('PATH_INVALID', '目标路径真实位置解析失败')
    }
  }
  return { ok: true, root, filePath, normalizedRel: segments.join('/') }
}

const parseDiagnosis = (raw: string | null): MaintenanceDiagnosis | undefined => {
  if (typeof raw !== 'string' || raw === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as MaintenanceDiagnosis
  } catch {
    return undefined
  }
}

const toIncident = (row: IncidentRow): MaintenanceIncident => {
  const diagnosis = parseDiagnosis(row.diagnosis_json)
  const status = (INCIDENT_STATUSES as readonly string[]).includes(row.status) ? (row.status as IncidentStatus) : 'open'
  const severity = SEVERITIES.includes(row.severity as AnomalySeverity) ? (row.severity as AnomalySeverity) : 'medium'
  return {
    incidentId: row.incident_id,
    fingerprint: row.fingerprint,
    module: row.module,
    code: row.code,
    severity,
    sampleMessage: row.sample_message,
    count: Number(row.count),
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    status,
    ...(diagnosis === undefined ? {} : { diagnosis }),
  }
}

const toRepair = (row: RepairRow): MaintenanceRepair => ({
  repairId: row.repair_id,
  incidentId: row.incident_id,
  targetRelPath: row.target_rel_path,
  status: row.status as RepairStatus,
  summary: row.summary,
  ...(row.test_output === null ? {} : { testOutput: row.test_output }),
  ...(row.backup_sha256 === null ? {} : { backupSha256: row.backup_sha256 }),
  ...(row.patched_sha256 === null ? {} : { patchedSha256: row.patched_sha256 }),
  rolledBack: Number(row.rolled_back) === 1,
  createdAt: Number(row.created_at),
  ...(row.finished_at === null ? {} : { finishedAt: Number(row.finished_at) }),
})

/**
 * Creates the self-maintenance service: redacted anomaly aggregation, structured diagnosis,
 * isolated repair trials with automatic byte-exact rollback, and an aggregate summary view.
 */
export function createSelfMaintenance(options: SelfMaintenanceOptions) {
  const { db, now = Date.now, workspaceRoot } = options
  db.exec(SCHEMA)

  const selectByFingerprint = db.prepare('SELECT * FROM companion_maintenance_incidents WHERE fingerprint = ?')
  const selectById = db.prepare('SELECT * FROM companion_maintenance_incidents WHERE incident_id = ?')
  const insertIncident = db.prepare(`INSERT INTO companion_maintenance_incidents
    (incident_id, fingerprint, module, code, severity, sample_message, count, first_seen_at, last_seen_at, status, diagnosis_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
  const bumpIncident = db.prepare(`UPDATE companion_maintenance_incidents
    SET count = ?, last_seen_at = ?, severity = ?,
        status = CASE WHEN status='resolved' THEN 'open' ELSE status END WHERE incident_id = ?`)
  const updateStatus = db.prepare('UPDATE companion_maintenance_incidents SET status = ? WHERE incident_id = ?')
  const updateDiagnosis = db.prepare(`UPDATE companion_maintenance_incidents
    SET diagnosis_json = ?, status = CASE WHEN status IN ('resolved', 'ignored') THEN status ELSE 'diagnosed' END
    WHERE incident_id = ?`)
  const resolveOnRepair = db.prepare(`UPDATE companion_maintenance_incidents
    SET status = 'resolved' WHERE incident_id = ? AND status NOT IN ('resolved', 'ignored')`)
  const insertRepair = db.prepare(`INSERT INTO companion_maintenance_repairs
    (repair_id, incident_id, target_rel_path, status, summary, test_output, backup_sha256, patched_sha256, rolled_back, created_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const countIncidents = db.prepare('SELECT COUNT(*) AS n FROM companion_maintenance_incidents WHERE status IN (?, ?)')
  const countDiagnosed = db.prepare('SELECT COUNT(*) AS n FROM companion_maintenance_incidents WHERE diagnosis_json IS NOT NULL')
  const countRepairs = db.prepare('SELECT COUNT(*) AS n FROM companion_maintenance_repairs WHERE status = ?')

  const countOf = (statement: ReturnType<DatabaseSync['prepare']>, params: readonly (string | number | null)[]): number => {
    const row = statement.get(...params) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  /** Record an anomaly; identical fingerprints aggregate instead of flooding the ledger. */
  const recordAnomaly = (input: AnomalyInput): MaintenanceIncident => {
    const source: AnomalyInput = typeof input === 'object' && input !== null ? input : {}
    const module = cleanIdentifier(source.module, 'unknown').toLowerCase()
    const code = cleanIdentifier(source.code, 'unknown').toUpperCase()
    const severity = normalizeSeverity(source.severity)
    const sampleMessage = sanitizeText(source.message, SAMPLE_LIMIT)
    const digest = createHash('sha256').update(`${module}|${code}|${sampleMessage.toLowerCase()}`, 'utf8').digest('hex')
    const fingerprint = `fp_${digest.slice(0, 40)}`
    const incidentId = `inc_${digest.slice(0, 16)}`
    const stamp = now()
    const existing = selectByFingerprint.get(fingerprint) as IncidentRow | undefined
    if (existing !== undefined) {
      const nextSeverity = maxSeverity(toIncident(existing).severity, severity)
      bumpIncident.run(Number(existing.count) + 1, stamp, nextSeverity, existing.incident_id)
      const updated = selectById.get(existing.incident_id) as IncidentRow | undefined
      return updated === undefined ? toIncident(existing) : toIncident(updated)
    }
    insertIncident.run(incidentId, fingerprint, module, code, severity, sampleMessage, 1, stamp, stamp, 'open')
    const created = selectById.get(incidentId) as IncidentRow | undefined
    if (created === undefined) {
      return {
        incidentId,
        fingerprint,
        module,
        code,
        severity,
        sampleMessage,
        count: 1,
        firstSeenAt: stamp,
        lastSeenAt: stamp,
        status: 'open',
      }
    }
    return toIncident(created)
  }

  /** Newest incidents first; optionally filtered by lifecycle status. */
  const listIncidents = (query: { readonly status?: string; readonly limit?: number } = {}): readonly MaintenanceIncident[] => {
    const limit = Number.isSafeInteger(query.limit) && (query.limit ?? 0) > 0
      ? Math.min(query.limit as number, MAX_LIST_LIMIT)
      : DEFAULT_LIST_LIMIT
    const status = typeof query.status === 'string' && (INCIDENT_STATUSES as readonly string[]).includes(query.status)
      ? query.status
      : undefined
    const rows = status === undefined
      ? db.prepare('SELECT * FROM companion_maintenance_incidents ORDER BY last_seen_at DESC, count DESC LIMIT ?').all(limit)
      : db.prepare('SELECT * FROM companion_maintenance_incidents WHERE status = ? ORDER BY last_seen_at DESC, count DESC LIMIT ?').all(status, limit)
    return (rows as unknown as IncidentRow[]).map(toIncident)
  }

  /** Move an incident between lifecycle statuses; returns false for unknown ids or illegal statuses. */
  const updateIncidentStatus = (incidentId: string, status: string): boolean => {
    if (typeof incidentId !== 'string' || incidentId === '') return false
    if (!(INCIDENT_STATUSES as readonly string[]).includes(status)) return false
    const result = updateStatus.run(status, incidentId)
    return Number(result.changes) > 0
  }

  /** Diagnose an incident from its module/code/redacted summary and persist the diagnosis. */
  const diagnoseIncident = (incidentId: string): MaintenanceDiagnosis | undefined => {
    if (typeof incidentId !== 'string' || incidentId === '') return undefined
    const row = selectById.get(incidentId) as IncidentRow | undefined
    if (row === undefined) return undefined
    const haystack = `${row.module} ${row.code} ${row.sample_message}`.toLowerCase()
    const rule = DIAGNOSIS_RULES.find((item) => item.pattern.test(haystack))
    const diagnosis: MaintenanceDiagnosis = rule === undefined
      ? {
        incidentId,
        category: 'unknown',
        likelyCause: UNKNOWN_DIAGNOSIS.likelyCause,
        recommendedAction: UNKNOWN_DIAGNOSIS.recommendedAction,
        autoFixable: UNKNOWN_DIAGNOSIS.autoFixable,
        riskLevel: UNKNOWN_DIAGNOSIS.riskLevel,
        diagnosedAt: now(),
      }
      : {
        incidentId,
        category: rule.category,
        likelyCause: rule.likelyCause,
        recommendedAction: rule.recommendedAction,
        autoFixable: rule.autoFixable,
        riskLevel: rule.riskLevel,
        diagnosedAt: now(),
      }
    updateDiagnosis.run(JSON.stringify(diagnosis), incidentId)
    return diagnosis
  }

  /**
   * Run a repair inside an isolated sandbox: validate the target, back up the original bytes,
   * apply the patch, run the caller's verification, and roll back byte-exactly on any failure.
   */
  const runIsolatedRepairTrial = async (input: RepairTrialInput): Promise<RepairTrialResult> => {
    const createdAt = now()
    const repairId = `rep_${randomUUID()}`
    const safe = typeof input === 'object' && input !== null ? input : ({} as Partial<RepairTrialInput>)
    const incidentId = typeof safe.incidentId === 'string' && safe.incidentId.trim() !== ''
      ? safe.incidentId.trim().slice(0, 120)
      : 'unknown'
    const rawRelPath = typeof safe.relPath === 'string' ? safe.relPath : ''
    let targetRel = rawRelPath.slice(0, 200)

    const finish = (result: Omit<RepairTrialResult, 'repairId' | 'incidentId' | 'testOutput'> & { readonly testOutput?: string; readonly rolledBackFlag: boolean }): RepairTrialResult => {
      const testOutput = result.testOutput ?? ''
      insertRepair.run(
        repairId,
        incidentId,
        targetRel,
        result.status,
        result.summary,
        testOutput === '' ? null : testOutput,
        result.backupSha256 ?? null,
        result.patchedSha256 ?? null,
        result.rolledBackFlag ? 1 : 0,
        createdAt,
        now(),
      )
      return {
        repairId,
        incidentId,
        targetRelPath: targetRel,
        status: result.status,
        summary: result.summary,
        rolledBack: result.rolledBack,
        restoredVerified: result.restoredVerified,
        testOutput,
        ...(result.backupSha256 === undefined ? {} : { backupSha256: result.backupSha256 }),
        ...(result.patchedSha256 === undefined ? {} : { patchedSha256: result.patchedSha256 }),
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      }
    }

    const blocked = (reason: string, summary: string): RepairTrialResult => finish({
      targetRelPath: targetRel,
      status: 'rejected',
      summary,
      rolledBack: false,
      restoredVerified: false,
      reason,
      rolledBackFlag: false,
    })

    if (typeof safe.patchText !== 'string') return blocked('PATCH_INVALID', '补丁内容必须是文本')
    const patchBytes = Buffer.byteLength(safe.patchText, 'utf8')
    if (patchBytes === 0) return blocked('PATCH_EMPTY', '补丁内容为空，拒绝空试跑')
    if (patchBytes > PATCH_LIMIT_BYTES) {
      return blocked('PATCH_TOO_LARGE', `补丁体积 ${patchBytes} 字节超过上限 ${PATCH_LIMIT_BYTES} 字节`)
    }
    if (typeof safe.verify !== 'function') return blocked('VERIFY_REQUIRED', '缺少自动测试验证回调，拒绝盲改')
    const rawSandboxRoot = typeof safe.sandboxRoot === 'string' && safe.sandboxRoot.trim() !== '' ? safe.sandboxRoot : workspaceRoot
    const sandboxRoot = rawSandboxRoot !== undefined && workspaceRoot !== undefined && !isAbsolute(rawSandboxRoot)
      ? resolve(workspaceRoot, rawSandboxRoot)
      : rawSandboxRoot
    const target = resolveSandboxTarget(sandboxRoot, rawRelPath)
    if (!target.ok) return blocked(target.reason, target.message)
    targetRel = target.normalizedRel

    let original: Buffer
    try {
      const stat = lstatSync(target.filePath)
      if (stat.isSymbolicLink()) return blocked('PATH_SYMLINK', '目标文件是符号链接，已拒绝修改')
      if (!stat.isFile()) return blocked('TARGET_NOT_FILE', '目标路径不是普通文件')
      original = readFileSync(target.filePath)
    } catch {
      return blocked('TARGET_MISSING', '目标文件不存在或不可读')
    }
    const backupSha256 = sha256(original)

    let patchedSha256: string
    try {
      writeFileSync(target.filePath, safe.patchText, 'utf8')
      patchedSha256 = sha256(readFileSync(target.filePath))
    } catch {
      try { writeFileSync(target.filePath, original) } catch { /* 无法写入时保持原文件不变 */ }
      return blocked('PATCH_WRITE_FAILED', '补丁写入失败，已放弃本次试跑')
    }

    let verified = false
    let testOutput = ''
    let failureReason = ''
    try {
      const outcome = await safe.verify({ sandboxRoot: target.root, filePath: target.filePath })
      verified = outcome !== null && typeof outcome === 'object' && outcome.ok === true
      testOutput = sanitizeText(typeof outcome?.output === 'string' ? outcome.output : '', OUTPUT_LIMIT)
      if (!verified) failureReason = 'VERIFY_FAILED'
    } catch (error) {
      const label = error instanceof Error ? `${error.name} ${error.message}` : 'unknown error'
      testOutput = sanitizeText(label, OUTPUT_LIMIT)
      failureReason = 'VERIFY_THREW'
    }

    if (verified) {
      const summary = `隔离试跑通过，补丁已保留：${targetRel}`
      try { resolveOnRepair.run(incidentId) } catch { /* 事件台账不可写时不影响试跑结论 */ }
      return finish({
        targetRelPath: targetRel,
        status: 'verified',
        summary,
        rolledBack: false,
        restoredVerified: false,
        testOutput,
        backupSha256,
        patchedSha256,
        rolledBackFlag: false,
      })
    }

    // 自动回滚：把原始字节逐字节写回，并对恢复后的文件二次校验 SHA-256。
    let restoredVerified = false
    for (let attempt = 0; attempt < 2 && !restoredVerified; attempt++) {
      try {
        writeFileSync(target.filePath, original)
        restoredVerified = sha256(readFileSync(target.filePath)) === backupSha256
      } catch {
        restoredVerified = false
      }
    }
    const summary = restoredVerified
      ? `自动测试未通过（${failureReason}），已回滚到原始内容并通过 SHA-256 校验：${targetRel}`
      : `自动测试未通过（${failureReason}），回滚后校验未通过，需人工介入：${targetRel}`
    return finish({
      targetRelPath: targetRel,
      status: 'rolled_back',
      summary,
      rolledBack: true,
      restoredVerified,
      testOutput,
      backupSha256,
      patchedSha256,
      reason: restoredVerified ? failureReason : `${failureReason}_RESTORE_UNVERIFIED`,
      rolledBackFlag: true,
    })
  }

  const listRepairs = (limit = 5): readonly MaintenanceRepair[] => {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIST_LIMIT) : 5
    const rows = db.prepare('SELECT * FROM companion_maintenance_repairs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(safeLimit)
    return (rows as unknown as RepairRow[]).map(toRepair)
  }

  /** Aggregate counters plus the newest incidents/repairs for the host panel and runtimeDoctor. */
  const summary = (): MaintenanceSummary => ({
    openCount: countOf(countIncidents, ['open', 'diagnosed']),
    diagnosedCount: countOf(countDiagnosed, []),
    verifiedRepairs: countOf(countRepairs, ['verified']),
    rolledBackRepairs: countOf(countRepairs, ['rolled_back']),
    recentIncidents: listIncidents({ limit: 5 }),
    recentRepairs: listRepairs(5),
  })

  return {
    recordAnomaly,
    listIncidents,
    updateIncidentStatus,
    diagnoseIncident,
    runIsolatedRepairTrial,
    listRepairs,
    summary,
  }
}
