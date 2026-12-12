import assert from 'node:assert/strict'
import test from 'node:test'

import { createQqCustomFacePort } from '../../src/channels/onebot11/custom-face-port.ts'
import type { EndpointActionOutcome } from '../../src/channels/onebot11/transport/transport.ts'

function okOutcome(action: string, data: unknown): EndpointActionOutcome {
  return {
    action,
    kind: 'ok',
    httpStatus: 200,
    retcode: 0,
    status: 'ok',
    elapsedMs: 2,
    echo: null,
    dataPresent: true,
    data,
  }
}

function failedOutcome(
  action: string,
  message: string,
  code: 'invalid-action' | 'business-error' = 'business-error',
  retcode: number | null = 1404,
): EndpointActionOutcome {
  return {
    action,
    kind: 'failed',
    httpStatus: 200,
    retcode,
    status: 'failed',
    elapsedMs: 2,
    echo: null,
    dataPresent: false,
    failure: { code, message },
  }
}

test('SnowLuma: add_custom_face + modify_custom_face + fetch_custom_face_detail + send_custom_face + delete_custom_face', async () => {
  const calls: Array<{ readonly action: string; readonly params: Record<string, unknown> | undefined }> = []
  const port = createQqCustomFacePort({
    accountId: () => '10001',
    isOnline: () => true,
    endpointKind: 'snowluma',
    async callAction(action, params) {
      calls.push({ action, params })
      if (action === 'add_custom_face') {
        return okOutcome(action, { emoji_id: 'emoji-001', url: 'https://qq.example.com/e1.gif' })
      }
      if (action === 'modify_custom_face') {
        return okOutcome(action, { updated: true })
      }
      if (action === 'fetch_custom_face_detail') {
        return okOutcome(action, [
          {
            emoji_id: 'emoji-001',
            resId: 'res-001',
            url: 'https://qq.example.com/e1.gif',
            md5: 'AABBCCDDEEFF00112233445566778899',
            desc: '小橘猫叹气',
          },
        ])
      }
      if (action === 'send_custom_face') {
        return okOutcome(action, { message_id: 9527 })
      }
      if (action === 'delete_custom_face') {
        return okOutcome(action, { deleted: true })
      }
      return failedOutcome(action, 'unexpected')
    },
  })

  const added = await port.add({
    filePath: '/tmp/cat.gif',
    bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
    desc: '这是一段超过二十四个字的小橘猫叹气备注用来验证截断逻辑是否生效',
  })
  assert.equal(added.ok, true)
  if (!added.ok) return
  assert.equal(added.remoteEmojiId, 'emoji-001')
  assert.equal(added.descSynced, true)
  assert.equal(calls[0]?.action, 'add_custom_face')
  assert.ok(String(calls[0]?.params?.['file']).startsWith('base64://'))
  assert.equal(calls[1]?.action, 'modify_custom_face')
  assert.equal(String(calls[1]?.params?.['desc']).length, 24)

  const listed = await port.list(100)
  assert.equal(listed.ok, true)
  if (!listed.ok) return
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0]?.remoteEmojiId, 'emoji-001')
  assert.equal(listed.items[0]?.md5, 'aabbccddeeff00112233445566778899')
  assert.equal(listed.items[0]?.desc, '小橘猫叹气')

  const sentPrivate = await port.send({
    conversationId: 'ep-qq:private:20002',
    remoteEmojiId: 'emoji-001',
    replyTo: 'msg-88',
  })
  assert.deepEqual(sentPrivate, { status: 'sent', messageId: '9527' })
  assert.deepEqual(calls[3], {
    action: 'send_custom_face',
    params: { emoji_id: 'emoji-001', user_id: '20002', reply_to: 'msg-88' },
  })

  const sentGroup = await port.send({
    conversationId: 'ep-qq:group:10000101',
    remoteEmojiId: 'emoji-001',
  })
  assert.deepEqual(sentGroup, { status: 'sent', messageId: '9527' })
  assert.deepEqual(calls[4], {
    action: 'send_custom_face',
    params: { emoji_id: 'emoji-001', group_id: '10000101' },
  })

  const removed = await port.remove?.('emoji-001')
  assert.deepEqual(removed, { ok: true })
  assert.deepEqual(calls[5], {
    action: 'delete_custom_face',
    params: { emoji_id: 'emoji-001' },
  })
})

