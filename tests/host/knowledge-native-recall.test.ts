import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate as settleEvents, setTimeout as delay } from 'node:timers/promises'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import {
  createKnowledgeRecall,
  importKnowledgeText,
} from '../../src/host/dsh/knowledge-recall.ts'
import { createKnowledgeScopeStore } from '../../src/host/dsh/knowledge-scopes.ts'
import { createKnowledgeStore, mountDocument } from '../../src/host/dsh/knowledge-store.ts'
import { chunkDocument } from '../../src/core/knowledge/knowledge-chunk.ts'
import { EXPERIENTIAL_HEADER } from '../../src/core/knowledge/knowledge-inject.ts'
import { handlePanelRequest, PANEL_ROUTES, type PanelRequest, type PanelRouteDeps } from '../../src/host/dsh/client-routes.ts'
import { createPlatformSessionMap } from '../../src/core/turn/platform-session-map.ts'
import { ok } from '../../src/core/memory/result.ts'
import { composeCompanion } from '../../src/index.ts'

test('原生 DSH 对话使用本会话提问召回资料，回合结束与注入消息清理上下文', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-knowledge-native-'))
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  const store = createKnowledgeStore({ dataDir })
  const evidence = '验收时必须检查贝壳蓝封签'
  const title = '鸢尾木牍交接手册'
  const question = '资料里鸢尾木牍的验收方式是什么？'

  let ready!: () => void
  const knowledgeLoaded = new Promise<void>((resolve) => { ready = resolve })
  let runtime: Awaited<ReturnType<typeof composeCompanion>> | undefined
  let scopeDb: DatabaseSync | undefined
  const detach: (() => void)[] = []
  try {
    const doc = await importKnowledgeText(store, {
      source: 'fixture.md',
      title,
      text: `# 鸢尾木牍验收\n\n鸢尾木牍交接时，${evidence}。按清点登记表逐件核对木片数量，再签收交接封套。`,
    })
    const second = await importKnowledgeText(store, {
      source: 'fixture-other.md',
      title: '砚台定期维护手册',
      text: '# 砚台定期维护\n\n只需用清水清洁，例行维护时先检查笔墨是否残留，再用软布擦干并放回书桌。',
    })
    runtime = await composeCompanion(ctx, {
      dataDir,
      personaDir: join(dataDir, 'persona'),
      enableIdentity: false,
      enableOutbound: false,
      enableLifeEngine: false,
      enableProactive: false,
      log: (_level, message) => {
        if (message.includes('知识库就绪')) ready()
      },
    })
    await Promise.race([
      knowledgeLoaded,
      delay(3000, undefined, { ref: false }).then(() => assert.fail('知识库缓存加载超时')),
    ])

    const register = (name: string) => {
      const id = SessionId(name)
      const agent = { id, session: { id }, status: 'idle', options: {} } as Agent
      const scope = createScope(ctx, agent)
      Object.assign(agent, { ctx: scope.ctx })
      detach.push(ctx.agents.enter(agent, undefined))
      return { agent, sessionId: id }
    }
    const origin = register('native-knowledge-origin')
    const other = register('native-knowledge-other')
    const prompt = async (target: typeof origin): Promise<string> =>
      JSON.stringify(await ctx.systemPrompt.assemble(assembleContextFor(target.agent)))
    const send = async (source: 'user' | 'inject', target = origin) => {
      ctx.emit('session/event', target.agent.session, {
        type: 'user/message',
        data: { source: { kind: source }, content: [{ type: 'text', text: question }] },
      } as never)
      await settleEvents()
    }

    assert.ok(!(await prompt(origin)).includes(evidence), '无本轮提问时不可使用资料')
    await send('user')
    const assembled = await prompt(origin)
    assert.ok(assembled.includes(evidence), '未绑定的原生对话应收到命中切片')
    assert.ok(assembled.includes(title), '模型上下文应包括资料来源')
    assert.ok((await prompt(origin)).includes(evidence), '同轮再次组装应复用资料')
    assert.ok(!(await prompt(other)).includes(evidence), '其他会话不应获得本轮召回')

    await send('inject')
    assert.ok(!(await prompt(origin)).includes(evidence), '非用户事件应清除本轮资料')
    await send('user')
    assert.ok((await prompt(origin)).includes(evidence), '同主题后续用户提问应复用命中')
    ctx.emit('session/event', origin.agent.session, {
      type: 'turn/end', data: { turn: 1, reason: 'idle' },
    } as never)
    await settleEvents()
    assert.ok(!(await prompt(origin)).includes(evidence), '回合结束后不应继续使用旧提问')

    let recent = await store.recentReceipts()
    for (let attempt = 0; recent.length === 0 && attempt < 40; attempt += 1) {
      await delay(25)
      recent = await store.recentReceipts()
    }
    assert.equal(recent.length, 1, '同轮组装与缓存复用不得造成重复回执')
    assert.equal(recent[0]?.origin, 'dialogue')
    assert.ok(recent[0]?.hits.some(({ chunkId, injected }) => chunkId.startsWith(`${doc.docId}-`) && injected))

    scopeDb = new DatabaseSync(runtime.dbPath)
    const scopes = createKnowledgeScopeStore(scopeDb)
    const scopeKey = `session:${origin.sessionId}`
    await send('user')
    assert.ok((await prompt(origin)).includes(evidence))
    scopes.save({ scopeKey, mode: 'selected', docIds: [second.docId] })
    assert.ok(!(await prompt(origin)).includes(evidence), '本轮缓存不能绕过刚保存的范围')
    scopes.save({ scopeKey, mode: 'off', docIds: [] })
    await send('user', other)
    assert.ok(!(await prompt(origin)).includes(evidence), '关闭状态应阻止检索')
    assert.ok((await prompt(other)).includes(evidence), '默认全库的对话不受其他会话影响')
    scopes.save({ scopeKey, mode: 'selected', docIds: [doc.docId] })
    assert.ok((await prompt(origin)).includes(evidence), '指定文档仍应进入实际模型上下文')
    scopes.save({ scopeKey, mode: 'all', docIds: [] })
    assert.equal(scopes.get(scopeKey).mode, 'all')

    const mapping = createPlatformSessionMap(scopeDb)
    const conversation = 'snowluma:private:9876543'
    mapping.bind(conversation, origin.sessionId)
    scopes.save({ scopeKey: `platform:${conversation}`, mode: 'off', docIds: [] })
    assert.ok(!(await prompt(origin)).includes(evidence), '平台对话使用平台会话键')
    mapping.bind(conversation, other.sessionId)
    assert.ok(!(await prompt(other)).includes(evidence), 'DSH 会话重建后仍沿用平台检索范围')
    const catalog = await store.listDocs()
    for (const original of [doc, second]) {
      assert.deepEqual(catalog.find(({ docId }) => docId === original.docId), original, '选库保存不应修改已有文档')
    }
  } finally {
    scopeDb?.close()
    for (const leave of detach) leave()
    runtime?.dispose()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

/* ── 召回过程（2026-12 · A1a）：经历段 / 语境 / 统计 / 去重 ──────────────── */

/** 一段"她看过的东西"，文本形态和归档方写出去的一致。 */
const EXPERIENCE_BODY = '固定滑轮改变施力方向，动滑轮通过增加承重绳段降低提升重物所需的拉力。'
const EXPERIENCE_TEXT = [
  '<web>',
  `核心总结：${EXPERIENCE_BODY}`,
  '- 标题：机械滑轮',
  '- 分类：工程实验',
  '- 核心要点：动滑轮省力但要拉更长的绳子。',
  '</web>',
].join('\n')

interface Fixture {
  readonly store: ReturnType<typeof createKnowledgeStore>
  readonly recall: ReturnType<typeof createKnowledgeRecall>
  readonly experientialId: string
  readonly manualId: string
}

async function withRecall(
  run: (fixture: Fixture) => Promise<void>,
  onInjected?: (docIds: readonly string[]) => void,
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-knowledge-recall-'))
  try {
    const store = createKnowledgeStore({ dataDir })
    const experiential = await mountDocument(
      store,
      {
        docId: 'kb-experience',
        source: '视频总结 · B 站视频（完整字幕总结） · https://www.bilibili.com/video/BVFixture001/',
        title: '机械滑轮',
        kind: 'markdown',
        text: `# 机械滑轮\n\n${EXPERIENCE_TEXT}`,
        tier: 'misc',
        addedBy: 'bot',
        category: 'video',
      },
      (input) => chunkDocument(input),
    )
    const manual = await mountDocument(
      store,
      {
        docId: 'kb-manual',
        source: '滑轮验收手册.md',
        title: '滑轮验收手册',
        kind: 'markdown',
        text: '# 验收规程\n\n每次检修都要逐件登记承重绳段的磨损深度与断丝根数，机械滑轮和手动葫芦一律照此执行。',
        tier: 'misc',
        addedBy: 'user',
      },
      (input) => chunkDocument(input),
    )
    const recall = createKnowledgeRecall({
      store,
      ...(onInjected === undefined ? {} : { onInjected }),
      log: () => undefined,
    })
    await recall.refresh()
    const nav = { type: 'text' as const, text: '机械滑轮的动滑轮承重绳段是怎么回事？' }
    recall.observeUserMessage('s1', [nav], 'user')
    await run({ store, recall, experientialId: experiential.docId, manualId: manual.docId })
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
}

test('召回：经历存档进「她经历过的事」一段，用户挂的手册不进经历段', async () => {
  await withRecall(async ({ recall }) => {
    const outcome = recall.recall('s1')
    assert.ok(outcome !== undefined, '没有召回结果')
    assert.ok(outcome.text.includes(EXPERIENTIAL_HEADER), '缺经历段')
    // 招牌后面紧跟经历正文 —— 经历段排在最前面
    const expAt = outcome.text.indexOf(EXPERIENTIAL_HEADER)
    const bodyAt = outcome.text.indexOf('固定滑轮改变施力方向')
    assert.ok(bodyAt > expAt, '经历正文不在经历段里')
    const nextHeader = outcome.text.indexOf('【资料 · ', expAt)
    assert.equal(nextHeader === -1 || bodyAt < nextHeader, true, '经历正文掉进了资料段')
    // 手册是用户挂的，不该被认成经历
    const expBlock = outcome.text.slice(expAt, nextHeader === -1 ? undefined : nextHeader)
    assert.equal(expBlock.includes('断丝根数'), false, '手册内容混进了经历段')
  })
})

test('召回：没有会话快照时不猜（返回 undefined）', async () => {
  await withRecall(async ({ recall }) => {
    assert.equal(recall.recall('没有这个会话'), undefined)
    assert.equal(recall.recall(undefined), undefined)
  })
})

test('召回：注入后异步回报真正注入的 docId，且只回报一次', async () => {
  const seen: string[][] = []
  await withRecall(
    async ({ recall, experientialId }) => {
      assert.equal(recall.recall('s1') !== undefined, true)
      // 回调是 queueMicrotask 里发的：让出一次事件循环再断言
      await settleEvents()
      assert.equal(seen.length, 1, `回调次数不对：${String(seen.length)}`)
      assert.ok(seen[0]?.includes(experientialId), `回报的 docId 不对：${JSON.stringify(seen[0])}`)
      // 同一轮再组装一次：命中缓存，不应重复回报
      recall.recall('s1')
      await settleEvents()
      assert.equal(seen.length, 1, '缓存命中时又回报了一次')
    },
    (docIds) => seen.push([...docIds]),
  )
})

test('召回：excludeTexts 剔掉高度重复的命中并写进 skipped', async () => {
  await withRecall(async ({ recall }) => {
    const plain = recall.recall('s1')
    assert.ok(plain !== undefined)
    const hit = plain.result?.hits.find((item) => item.chunk.text.includes('固定滑轮改变施力方向'))
    assert.ok(hit !== undefined, '没命中经历段')

    const deduped = recall.recall('s1', { excludeTexts: [hit.chunk.text] })
    assert.ok(deduped !== undefined)
    assert.equal(
      deduped.result?.hits.some((item) => item.chunk.chunkId === hit.chunk.chunkId),
      false,
      '重复的命中没被剔掉',
    )
    assert.ok(
      deduped.result?.skipped.some((item) => item.chunkId === hit.chunk.chunkId && item.why === '与已注入的记忆重复'),
      `skipped 里没记录原因：${JSON.stringify(deduped.result?.skipped)}`,
    )
    /*
     * 不重复的内容要留着 —— 用「原文之外的一段话」当排除项，
     * 确保判定看的是相似度，而不是"排除了就清空"。
     */
    assert.ok((plain.result?.hits.length ?? 0) >= 1)
    const unrelated = recall.recall('s1', { excludeTexts: ['今天天气不错，适合出门散步，顺便买点菜回来。'] })
    assert.equal(unrelated.result?.hits.length, plain.result?.hits.length, '不相干的内容被误删')
    assert.equal((unrelated.result?.skipped ?? []).length, 0, '不相干的内容被误判重复')
  })
})

test('召回：excludeTexts 的结果不进缓存，同一会话照常能拿到完整命中', async () => {
  await withRecall(async ({ recall }) => {
    const full = recall.recall('s1')
    const firstHit = full?.result?.hits[0]
    assert.ok(firstHit !== undefined)
    recall.recall('s1', { excludeTexts: [firstHit.chunk.text] })
    const again = recall.recall('s1')
    assert.equal(
      again?.result?.hits.some((item) => item.chunk.chunkId === firstHit.chunk.chunkId),
      true,
      '去重结果被缓存了，下一轮莫名其妙少了命中',
    )
  })
})
test('会话资料范围要求已验证主人，写入仍需 CSRF', async (t) => {
  const rule = { scopeKey: 'session:test-owner', mode: 'selected', docIds: ['available'] } as const
  const scopes = t.mock.fn(() => ok({ scopes: [rule] }))
  const setScope = t.mock.fn(async () => ok(rule))
  const probe = t.mock.fn(async () => ok({ hits: [] }))
  const deps: PanelRouteDeps = {
    auth: { allowedOrigins: [], roleOfSession: () => 'owner' },
    api: { memory: {} as PanelRouteDeps['api']['memory'], knowledge: { scopes, setScope, probe } },
  }
  const request = {
    channel: 'http', headers: {}, sessionId: 'fixture-owner',
    sessionSource: 'host-verified', csrfCookie: 'fixture-csrf', csrfHeader: 'fixture-csrf',
  } as const satisfies Partial<PanelRequest>
  const list = { ...request, method: 'GET', path: PANEL_ROUTES.knowledgeScopes }
  const save = { ...request, method: 'POST', path: PANEL_ROUTES.knowledgeSetScope, body: rule }
  const search = { ...request, method: 'POST', path: PANEL_ROUTES.knowledgeProbe, body: { message: '资料', scopeKey: rule.scopeKey } }
  assert.equal((await handlePanelRequest({ ...list, sessionSource: 'auth-cookie-degraded' }, deps)).status, 403)
  assert.equal((await handlePanelRequest({ ...search, sessionSource: 'auth-cookie-degraded' }, deps)).status, 403)
  assert.equal((await handlePanelRequest({ ...save, csrfHeader: undefined }, deps)).status, 403)
  assert.equal((await handlePanelRequest({ ...save, body: { ...rule, docIds: [] } }, deps)).status, 400)
  assert.equal(setScope.mock.callCount(), 0)
  assert.equal((await handlePanelRequest(list, deps)).status, 200)
  assert.equal((await handlePanelRequest(save, deps)).status, 200)
  assert.equal((await handlePanelRequest(search, deps)).status, 200)
  assert.equal(probe.mock.callCount(), 1)
  assert.deepEqual(setScope.mock.calls[0]?.arguments, [rule])
})
