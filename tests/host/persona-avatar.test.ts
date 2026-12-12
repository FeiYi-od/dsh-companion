import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPersonaAvatarStore } from '../../src/host/dsh/persona-avatar.ts'

const subject = { identity: 'identity-a', personaId: 'mian', worldId: 'world-a' }
const png64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XJ2sAAAAASUVORK5CYII='
const png = Buffer.from(png64, 'base64')
// Header fixtures exercise the store's byte-level type detection.
const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9])

test('头像跨实例恢复，切换人设、世界或身份不会串图', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dshc-persona-avatar-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const writer = createPersonaAvatarStore(dataDir)
  const result = await writer.update(subject, `data:image/png;base64,${png64}`)
  assert.equal(result.ok, true)
  assert.ok('info' in result)

  const restarted = createPersonaAvatarStore(dataDir)
  assert.deepEqual(await restarted.readInfo(subject), result.info)
  const loaded = await restarted.read(subject)
  assert.deepEqual(loaded?.bytes, png)
  assert.equal(loaded?.mime, 'image/png')
  assert.equal(loaded?.byteLength, png.length)
  assert.match(loaded?.etag ?? '', /^[0-9a-f]{64}$/u)
  assert.ok(Number.isFinite(Date.parse(loaded?.updatedAt ?? '')))

  for (const scope of [{ ...subject, identity: 'identity-b' }, { ...subject, personaId: 'zhou' }, { ...subject, worldId: 'world-b' }]) {
    assert.equal(await restarted.read(scope), undefined)
    assert.equal(await restarted.clear(scope), false)
  }
  assert.equal(await restarted.clear(subject), true)
  assert.equal(await writer.read(subject), undefined)
  assert.equal(await writer.clear(subject), false)
})

test('只接收严格的可识别图片，不接受 MIME 冒充、外链或宽松 Base64', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dshc-persona-avatar-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('头像存储不能联网'))
  const store = createPersonaAvatarStore(dir)
  assert.equal((await store.update(subject, png64)).ok, true)
  const baseline = await store.readInfo(subject)
  for (const bad of [
    null, '', 'https://fixture.invalid/avatar.png',
    png64.slice(0, -1), png64.slice(0, -2) + 'J=', `${png64}\r\n`, png64.replace('/', '_'),
    `data:image/jpeg;base64,${png64}`, `data:image/png;charset=utf-8;base64,${png64}`,
    `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
    Buffer.from('<html>avatar</html>').toString('base64'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]).toString('base64'),
  ]) assert.equal((await store.update(subject, bad)).ok, false)
  assert.deepEqual(await store.readInfo(subject), baseline)
  assert.equal(fetch.mock.callCount(), 0)
})

test('换格式仍只留一个当前头像，接受 2 MiB 并拒绝多一个字节', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dshc-persona-avatar-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = createPersonaAvatarStore(dir)
  const atLimit = Buffer.alloc(2 * 1024 * 1024 + 1)
  png.copy(atLimit)
  assert.equal((await store.update(subject, atLimit.toString('base64'))).ok, false)
  assert.equal((await store.update(subject, atLimit.subarray(0, -1).toString('base64'))).ok, true)
  assert.equal((await store.readInfo(subject))?.byteLength, 2 * 1024 * 1024)
  const [asWebp, asJpeg] = await Promise.all([
    store.update(subject, `data:image/webp;base64,${webp.toString('base64')}`),
    store.update(subject, `data:image/jpeg;base64,${jpeg.toString('base64')}`),
  ])
  assert.ok(asWebp.ok && asJpeg.ok)
  assert.equal(asWebp.info.mime, 'image/webp')
  assert.equal(asJpeg.info.mime, 'image/jpeg')
  const final = await store.read(subject)
  assert.ok(final)
  assert.deepEqual(final.bytes, final.mime === 'image/webp' ? webp : jpeg)
  assert.equal((await readdir(join(dir, 'persona-avatars'))).length, 1)
})
