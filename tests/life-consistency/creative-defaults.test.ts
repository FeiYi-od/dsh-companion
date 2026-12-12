import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveCreativePlan } from '../../src/core/life/creative-defaults.ts'

test('仙侠世界默认拾取原创功法方向，普通无兴趣人设保留空计划', () => {
  assert.deepEqual(deriveCreativePlan({}, { laws: { genre: 'xianxia' } }).projects.map(({ artifactKind }) => artifactKind), ['cultivation'])
  assert.deepEqual(deriveCreativePlan({ identity: { occupation: '高中生' } }, {}).projects, [])
})

test('写作、编程、做游戏线索可以分别或同时生成对应项目', () => {
  const writer = { identity: { occupation: '高中生' }, interests: [{ name: '写小说' }] }
  assert.deepEqual(deriveCreativePlan(writer, {}).projects.map(({ artifactKind }) => artifactKind), ['fiction'])
  const dev = { identity: { occupation: { title: '软件工程师' } }, interests: [{ name: '做游戏' }] }
  assert.deepEqual(deriveCreativePlan(dev, {}).projects.map(({ artifactKind }) => artifactKind), ['script', 'game'])
})
