/**
 * 端到端证据：面板同源接口层（M1-J / task-28）
 *
 * 真实宿主：`@deepseek-ai/cordis` Context + **真实 `WebServer`**（`dsh-host-webserver`，
 * 绑定 127.0.0.1:0 让 OS 分配端口）+ 真实 `fetch` 走 HTTP 全链路。
 * 服务层是替身（`PanelApi`），因为我们只验证"鉴权 → 转发 → 错误映射 → 脱敏"这条链路。
 *
 * 运行：
 *   & $node src/host/dsh/client-routes.e2e.ts
 *
 * 六组证据：
 *   A 未鉴权 → 401（浏览器拿不到任何数据，也拿不到内部细节）
 *   B 带正确 CSRF 的写 → 200 + 新 revision
 *   C 错误 revision → 409
 *   D 两条通道同请求同结论（HTTP vs IPC 逐例对比）
 *   E 内部错误脱敏：抛错里带凭据与路径，响应体不得出现
 *   F GET 写 / payload 过大 / 超时 各自的响应形状
 *
 * 退出码：任一断言失败 → 1。
 */
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'

import type { PanelApi, PanelRouteDeps } from './client-routes.ts'
import {
  PANEL_PREFIX,
  PANEL_ROUTES,
  authorizePanelRequest,
  handleIpcPanelRequest,
  installConfiguredPanelRoutes,
  installPanelRoutes,
  panelRoutesCapability,
} from './client-routes.ts'

function line(title: string): void {
  console.log(`\n${'='.repeat(74)}\n${title}\n${'='.repeat(74)}`)
}

const ORIGIN = 'https://panel.invalid'

// ---------------------------------------------------------------------------
// 服务层替身（只实现本层要转发的方法）
// ---------------------------------------------------------------------------
let revision = 1
const calls: string[] = []
const api = {
  memory: {
    async list() {
      calls.push('list')
      return { ok: true, value: { items: [{ memoryId: 'm-1', content: '乌龙茶' }], nextCursor: undefined } }
    },
    async get(memoryId: string) {
      calls.push(`get:${String(memoryId)}`)
      return { ok: true, value: { memoryId: String(memoryId), contentFull: '乌龙茶', revision } }
    },
    async timeline() {
      calls.push('timeline')
      return { ok: true, value: { items: [], nextCursor: undefined } }
    },
    async graph() {
      calls.push('graph')
      return { ok: true, value: { nodes: [], edges: [] } }
    },
    async stats() {
      calls.push('stats')
      return { ok: true, value: { byScope: { contact_private: 1 }, byKind: {}, byStatus: {} } }
    },
    async mutate(mutation: unknown) {
      calls.push('mutate')
      const m = mutation as { expectedRevision?: number }
      if (m.expectedRevision !== revision) {
        return { ok: false, error: { code: 'CONFLICT_REVISION', message: 'revision 不匹配', retryable: false } }
      }
      revision += 1
      return { ok: true, value: { affected: ['m-1'], revision, uncertain: false } }
    },
    async diagnostics() {
      calls.push('diagnostics')
      return { ok: true, value: { providers: [], conflicts: [], quarantinedCandidates: [], recentRejections: [], indexHealth: { fts: 'ok', integrity: 'ok' } } }
    },
    async changes(cursor: string) {
      calls.push(`changes:${cursor}`)
      return { ok: true, value: { cursor: '9', upserts: [], deletes: [], hasMore: false, minRetainedSeq: 0, resyncRequired: false } }
    },
  },
  egress: {
    async receipts() {
      calls.push('receipts')
      return { ok: true, value: { items: [{ intentKey: 'i-1', state: 'uncertain' }] } }
    },
  },
  providers: {
    async health() {
      calls.push('health')
      return { ok: true, value: [{ providerId: 'memory.default', state: 'callable' }] }
    },
    conflicts() {
      calls.push('conflicts')
      return [{ key: 'prompt-section:persona', parties: ['a', 'b'] }]
    },
  },
}
// 测试替身：只实现本层会转发的方法，字段不全所以显式断言成服务层视图（不是"假装类型通过"，而是替身约定）。
const panelApi = api as unknown as PanelApi

