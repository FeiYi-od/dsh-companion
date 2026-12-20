import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const files = [
  'character.json', 'worldbook.json', 'week-schedule.json', 'manifest.json',
  'relationships.json', 'creative-plan.json', 'materials/start.md',
]

// 从父目录开始检查，避免经由符号链接或 Windows 目录联接读写。
function directoryExists(dir: string): boolean {
  const parent = dirname(dir)
  if (parent !== dir && !directoryExists(parent)) return false
  const info = lstatSync(dir, { throwIfNoEntry: false })
  if (!info) return false
  if (!info.isDirectory()) throw new Error('角色路径必须是普通目录')
  return true
}

/** 仅初始化空的私有角色目录。已有数据保持原样，初始化失败交给调用方处理。 */
export function seedDefaultPersona(template: string, target: string): void {
  const source = resolve(template)
  const dest = resolve(target)
  if (directoryExists(dest) && readdirSync(dest).length) return
  const subpath = relative(source, dest)
  if (!isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('..' + sep)) {
    throw new Error('私有角色目录不能位于模板内')
  }
  if (!directoryExists(join(source, 'materials'))) throw new Error('默认角色缺少资料目录')
  const contents = files.map(name => {
    const file = join(source, name)
    const info = lstatSync(file)
    if (!info.isFile() || !info.size) throw new Error('默认角色文件无效：' + name)
    return { name, data: readFileSync(file) }
  })

  const parent = dirname(dest)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const stage = mkdtempSync(join(parent, '.seed-persona-'))
  try {
    mkdirSync(join(stage, 'materials'), { mode: 0o700 })
    for (const { name, data } of contents) {
      writeFileSync(join(stage, name), data, { flag: 'wx', mode: 0o600 })
    }
    // 同一文件系统内整体发布。Windows 无法直接重命名到已有空目录。
    const exists = directoryExists(dest)
    if (exists && readdirSync(dest).length) return
    const removeEmpty = exists && process.platform === 'win32'
    if (removeEmpty) rmdirSync(dest)
    try {
      renameSync(stage, dest)
    } catch (error) {
      if (removeEmpty && !directoryExists(dest)) mkdirSync(dest, { mode: 0o700 })
      throw error
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
