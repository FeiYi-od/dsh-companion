/** 仅传给宿主归档服务。identity 由宿主提供，relativePath 为 <projectSlug>/<项目内路径>。 */
export interface SandboxSource {
  readonly identity: string
  readonly relativePath: string
  readonly content: string
}

export type SandboxSaved = (identity: string, relativePath: string, content: string) => void

export const validSandboxProject = (name: unknown): name is string =>
  typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(name)

export const validSandboxPath = (name: unknown): name is string =>
  typeof name === 'string' && /^[a-zA-Z0-9_./-]{1,200}$/u.test(name) &&
  name.split('/').every(part => part !== '' && part !== '.' && part !== '..')

/** 取得迭代器时绑定身份，切换角色后即使旧迭代器还未开始消费，也不能读到新角色源码。 */
export function scopedSandboxSources(scope: () => string, read: (identity: string) => Iterable<SandboxSource>) {
  function* current(identity: string) {
    if (!identity || scope() !== identity) return
    for (const source of read(identity)) {
      if (scope() !== identity) return
      yield source
    }
  }
  return () => current(scope())
}

/** 只在源码保存成功后调用。归档出错不改变保存结果，也不向工具泄露宿主异常。 */
export function notifySandboxSaved(
  onSaved: SandboxSaved | undefined, identity: string, project: string, path: string, content: string,
): void {
  if (!onSaved || !identity) return
  try {
    void Promise.resolve(onSaved(identity, project + '/' + path, content)).catch(() => {})
  } catch { /* 宿主可从已保存源码补档。 */ }
}
