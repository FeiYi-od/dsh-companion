import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeSocialReply } from '../../src/core/turn/social-reply.ts'

test('only generated social prose loses full stops and decorative trailing emoji', () => {
  for (const platform of ['qq-napcat', 'qq-snowluma', 'bilibili', 'wechat']) {
    assert.equal(normalizeSocialReply('刚到家。 😊\nNice to see you.\n去吗？\n好耶！', platform), '刚到家\nNice to see you\n去吗？\n好耶！')
  }
  assert.equal(normalizeSocialReply('刚到家。 😊', 'dsh'), '刚到家。 😊')
  assert.equal(normalizeSocialReply('好困……\nMaybe...\n😊😊\n收到 👍', 'qq'), '好困……\nMaybe...\n😊😊\n收到 👍')
  assert.equal(normalizeSocialReply('@12345 我回来啦。 🐋', 'qq'), '@12345 我回来啦')
})

test('preserves links, quoted blocks, paths, and code including multiline syntax', () => {
  const structured = [
    '> 这是原文。', '```txt', 'Keep this.', '```', '    indented code.',
    '查看 https://example.test/a.', '版本 1.2.3.', '目录 C:\\test\\app.',
    '共享文件夹 \\\\nas\\app.', 'cd /opt/app.', '原文是 `x.`。', '2. 编号行。',
  ].join('\r\n')
  assert.equal(normalizeSocialReply(structured, 'bilibili'), structured)
})
