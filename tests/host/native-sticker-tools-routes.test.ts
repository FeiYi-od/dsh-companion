import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { createPlatformSessionMap } from '../../src/core/turn/platform-session-map.ts'
import { handlePanelRequest, installPanelRoutes, PANEL_ROUTES, type PanelApi, type PanelRouteDeps } from '../../src/host/dsh/client-routes.ts'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'
import { createStickerVisionTagger } from '../../src/host/dsh/sticker-vision-tagger.ts'
import { createStickerDualSync } from '../../src/host/dsh/sticker-dual-sync.ts'
import { detectImageMime } from '../../src/host/dsh/sticker-downloader.ts'
import { COMPANION_TOOL_NAMES } from '../../src/host/dsh/tools.ts'
import { openMemoryDatabase } from '../../src/infrastructure/storage/db.ts'
import { registeredMigrations, runMigrations } from '../../src/infrastructure/migrations/runner.ts'
import { composeCompanion } from '../../src/index.ts'

// Valid 1x1 PNG (68 bytes, padded with benign text chunk to pass MIN_STICKER_BYTES if needed)
const SAMPLE_PNG_BASE64 = Buffer.concat([
  Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]),
  Buffer.alloc(256, 0x42),
]).toString('base64')

test('companion_sticker 仅开放给 QQ/微信会话，companion_workspace_fs 受控读写删与防越界', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-native-sticker-tools-'))
  const ctx = new Context()
  new AgentRegistry(ctx)
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  const leave: (() => void)[] = []
  let runtime: Awaited<ReturnType<typeof composeCompanion>> | undefined
  let db: DatabaseSync | undefined

  try {
    runtime = await composeCompanion(ctx, {
      dataDir,
      personaDir: join(dataDir, 'persona'),
      enableIdentity: false,
      enableLifeEngine: false,
      enableProactive: false,
      log: () => {},
    })
    db = new DatabaseSync(runtime.dbPath)
    const bindings = createPlatformSessionMap(db)

    const register = (name: string) => {
      const id = SessionId(name)
      const agent = { id, session: { id, header: { id } }, status: 'idle', options: {} } as Agent
      Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
      leave.push(ctx.agents.enter(agent, undefined))
      return agent
    }
    const registerPlatform = (platform: string, conversation: string, kind: 'private' | 'group') => {
      const binding = bindings.ensure({ platform, endpointId: 'fixture', conversation, kind })
      assert.equal(binding.ok, true)
      if (!binding.ok) throw new Error('binding failed')
      return register(binding.value.dshSessionId)
    }

    const qqAgent = registerPlatform('qq-snowluma', 'fixture:private:10001', 'private')
    const wechatAgent = registerPlatform('wechat', 'wechat:dm:wxid_demo', 'private')
    const biliAgent = registerPlatform('bilibili-live', 'bili:room:12345', 'group')
    const nativeAgent = register('owner-native-session')

    let callSeq = 0
    const callTool = async (agent: Agent, toolName: string, args: object) => {
      const res = await ctx.tools.execute({
        agent,
        name: toolName,
        arguments: args,
        callId: ToolCallId(`tc-${++callSeq}`),
        signal: new AbortController().signal,
      })
      assert.equal(res.isError, false, JSON.stringify(res))
      return typeof res.value === 'string' ? JSON.parse(res.value) : res.value
    }

    // 1. QQ 和微信均可访问 inventory/search，B站/非绑会话被拒绝
    const qqInv = await callTool(qqAgent, COMPANION_TOOL_NAMES.sticker, { action: 'inventory' })
    assert.equal(qqInv.ok, true)
    assert.equal(qqInv.platform, 'qq-snowluma')
    assert.equal(typeof qqInv.native.logicalCount, 'number')

    const wxInv = await callTool(wechatAgent, COMPANION_TOOL_NAMES.sticker, { action: 'inventory' })
    assert.equal(wxInv.ok, true)
    assert.equal(wxInv.platform, 'wechat')

    const biliBlocked = await callTool(biliAgent, COMPANION_TOOL_NAMES.sticker, { action: 'search', query: '开心' })
    assert.equal(biliBlocked.code, 'FORBIDDEN_SCOPE')

    const nativeBlocked = await callTool(nativeAgent, COMPANION_TOOL_NAMES.sticker, { action: 'inventory' })
    assert.equal(nativeBlocked.code, 'FORBIDDEN_SCOPE')

    // 2. companion_workspace_fs：原生 Agent 可查询配额、写入、读取、重命名、删除，并拒绝路径穿越
    const quotaBefore = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, { action: 'quota' })
    assert.equal(quotaBefore.ok, true)
    assert.equal(quotaBefore.usage.limitGb, 2)

    const written = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, {
      action: 'write',
      root: 'work',
      path: 'notes/demo.txt',
      content: 'hello workspace',
    })
    assert.equal(written.ok, true)
    assert.equal(written.relativePath, 'notes/demo.txt')

    const readBack = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, {
      action: 'read',
      root: 'work',
      path: 'notes/demo.txt',
    })
    assert.equal(readBack.ok, true)
    assert.equal(readBack.content, 'hello workspace')

    const saveNote = await runtime.saveInboundQqFile('发来的笔记.txt', Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4), 'documents')
    assert.match(saveNote, /download\/documents\/发来的笔记\.txt/u)
    const received = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, {
      action: 'read',
      root: 'download',
      path: 'documents/发来的笔记.txt',
    })
    assert.equal(received.content, '中文')
    const novelName = '《发来的小说》（校对版全本） 作者：远山.txt'
    const detail = '暗门开启时会响三下铜铃。'
    const novel = Buffer.from('第一章 出发\n' + '雨滴落在山路上。\n'.repeat(2000) + '\n第二章 暗门\n' + detail)
    const novelNote = await runtime.saveInboundQqFile(novelName, novel, 'novels')
    assert.match(novelNote, /已加入书架.*companion_novel_read.*已加入知识库.*全文已归档.*knowledge_search/u)
    assert.equal(await runtime.saveInboundQqFile(novelName, novel, 'novels'), novelNote)
    const matches = await callTool(nativeAgent, COMPANION_TOOL_NAMES.knowledgeSearch, { query: '发来的小说' })
    assert.equal(matches.docs.filter((doc: { title: string }) => doc.title === '发来的小说').length, 1)
    const docId = matches.docs.find((doc: { title: string }) => doc.title === '发来的小说').docId
    const recalled = await callTool(nativeAgent, COMPANION_TOOL_NAMES.knowledgeSearch, { docId, query: '三下铜铃' })
    assert.equal(recalled.hasFullText, true)
    assert.ok(recalled.content.includes(detail))
    assert.match(await runtime.saveInboundQqFile(undefined, Uint8Array.of(1), 'audio'), /download\/audio\/attachment\.bin/u)
    assert.match(await runtime.saveInboundQqFile('clip.mp4', Uint8Array.of(2), 'video'), /download\/video\/clip\.mp4/u)

    const traversal = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, {
      action: 'read',
      root: 'work',
      path: '../../secret.txt',
    })
    assert.equal(traversal.code, 'NOT_FOUND')

    const renamed = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, {
      action: 'rename',
      root: 'work',
      path: 'notes/demo.txt',
      toPath: 'notes/renamed.txt',
    })
    assert.equal(renamed.ok, true)

    const removed = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, {
      action: 'delete',
      root: 'work',
      path: 'notes/renamed.txt',
      reason: '测试释放空间',
    })
    assert.equal(removed.ok, true)
    assert.ok(removed.freedBytes > 0)

    const audit = await callTool(nativeAgent, COMPANION_TOOL_NAMES.workspaceFs, { action: 'audit', limit: 10 })
    assert.equal(audit.ok, true)
    assert.ok(audit.entries.length >= 2)

    // 非主人外部群聊无权操作工作区
    const biliFsBlocked = await callTool(biliAgent, COMPANION_TOOL_NAMES.workspaceFs, { action: 'quota' })
    assert.equal(biliFsBlocked.code, 'FORBIDDEN_SCOPE')
  } finally {
    for (const dispose of leave.reverse()) dispose()
    db?.close()
    await runtime?.dispose()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  }
})