test('add_custom_face succeeds with descSynced=false when modify_custom_face fails', async () => {
  const port = createQqCustomFacePort({
    accountId: () => '10001',
    isOnline: () => true,
    async callAction(action) {
      if (action === 'add_custom_face') {
        return okOutcome(action, { emoji_id: 'emoji-002' })
      }
      if (action === 'modify_custom_face') {
        return failedOutcome(action, 'action not supported', 'invalid-action')
      }
      return failedOutcome(action, 'other')
    },
  })

  const res = await port.add({
    filePath: '/tmp/fallback.png',
    desc: '打招呼',
  })
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.equal(res.remoteEmojiId, 'emoji-002')
  assert.equal(res.descSynced, false)
})

test('list falls back to fetch_custom_face when fetch_custom_face_detail is unsupported', async () => {
  const actions: string[] = []
  const port = createQqCustomFacePort({
    accountId: () => '10001',
    isOnline: () => true,
    async callAction(action, params) {
      actions.push(action)
      if (action === 'fetch_custom_face_detail') {
        return failedOutcome(action, 'unknown action: fetch_custom_face_detail')
      }
      if (action === 'fetch_custom_face') {
        assert.equal(params?.['return_type'], 'url')
        return okOutcome(action, [
          'https://img.example.com/11112222333344445555666677778888.gif',
        ])
      }
      return failedOutcome(action, 'unexpected')
    },
  })

  const listed = await port.list(50)
  assert.deepEqual(actions, ['fetch_custom_face_detail', 'fetch_custom_face'])
  assert.equal(listed.ok, true)
  if (!listed.ok) return
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0]?.md5, '11112222333344445555666677778888')
  assert.equal(listed.items[0]?.url, 'https://img.example.com/11112222333344445555666677778888.gif')
})

test('NapCat fallback sends sub_type=1 image segment when send_custom_face is unsupported', async () => {
  const calls: Array<{ readonly action: string; readonly params: Record<string, unknown> | undefined }> = []
  const port = createQqCustomFacePort({
    accountId: () => '10001',
    isOnline: () => true,
    endpointKind: 'unknown',
    async callAction(action, params) {
      calls.push({ action, params })
      if (action === 'send_custom_face') {
        return failedOutcome(action, 'unknown action: send_custom_face')
      }
      if (action === 'send_group_msg') {
        return okOutcome(action, { message_id: 7788 })
      }
      return failedOutcome(action, 'unexpected')
    },
  })

  const result = await port.send({
    conversationId: 'ep-napcat:group:998877',
    remoteEmojiId: 'emoji-nap-1',
    remoteUrl: 'https://qq.example.com/nap-face.gif',
    replyTo: 'msg-12',
  })

  assert.deepEqual(result, { status: 'sent', messageId: '7788' })
  assert.deepEqual(calls.map((c) => c.action), ['send_custom_face', 'send_group_msg'])
  assert.deepEqual(calls[1]?.params, {
    group_id: '998877',
    message: [
      { type: 'reply', data: { id: 'msg-12' } },
      {
        type: 'image',
        data: {
          file: 'https://qq.example.com/nap-face.gif',
          sub_type: 1,
          summary: '[动画表情]',
        },
      },
    ],
  })
})

test('uncertain receipt on send_custom_face NEVER resends or degrades to send_private_msg', async () => {
  const calls: string[] = []
  const port = createQqCustomFacePort({
    accountId: () => '10001',
    isOnline: () => true,
    async callAction(action) {
      calls.push(action)
      return {
        action,
        kind: 'uncertain',
        httpStatus: 0,
        retcode: null,
        status: null,
        elapsedMs: 15000,
        echo: null,
        dataPresent: false,
        uncertainReason: 'timeout',
      }
    },
  })

  const result = await port.send({
    conversationId: 'ep-qq:private:20002',
    remoteEmojiId: 'emoji-timeout',
    remoteUrl: 'https://qq.example.com/timeout.gif',
  })

  assert.equal(result.status, 'uncertain')
  assert.deepEqual(calls, ['send_custom_face'])
})
