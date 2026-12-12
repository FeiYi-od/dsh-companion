import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate as settleEvents } from 'node:timers/promises'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import type { ConversationId } from '../../src/contracts/common.ts'
import { recallMemory } from '../../src/core/memory/recall.ts'
import { createMemoryWritePort, type MemoryIngestInput } from '../../src/core/memory/write-port.ts'
import { createPlatformSessionMap } from '../../src/core/turn/platform-session-map.ts'
import { createModelRouteStore } from '../../src/host/dsh/model-routing.ts'
import { composeCompanion } from '../../src/index.ts'

test('模型沉淀按当前世界、联系人或群分别去重，群发言不生成个人画像', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-memory-extract-'))
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  const text = '我喜欢去山顶拍摄夜景'
  let runtime: Awaited<ReturnType<typeof composeCompanion>> | undefined
  let db: DatabaseSync | undefined
  try {
    createModelRouteStore(dataDir).write({ memory: { provider: 'test-provider', model: 'test-model' } })
    runtime = await composeCompanion(ctx, {
      dataDir, personaDir: join(dataDir, 'persona'), enableIdentity: false,
      enableOutbound: false, enableLifeEngine: false, enableProactive: false,
      memoryExtractionStream: async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ quotes: [text], traits: ['爱好户外摄影'] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    db = new DatabaseSync(runtime.dbPath)
    const ids = runtime.identityIds()
    const ownerId = '50000101'
    const other = createMemoryWritePort(db, { ...ids, worldId: 'other-world' })
    assert.ok(other.ingest({ eventId: 'elsewhere', scope: 'contact_private', ownerId, type: 'user_fact', content: text }).ok)
    const mappings = createPlatformSessionMap(db)
    for (const kind of ['private', 'group'] as const) {
      const conversation = `snowluma:${kind}:1234`
      const mapped = mappings.ensure({ conversation, kind, platform: 'qq', endpointId: 'snowluma' })
      assert.ok(mapped.ok)
      assert.ok(mappings.bindContact(conversation, ownerId).ok)
      for (const turn of [1, 2]) {
        const result = await runtime.extractMemoryCandidates({
          sessionId: mapped.value.dshSessionId, text, turn, trustedUserMessage: true,
        })
        assert.ok(result.ok)
      }
    }
    const rows = db.prepare(`select scope, scope_owner_id, kind from memory
      where persona_id = ? and world_id = ? order by id`).all(ids.personaId, ids.worldId)
    assert.deepEqual(rows.map(row => [row.scope, row.scope_owner_id, row.kind]), [
      ['contact_private', ownerId, 'user_fact'],
      ['contact_private', ownerId, 'preference'],
      ['group_public', 'snowluma:group:1234', 'user_fact'],
    ])
  } finally {
    db?.close()
    runtime?.dispose()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

test('原生 DSH 使用当前会话提问召回公开记忆，私聊与群聊按可信归属隔离', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-native-memory-'))
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  const owner = '50000101'
  const previousOwner = process.env.DSH_COMPANION_OWNER_UIN
  process.env.DSH_COMPANION_OWNER_UIN = owner
  const leave = new Set<() => void>()
  let runtime: Awaited<ReturnType<typeof composeCompanion>> | undefined
  let db: DatabaseSync | undefined

  try {
    runtime = await composeCompanion(ctx, {
      dataDir,
      personaDir: join(dataDir, 'persona'),
      enableIdentity: false,
      enableOutbound: false,
      enableLifeEngine: false,
      enableProactive: false,
    })
    db = new DatabaseSync(runtime.dbPath)
    const ids = runtime.identityIds()
    const writer = createMemoryWritePort(db, ids)
    const publicText = '鲤形铭牌的公开记号是蓝章'
    const ownerText = '鲤形铭牌的私人暗号是墨羽'
    const groupText = '鲤形铭牌的本群记号是鹅卵石'
    const unrelatedGroupText = '鲤形铭牌的别群记号是稻草'
    const group = 'snowluma:group:1000'
    const anotherGroup = 'snowluma:group:2000'
    for (const [key, foreign] of Object.entries({
      persona: { ...ids, personaId: 'other-persona' },
      world: { ...ids, worldId: 'other-world' },
    })) {
      const foreignWriter = createMemoryWritePort(db, foreign)
      for (const type of ['preference', 'ephemeral_context']) {
        assert.ok(foreignWriter.ingest({
          eventId: `foreign-${key}-${type}`, scope: 'contact_private', type,
          ownerId: owner, content: `鲤形铭牌 外部记忆 ${key} ${type}`,
        }).ok)
      }
    }
    const seed = (input: MemoryIngestInput) => {
      const result = writer.ingest(input)
      assert.equal(result.ok, true, 'fixture memory should be written')
    }
    seed({ eventId: 'public', scope: 'world-public', type: 'world_fact', content: publicText })
    seed({ eventId: 'private', scope: 'contact_private', type: 'preference', ownerId: owner, content: ownerText })
    seed({ eventId: 'group', scope: 'group_public', type: 'world_fact', conversationId: group as ConversationId, content: groupText })
    seed({ eventId: 'unrelated-group', scope: 'group_public', type: 'world_fact', conversationId: anotherGroup as ConversationId, content: unrelatedGroupText })

    const mappings = createPlatformSessionMap(db)
    const mapped = (conversation: string, kind: 'private' | 'group') => {
      const info = mappings.ensure({ conversation, kind, platform: 'qq', endpointId: 'snowluma' })
      assert.equal(info.ok, true)
      assert.equal(mappings.bindContact(conversation, owner).ok, true)
      return info.value.dshSessionId
    }
    const register = async (name: string) => {
      const id = SessionId(name)
      const agent = { id, session: { id }, options: {}, status: 'idle' } as Agent
      const scope = createScope(ctx, { id: `scope-${name}` })
      Object.assign(agent, { ctx: scope.ctx })
      const detach = ctx.agents.enter(agent, undefined)
      leave.add(detach)
      await ctx.agents.announce(agent, 'startup')
      return { agent, detach }
    }
    const native = await register('native-one')
    const other = await register('native-two')
    const privateChat = await register(mapped('snowluma:private:50000101', 'private'))
    const groupChat = await register(mapped(group, 'group'))
    const prompt = async (agent: Agent) => JSON.stringify(await ctx.systemPrompt.assemble(assembleContextFor(agent)))
    const ask = async (agent: Agent, sourceKind: 'user' | 'inject' = 'user') => {
      ctx.emit('session/event', agent.session, {
        type: 'user/message',
        data: { source: { kind: sourceKind }, content: [{ type: 'text', text: '鲤形铭牌' }] },
      } as never)
      await settleEvents()
    }

    assert.ok(!(await prompt(native.agent)).includes(ownerText), 'unbound native chats cannot presume the configured platform owner')
    await ask(native.agent)
    const nativePrompt = await prompt(native.agent)
    assert.ok(nativePrompt.includes(publicText))
    assert.ok(!nativePrompt.includes(ownerText) && !nativePrompt.includes(groupText))
    assert.ok(!(await prompt(other.agent)).includes(publicText), 'native sessions do not borrow another session prompt query')
    const forgedPrompt = JSON.stringify(await ctx.systemPrompt.assemble({ scope: { id: native.agent.id } }))
    assert.ok(!forgedPrompt.includes(publicText), 'arbitrary scope-shaped objects cannot impersonate a native Agent')
    const legacyPrompt = JSON.stringify(await ctx.systemPrompt.assemble({ scope: scopeOf(native.agent.ctx) }))
    assert.ok(legacyPrompt.includes(publicText), 'the registered context scope maps to the same native session')

    await ask(privateChat.agent)
    const privatePrompt = await prompt(privateChat.agent)
    assert.ok(privatePrompt.includes(ownerText), 'a persisted direct-message binding keeps its original recall')
    assert.ok(!privatePrompt.includes('外部记忆'), 'model prompts must respect both persona and world')
    await ask(groupChat.agent)
    const groupPrompt = await prompt(groupChat.agent)
    assert.ok(groupPrompt.includes(groupText))
    assert.ok(!groupPrompt.includes(ownerText) && !groupPrompt.includes(unrelatedGroupText))

    const tool = await ctx.tools.execute({
      agent: groupChat.agent, name: 'companion_recall', callId: ToolCallId('group-recall'),
      arguments: { query: '鲤形铭牌' }, signal: new AbortController().signal,
    })
    const groupHits = JSON.stringify(tool.value)
    assert.ok(groupHits.includes(groupText) && !groupHits.includes(ownerText) && !groupHits.includes(unrelatedGroupText))

    const options = { ...ids, scopes: ['contact_private'] as const, contactId: owner, nowMs: Date.now() }
    for (const query of ['', '鲤形铭牌']) {
      const outcome = recallMemory(db, { ...options, query, candidateLimit: 1 })
      assert.deepEqual(outcome.hits.map(hit => hit.content), [ownerText])
    }
    const message = '鲤形铭牌'
    assert.equal(runtime.composeReplyFor({ message }).memories, 0)
    assert.equal(runtime.composeReplyFor({ message, ownerId: owner }).memories, 1)
    assert.equal(runtime.composeReplyFor({ message, ownerId: owner, groupId: 'unknown' }).memories, 0)
    runtime.settleTurn('群里的独立记忆', { sessionId: groupChat.agent.session.id, turn: 7 })
    assert.equal(runtime.composeReplyFor({ message, ownerId: owner, groupId: group }).memories, 2)
    assert.equal(runtime.composeReplyFor({ message, ownerId: owner }).memories, 1)
    db.prepare("update memory set archived = 1 where idem_key = 'private'").run()
    assert.equal(runtime.composeReplyFor({ message, ownerId: owner }).memories, 0)

    await ask(native.agent, 'inject')
    assert.ok(!(await prompt(native.agent)).includes(publicText), 'injected content neither becomes nor reuses a user query')
    await ask(native.agent)
    ctx.emit('session/event', native.agent.session, { type: 'turn/end', data: { turn: 1, reason: 'idle' } } as never)
    await settleEvents()
    assert.ok(!(await prompt(native.agent)).includes(publicText), 'settled turns do not leave a stale recall query')
    await ask(native.agent)
    native.detach()
    leave.delete(native.detach)
    await settleEvents()
    const resumed = await register('native-one')
    assert.ok(!(await prompt(resumed.agent)).includes(publicText), 'resumed sessions start without a stale transient recall query')
  } finally {
    for (const detach of leave) detach()
    db?.close()
    runtime?.dispose()
    if (previousOwner === undefined) delete process.env.DSH_COMPANION_OWNER_UIN
    else process.env.DSH_COMPANION_OWNER_UIN = previousOwner
    await rm(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})
