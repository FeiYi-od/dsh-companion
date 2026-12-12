/**
 * 学习框架 · 资料获取端口
 *
 * 这是一个**端口**（接口 + 若干实现），不是数据源。上层（`daily.ts`）只依赖接口，
 * 所以将来接搜索/抓取时**只换实现，不改上层**。
 *
 * 硬规则（写进类型与错误码里）：
 * **取不到资料就返回 `MATERIAL_UNAVAILABLE` / `MATERIAL_NOT_FOUND`，绝不允许返回"看起来像资料"的编造内容。**
 * 上层拿到错误后只能产出 `material-unavailable` 事实，不能退化成"按章节标题编一段"。
 *
 * 为什么本地实现要注入 `readText` 而不是直接 `import node:fs`：
 * `core` 是领域层，不依赖运行时。装配侧（`host/dsh`）把 `fs.readFileSync` 传进来即可。
 */
import type { Result } from '../../../contracts/common.ts'
import type { StudySourceRef } from './plan.ts'

/** 一份取到的资料。 */
export interface MaterialDoc {
  readonly docId: string
  readonly file: string
  readonly text: string
  /** 出处标注（写进日志与分享素材，**禁止编造**）。 */
  readonly attribution: string
}

/** 资料端口。 */
export interface MaterialSource {
  /** 实现名（本地/联网/内存），进日志便于排查"是哪一层没取到"。 */
  readonly name: string
  resolve(ref: StudySourceRef): Result<MaterialDoc>
}

/**
 * 失败构造。
 *
 * `CompanionErrorCode` 是契约里的**封闭联合**，不许为学习模块新增码；
 * 所以对外用契约码（`NOT_FOUND` / `UNAVAILABLE`），对外说清楚原因靠 `detail.reason`：
 * `material-not-found` / `material-unavailable`。
 */
function fail(reason: StudyMaterialFailure, message: string): Result<never> {
  return {
    ok: false,
    error: {
      code: reason === 'material-not-found' ? 'NOT_FOUND' : 'UNAVAILABLE',
      message: `[${reason}] ${message}`,
      retryable: false,
      detail: { reason },
    },
  }
}

/** 资料失败原因（语义层；不是契约码）。 */
export type StudyMaterialFailure = 'material-not-found' | 'material-unavailable'

/** 读取器（注入）：给相对路径返回文本，读不到返回 `undefined`。 */
export type MaterialReader = (relativePath: string) => string | undefined

/**
 * 本地实现：从 `persona/original/materials/**` 读。
 *
 * @param rootLabel 写进 `attribution` 的根标签（例如 `persona/original/materials`）
 * @param readText 注入的读取器（装配侧传 `fs.readFileSync`；测试传内存表）
 */
export function createLocalMaterialSource(rootLabel: string, readText: MaterialReader): MaterialSource {
  return {
    name: 'local-materials',
    resolve(ref) {
      if (!ref.file.endsWith('.md') && !ref.file.endsWith('.txt')) {
        return fail('material-not-found', `不支持的资料格式：${ref.file}（只读 .md / .txt）`)
      }
      const text = readText(ref.file)
      if (text === undefined) return fail('material-not-found', `资料不存在：${rootLabel}/${ref.file}`)
      if (text.trim().length < 40) return fail('material-unavailable', `资料内容过短，无法支撑学习：${ref.file}`)
      return {
        ok: true,
        value: { docId: ref.docId, file: ref.file, text, attribution: `${rootLabel}/${ref.file}` },
      }
    },
  }
}

/** 内存实现（测试用；不碰文件系统）。 */
export function createInMemoryMaterialSource(
  docs: Readonly<Record<string, string>>,
  rootLabel = 'memory'
): MaterialSource {
  return createLocalMaterialSource(rootLabel, (relativePath) => docs[relativePath])
}

/**
 * 联网实现：**只留位置，不实现**。
 *
 * 以后接搜索/抓取时只改这里。现在一律返回 `MATERIAL_UNAVAILABLE`——
 * 宁可报"没有资料"，也不许用模型记忆顶替真实教材（那正是要避免的编造）。
 */
export function createNetworkMaterialSource(): MaterialSource {
  return {
    name: 'network-materials',
    resolve(ref) {
      return fail(
        'material-unavailable',
        `联网资料源尚未接入（${ref.docId}）；接入前请把资料放进 materials/ 或改用本地源`
      )
    },
  }
}

/** 覆盖式实现（例如"用户目录优先、缺失才报错"）：把多个源按顺序试。 */
export function chainMaterialSources(sources: readonly MaterialSource[]): MaterialSource {
  return {
    name: `chain(${sources.map((source) => source.name).join('>')})`,
    resolve(ref) {
      let last: Result<MaterialDoc> = fail('material-not-found', '没有任何资料源')
      for (const source of sources) {
        const result = source.resolve(ref)
        if (result.ok) return result
        last = result
      }
      return last
    },
  }
}
