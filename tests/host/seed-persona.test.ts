import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedDefaultPersona } from '../../src/infrastructure/seed-persona.ts'

const names = [
  'character.json', 'worldbook.json', 'week-schedule.json', 'manifest.json',
  'relationships.json', 'creative-plan.json', 'materials/start.md',
]

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'seed-persona-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'whale-default')
  const target = join(root, 'private', 'persona')
  mkdirSync(join(source, 'materials'), { recursive: true })
  for (const name of names) writeFileSync(join(source, name), name)
  return { root, source, target }
}

test('新装只复制七个文件，私有副本与模板相互独立，重复调用不覆盖修改', t => {
  const { source, target } = fixture(t)
  writeFileSync(join(source, 'extra.json'), 'ignore')
  writeFileSync(join(source, 'materials/extra.md'), 'ignore')
  seedDefaultPersona(source, target)
  for (const name of names) assert.equal(readFileSync(join(target, name), 'utf8'), name)
  assert.equal(readdirSync(target).length, 7)
  assert.deepEqual(readdirSync(join(target, 'materials')), ['start.md'])
  writeFileSync(join(target, 'character.json'), 'edited')
  rmSync(join(target, 'worldbook.json'))
  seedDefaultPersona(source, target)
  assert.equal(readFileSync(join(target, 'character.json'), 'utf8'), 'edited')
  assert.equal(readFileSync(join(source, 'character.json'), 'utf8'), 'character.json')
  assert.equal(existsSync(join(target, 'worldbook.json')), false)
})

test('已有空目录可初始化，模板不全时不留下半份文件', t => {
  const { source, target } = fixture(t)
  mkdirSync(target, { recursive: true })
  rmSync(join(source, 'materials/start.md'))
  assert.throws(() => seedDefaultPersona(source, target))
  assert.deepEqual(readdirSync(target), [])
  writeFileSync(join(source, 'materials/start.md'), 'ready')
  seedDefaultPersona(source, target)
  assert.equal(readFileSync(join(target, 'materials/start.md'), 'utf8'), 'ready')
})

test('仅有 active.json 或其他用户文件也不播种，不依赖模板是否存在', t => {
  const { root, target } = fixture(t)
  mkdirSync(target, { recursive: true })
  for (const name of ['active.json', 'custom.md']) {
    writeFileSync(join(target, name), 'keep')
    seedDefaultPersona(join(root, 'absent'), target)
    assert.deepEqual(readdirSync(target), [name])
    assert.equal(readFileSync(join(target, name), 'utf8'), 'keep')
    rmSync(join(target, name))
  }
})

test('拒绝模板内的目标、模板链接及目标目录联接', t => {
  const { root, source, target } = fixture(t)
  const outside = join(root, 'other')
  mkdirSync(outside)
  const link = process.platform === 'win32' ? 'junction' : 'dir'
  assert.throws(() => seedDefaultPersona(source, join(source, 'new')))
  assert.equal(existsSync(join(source, 'new')), false)
  symlinkSync(source, join(root, 'alias'), link)
  assert.throws(() => seedDefaultPersona(join(root, 'alias'), target))
  symlinkSync(outside, join(root, 'private'), link)
  assert.throws(() => seedDefaultPersona(source, target))
  assert.throws(() => seedDefaultPersona(source, join(root, 'private')))
  assert.deepEqual(readdirSync(outside), [])
  rmSync(join(source, 'materials'), { recursive: true })
  symlinkSync(outside, join(source, 'materials'), link)
  writeFileSync(join(outside, 'start.md'), 'outside')
  assert.throws(() => seedDefaultPersona(source, join(root, 'fresh')))
  assert.equal(existsSync(join(root, 'fresh')), false)
})

test('白名单文件被替换成链接时拒绝播种', t => {
  const { root, source, target } = fixture(t)
  const file = join(source, 'character.json')
  rmSync(file)
  try {
    symlinkSync(join(source, 'manifest.json'), file, 'file')
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    // 无创建文件软链权限的 Windows 环境用目录联接占据白名单路径。
    symlinkSync(join(source, 'materials'), file, 'junction')
  }
  assert.throws(() => seedDefaultPersona(source, target))
  assert.equal(existsSync(join(root, 'private')), false)
})
