import assert from 'node:assert/strict'
import test from 'node:test'

import { createOwnerPlatformAccess } from '../../src/host/dsh/owner-platform.ts'
import { toRawSegments } from '../../src/channels/onebot11/segment.ts'
import type {
  OwnerPlatformInvocation,
  OwnerPlatformRequest,
  OwnerPlatformResult,
  OwnerPlatformTarget,
} from '../../src/host/dsh/owner-platform.ts'
import type { OutboundIntent } from '../../src/contracts/events.ts'
import type { EndpointActionOutcome } from '../../src/channels/onebot11/transport/transport.ts'

/* ── 合成适配器：可信实时目录 + 记录出站意图的 sendOutbound ── */

const OWNER_SESSION = 'snowluma:private:10001'
const OWNER_QQ = '1000000002'
const FRIEND_QQ = '1000000006'
const GROUP_A = '1000000005'
const GROUP_B = '81001122'
const BILI_UID = '4567890'
const BILI_OTHER = '777'

const DIRECTORY: readonly OwnerPlatformTarget[] = [
  { id: OWNER_QQ, label: '主人', conversationId: `snowluma:private:${OWNER_QQ}`, platform: 'qq-snowluma' },
  { id: FRIEND_QQ, label: '小北', conversationId: `napcat:private:${FRIEND_QQ}`, platform: 'qq-napcat' },
  { id: GROUP_A, label: '摄影群', conversationId: `snowluma:group:${GROUP_A}`, platform: 'qq-snowluma' },
  // 群同样可以在 NapCat 上（两个 QQ adapter 都能发群）
  { id: GROUP_B, label: '手游群', conversationId: `napcat:group:${GROUP_B}`, platform: 'qq-napcat' },
  // B 站：真实会话键只有 bilibili:dm:<UID>
  { id: BILI_UID, label: '阿岚', conversationId: `bilibili:dm:${BILI_UID}`, platform: 'bilibili' },
]

const ok = (): EndpointActionOutcome => ({
  action: 'send_msg', kind: 'ok', httpStatus: 200, retcode: 0, status: 'ok', elapsedMs: 1,
  echo: 'e', dataPresent: true, data: { message_id: 1 },
})
const uncertain = (): EndpointActionOutcome => ({
  action: 'send_msg', kind: 'uncertain', httpStatus: 0, retcode: null, status: null, elapsedMs: 900,
  echo: 'e', dataPresent: false, uncertainReason: 'timeout',
})

type Outcome = EndpointActionOutcome | 'throw'

function harness(initial: Outcome = ok(), extra: readonly OwnerPlatformTarget[] = []) {
  let directory: readonly OwnerPlatformTarget[] | undefined = [...DIRECTORY, ...extra]
  const outcome: Outcome = initial
  const sent: OutboundIntent[] = []
  const listCalls: { platform: string; kind: string; hint?: string }[] = []
  const access = createOwnerPlatformAccess({
    now: () => 1_700_000_000_000,
    status: async () => ({ qq: true, bilibili: true }),
    list: async (platform, kind, _signal, hint) => {
      listCalls.push({ platform, kind, ...(hint === undefined ? {} : { hint }) })
      if (directory === undefined) return undefined
      const same = (item: OwnerPlatformTarget) =>
        (item.platform === 'bilibili' ? 'bilibili' : 'qq') === platform && item.conversationId.includes(platform === 'bilibili' ? ':dm:' : `:${kind}:`)
      // 模拟实时目录：按 hint 粗筛（ID 或昵称子串），精确性由服务端判定
      return directory.filter((item) => same(item) && (hint === undefined || item.id.includes(hint) || item.label.includes(hint)))
    },
    send: async (intent) => {
      sent.push(intent)
      if (outcome === 'throw') throw new Error('connection reset token=sk-leaky-credential-123456')
      return outcome
    },
  })
  return {
    access,
    sent,
    listCalls,
    setDirectory: (next: readonly OwnerPlatformTarget[] | undefined) => { directory = next },
  }
}

function invocation(overrides: Partial<OwnerPlatformInvocation> = {}): OwnerPlatformInvocation {
  return { requestKey: 'req-1', callerSessionId: OWNER_SESSION, authorized: () => true, ...overrides }
}

const codes = (items: OwnerPlatformResult[]) => items.map((item) => item.code)