test('面板新路由鉴权（CSRF + GET/POST 自洽）与存储策略/原生表情双端索引链路', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-native-sticker-routes-'))
  const dbPath = join(dataDir, 'companion.db')
  const db = openMemoryDatabase({ path: dbPath })
  try {
    await runMigrations({
      db,
      dbPath,
      backupDir: join(dataDir, 'backups'),
      migrations: registeredMigrations(),
    })
    const policyStore = createStoragePolicyStore(dataDir)
    const guard = createWorkspaceFsGuard({ getPolicy: () => policyStore.get(), db })
    guard.ensureRoots()
    const tagger = createStickerVisionTagger({})
    const dualSync = createStickerDualSync({
      db,
      policy: () => policyStore.get(),
      ports: {},
      tagger,
      guard: {
        markAssetCleaned: (relativePath, logicalStickerId) => {
          guard.markAssetCleaned({
            root: 'download',
            relativePath,
            ...(logicalStickerId === undefined ? {} : { logicalStickerId }),
          })
        },
        recordAudit: (entry) => {
          guard.recordAudit(entry)
        },
      },
    })

    const stubMemory = {} as unknown as PanelApi['memory']
    const api: PanelApi = {
      memory: stubMemory,
      storagePolicy: {
        read: () => ({ policy: policyStore.get(), usage: guard.usage(10) }),
        save: (patch) => {
          const updated = policyStore.update(patch)
          if (!updated.ok) return updated
          guard.ensureRoots()
          return { ok: true, policy: updated.policy, usage: guard.usage(10) }
        },
      },
      workspaceFs: {
        list: (input) => guard.list(input.root, input.dir, input.limit),
        read: (input) => guard.readText(input.root, input.relativePath),
        overview: (input) => guard.overview(input),
        openFile: (input) => guard.openFile(input.root, input.relativePath),
        remove: (input) => guard.remove(input.root, input.relativePath, input.reason),
        audit: (limit) => guard.listAudit(limit),
      },
      nativeStickers: {
        list: async (input) => ({
          stats: dualSync.stats(),
          items: dualSync.index.listAll(input),
        }),
        sync: async (input) => {
          const results =
            input?.platform === 'qq' || input?.platform === 'wechat'
              ? [await dualSync.syncPlatform(input.platform)]
              : await dualSync.syncAll()
          return { ok: true, results, stats: dualSync.stats() }
        },
        upload: async (input) => {
          const bytes = new Uint8Array(Buffer.from(input.dataBase64, 'base64'))
          const detected = detectImageMime(bytes)
          if (detected === undefined) return { ok: false, reason: '不支持的图片格式' }
          const res = await dualSync.ingestImage({
            bytes,
            mime: detected.mime,
            ext: detected.ext,
            purpose: input.purpose ?? 'sticker_import',
            source: 'user_sync',
            ...(input.hintText === undefined ? {} : { hintText: input.hintText }),
          })
          if (!res.ok) return { ok: false, reason: res.reason ?? '导入失败' }
          const item = dualSync.index.get(res.logicalId)
          return {
            ok: true,
            logicalId: res.logicalId,
            deduped: res.reusedExisting,
            shortDesc: item?.sticker.shortDesc ?? '',
            platformResults: Object.fromEntries(res.bindings.map((b) => [b.platform, b.syncState])),
          }
        },
        acquire: async () => ({ ok: false, reason: 'test stub' }),
        remove: async (input) => {
          const res = await dualSync.deleteLogicalSticker(input.logicalId, input.removeRemote === true)
          return { ok: res.ok, removed: res.ok }
        },
      },
    }

    const deps: PanelRouteDeps = {
      api,
      auth: {
        allowedOrigins: ['http://127.0.0.1:3000'],
        roleOfSession: () => 'owner',
        isExplicitOwnerSession: () => true,
      },
    }

    const baseHeaders = { host: '127.0.0.1:3000' }

    // GET /storage/policy/get 成功
    const getPolicyRes = await handlePanelRequest(
      {
        channel: 'http',
        method: 'GET',
        path: PANEL_ROUTES.storagePolicyGet,
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
      },
      deps,
    )
    assert.equal(getPolicyRes.status, 200)
    assert.equal((getPolicyRes.body as { data: { policy: { maxStorageGb: number } } }).data.policy.maxStorageGb, 2)

    // 写端点缺 CSRF 被 403 拒绝
    const noCsrf = await handlePanelRequest(
      {
        channel: 'http',
        method: 'POST',
        path: PANEL_ROUTES.storagePolicySave,
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
        body: { maxStorageGb: 5 },
      },
      deps,
    )
    assert.equal(noCsrf.status, 403)

    // 写端点用 GET 被 405 拒绝
    const getOnWrite = await handlePanelRequest(
      {
        channel: 'http',
        method: 'GET',
        path: PANEL_ROUTES.storagePolicySave,
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
      },
      deps,
    )
    assert.equal(getOnWrite.status, 405)

    // 带合法 CSRF 的 POST /storage/policy/save 成功
    const savePolicyRes = await handlePanelRequest(
      {
        channel: 'http',
        method: 'POST',
        path: PANEL_ROUTES.storagePolicySave,
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
        csrfCookie: 'tok-1',
        csrfHeader: 'tok-1',
        body: { maxStorageGb: 8, emojiPolicy: 'strict' },
      },
      deps,
    )
    assert.equal(savePolicyRes.status, 200)
    const savedData = (savePolicyRes.body as { data: { policy: { maxStorageGb: number; emojiPolicy: string } } }).data
    assert.equal(savedData.policy.maxStorageGb, 8)
    assert.equal(savedData.policy.emojiPolicy, 'strict')

    // 写入一个文件 -> workspaceFiles 列出 -> workspaceRemove 删除
    const w = guard.writeFile({ root: 'download', relativePath: 'share/pic.txt', content: 'abc', purpose: 'share_asset' })
    assert.equal(w.ok, true)

    const filesRes = await handlePanelRequest(
      {
        channel: 'http',
        method: 'GET',
        path: PANEL_ROUTES.workspaceFiles,
        query: { root: 'download', dir: 'share', limit: '20' },
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
      },
      deps,
    )
    assert.equal(filesRes.status, 200)
    assert.equal((filesRes.body as { data: { entries: unknown[] } }).data.entries.length, 1)

    const previewRequest = {
      channel: 'http',
      method: 'GET',
      path: PANEL_ROUTES.workspaceRead,
      query: { root: 'download', path: 'share/pic.txt' },
      headers: baseHeaders,
      sessionId: 'sess-owner',
      sessionSource: 'host-verified',
    } as const
    const preview = await handlePanelRequest(previewRequest, deps)
    assert.equal(preview.status, 200)
    assert.equal(preview.headers?.['cache-control'], 'no-store')
    assert.deepEqual(preview.body, {
      data: { root: 'download', path: 'share/pic.txt', ok: true, content: 'abc', bytes: 3, truncated: false },
    })
    assert.equal((await handlePanelRequest({ ...previewRequest, sessionSource: 'auth-cookie-degraded' }, deps)).status, 403)
    assert.equal((await handlePanelRequest(previewRequest, {
      ...deps, auth: { ...deps.auth, roleOfSession: () => 'guest' },
    })).status, 403)
    assert.equal((await handlePanelRequest({ ...previewRequest, method: 'POST' }, deps)).status, 405)
    assert.equal((await handlePanelRequest({
      ...previewRequest, query: { root: 'download', path: '../secret.txt' },
    }, deps)).status, 400)

    const rmRes = await handlePanelRequest(
      {
        channel: 'http',
        method: 'POST',
        path: PANEL_ROUTES.workspaceRemove,
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
        csrfCookie: 'tok-1',
        csrfHeader: 'tok-1',
        body: { root: 'download', relativePath: 'share/pic.txt', reason: '面板清理' },
      },
      deps,
    )
    assert.equal(rmRes.status, 200)

    // 上传原生表情 -> list 查到 -> remove 删除
    const upRes = await handlePanelRequest(
      {
        channel: 'http',
        method: 'POST',
        path: PANEL_ROUTES.stickersNativeUpload,
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
        csrfCookie: 'tok-1',
        csrfHeader: 'tok-1',
        body: { dataBase64: SAMPLE_PNG_BASE64, hintText: '开心笑猫猫', purpose: 'sticker_import' },
      },
      deps,
    )
    assert.equal(upRes.status, 200)
    const logicalId = (upRes.body as { data: { logicalId: string } }).data.logicalId
    assert.ok(logicalId.startsWith('ls-'))

    const listNativeRes = await handlePanelRequest(
      {
        channel: 'http',
        method: 'GET',
        path: PANEL_ROUTES.stickersNativeList,
        query: { limit: '50' },
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
      },
      deps,
    )
    assert.equal(listNativeRes.status, 200)
    const listedNative = (listNativeRes.body as { data: { items: unknown[] } }).data
    assert.equal(listedNative.items.length, 1)

    const delNativeRes = await handlePanelRequest(
      {
        channel: 'http',
        method: 'POST',
        path: PANEL_ROUTES.stickersNativeRemove,
        headers: baseHeaders,
        origin: 'http://127.0.0.1:3000',
        sessionId: 'sess-owner',
        csrfCookie: 'tok-1',
        csrfHeader: 'tok-1',
        body: { logicalId, removeRemote: false },
      },
      deps,
    )
    assert.equal(delNativeRes.status, 200)
    assert.equal((delNativeRes.body as { data: { removed: boolean } }).data.removed, true)
  } finally {
    db.close()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  }
})