const deps: PanelRouteDeps = {
  api: panelApi,
  auth: {
    allowedOrigins: [ORIGIN],
    roleOfSession: (sessionId) => (sessionId === 'sess-owner' ? 'owner' : 'guest'),
  },
  timeoutMs: 1500,
  maxBodyBytes: 1024,
  onError: (error) => calls.push(`onError:${error instanceof Error ? error.message : String(error)}`),
}

// ---------------------------------------------------------------------------
// 真实宿主 + 真实 WebServer
// ---------------------------------------------------------------------------
const ctx = new Context()
// 必须用 `ctx.plugin(...)` 加载：直接 `new WebServer(ctx, …)` 只会构造服务，**绑定监听器的 effect
// 不会激活**（实测 fiber 停在 LOADING，`getOrigin()` 永远抛 "origin read before the listener bound a port"）。
// 宿主本身也是按插件加载的，所以这条路径更接近真实。
const webServerFork = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
// 服务注册与端口绑定都在激活阶段异步完成：先等 `ctx.webServer` 出现且 `port` 已分配。
for (let attempt = 0; attempt < 200 && ctx.webServer?.port === undefined; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 20))
}
const disposeRoutes = installPanelRoutes(ctx, deps)
const base = ctx.webServer.getOrigin()
console.log(`真实 WebServer 监听于 ${base}；前缀路由 ${PANEL_PREFIX}`)

const goodHeaders = {
  origin: ORIGIN,
  cookie: 'dsh_panel_session=sess-owner; dsh_panel_csrf=tok-123',
  'x-dsh-csrf': 'tok-123',
  'content-type': 'application/json',
}

async function httpGet(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, { headers })
  return { status: response.status, body: await response.json() }
}

async function httpPost(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
}

// ---------------------------------------------------------------------------
// A：未鉴权 → 401，且不含内部信息
// ---------------------------------------------------------------------------
line('A｜未鉴权 → 401（且响应体不含内部细节）')
const noCookie = await httpGet(PANEL_ROUTES.memoryList, { origin: ORIGIN })
console.log(`  无会话 cookie: ${noCookie.status} ${JSON.stringify(noCookie.body)}`)
assert.equal(noCookie.status, 401)
assert.equal(noCookie.body?.error?.code, 'UNAUTHENTICATED')

const badOrigin = await httpGet(PANEL_ROUTES.memoryList, { origin: 'https://evil.invalid', cookie: 'dsh_panel_session=sess-owner' })
console.log(`  错 Origin: ${badOrigin.status} ${JSON.stringify(badOrigin.body)}`)
assert.equal(badOrigin.status, 403)
assert.equal(badOrigin.body?.error?.code, 'ORIGIN_NOT_ALLOWED')

const okRead = await httpGet(PANEL_ROUTES.memoryList, goodHeaders)
console.log(`  授权读: ${okRead.status} data=${JSON.stringify(okRead.body?.data)}`)
assert.equal(okRead.status, 200)

// ---------------------------------------------------------------------------
// B：带正确 CSRF 的写 → 200 + 新 revision
// ---------------------------------------------------------------------------
line('B｜带正确 CSRF 的写 → 200 + 新 revision')
const before = revision
const write = await httpPost(
  PANEL_ROUTES.memoryMutate,
  { mutation: { action: 'pin', memoryId: 'm-1', expectedRevision: revision }, audience: { role: 'owner' } },
  goodHeaders,
)
console.log(`  POST mutate: ${write.status} data=${JSON.stringify(write.body?.data)}（revision ${before} → ${revision}）`)
assert.equal(write.status, 200)
assert.equal(write.body?.data?.revision, before + 1)

const noCsrf = await httpPost(
  PANEL_ROUTES.memoryMutate,
  { mutation: { action: 'pin', expectedRevision: revision }, audience: { role: 'owner' } },
  { origin: ORIGIN, cookie: 'dsh_panel_session=sess-owner', 'content-type': 'application/json' },
)
console.log(`  缺 CSRF 头: ${noCsrf.status} code=${noCsrf.body?.error?.code}`)
assert.equal(noCsrf.status, 403)
assert.equal(noCsrf.body?.error?.code, 'CSRF_FAILED')