test('只在 QQ 群将个人提及编为原生 OneBot 消息段', async () => {
  const h = harness()
  const text = '请 ＠50008001 帮忙 @all 仅作文本'
  const mentions = [
    { type: 'text', data: { text: '请 ' } },
    { type: 'at', data: { qq: '50008001' } },
    { type: 'text', data: { text: ' 帮忙 @all 仅作文本' } },
  ]
  assert.equal((await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text }, invocation())).ok, true)
  assert.deepEqual(toRawSegments(h.sent[0]!.segments), mentions)
  for (const [platform, target] of [['qq', FRIEND_QQ], ['bilibili', BILI_UID]] as const) {
    const result = await h.access({ action: 'send', platform, kind: 'private', target, text }, invocation())
    assert.equal(result.ok, true)
    assert.deepEqual(toRawSegments(h.sent.at(-1)!.segments), [{ type: 'text', data: { text } }])
  }
})

const CONVERSATION_ID = 'conversationId'

/* ── status / list ── */

test('status 探测；list 用 query 查/筛并分页，目录不可用报 UNAVAILABLE', async () => {
  const h = harness()
  assert.deepEqual(await h.access({ action: 'status' }, invocation()), { ok: true, code: 'OK', qq: true, bilibili: true })

  const groups = await h.access({ action: 'list', platform: 'qq', kind: 'group', limit: 1 }, invocation())
  assert.ok(groups.ok && 'targets' in groups)
  assert.deepEqual(groups.targets.map((item) => item.id), [GROUP_B])
  assert.equal(groups.nextCursor, 1)
  const next = await h.access({ action: 'list', platform: 'qq', kind: 'group', limit: 1, cursor: 1 }, invocation())
  assert.ok(next.ok && 'targets' in next)
  assert.deepEqual(next.targets.map((item) => item.id), [GROUP_A])
  assert.equal(next.nextCursor, undefined)
  assert.equal(JSON.stringify(groups).includes(CONVERSATION_ID), false)

  const byQuery = await h.access({ action: 'list', platform: 'qq', kind: 'private', query: '小' }, invocation())
  assert.ok(byQuery.ok && 'targets' in byQuery)
  assert.deepEqual(byQuery.targets.map((item) => item.id), [FRIEND_QQ])
  assert.equal(h.listCalls.at(-1)?.hint, '小')

  h.setDirectory(undefined)
  assert.deepEqual(await h.access({ action: 'list', platform: 'qq', kind: 'group' }, invocation()), { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual(await h.access({ action: 'status' }, invocation({ authorized: () => false })), { ok: false, code: 'FORBIDDEN' })
})

/* ── QQ：跨群、两种 adapter、错误目标 ── */

test('QQ 群/好友按目录里的 adapter 发：两个群连发且互不串，好友带 targetContactId', async () => {
  const h = harness()
  const a = await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: '晚上八点半' }, invocation())
  const b = await h.access(
    { action: 'send', platform: 'qq', kind: 'group', target: GROUP_B, text: '晚上八点半' },
    invocation({ requestKey: 'req-2' }),
  )
  const friend = await h.access(
    { action: 'send', platform: 'qq', kind: 'private', target: FRIEND_QQ, text: '在吗' },
    invocation({ requestKey: 'req-3' }),
  )
  assert.deepEqual(codes([a, b, friend]), ['SENT', 'SENT', 'SENT'])
  // send 把 target 作为 list 第四参数 hint
  assert.deepEqual(h.listCalls.filter((call) => call.hint !== undefined).map((call) => call.hint), [GROUP_A, GROUP_B, FRIEND_QQ])

  const [intentA, intentB, intentFriend] = h.sent
  assert.equal(intentA?.conversationId, `snowluma:group:${GROUP_A}`)
  assert.equal(intentA?.platform, 'qq-snowluma')
  assert.equal(intentA?.targetContactId, undefined)
  assert.equal(intentB?.conversationId, `napcat:group:${GROUP_B}`)
  assert.equal(intentB?.platform, 'qq-napcat')
  assert.equal(intentFriend?.conversationId, `napcat:private:${FRIEND_QQ}`)
  assert.equal(intentFriend?.platform, 'qq-napcat')
  assert.equal(intentFriend?.targetContactId, FRIEND_QQ)
  // 真实纯文本段 shape，不指定 action / URL
  assert.deepEqual(intentA?.segments, [{
    type: 'text',
    raw: { type: 'text', data: { text: '晚上八点半' } },
    normalized: { kind: 'text', text: '晚上八点半' },
  }])
  assert.equal(JSON.stringify(h.sent).includes('action'), false)
  assert.equal(JSON.stringify([a, b, friend]).includes('晚上八点半'), false)
})