test('workspace storage overview and raw files are served through the owner-authenticated HTTP adapter', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-file-storage-http-'))
  const policyStore = createStoragePolicyStore(dataDir)
  const guard = createWorkspaceFsGuard({ getPolicy: () => policyStore.get() })
  const server = createServer()
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  })
  const ctx = { get: () => ({
    register: ({ handler }: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) => {
      server.on('request', (request, response) => void handler(request, response).catch((error) => response.destroy(error)))
      return () => {}
    },
  }) } as unknown as Context
  const api: PanelApi = {
    memory: {} as PanelApi['memory'],
    workspaceFs: {
      list: (input) => guard.list(input.root, input.dir, input.limit),
      read: (input) => guard.readText(input.root, input.relativePath),
      overview: (input) => guard.overview(input),
      openFile: (input) => guard.openFile(input.root, input.relativePath),
      remove: (input) => guard.remove(input.root, input.relativePath, input.reason),
      audit: (limit) => guard.listAudit(limit),
    },
  }
  installPanelRoutes(ctx, {
    api,
    auth: { allowedOrigins: [], roleOfSession: (id) => id === 'host:verified' ? 'owner' : 'guest' },
    hostAuth: { verify: (request) => request.headers.cookie === 'test-owner=verified' },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  // Some Windows hosts allocate dynamic ports in the browser's restricted range.
  for (let i=0; i<10 && address.port<11000; i++){
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    address=server.address()
    assert.ok(address!==null&&typeof address!=='string')
  }
  const origin = 'http://127.0.0.1:' + address.port
  const get = (path: string, query: Record<string, string> = {}, range?: string, owner = true) =>
    fetch(origin + path + '?' + new URLSearchParams(query), {
      headers: {
        cookie: owner ? 'test-owner=verified' : 'dsh_panel_session=guest',
        ...(range === undefined ? {} : { range }),
      },
    })
  const raw = (path: string, options?: { root?: string; range?: string; download?: boolean; owner?: boolean }) =>
    get(PANEL_ROUTES.workspaceRaw, {
      root: options?.root ?? 'download', path, ...(options?.download ? { download: '1' } : {}),
    }, options?.range, options?.owner)

  const pdfPath = 'documents/sub/报告.PDF'
  const imagePath = 'images/thumb.png'
  const audioPath = 'mix/NIGHT.ogg'
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const assets = [
    ['download', pdfPath, '%PDF-123'],
    ['download', 'novels/故事.txt', 'chapter'],
    ['download', imagePath, png],
    ['work', audioPath, 'audio1234'],
    ['download', 'video/clip.mp3', 'test'],
    ['work', 'mix/blob.bin', '12345'],
  ] as const
  for (const [i, [root, relativePath, content]] of assets.entries()) {
    const result = guard.writeFile({ root, relativePath, content, note: 'QQ 收到文件' })
    assert.ok(result.ok)
    await utimes(result.fullPath, 1000 + i, 1000 + i)
  }
  const overview = await get(PANEL_ROUTES.workspaceOverview)
  assert.equal(overview.status, 200)
  const { data } = await overview.json() as { data: ReturnType<typeof guard.overview> }
  assert.deepEqual(data.policy, policyStore.get())
  assert.deepEqual(data.usage, guard.usage(10))
  assert.deepEqual(data.categories.map(({ id, count, bytes }) => [id, count, bytes]), [
    ['documents', 1, 8], ['novels', 1, 7], ['images', 1, 8], ['audio', 1, 9], ['video', 1, 4], ['files', 1, 5],
    ['creations', 0, 0], ['diaries', 0, 0],
  ])
  assert.deepEqual(data.files.map(({ relativePath, previewable }) => [relativePath, previewable]), [
    ['mix/blob.bin', 'none'], ['video/clip.mp3', 'audio'], [audioPath, 'audio'],
    [imagePath, 'image'], ['novels/故事.txt', 'text'], [pdfPath, 'text'],
  ])
  assert.deepEqual(data.files.at(-1), {
    root: 'download', relativePath: pdfPath, name: '报告.PDF', ext: '.pdf', category: 'documents',
    mimeType: 'application/pdf', previewable: 'text', bytes: 8, modifiedAt: new Date(1_000_000).toISOString(),
    purpose: 'share_asset', note: 'QQ 收到文件',
  })
  const filtered = await get(PANEL_ROUTES.workspaceOverview, { root: 'work', category: 'audio', q: 'night', limit: '1' })
  assert.equal(filtered.status, 200)
  const filteredData = (await filtered.json() as { data: typeof data }).data
  assert.deepEqual(filteredData.files.map(({ relativePath }) => relativePath), [audioPath])
  assert.deepEqual(filteredData.categories, data.categories)
  for (const query of [{ root: 'download' }, { category: 'video' }, { q: 'blob' }]) {
    const response = await get(PANEL_ROUTES.workspaceOverview, query)
    const result = (await response.json() as { data: typeof data }).data
    assert.deepEqual(result.files.map(({ relativePath }) => relativePath),
      query.root ? ['video/clip.mp3', imagePath, 'novels/故事.txt', pdfPath]
        : query.category ? ['video/clip.mp3'] : ['mix/blob.bin'])
  }

  for (const [path, root, expectedMime, expected] of [
    [imagePath, 'download', 'image/png', png],
    [audioPath, 'work', 'audio/ogg', Buffer.from('audio1234')],
    [pdfPath, 'download', 'application/pdf', Buffer.from('%PDF-123')],
  ] as const) {
    const response = await raw(path, { root })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), expectedMime)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('cache-control'), 'private, max-age=60')
    assert.equal(response.headers.get('accept-ranges'), 'bytes')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected)
  }
  for (const [range, contentRange, expected] of [
    ['bytes=0-3', 'bytes 0-3/9', 'audi'],
    ['bytes=5-', 'bytes 5-8/9', '1234'],
    ['bytes=-3', 'bytes 6-8/9', '234'],
    ['bytes=7-99', 'bytes 7-8/9', '34'],
  ]) {
    const response = await raw(audioPath, { root: 'work', range })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), contentRange)
    assert.equal(response.headers.get('content-length'), String(expected.length))
    assert.equal(await response.text(), expected)
  }
  for (const range of ['bytes=10-', 'bytes=4-2', 'bytes=0-1,3-4', 'bytes=-0']) {
    const response = await raw(audioPath, { root: 'work', range })
    assert.equal(response.status, 416)
    assert.equal(response.headers.get('content-range'), 'bytes */9')
    await response.text()
  }

  const download = await raw(pdfPath, { download: true })
  assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.PDF")
  assert.equal(await download.text(), '%PDF-123')
  // Seed read-only archive fixtures in the temporary work root. Only /read exposes the source as text.
  for (const [category, folder, name, content] of [
    ['creations', 'creations/小雨/游戏', '星空.html', '<script>fixture</script>'],
    ['creations', 'creations/小雨/脚本', '统计.mjs', 'console.log(1)'],
    ['diaries', 'diaries/小雨', '今天.md', '# 晚风'],
  ] as const) {
    const dir = join(policyStore.get().workDir, folder)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, name), content)
    const path = folder + '/' + name
    const list = await get(PANEL_ROUTES.workspaceOverview, { root: 'work', category, q: name, limit: '1' })
    assert.equal(list.status, 200)
    const { files } = (await list.json() as { data: typeof data }).data
    assert.deepEqual(files.map((file) => [file.category, file.relativePath]), [[category, path]])
    const read = await get(PANEL_ROUTES.workspaceRead, { root: 'work', path })
    assert.equal((await read.json() as { data: { content: string } }).data.content, content)
    const response = await raw(path, { root: 'work', download: category === 'diaries' })
    assert.equal(response.status, 200)
    if (category === 'creations') assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment;/u)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await response.text(), content)
  }
  for (const ext of ['svg', 'html', 'htm', 'xhtml', 'xml', 'js', 'mjs']) {
    const path = 'files/active.' + ext
    assert.ok(guard.writeFile({ root: 'download', relativePath: path, content: '<script>fixture</script>' }).ok)
    const response = await raw(path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment;/u)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    await response.text()
  }
  assert.ok(guard.writeFile({ root: 'download', relativePath: 'empty.txt', content: '' }).ok)
  const empty = await raw('empty.txt')
  assert.equal(empty.status, 200)
  assert.equal(empty.headers.get('content-length'), '0')
  assert.equal(await empty.text(), '')
  for (const [response, status] of [
    [await raw('../workspace/mix/blob.bin'), 400],
    [await raw('documents'), 400],
    [await raw(pdfPath, { owner: false }), 403],
    [await get(PANEL_ROUTES.workspaceOverview, {}, undefined, false), 403],
  ] as const) {
    assert.equal(response.status, status)
    await response.text()
  }
})