// ---------------------------------------------------------------------------
// C：错误 revision → 409
// ---------------------------------------------------------------------------
line('C｜错误 revision → 409（契约错误码映射）')
const conflict = await httpPost(
  PANEL_ROUTES.memoryMutate,
  { mutation: { action: 'pin', expectedRevision: 999 }, audience: { role: 'owner' } },
  goodHeaders,
)
console.log(`  POST mutate(陈旧 revision): ${conflict.status} code=${conflict.body?.error?.code}`)
assert.equal(conflict.status, 409)
assert.equal(conflict.body?.error?.code, 'CONFLICT_REVISION')

// ---------------------------------------------------------------------------
// D：两条通道同请求同结论
// ---------------------------------------------------------------------------
line('D｜两条通道：同一份裁决逻辑，通道中立事实结论一致')
// 说明（重要）：两条通道的**鉴权证据输入本来就不同**（HTTP 需要 Origin/cookie/CSRF，
// IPC 需要 senderFrame/nonce），所以"结论一致"的正确表述是：
// **同一份中立事实（方法/路径/角色）→ 同一个裁决 → 同一个状态码**；
// 通道特有的证据缺失另用各自断言证明（HTTP 401 / IPC 403）。
const ownerIpc = (path: string, method = 'GET', body?: unknown) =>
  handleIpcPanelRequest(
    { method, path, senderVerified: true, nonceValid: true, sessionId: 'sess-owner', ...(body === undefined ? {} : { body }) },
    deps,
  )
const guestIpc = (path: string, method = 'GET', body?: unknown) =>
  handleIpcPanelRequest(
    { method, path, senderVerified: true, nonceValid: true, sessionId: 'sess-guest', ...(body === undefined ? {} : { body }) },
    deps,
  )
const guestHeaders = { ...goodHeaders, cookie: 'dsh_panel_session=sess-guest; dsh_panel_csrf=tok-123' }

const neutralCases: { name: string; http: () => Promise<{ status: number }>; ipc: () => Promise<{ status: number }> }[] = [
  { name: 'GET 写（禁止）', http: () => httpGet(PANEL_ROUTES.memoryMutate, goodHeaders), ipc: () => ownerIpc(PANEL_ROUTES.memoryMutate) },
  { name: '读端点用 POST（禁止）', http: () => httpPost(PANEL_ROUTES.memoryList, {}, goodHeaders), ipc: () => ownerIpc(PANEL_ROUTES.memoryList, 'POST', {}) },
  { name: 'guest 写（角色不足）', http: () => httpPost(PANEL_ROUTES.memoryMutate, { mutation: {}, audience: {} }, guestHeaders), ipc: () => guestIpc(PANEL_ROUTES.memoryMutate, 'POST', { mutation: {}, audience: {} }) },
  { name: '授权读', http: () => httpGet(PANEL_ROUTES.memoryList, goodHeaders), ipc: () => ownerIpc(PANEL_ROUTES.memoryList) },
  { name: '未知端点', http: () => httpGet('/dsh-companion/nope', goodHeaders), ipc: () => ownerIpc('/dsh-companion/nope') },
]
for (const item of neutralCases) {
  const httpResult = await item.http()
  const ipcResult = await item.ipc()
  console.log(`  ${item.name}: HTTP ${httpResult.status} / IPC ${ipcResult.status} → ${httpResult.status === ipcResult.status ? '一致' : '不一致'}`)
  assert.equal(ipcResult.status, httpResult.status, `D 期望两条通道结论一致（${item.name}）`)
}

// 同请求 body 一致
const httpSame = await httpGet(PANEL_ROUTES.memoryStats, goodHeaders)
const ipcSame = await ownerIpc(PANEL_ROUTES.memoryStats)
console.log(`  同请求 body 一致: HTTP=${JSON.stringify(httpSame.body)} IPC=${JSON.stringify(ipcSame.body)}`)
assert.deepEqual(ipcSame.body, httpSame.body, 'D 期望两条通道返回同一 body')

