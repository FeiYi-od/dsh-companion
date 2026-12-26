import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { DEFAULT_PERSONA_PACK, DEFAULT_PERSONA_FILES, PACKAGE_FILES } from './_package-layout.mjs'
import { EMOTE_IDS, LEGACY_SEED_FILES, SEED_FILES } from './_portable-common.mjs'

const neighborhood = 'assets/maps/neighborhood.webp'
const read = file => readFileSync(file, 'utf8')
function write(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, data)
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'portable offline '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const host = path.join(root, 'test host')
  const home = path.join(host, 'dsh-companion')
  const plugin = path.join(home, 'plugin')
  const persona = path.join(home, 'persona')
  const bundle = path.join(root, 'package')
  mkdirSync(host)
  const scripts = path.join(root, 'scripts')
  mkdirSync(scripts)
  for (const name of ['setup-portable.mjs', 'portable-doctor.mjs', '_portable-common.mjs']) {
    copyFileSync(path.join(import.meta.dirname, name), path.join(scripts, name))
  }
  function run(script, args, success = true) {
    const result = spawnSync(process.execPath, [path.join(scripts, script), host, ...args], {
      cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMP: root, TEMP: root, TMPDIR: root,
        HOME: root, USERPROFILE: root, LOCALAPPDATA: root },
    })
    assert.equal(result.status === 0, success, result.stderr + result.stdout)
    return result.stdout
  }
  function pack(revision = '1.1.3') {
    const version = typeof revision === 'number' ? '0.1.0-m' + revision : revision
    write(path.join(bundle, 'package.json'), JSON.stringify({name: 'dsh-companion', version}))
    execFileSync('tar', ['-czf', path.join(root, 'dsh-companion-' + version + '.tgz'), '-C', root, 'package'])
  }
  function modern(revision = '1.1.3') {
    for (const file of PACKAGE_FILES) {
      if (file === 'AGENT_GUIDE.md' && typeof revision === 'number' && revision < 193) continue
      write(path.join(bundle, file), file)
    }
    const items = EMOTE_IDS.map(id => {
      const bytes = Buffer.from('GIF89a' + id)
      write(path.join(bundle, 'assets/dafeiyu', id + '.gif'), bytes)
      return {id, title: id, meaning: 'sample', category: 'example',
        sha256: createHash('sha256').update(bytes).digest('hex')}
    })
    write(path.join(bundle, 'assets/dafeiyu/catalog.json'), JSON.stringify({items,
      source: 'https://github.com/diwer/ai-biaoqingbao', revision: 'f8419bba91dbb5e40a6dcb9416ffa7d25f15243c'}))
    pack(revision)
  }
  return {root, home, plugin, persona, bundle, pack, modern,
    setup: (args = [], ok = true) => run('setup-portable.mjs', args, ok),
    doctor: (ok = true) => JSON.parse(run('portable-doctor.mjs', ['--json'], ok))}
}

test('公开清单与 package.json 一致，旧角色和额外素材不能发布', () => {
  const {files} = JSON.parse(read(path.resolve(import.meta.dirname, '../package.json')))
  const actual = files.flatMap(file => {
    if (file === 'assets/maps/*.webp') return readdirSync(path.resolve(import.meta.dirname, '../assets/maps'))
      .filter(name => name.endsWith('.webp')).map(name => 'assets/maps/' + name)
    if (file === 'assets/dafeiyu/*.gif') return EMOTE_IDS.map(id => 'assets/dafeiyu/' + id + '.gif')
    return [file]
  })
  assert.deepEqual(actual.sort(), [...PACKAGE_FILES].sort())
  assert.equal(new Set(actual).size, 152)
  assert.ok(actual.includes('AGENT_GUIDE.md'))
  assert.ok(actual.includes(neighborhood))
  assert.equal(DEFAULT_PERSONA_FILES.length, 7)
  assert.equal(actual.some(file => /^persona\/(?!packs\/whale-default\/)/u.test(file)), false)
  assert.ok(actual.includes('scripts/voice-lab.zip'))
})

test('地点与熟人底图从 m182 起必需，旧包安装和体检仍使用原清单', t => {
  const f = fixture(t)
  const source = path.join(f.bundle, neighborhood)
  const installed = path.join(f.plugin, neighborhood)
  f.modern(181)
  f.setup(['--dry-run'], false) // 旧包不能夹带新增文件
  rmSync(source)
  f.pack(181)
  f.setup()
  assert.equal(f.doctor().counts.error, 0)

  f.pack(182)
  f.setup(['--force-plugin'], false)
  assert.equal(JSON.parse(read(path.join(f.plugin, 'package.json'))).version, '0.1.0-m181')
  write(source, 'new art')
  const extra = path.join(f.bundle, 'assets/maps/unknown.webp')
  write(extra, 'unlisted')
  f.pack(182)
  f.setup(['--force-plugin'], false)
  rmSync(extra)
  f.pack(182)
  f.setup(['--force-plugin'])
  assert.equal(read(installed), 'new art')
  rmSync(installed)
  assert.match(JSON.stringify(f.doctor(false).lines), /neighborhood\.webp/u)
})

