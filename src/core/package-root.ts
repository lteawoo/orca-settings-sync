import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** The folder holding this package's package.json, from source (src/) or a build (dist/src/). */
export function packageRoot(from: string = import.meta.dirname): string {
  let dir = from
  for (;;) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'rules'))) return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`orca-settings-sync package root not found from ${from}`)
    dir = parent
  }
}

export function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version?: string }
  return pkg.version ?? '0.0.0'
}