// 通道特有证据缺失：各自由自己的通道拒绝（这两条**不该**一致，故意分开断言）
const httpNoSession = await httpGet(PANEL_ROUTES.memoryList, { origin: ORIGIN })
const ipcBadSender = await handleIpcPanelRequest(
  { method: 'GET', path: PANEL_ROUTES.memoryList, senderVerified: false, nonceValid: true, sessionId: 'sess-owner' },
  deps,
)
console.log(`  通道特有缺失: HTTP 无会话 ${httpNoSession.status} / IPC sender 不在白名单 ${ipcBadSender.status}`)
assert.equal(httpNoSession.status, 401)
assert.equal(ipcBadSender.status, 403)

// 两条通道都必须走同一个 `authorizePanelRequest`：直接调用它比对裁决码
const directWriteByGuest = authorizePanelRequest(
  {
    channel: 'ipc',
    method: 'POST',
    path: PANEL_ROUTES.memoryMutate,
    headers: {},
    senderVerified: true,
    nonceValid: true,
    sessionId: 'sess-guest',
  },
  deps.auth,
)
console.log(`  直接调 authorizePanelRequest(guest 写) = ${directWriteByGuest.ok ? 'allow' : directWriteByGuest.code}`)
assert.equal(directWriteByGuest.ok, false, 'D 期望 guest 写被同一个裁决函数拒绝')

// ---------------------------------------------------------------------------
// E：内部错误脱敏
// ---------------------------------------------------------------------------
line('E｜内部错误脱敏：响应体不得出现凭据/路径')
const leakyDeps = {
  ...deps,
  api: {
    ...api,
    memory: {
      ...api.memory,
      async list() {
        throw new Error('sqlite failed at C:\\Users\\me\\secret.db with key sk-abcdefghijklmnop')
      },
    },
  },
}
const leaky = await handleIpcPanelRequest(
  { method: 'GET', path: PANEL_ROUTES.memoryList, senderVerified: true, nonceValid: true, sessionId: 'sess-owner' },
  leakyDeps as unknown as PanelRouteDeps,
)
const leakyText = JSON.stringify(leaky.body)
console.log(`  500 响应体: ${leakyText}`)
assert.equal(leaky.status, 500)
assert.ok(!leakyText.includes('sk-abcdefghijklmnop'), 'E 期望凭据不出现')
assert.ok(!leakyText.includes('C:\\\\Users'), 'E 期望路径不出现')
assert.ok(!leakyText.includes('sqlite'), 'E 期望内部实现细节不出现')

// ---------------------------------------------------------------------------
// F：payload 过大 / 超时 / 未知端点
// ---------------------------------------------------------------------------
line('F｜payload 过大 / 超时 / 未知端点 的响应形状')
const tooLarge = await httpPost(
  PANEL_ROUTES.memoryMutate,
  { mutation: { blob: 'x'.repeat(4096) }, audience: {} },
  goodHeaders,
)
console.log(`  过大 payload: ${tooLarge.status} code=${tooLarge.body?.error?.code}`)
assert.equal(tooLarge.status, 413)

const slowDeps = {
  ...deps,
  timeoutMs: 50,
  api: {
    ...api,
    memory: { ...api.memory, list: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, value: { items: [] } }), 500)) },
  },
}
const timedOut = await handleIpcPanelRequest(
  { method: 'GET', path: PANEL_ROUTES.memoryList, senderVerified: true, nonceValid: true, sessionId: 'sess-owner' },
  slowDeps as unknown as PanelRouteDeps,
)
console.log(`  超时: ${timedOut.status} code=${(timedOut.body as any)?.error?.code}`)
assert.equal(timedOut.status, 504)

const missing = await httpGet('/dsh-companion/nope', goodHeaders)
console.log(`  未知端点: ${missing.status} code=${missing.body?.error?.code}`)
assert.equal(missing.status, 404)