test('错误目标/凭据：非数字号、裸会话键、种类不符、目录谎报、CQ 码、泄露正文都不发送', async () => {
  const h = harness()
  const cases: readonly [OwnerPlatformRequest, string][] = [
    [{ action: 'send', platform: 'qq', kind: 'group', target: '摄影群', text: 'hi' }, 'TARGET_INVALID'],
    [{ action: 'send', platform: 'qq', kind: 'group', target: `snowluma:group:${GROUP_A}`, text: 'hi' }, 'TARGET_INVALID'],
    [{ action: 'send', platform: 'qq', kind: 'private', target: GROUP_A, text: 'hi' }, 'TARGET_NOT_FOUND'],
    [{ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: '[CQ:at,qq=all] hi' }, 'TEXT_INVALID'],
    [{ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'key sk-abcdefghijklmnopqrstu' }, 'EGRESS_DENIED'],
    [{ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A }, 'TEXT_INVALID'],
    [{ action: 'send_file', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' } as unknown as OwnerPlatformRequest, 'INVALID_ARGUMENT'],
  ]
  for (const [index, [request, expected]] of cases.entries()) {
    assert.deepEqual(await h.access(request, invocation({ requestKey: `bad-${index}` })), { ok: false, code: expected })
  }

  // 目录谎报：ID 与会话尾段不一致 / 群挂成好友 / 种类不符 → 找不到可信目标
  h.setDirectory([{ id: '99999', label: '摄影群', conversationId: `snowluma:group:${GROUP_A}`, platform: 'qq-snowluma' }])
  assert.deepEqual(await h.access({ action: 'send', platform: 'qq', kind: 'group', target: '99999', text: 'hi' }, invocation()), { ok: false, code: 'TARGET_NOT_FOUND' })
  h.setDirectory([{ id: GROUP_A, label: '摄影群', conversationId: `snowluma:private:${GROUP_A}`, platform: 'qq-snowluma' }])
  assert.deepEqual(await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' }, invocation()), { ok: false, code: 'TARGET_NOT_FOUND' })
  // 平台族不对（B 站目标冒充 QQ 群）
  h.setDirectory([{ id: GROUP_A, label: '摄影群', conversationId: `snowluma:group:${GROUP_A}`, platform: 'bilibili' }])
  assert.deepEqual(await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' }, invocation()), { ok: false, code: 'TARGET_NOT_FOUND' })
  assert.deepEqual(h.sent, [])
})

/* ── B 站 ── */

test('B 站只认 bilibili:dm:<UID>：UID 或精确昵称唯一命中；同名歧义拒绝；nick:/private 假会话拒绝', async () => {
  const twins: readonly OwnerPlatformTarget[] = [
    { id: '111', label: '同名', conversationId: 'bilibili:dm:111', platform: 'bilibili' },
    { id: '222', label: '同名', conversationId: 'bilibili:dm:222', platform: 'bilibili' },
    { id: BILI_OTHER, label: '唯一', conversationId: 'bilibili:dm:777', platform: 'bilibili' },
  ]
  const h = harness(ok(), twins)
  const ambiguous = await h.access({ action: 'send', platform: 'bilibili', kind: 'private', target: '同名', text: '你好' }, invocation())
  const byUid = await h.access({ action: 'send', platform: 'bilibili', kind: 'private', target: '111', text: '你好' }, invocation({ requestKey: 'r2' }))
  const byNick = await h.access({ action: 'send', platform: 'bilibili', kind: 'private', target: '唯一', text: '你好' }, invocation({ requestKey: 'r3' }))
  const group = await h.access({ action: 'send', platform: 'bilibili', kind: 'group', target: '唯一', text: '你好' }, invocation({ requestKey: 'r4' }))
  assert.deepEqual(codes([ambiguous, byUid, byNick, group]), ['TARGET_AMBIGUOUS', 'SENT', 'SENT', 'INVALID_ARGUMENT'])
  assert.deepEqual(h.sent.map((intent) => intent.conversationId), ['bilibili:dm:111', 'bilibili:dm:777'])
  // B 站没有联系人号，不伪造 targetContactId
  assert.ok(h.sent.every((intent) => intent.targetContactId === undefined))

  // 假会话：nick: 形式、bilibili:private: 形式、UID 与会话尾段不一致
  h.setDirectory([
    { id: BILI_UID, label: '阿岚', conversationId: 'bilibili:dm:nick:阿岚', platform: 'bilibili' },
    { id: BILI_UID, label: '阿岚', conversationId: `bilibili:private:${BILI_UID}`, platform: 'bilibili' },
    { id: BILI_UID, label: '阿岚', conversationId: 'bilibili:dm:999', platform: 'bilibili' },
  ])
  const fakeByNick = await h.access({ action: 'send', platform: 'bilibili', kind: 'private', target: '阿岚', text: 'hi' }, invocation())
  const fakeByUid = await h.access({ action: 'send', platform: 'bilibili', kind: 'private', target: BILI_UID, text: 'hi' }, invocation({ requestKey: 'r2' }))
  const listing = await h.access({ action: 'list', platform: 'bilibili' }, invocation({ requestKey: 'r3' }))
  assert.deepEqual(codes([fakeByNick, fakeByUid, listing]), ['TARGET_NOT_FOUND', 'TARGET_NOT_FOUND', 'OK'])
  assert.ok(listing.ok && 'targets' in listing && listing.targets.length === 0)
  assert.equal(h.sent.length, 2)
})

/* ── 授权 ── */

test('授权撤销：目录 awaited 后或外部写前撤销 → FORBIDDEN，不发送', async () => {
  const h = harness()
  let checks = 0
  const revokedAfterDirectory = await h.access(
    { action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' },
    invocation({ authorized: () => { checks += 1; return checks < 2 } }),
  )
  assert.deepEqual(revokedAfterDirectory, { ok: false, code: 'FORBIDDEN' })
  assert.equal(h.listCalls.filter((call) => call.hint === GROUP_A).length, 1)

  checks = 0
  const revokedBeforeWrite = await h.access(
    { action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' },
    invocation({ authorized: () => { checks += 1; return checks < 3 } }),
  )
  assert.deepEqual(revokedBeforeWrite, { ok: false, code: 'FORBIDDEN' })
  assert.deepEqual(h.sent, [])

  const throwing = await h.access(
    { action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' },
    invocation({ authorized: () => { throw new Error('boom') } }),
  )
  assert.deepEqual(throwing, { ok: false, code: 'FORBIDDEN' })
  assert.deepEqual(h.sent, [])
})

/* ── 回执 / 并发 ── */

test('同 requestKey + 同目标 + 同正文：并发共享一次飞行，之后回放；不同已验证请求同文本照常再发', async () => {
  const h = harness()
  const results = await Promise.all([
    h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: '晚上八点半' }, invocation()),
    h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: '晚上八点半' }, invocation()),
  ])
  assert.equal(h.sent.length, 1)
  assert.equal(results.filter((item) => item.code === 'SENT').length, 1)
  assert.equal(results.filter((item) => item.code === 'REPLAYED' && item.replayed).length, 1)

  const replay = await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: '晚上八点半' }, invocation())
  assert.equal(replay.code, 'REPLAYED')
  assert.equal(h.sent.length, 1)

  const fresh = await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: '晚上八点半' }, invocation({ requestKey: 'req-2' }))
  assert.equal(fresh.code, 'SENT')
  assert.equal(h.sent.length, 2)
  assert.notEqual(h.sent[0]?.intentKey, h.sent[1]?.intentKey)
})

