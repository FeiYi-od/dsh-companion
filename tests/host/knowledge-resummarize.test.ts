import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'

import {
  handlePanelRequest, PANEL_ROUTES, type PanelApi, type PanelRequest, type PanelResponse,
} from '../../src/host/dsh/client-routes.ts'
import { createContentKnowledgeArchiver } from '../../src/host/dsh/content-knowledge-archive.ts'
import { createKnowledgeRecall } from '../../src/host/dsh/knowledge-recall.ts'
import { createKnowledgeStore } from '../../src/host/dsh/knowledge-store.ts'
import type { UnderstoodVideo } from '../../src/host/dsh/video-understanding.ts'

/*
 * A6（2026-11-19）：`knowledge.resummarize` 的行为。
 *
 * 这里**不**装配整个插件（`composeCompanion` 需要宿主上下文），而是把面板路由
 * 直接接到一个最小的 `PanelApi.knowledge` 上 —— 验的是「路由 → 服务 → 存储」
 * 这条链的形状与拒绝语义，不是渲染。
 *
 * 覆盖点：
 *   ① 文档不存在 / 不是 B 站视频 → INVALID_ARGUMENT（不耗一次抓取）；
 *   ② 成功重录 → 质量升级，且 `recallCount` 这类统计**保留**（docId 不变）；
 *   ③ 失败 → 写 `retryAfterMs` 冷却 + BACKEND_ERROR；
 *   ④ 冷却期内 → RATE_LIMITED（不重复打后端）；
 *   ⑤ GET 打在写路由上 → 405（方法闸门）。
 */

const at = '2030-06-07T08:09:10.000Z'
const bvid = 'BV1xx411c7mD'
const fallbackBv = 'BV1yy411c7mE'
const cooldownBv = 'BV1zz411c7mF'

/** 一份降级质量的视频文档（`archiveVideoSummary` 遇到 metadata-fallback 会这样写）。 */
function fallbackVideo(id: string, quality: 'fallback' | 'medium' = 'fallback'): UnderstoodVideo {
  return {
    platform: 'bilibili',
    bvid: id,
    url: `https://www.bilibili.com/video/${id}/`,
    title: `降级样例 ${id}`,
    author: '示例作者',
    mode: 'metadata-fallback',
    modeLabel: '标题摘要（降级）',
    subtitleUsed: false,
    visionUsed: false,
    watchedAt: at,
    summary: '这一段只有标题和简介，没有真正的字幕内容。',
    keyPoints: ['只有标题。'],
  }
}

function upgradedVideo(id: string): UnderstoodVideo {
  return {
    platform: 'bilibili',
    bvid: id,
    url: `https://www.bilibili.com/video/${id}/`,
    title: `完整样例 ${id}`,
    author: '示例作者',
    mode: 'subtitle-llm',
    modeLabel: '完整字幕总结',
    subtitleUsed: true,
    visionUsed: false,
    watchedAt: at,
    summary: '滑轮组的机械利益等于承重绳段数，动滑轮越多所需拉力越小，但绳长要相应加长。',
    keyPoints: ['机械利益等于承重绳段数。', '动滑轮越多所需拉力越小。', '绳长随绳段数线性增长。'],
  }
}