// ---------------------------------------------------------------------------
// 宿主没有 webServer 的场景（NAS 上踩的 404）：必须**显式降级 + 可读原因**，不能抛错
// ---------------------------------------------------------------------------
line('D｜无 webServer 时：installPanelRoutes 返回 undefined，能力位给出可读原因')
disposeRoutes?.()
const afterDispose = panelRoutesCapability(ctx)
console.log(`  卸载后 capability: ${JSON.stringify(afterDispose)}`)
// 卸载 WebServer 插件后再问一次（模拟 headless / 未挂 dsh-host-webserver）
await (webServerFork as unknown as { dispose?: () => Promise<void> }).dispose?.()
const withoutServer = panelRoutesCapability(ctx)
console.log(`  无 webServer 时 capability: ${JSON.stringify(withoutServer)}`)
assert.equal(withoutServer.available, false, 'D 期望无 webServer 时 available=false')
assert.ok(String(withoutServer.reason ?? '').includes('webServer'), 'D 期望原因里点名 webServer（可读，不是 TypeError）')
const installWithoutServer = installConfiguredPanelRoutes(ctx)
console.log(`  无 webServer 时 installConfiguredPanelRoutes: ${JSON.stringify(installWithoutServer)}`)
assert.equal(installWithoutServer.registered, false, 'D 期望 registered=false（不能谎报装上了→面板必然 404）')
const directInstall = installPanelRoutes(ctx, deps)
assert.equal(directInstall, undefined, 'D 期望 installPanelRoutes 在无服务时返回 undefined 而不是抛 TypeError')

// ---------------------------------------------------------------------------
// G：平台集成端点（P1-D）—— 端口未注入必须是 501（不是 404）
//
// 为什么单独验：`404` 会让前端以为"端点不存在/版本不对"，`501` 才是
// "这一版没装配该能力"。两者对用户的含义完全不同（前者让人怀疑装错，后者告诉他还差什么）。
// ---------------------------------------------------------------------------
line('G 平台集成：端口未注入 → 501（不是 404）')
const noPlatformsDeps = { ...deps, api: { memory: api.memory } } as unknown as PanelRouteDeps
for (const [label, request] of [
  ['platforms/status', { method: 'GET' as const, path: PANEL_ROUTES.platformsStatus }],
  ['platforms/qrcode/status', { method: 'GET' as const, path: PANEL_ROUTES.platformsQrcodeStatus, query: { ticket: 'x' } }],
  ['platforms/qrcode', { method: 'POST' as const, path: PANEL_ROUTES.platformsQrcode, body: { platform: 'wechat' } }],
] as const) {
  const response = await handleIpcPanelRequest(
    { ...request, senderVerified: true, nonceValid: true, sessionId: 'sess-owner' },
    noPlatformsDeps,
  )
  console.log(`  ${label}（未装配）: ${response.status} code=${(response.body as { error?: { code?: string } })?.error?.code}`)
  assert.equal(response.status, 501, `G 期望 ${label} 未装配时 501`)
  assert.equal(
    (response.body as { error?: { code?: string } })?.error?.code,
    'UNSUPPORTED_CAPABILITY',
    `G 期望 ${label} 错误码 UNSUPPORTED_CAPABILITY`,
  )
}

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------
console.log('\n路由已摘除（disposer 生效）')
// 卸载插件（含 WebServer）——**不关监听，进程不会退出**（实测：跑到汇总后挂住）。
await (webServerFork as unknown as { dispose?: () => Promise<void> }).dispose?.()
console.log('WebServer 已卸载，监听关闭')

line('汇总')
console.log('  A 未鉴权 → 401 / 错 Origin → 403:      PASS')
console.log('  B 正确 CSRF 写 → 200 + revision+1:     PASS')
console.log('  C 陈旧 revision → 409:                 PASS')
console.log('  D 两条通道同请求同结论:                PASS（4 例状态一致 + body 一致）')
console.log('  E 内部错误脱敏:                        PASS（凭据/路径/实现细节均不出现）')
console.log('  F 413 / 504 / 404:                     PASS')
