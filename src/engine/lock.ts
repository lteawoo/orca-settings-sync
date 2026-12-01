import { mkdirSync, openSync, readFileSync, rmSync, writeSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * One sync at a time per state folder: the CLI and the Orca plugin may both run, and two syncs would
 * race on the git clone and on base/pending. A lock whose owner died, or that is older than
 * `staleMs`, is taken over.
 */

export class SyncLockedError extends Error {
  readonly pid: number
  constructor(pid: number) {
    super(`Another sync is running (pid ${pid}).`)
    this.pid = pid
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

/** Takes the lock and returns its release function. */
export function acquireLock(file: string, staleMs = 10 * 60 * 1000): () => void {
  mkdirSync(dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx')
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      closeSync(fd)
      break
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST' || attempt > 0) throw error
      let owner: { pid?: number; at?: number } = {}
      try {
        owner = JSON.parse(readFileSync(file, 'utf8')) as typeof owner
      } catch {
        // unreadable lock: treat as stale
      }
      const pid = typeof owner.pid === 'number' ? owner.pid : 0
      const fresh = typeof owner.at === 'number' && Date.now() - owner.at < staleMs
      if (pid && pid !== process.pid && alive(pid) && fresh) throw new SyncLockedError(pid)
      rmSync(file, { force: true })
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    rmSync(file, { force: true })
  }
}

/** Runs `fn` (sync or async) under the lock. */
export async function withLock<T>(file: string, fn: () => T | Promise<T>): Promise<T> {
  const release = acquireLock(file)
  try {
    return await fn()
  } finally {
    release()
  }
}
