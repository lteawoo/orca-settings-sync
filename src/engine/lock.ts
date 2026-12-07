import { randomUUID } from 'node:crypto'
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * One sync at a time per state folder: the CLI and the Orca plugin may both run, and two syncs would
 * race on the git clone and on base/pending. A lock whose owner died, or that is older than
 * `staleMs`, is taken over.
 */

const UNREADABLE_GRACE_MS = 1000
const UNREADABLE_RETRY_DELAYS_MS = [15, 30, 50]
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS', 'EPERM', 'EACCES'])
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms)
}

export class SyncLockedError extends Error {
  readonly pid: number
  constructor(pid: number) {
    super(pid ? `Another sync is running (pid ${pid}).` : 'Another sync is running.')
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

function createLockFile(file: string, content: string, token: string): void {
  const tmp = `${file}.${process.pid}.${token}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    linkSync(tmp, file)
    return
  } catch (error) {
    const code = (error as { code?: string }).code
    if (!code || !LINK_FALLBACK_CODES.has(code)) throw error
  } finally {
    try {
      rmSync(tmp, { force: true })
    } catch {
    }
  }
  const fd = openSync(file, 'wx')
  try {
    writeSync(fd, content)
  } finally {
    closeSync(fd)
  }
}

type ExistingLock =
  | { state: 'gone' }
  | { state: 'held'; pid: number }
  | { state: 'stale'; raw: string }

function inspectExisting(file: string, staleMs: number): ExistingLock {
  for (let retry = 0; ; retry++) {
    let raw: string
    let mtimeMs: number
    try {
      raw = readFileSync(file, 'utf8')
      mtimeMs = statSync(file).mtimeMs
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return { state: 'gone' }
      throw error
    }
    let owner: { pid?: unknown; at?: unknown } | null = null
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        owner = parsed as { pid?: unknown; at?: unknown }
      }
    } catch {
      owner = null
    }
    if (owner) {
      const pid = typeof owner.pid === 'number' ? owner.pid : 0
      const fresh = typeof owner.at === 'number' && Date.now() - owner.at < staleMs
      if (pid && pid !== process.pid && alive(pid) && fresh) return { state: 'held', pid }
      return { state: 'stale', raw }
    }
    if (Date.now() - mtimeMs >= UNREADABLE_GRACE_MS) return { state: 'stale', raw }
    const delay = UNREADABLE_RETRY_DELAYS_MS[retry]
    if (delay === undefined) return { state: 'held', pid: 0 }
    sleepSync(delay)
  }
}

function removeIfUnchanged(file: string, expectedRaw: string): void {
  try {
    if (readFileSync(file, 'utf8') !== expectedRaw) return
  } catch {
    return
  }
  rmSync(file, { force: true })
}

/** Takes the lock and returns its release function. */
export function acquireLock(file: string, staleMs = 10 * 60 * 1000): () => void {
  mkdirSync(dirname(file), { recursive: true })
  const token = randomUUID()
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      createLockFile(file, JSON.stringify({ pid: process.pid, at: Date.now(), token }), token)
      break
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST' || attempt === 2) throw error
      const existing = inspectExisting(file, staleMs)
      if (existing.state === 'held') throw new SyncLockedError(existing.pid)
      if (existing.state === 'stale') removeIfUnchanged(file, existing.raw)
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      const current = JSON.parse(readFileSync(file, 'utf8')) as { token?: unknown }
      if (current.token !== token) return
    } catch {
      return
    }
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
