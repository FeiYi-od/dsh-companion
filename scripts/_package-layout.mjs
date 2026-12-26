import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export { DEFAULT_PERSONA_PACK, DEFAULT_PERSONA_FILES, DEPLOY_SCRIPTS, PACKAGE_FILES, checkPackageFiles } from './_portable-common.mjs'

export function pnpmInvocation() {
  const bundled = [
    path.resolve(path.dirname(process.execPath), '..', '..', 'pnpm', 'bin', 'pnpm.mjs'),
    path.join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    ...(process.env.LOCALAPPDATA === undefined ? [] : [
      path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    ]),
  ].find((entry) => existsSync(entry))

  return bundled === undefined ? ['pnpm'] : [process.execPath, bundled]
}