test('不确定回执：uncertain / ok-but-empty / 异常 → VERIFY_BEFORE_RESEND 并回放，明确 failed 不缓存', async () => {
  const h = harness(uncertain())
  const first = await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' }, invocation())
  assert.deepEqual(first, {
    ok: false, code: 'VERIFY_BEFORE_RESEND', state: 'uncertain', intentKey: first.ok === false && first.code === 'VERIFY_BEFORE_RESEND' ? first.intentKey : '',
    targetId: GROUP_A, replayed: false, reason: 'uncertain',
  })
  const again = await h.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' }, invocation())
  assert.deepEqual(again, { ...first, replayed: true })
  assert.equal(h.sent.length, 1)

  const empty = harness({ ...ok(), kind: 'ok-but-empty', dataPresent: false })
  const emptyResult = await empty.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' }, invocation())
  assert.equal(emptyResult.ok === false && emptyResult.reason, 'ok-but-empty')

  const thrown = harness('throw')
  const thrownResult = await thrown.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' }, invocation())
  assert.equal(thrownResult.code, 'VERIFY_BEFORE_RESEND')
  assert.deepEqual(Object.keys(thrownResult).sort(), ['code', 'intentKey', 'ok', 'reason', 'replayed', 'state', 'targetId'])

  const failed = harness({ ...ok(), kind: 'failed', retcode: null, dataPresent: false })
  assert.deepEqual(await failed.access({ action: 'send', platform: 'qq', kind: 'group', target: GROUP_A, text: 'hi' }, invocation()), { ok: false, code: 'SEND_FAILED' })
  assert.equal(failed.sent.length, 1)
})
