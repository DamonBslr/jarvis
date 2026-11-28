// The esbuild binary for the Electron end-to-end scripts. It is not a direct dependency (it comes with tsx),
// so pnpm does not link it into node_modules/.bin: resolve it from where tsx finds it.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export function esbuildBin(root: string): string {
  const linked = join(root, 'node_modules/.bin/esbuild')
  if (existsSync(linked)) return linked
  const require = createRequire(join(root, 'package.json'))
  const tsx = dirname(require.resolve('tsx/package.json'))
  return join(dirname(createRequire(join(tsx, 'package.json')).resolve('esbuild/package.json')), 'bin/esbuild')
}