test('新装优先使用包中角色，重复执行及强制更新保留私有文件和宿主补丁', t => {
  const f = fixture(t)
  f.modern()
  write(path.join(f.root, 'persona/packs/original/character.json'), 'old')
  write(path.join(f.root, 'dsh-companion-0.1.0-m99.tgz'), 'obsolete')
  f.setup(['--dry-run'])
  assert.equal(existsSync(f.home), false)
  f.setup()
  for (const file of SEED_FILES) assert.equal(read(path.join(f.persona, file)), DEFAULT_PERSONA_PACK + '/' + file)
  const stamp = read(path.join(f.persona, '.seeded.json'))
  assert.deepEqual(Object.keys(JSON.parse(stamp).files), SEED_FILES)
  assert.equal(f.doctor().counts.error, 0)
  const local = ['persona/character.json', 'config/companion.env', 'plugin/cordis.patch.yml',
    'plugin/persona/packs/whale-default/character.json', 'plugin/local-settings.json', 'data/example',
    'data/identity/profile.jpg', 'data/media-voice.json', 'plugin/assets/identity/profile.jpg']
  for (const file of local) write(path.join(f.home, file), 'local')
  write(path.join(f.plugin,'assets/identity/classic.jpg'), 'private image')
  write(path.join(f.plugin, 'assets/dafeiyu/001.gif'), 'invalid')
  assert.match(JSON.stringify(f.doctor(false).lines), /001\.gif/u)
  f.setup()
  f.setup(['--force-plugin'])
  assert.equal(read(path.join(f.home,'data/identity/classic.jpg')), 'private image')
  assert.equal(read(path.join(f.persona, '.seeded.json')), stamp)
  for (const file of local) assert.equal(read(path.join(f.home, file)), 'local')
  assert.equal(f.doctor().counts.error, 0)
})

test('旧版 original 可播种，已选择的独立角色不会被平铺模板遮住', t => {
  const f = fixture(t)
  for (const name of LEGACY_SEED_FILES) write(path.join(f.bundle, 'persona/packs/original', name), 'original')
  for (const name of ['lib/index.js', 'lib/client.js', 'cordis.patch.yml']) write(path.join(f.bundle, name), name)
  f.pack(175)
  f.setup()
  assert.equal(read(path.join(f.persona, 'character.json')), 'original')
  assert.equal(f.doctor().counts.error, 0)
  rmSync(f.persona, {recursive: true})
  rmSync(f.bundle, {recursive: true})
  write(path.join(f.persona, 'active.json'), '{"active":"custom"}')
  for (const name of SEED_FILES) write(path.join(f.persona, 'packs/custom', name), 'custom')
  f.modern()
  f.setup(['--force-plugin'])
  assert.equal(existsSync(path.join(f.persona, 'character.json')), false)
  assert.equal(read(path.join(f.persona, 'packs/custom/character.json')), 'custom')
  assert.equal(f.doctor().counts.error, 0)
})

test('拒绝清单外文件、残缺素材、摘要不符和目标目录链接，保留当前版本', t => {
  const f = fixture(t)
  f.modern()
  f.setup()
  const old = path.join(f.plugin, 'lib/index.js')
  write(old, 'unchanged')
  const extra = path.join(f.bundle, 'assets/dafeiyu/101.gif')
  write(extra, 'extra')
  f.pack()
  f.setup(['--force-plugin'], false)
  rmSync(extra)
  const missing = path.join(f.bundle, 'scripts/voice-lab.zip')
  rmSync(missing)
  f.pack()
  f.setup(['--force-plugin'], false)
  write(missing, 'zip')
  write(path.join(f.bundle, 'assets/dafeiyu/001.gif'), 'GIF89abad')
  f.pack()
  f.setup(['--force-plugin'], false)
  f.modern()
  const output = path.join(f.root, 'outside')
  mkdirSync(output)
  const assets = path.join(f.plugin, 'assets/dafeiyu')
  rmSync(assets, {recursive: true})
  symlinkSync(output, assets, process.platform === 'win32' ? 'junction' : 'dir')
  f.setup(['--force-plugin'], false)
  assert.deepEqual(readdirSync(output), [])
  assert.equal(read(old), 'unchanged')
})
