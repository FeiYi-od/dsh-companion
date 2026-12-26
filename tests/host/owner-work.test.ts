import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createOwnerWorkQueue } from '../../src/host/dsh/owner-work.ts'

test('verified owner work reaches a dedicated native session and retries use its native receipt', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-owner-work-'))
  try {
    const cwd = await realpath(folder)
    const created: { workspaceId: string; sessionId: string }[] = []
    const registered: string[] = []
    const attached = new Set<string>()
    const requests: { requestId: string; sessionId: string; mode: string; content: readonly { text: string }[] }[] = []
    const service = {
      async create(input: { workspaceId: string; sessionId: string }) {
        created.push(input)
        return { sessionId: input.sessionId }
      },
      async resolveAgent(id: string) {
        if (!created.some(({ sessionId }) => sessionId === id)) return { error: 'not found' }
        return { agent: { session: { id, header: { cwd } } } }
      },
      async prompt(request: (typeof requests)[number]) {
        requests.push(request)
        return { accepted: true }
      },
    }
    const queue = createOwnerWorkQueue({
      service: () => service,
      workspaceRegistry: () => ({
        async create(path: string) {
          registered.push(path)
          return { id: 'work-fixture', path, async attachSession(id: string) { attached.add(id) } }
        },
      }),
      workspace: () => folder,
    })
    const text = '只读核对测试目录里服务状态文件。'
    const [first, duplicate] = await Promise.all([queue('verified-qq-message', text), queue('verified-qq-message', text)])
    assert.ok(first.ok)
    assert.deepEqual(duplicate, first)
    assert.equal(created.length, 1)
    assert.deepEqual(registered, [cwd])
    assert.equal(created[0]?.workspaceId, 'work-fixture')
    assert.deepEqual([...attached], [first.sessionId])
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0], { requestId: first.requestId, sessionId: first.sessionId, mode: 'queue', content: [{ type: 'text', text }] })
    assert.deepEqual(await queue('verified-qq-message', text), first)
    assert.equal(created.length, 1)
    assert.equal(requests.length, 1, 'a second submit during native durable admission must reuse the receipt')
    // The legacy signature with an explicit signal and no fourth argument stays compatible.
    const withSignal = await queue('verified-qq-message-signal', text, new AbortController().signal, undefined)
    assert.ok(withSignal.ok)
    assert.equal(requests.length, 2)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('owner work with no explicitly configured workspace cannot reach the native controller', async () => {
  const queue = createOwnerWorkQueue({
    service: () => assert.fail('must not load controller'),
    workspaceRegistry: () => assert.fail('must not load workspace registry'),
    workspace: () => undefined,
  })
  assert.deepEqual(await queue('verified-qq-message', '检查状态'), { ok: false, code: 'NOT_CONFIGURED' })
})

interface FixtureOptions {
  readonly header?: Record<string, unknown>
  readonly authorized?: () => boolean
  readonly approve?: (id: string, signal: AbortSignal) => Promise<boolean>
  readonly accept?: boolean
}

function existingSessionFixture(sessionId: string, options: FixtureOptions = {}) {
  const created: unknown[] = []
  const resolved: string[] = []
  const approvals: string[] = []
  const requests: { requestId: string; sessionId: string; mode: string; content: readonly { text: string }[] }[] = []
  let workspaceCreates = 0
  const service = {
    async create(input: unknown) {
      created.push(input)
      return { sessionId: (input as { sessionId: string }).sessionId }
    },
    async resolveAgent(id: string) {
      resolved.push(id)
      return { agent: { session: { id, header: { cwd: '/somewhere', ...options.header } } } }
    },
    async prompt(request: (typeof requests)[number]) {
      requests.push(request)
      return { accepted: options.accept ?? true }
    },
  }
  const queue = createOwnerWorkQueue({
    service: () => service,
    workspaceRegistry: () => ({
      async create() {
        workspaceCreates += 1
        throw new Error('existing sessions must not create workspaces')
      },
    }),
    workspace: () => undefined,
    canContinueSession: async (id, signal) => {
      approvals.push(id)
      return options.approve === undefined ? true : options.approve(id, signal)
    },
  })
  return {
    queue,
    created,
    resolved,
    approvals,
    requests,
    workspaceCreates: () => workspaceCreates,
    authorized: options.authorized ?? (() => true),
  }
}