async function setup(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-knowledge-resummarize-'))
  const store = createKnowledgeStore({ dataDir })
  const recall = createKnowledgeRecall({ store })
  t.after(async () => {
    await setImmediate()
    await store.readSnapshot() // 等召回器把回执写完再删临时目录。
    await rm(dataDir, { recursive: true, force: true })
  })
  const archive = createContentKnowledgeArchiver({ store, refresh: recall.refresh, now: () => Date.parse(at) })

  let clock = Date.parse(at)
  /**
   * 视频理解桩：默认成功。
   *
   * `failNext` 是**一次性**开关 —— 设计上要能测到「失败 → 冷却 → 过期后重试成功」，
   * 所以失败必须是可恢复的，不能把这个 bvid 永久钉死在失败上。
   */
  let failNext = false
  const understand = t.mock.fn(async (target: string, _options?: { recordWatch?: boolean; fallbackTitle?: string }) => {
    void _options
    if (failNext) {
      failNext = false
      return undefined
    }
    return upgradedVideo(target)
  })

  const fail = (code: string, message: string) => ({ ok: false as const, error: { code, message } })

  const resummarize = async (input: { readonly docId: string }) => {
    const docs = await store.listDocs()
    const doc = docs.find((item) => item.docId === input.docId)
    if (doc === undefined) return fail('INVALID_ARGUMENT', '未找到这份资料')
    const id = doc.bvid ?? /BV[1-9A-HJ-NP-Za-km-z]{10}/u.exec(doc.source)?.[0]
    if (id === undefined || id === '') {
      return fail('INVALID_ARGUMENT', '只有 B 站视频资料可以重录总结')
    }
    if ((doc.retryAfterMs ?? 0) > clock) {
      return fail('RATE_LIMITED', '冷却中')
    }
    const understood = await understand(id, { recordWatch: false, fallbackTitle: doc.title })
    if (understood === undefined) {
      await store.upsertDoc({ ...doc, retryAfterMs: clock + 30 * 60_000 })
      return fail('BACKEND_ERROR', '这次没能重新拿到视频内容')
    }
    const archived = await archive.archiveVideoSummary(understood, { replaceExisting: true })
    await recall.refresh()
    const updated = (await store.listDocs()).find((item) => item.docId === (archived.docIds[0] ?? doc.docId))
    return {
      ok: true as const,
      value: {
        docId: archived.docIds[0] ?? doc.docId,
        mode: understood.mode,
        modeLabel: understood.modeLabel,
        summaryQuality: updated?.summaryQuality ?? (understood.mode === 'metadata-fallback' ? 'fallback' : 'medium'),
        doc: updated,
      },
    }
  }

  const api = {
    knowledge: {
      list: () => store.listDocs().then((docs) => ({ ok: true, value: { docs } })),
      resummarize,
    },
  } as unknown as PanelApi

  return {
    store, archive, recall, api, understand,
    advanceClock: (ms: number) => { clock += ms },
    /** 让**下一次**视频理解失败（一次性）。 */
    failNextUnderstand: () => { failNext = true },
    request: (request: PanelRequest): Promise<PanelResponse> => handlePanelRequest(request, {
      api,
      auth: {
        allowedOrigins: [],
        // 写路由要求 owner / panel_admin，这里给一个主人会话；
        // 方法闸门（GET → 405）在角色检查**之前**，所以 405 的用例不受影响。
        roleOfSession: (sessionId) => (sessionId === OWNER_SESSION ? 'owner' : undefined),
      },
      timeoutMs: 5_000,
    }),
  }
}

/** 面板请求的默认形状：同源 HTTP + 写操作带双提交 CSRF。 */
const OWNER_SESSION = 'panel-owner-session'
function panelRequest(overrides: Partial<PanelRequest> & { path: string }): PanelRequest {
  return {
    channel: 'http',
    method: 'POST',
    headers: {},
    sessionId: OWNER_SESSION,
    // 知识库正文类端点（含重录）要求「已验证的宿主会话」，不是普通 cookie 会话。
    sessionSource: 'host-verified',
    csrfCookie: 'csrf-token-fixture',
    csrfHeader: 'csrf-token-fixture',
    ...overrides,
  }
}

const bodyOf = (response: PanelResponse): Record<string, unknown> =>
  typeof response.body === 'object' && response.body !== null ? response.body as Record<string, unknown> : {}

const codeOf = (response: PanelResponse): string => {
  const body = bodyOf(response)
  const error = body['error']
  return typeof error === 'object' && error !== null ? String((error as Record<string, unknown>)['code']) : ''
}

test('知识库重录：非视频资料与不存在的文档都按 INVALID_ARGUMENT 拒绝，且不打后端', async (t) => {
  const { store, api, understand, request, archive } = await setup(t)
  void api

  // 一份普通资料（不是视频）—— 重录对它没有意义。
  await store.saveDocument({
    docId: 'plain-note', source: 'note.md', title: '笔记', kind: 'text', tier: 'misc',
    addedBy: 'user', addedAt: at, enabled: true, chunkCount: 0, charCount: 0,
  }, [])

  const notVideo = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize,
    body: { docId: 'plain-note' },
  }))
  assert.equal(notVideo.status, 400)
  assert.equal(codeOf(notVideo), 'INVALID_ARGUMENT')

  const missing = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize,
    body: { docId: 'never-existed' },
  }))
  assert.equal(missing.status, 400)
  assert.equal(codeOf(missing), 'INVALID_ARGUMENT')

  // 缺 docId 也不能打到后端。
  const empty = await request(panelRequest({ path: PANEL_ROUTES.knowledgeResummarize, body: {} }))
  assert.equal(empty.status, 400)
  assert.equal(codeOf(empty), 'INVALID_ARGUMENT')

  assert.equal(understand.mock.callCount(), 0, '参数不合法时不应触发视频抓取')
  void archive
})

