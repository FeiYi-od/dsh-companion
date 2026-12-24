import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { bumpReleaseVersion, compareVersions, formatDisplayVersion } from '../../src/contracts/providers/version.ts'
import { createVersionUpdate } from '../../src/host/dsh/version-update.ts'

const archive = gzipSync('test package')
const version = '0.1.0-m110'
const name = 'dsh-companion-' + version + '.tgz'
const url = 'https://github.com/FeiYi-od/dsh-companion/releases/download/v' + version + '/' + name
const release = {
  tag_name: 'v' + version, draft: false, prerelease: false,
  assets: [{ name, size: archive.length, browser_download_url: url, digest: 'sha256:' + createHash('sha256').update(archive).digest('hex') }],
}
function setup(t: TestContext, current: string, network: typeof fetch, install = true) {
  const home = mkdtempSync(join(tmpdir(), 'version-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const packageRoot = join(home, 'plugin'), dataDir = join(home, 'data')
  mkdirSync(packageRoot)
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ version: current }))
  const updater = createVersionUpdate({ dataDir, packageRoot, updateHome: install ? home : undefined, fetch: network })
  async function settle() {
    for (let i = 0; i < 100; i++) {
      const status = updater.get()
      if (!['checking', 'downloading'].includes(status.phase)) return status
      await delay(5)
    }
    throw new Error('check stalled')
  }
  return { updater, settle, dir: join(dataDir, 'updates') }
}
test('numeric milestones, stable, equal, ahead and invalid releases', async t => {
  assert.equal(compareVersions('v0.1.0-m11', '0.1.0-m9'), 1)
  assert.equal(compareVersions('0.1.0', version), 1)
  assert.equal(compareVersions('1.0.0', '0.1.0-m195'), 1)
  assert.equal(compareVersions('1.0.00', '1.0.0'), 0)
  assert.equal(compareVersions('1.0.01', '1.0.00'), 1)
  assert.equal(compareVersions('1.1.00', '1.0.99'), 1)
  assert.equal(compareVersions('2.0.00', '1.9.99'), 1)
  assert.equal(formatDisplayVersion('1.0.0'), '1.0.00')
  assert.equal(formatDisplayVersion('v1.0.5'), '1.0.05')
  assert.equal(formatDisplayVersion('1.2.12'), '1.2.12')
  assert.equal(formatDisplayVersion('0.1.0-m195'), '0.1.0-m195')
  assert.equal(bumpReleaseVersion('0.1.0-m195', 'patch'), '1.0.0')
  assert.equal(bumpReleaseVersion('1.0.0', 'patch'), '1.0.1')
  assert.equal(bumpReleaseVersion('1.0.5', 'minor'), '1.1.0')
  assert.equal(bumpReleaseVersion('1.2.3', 'major'), '2.0.0')
  assert.equal(compareVersions('0.11.0', '0.2.9'), 1)
  assert.equal(compareVersions('0.11.0', '0.11.0'), 0)
  assert.equal(compareVersions('0.1.0-m9/../../', version), undefined)
  for (const [tag_name, phase] of [['v' + version, 'current'], ['v0.1.0-m9', 'ahead'], ['bad','failed']]) {
    let calls = 0
    const { updater, settle } = setup(t, version, async () => { calls++; return Response.json({ ...release, tag_name }) })
    assert.equal((await settle()).phase, phase)
    assert.equal(updater.apply({ version }), undefined)
    assert.equal(calls, 1)
  }
})
test('prefetch once, revalidate cache, reject stale clicks and issue one fixed ticket', async t => {
  let downloads = 0, calls = 0
  const { updater, settle, dir } = setup(t, '0.1.0-m99', async (input, init) => {
    assert.equal(init?.redirect, 'manual')
    if (String(input) === url) {
      downloads++
      return new Response(new Uint8Array(archive))
    }
    calls++
    return Response.json(release)
  })
  updater.get()
  updater.get(true)
  assert.equal((await settle()).canApply, true)
  assert.equal(calls, 1)
  updater.get(true)
  assert.equal((await settle()).phase, 'ready')
  assert.equal(downloads, 1)
  assert.equal(updater.apply({ version: 'other' }), undefined)
  assert.equal(updater.apply({ version, command: 'ignored' })?.phase, 'applying')
  assert.equal(updater.apply({ version }), undefined)
  const ticket = join(dir, 'request.json')
  assert.equal(JSON.parse(readFileSync(ticket, 'utf8')).command, undefined)
  rmSync(ticket)
  assert.equal(updater.get().phase, 'failed')
})
test('fail closed for wrong hash, unsafe redirects, offline and missing metadata', async t => {
  for (const network of [
    async () => Response.json({ ...release, assets: [] }),
    async () => Response.redirect('https://example.org/file'),
    async () => { throw Error('offline') },
    async (input: unknown) => String(input) === url ? new Response(new Uint8Array(archive.length)) : Response.json(release),
  ]) {
    const { updater, settle } = setup(t, '0.1.0-m99', network)
    assert.equal((await settle()).phase, 'failed')
    assert.equal(updater.apply({ version }), undefined)
  }
  const manual = setup(t, '0.1.0-m99', async input => String(input) === url
    ? new Response(new Uint8Array(archive)) : Response.json(release), false)
  assert.equal((await manual.settle()).canApply, false)
  assert.equal(manual.updater.apply({ version }), undefined)
})