test('authorized owner work continues a cool existing native session without creating a workspace', async () => {
  const fixture = existingSessionFixture('native-root-1')
  const result = await fixture.queue('approved-message-1', '继续核对服务状态。', undefined, {
    sessionId: 'native-root-1',
    authorized: fixture.authorized,
  })
  assert.ok(result.ok)
  assert.equal(result.sessionId, 'native-root-1')
  assert.equal(fixture.workspaceCreates(), 0)
  assert.deepEqual(fixture.created, [], 'no session is created for an existing target')
  assert.deepEqual(fixture.approvals, ['native-root-1'])
  assert.deepEqual(fixture.resolved, ['native-root-1'])
  assert.deepEqual(fixture.requests, [{
    requestId: result.requestId,
    sessionId: 'native-root-1',
    mode: 'queue',
    content: [{ type: 'text', text: '继续核对服务状态。' }],
  }])
  // Same key + same target reuses the native receipt without another prompt.
  assert.deepEqual(await fixture.queue('approved-message-1', '继续核对服务状态。', undefined, {
    sessionId: 'native-root-1',
    authorized: fixture.authorized,
  }), result)
  assert.equal(fixture.requests.length, 1)
})

test('receipts are isolated: a different target for the same key is submitted separately', async () => {
  const created: string[] = []
  const requests: { sessionId: string; requestId: string }[] = []
  const headers = new Map<string, Record<string, unknown>>([
    ['native-root-a', {}],
    ['native-root-b', {}],
  ])
  const service = {
    async create(input: { sessionId: string }) {
      created.push(input.sessionId)
      headers.set(input.sessionId, { cwd: tmpRoot })
      return { sessionId: input.sessionId }
    },
    async resolveAgent(id: string) {
      const header = headers.get(id)
      return header === undefined ? {} : { agent: { session: { id, header } } }
    },
    async prompt(request: { sessionId: string; requestId: string }) {
      requests.push({ sessionId: request.sessionId, requestId: request.requestId })
      return { accepted: true }
    },
  }
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-owner-work-')))
  const queue = createOwnerWorkQueue({
    service: () => service,
    workspaceRegistry: () => ({
      async create(path: string) {
        return { id: 'work-fixture', path, async attachSession() {} }
      },
    }),
    workspace: () => tmpRoot,
    canContinueSession: async () => true,
  })
  try {
    const toA = await queue('same-key', '第一条', undefined, { sessionId: 'native-root-a', authorized: () => true })
    assert.ok(toA.ok)
    assert.equal(toA.sessionId, 'native-root-a')
    // A dedicated-session request under the same key must not reuse A's receipt.
    const dedicated = await queue('same-key', '第一条')
    assert.ok(dedicated.ok)
    assert.match(dedicated.sessionId, /^dshc-owner-work-/)
    assert.notEqual(dedicated.requestId, toA.requestId)
    // A different existing target under the same key must not reuse A's receipt.
    const toB = await queue('same-key', '第一条', undefined, { sessionId: 'native-root-b', authorized: () => true })
    assert.ok(toB.ok)
    assert.equal(toB.sessionId, 'native-root-b')
    // And the first target still receives its own receipt.
    assert.deepEqual(await queue('same-key', '第一条', undefined, { sessionId: 'native-root-a', authorized: () => true }), toA)
    assert.deepEqual(requests.map(({ sessionId }) => sessionId), ['native-root-a', dedicated.sessionId, 'native-root-b'])
    assert.equal(created.length, 1)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

for (const [label, header] of [
  ['subagent origin', { origin: 'subagent' }],
  ['platform origin', { origin: 'qq' }],
  ['delegation depth', { delegationDepth: 1 }],
  ['parent session', { parentSession: 'native-root-0' }],
] as const) {
  test(`owner work refuses a session that is not a native root (${label}) and never prompts`, async () => {
    const fixture = existingSessionFixture('native-child', { header })
    const result = await fixture.queue('approved-message-2', '继续。', undefined, {
      sessionId: 'native-child',
      authorized: () => true,
    })
    assert.deepEqual(result, { ok: false, code: 'UNAVAILABLE' })
    assert.equal(fixture.requests.length, 0)
    assert.equal(fixture.workspaceCreates(), 0)
    assert.deepEqual(fixture.created, [])
  })
}

test('owner work refuses an unknown session and never prompts', async () => {
  const requests: unknown[] = []
  const queue = createOwnerWorkQueue({
    service: () => ({
      async create() { return { sessionId: 'unused' } },
      async resolveAgent() { return { error: 'not found' } },
      async prompt(request: unknown) { requests.push(request); return { accepted: true } },
    }),
    workspaceRegistry: () => ({ async create() { return { id: 'x', path: '/', attachSession() {} } } }),
    workspace: () => undefined,
    canContinueSession: async () => true,
  })
  assert.deepEqual(
    await queue('approved-message-3', '继续。', undefined, { sessionId: 'missing', authorized: () => true }),
    { ok: false, code: 'UNAVAILABLE' },
  )
  assert.equal(requests.length, 0)
})

test('owner work refuses when explicit authorization is revoked before or after await, without prompting', async () => {
  const revokedBefore = existingSessionFixture('native-root-2', { authorized: () => false })
  assert.deepEqual(
    await revokedBefore.queue('approved-message-4', '继续。', undefined, { sessionId: 'native-root-2', authorized: revokedBefore.authorized }),
    { ok: false, code: 'UNAUTHORIZED' },
  )
  assert.deepEqual(revokedBefore.approvals, [])
  assert.equal(revokedBefore.requests.length, 0)

  let valid = true
  const revokedAfter = existingSessionFixture('native-root-3', {
    authorized: () => valid,
    approve: async () => { valid = false; return true },
  })
  assert.deepEqual(
    await revokedAfter.queue('approved-message-5', '继续。', undefined, { sessionId: 'native-root-3', authorized: revokedAfter.authorized }),
    { ok: false, code: 'UNAUTHORIZED' },
  )
  assert.equal(revokedAfter.requests.length, 0)
  assert.equal(revokedAfter.workspaceCreates(), 0)

  const noCallback = existingSessionFixture('native-root-4')
  assert.deepEqual(
    await noCallback.queue('approved-message-6', '继续。', undefined, { sessionId: 'native-root-4' }),
    { ok: false, code: 'UNAUTHORIZED' },
  )
  assert.equal(noCallback.requests.length, 0)
})

test('owner work refuses when canContinueSession rejects or throws, and prompts nothing', async () => {
  const rejecting = existingSessionFixture('native-root-5', { approve: async () => false })
  assert.deepEqual(
    await rejecting.queue('approved-message-7', '继续。', undefined, { sessionId: 'native-root-5', authorized: () => true }),
    { ok: false, code: 'UNAUTHORIZED' },
  )
  assert.equal(rejecting.requests.length, 0)

  const throwing = existingSessionFixture('native-root-6', {
    approve: async () => { throw new Error('permission store unavailable') },
  })
  assert.deepEqual(
    await throwing.queue('approved-message-8', '继续。', undefined, { sessionId: 'native-root-6', authorized: () => true }),
    { ok: false, code: 'UNAUTHORIZED' },
  )
  assert.equal(throwing.requests.length, 0)

  const noBridge = createOwnerWorkQueue({
    service: () => assert.fail('must not load controller'),
    workspaceRegistry: () => assert.fail('must not load workspace registry'),
    workspace: () => undefined,
  })
  assert.deepEqual(
    await noBridge('approved-message-9', '继续。', undefined, { sessionId: 'native-root-7', authorized: () => true }),
    { ok: false, code: 'UNAUTHORIZED' },
  )
})

test('owner work honors abort during approval and never prompts', async () => {
  const controller = new AbortController()
  const fixture = existingSessionFixture('native-root-8', {
    approve: async (_id, signal) => {
      controller.abort()
      signal.throwIfAborted()
      return true
    },
  })
  await assert.rejects(
    fixture.queue('approved-message-10', '继续。', controller.signal, { sessionId: 'native-root-8', authorized: () => true }),
    { name: 'AbortError' },
  )
  assert.equal(fixture.requests.length, 0)
})

test('owner work with an existing target still reports NOT_CONFIGURED-free structured failures for bad arguments', async () => {
  const fixtures = existingSessionFixture('native-root-9')
  assert.deepEqual(
    await fixtures.queue('', '继续。', undefined, { sessionId: 'native-root-9', authorized: () => true }),
    { ok: false, code: 'INVALID_ARGUMENT' },
  )
  assert.deepEqual(
    await fixtures.queue('approved-message-11', '继续。', undefined, { sessionId: '', authorized: () => true }),
    { ok: false, code: 'INVALID_ARGUMENT' },
  )
  assert.deepEqual(
    await fixtures.queue('approved-message-12', '继续。', undefined, { sessionId: 42 } as never),
    { ok: false, code: 'INVALID_ARGUMENT' },
  )
  assert.equal(fixtures.requests.length, 0)
})

test('owner can choose a registered native workspace without adding a workspace or bypassing authorization', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-owner-work-selected-'))
  try {
    const cwd = await realpath(folder)
    const created = new Map<string, string>()
    let prompts = 0
    let valid = true
    const directory = {
      id: 'selected', path: cwd, title: '运维工作区', attachSession() {},
    }
    const registry = {
      get: (id: string) => id === directory.id ? directory : undefined,
      list: () => [directory],
      create: () => assert.fail('registered selection must not create a workspace'),
    }
    const submit = createOwnerWorkQueue({
      workspace: () => undefined, workspaceRegistry: () => registry,
      service: () => ({
        async create({ workspaceId, sessionId }: { workspaceId: string; sessionId: string }) {
          assert.equal(workspaceId, directory.id)
          created.set(sessionId, cwd)
          return { sessionId }
        },
        resolveAgent: async (id: string) => created.has(id) ? { agent: { session: { id, header: { cwd } } } } : {},
        async prompt() { prompts += 1; return { accepted: true } },
      }),
    })
    const signal = new AbortController().signal
    assert.deepEqual(await submit('job', '验收', signal, { workspaceId: 'selected' }), { ok: false, code: 'UNAUTHORIZED' })
    const approved = { authorized: () => valid }
    assert.deepEqual(await submit('job', '验收', signal, { ...approved, workspaceId: 'missing' }), { ok: false, code: 'NOT_CONFIGURED' })
    assert.deepEqual(await submit('job', '验收', signal, { ...approved, workspaceId: 'selected', sessionId: 'a' }), { ok: false, code: 'INVALID_ARGUMENT' })
    const first = await submit('job', '验收', signal, { ...approved, workspaceId: 'selected' })
    assert.ok(first.ok)
    assert.equal(created.has(first.sessionId), true)
    assert.deepEqual(await submit('job', '验收', signal, { ...approved, workspaceId: 'selected' }), first)
    valid = false
    assert.deepEqual(await submit('job', '验收', signal, { ...approved, workspaceId: 'selected' }), { ok: false, code: 'UNAUTHORIZED' })
    assert.equal(prompts, 1)
  } finally { await rm(folder, { recursive: true, force: true }) }
})