test('知识库重录：成功时升级质量，并保留原有的召回统计', async (t) => {
  const { store, archive, understand, request, advanceClock } = await setup(t)

  const archived = await archive.archiveVideoSummary(fallbackVideo(bvid))
  const docId = archived.docIds[0]
  assert.ok(docId)
  assert.equal((await store.listDocs()).find((d) => d.docId === docId)?.summaryQuality, 'fallback')

  // 降级归档自带 30 分钟冷却章；面板重录要等它过期才能动手。
  advanceClock(31 * 60_000)

  // 先制造一点"被召回过"的痕迹：重录不能把它清零。
  await store.bumpDocStats([docId], at)
  await store.bumpDocStats([docId], at)
  const before = (await store.listDocs()).find((d) => d.docId === docId)
  assert.equal(before?.recallCount, 2)

  const response = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize,
    body: { docId },
  }))
  assert.equal(response.status, 200, JSON.stringify(bodyOf(response)))
  const data = bodyOf(response)['data'] as Record<string, unknown>
  assert.equal(data['docId'], docId)
  assert.equal(data['mode'], 'subtitle-llm')
  assert.equal(data['modeLabel'], '完整字幕总结')
  assert.equal(data['summaryQuality'], 'high')

  // 只抓一次，且**不**写观看历史（重录不是"她看了一遍"）。
  assert.equal(understand.mock.callCount(), 1)
  assert.equal(understand.mock.calls[0]?.arguments[1]?.recordWatch, false)

  const after = (await store.listDocs()).find((d) => d.docId === docId)
  assert.equal(after?.summaryQuality, 'high', '质量应升级')
  assert.equal(after?.recallCount, 2, '召回次数必须保留')
  // 正文换成了新的完整总结（正文在 chunks 里，不在 doc 上）。
  const chunks = await store.readChunks(docId)
  assert.equal(chunks.map((chunk) => chunk.text).join('\n').includes('机械利益'), true, '正文应换成新的完整总结')
})

test('知识库重录：失败写冷却并回 BACKEND_ERROR，冷却期内不再打后端', async (t) => {
  const { store, archive, understand, request, advanceClock, failNextUnderstand } = await setup(t)

  const archived = await archive.archiveVideoSummary(fallbackVideo(fallbackBv))
  const docId = archived.docIds[0]
  assert.ok(docId)

  // 归档降级结果时 archiver 已经盖过一次冷却章（`+30min`）—— 先等它过期，
  // 否则这里测到的是"归档的冷却"而不是"重录失败的冷却"。
  advanceClock(31 * 60_000)
  const before = (await store.listDocs()).find((d) => d.docId === docId)
  assert.ok((before?.retryAfterMs ?? 0) <= Date.parse(at) + 31 * 60_000)

  failNextUnderstand()
  const failed = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize,
    body: { docId },
  }))
  assert.equal(failed.status, 502)
  assert.equal(codeOf(failed), 'BACKEND_ERROR')
  assert.equal(understand.mock.callCount(), 1)

  const cooled = (await store.listDocs()).find((d) => d.docId === docId)
  assert.equal(typeof cooled?.retryAfterMs, 'number')
  assert.ok((cooled?.retryAfterMs ?? 0) > Date.parse(at) + 31 * 60_000, '失败必须把冷却推到一个新的未来时间点')

  // 冷却期内连点：直接拒绝，不再耗一次抓取。
  const blocked = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize,
    body: { docId },
  }))
  assert.equal(blocked.status, 429)
  assert.equal(codeOf(blocked), 'RATE_LIMITED')
  assert.equal(understand.mock.callCount(), 1, '冷却期内不许重打后端')

  // 冷却过了就放行。
  advanceClock(31 * 60_000)
  const retry = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize,
    body: { docId },
  }))
  assert.equal(retry.status, 200, JSON.stringify(bodyOf(retry)))
  assert.equal(understand.mock.callCount(), 2)
})

test('知识库重录：冷却是逐文档的，不会连带别的视频', async (t) => {
  const { archive, request, advanceClock, failNextUnderstand } = await setup(t)

  const failing = await archive.archiveVideoSummary(fallbackVideo(fallbackBv))
  const other = await archive.archiveVideoSummary(fallbackVideo(cooldownBv))
  assert.ok(failing.docIds[0])
  assert.ok(other.docIds[0])

  // 越过归档时盖的那次冷却章。
  advanceClock(31 * 60_000)

  failNextUnderstand()
  assert.equal((await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize, body: { docId: failing.docIds[0] },
  }))).status, 502)

  const ok = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize, body: { docId: other.docIds[0] },
  }))
  assert.equal(ok.status, 200, JSON.stringify(bodyOf(ok)))
})

test('知识库重录：GET 打在写路由上是 405（方法闸门），不是 404 也不是 200', async (t) => {
  const { request, understand } = await setup(t)

  // 路由确实注册过 —— 否则 405 可能只是"路径不存在"的巧合。
  assert.equal(PANEL_ROUTES.knowledgeResummarize, '/dsh-companion/knowledge/resummarize')

  const response = await request(panelRequest({
    path: PANEL_ROUTES.knowledgeResummarize,
    method: 'GET',
  }))
  assert.equal(response.status, 405)
  assert.equal(understand.mock.callCount(), 0)
})
