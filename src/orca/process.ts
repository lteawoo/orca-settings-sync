import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OrcaPaths } from './paths.ts'

/**
 * Is Orca holding the profile database? Reads the records Orca itself keeps:
 *   <userData>/.profile-state-access/participants/<token>/<token>.owner   processes using the profile DB
 *   <userData>/orcad.lock                  (role "desktop")                the desktop app
 *   <userData>/backend-service/orcad.lock  (role "orcad")                  the background service
 * These files outlive crashes, so a record only counts when its pid is alive and that process started
 * when the record says (pids get reused). Terminal daemons do not use the profile DB and are ignored.
 */

export type OrcaHolder = {
  role: 'profile-participant' | 'desktop' | 'orcad'
  pid: number
  /** Holds the profile DB. Non-blocking holders are only reported. */
  blocking: boolean
}

type Candidate = OrcaHolder & { startedAtMs: number | null }

const START_TIME_TOLERANCE_MS = 2500

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function startMsFromIdentity(identity: unknown): number | null {
  if (typeof identity !== 'string') return null
  const match = /(\d{10,})$/.exec(identity)
  return match ? Number(match[1]) : null
}

function collectCandidates(paths: OrcaPaths): Candidate[] {
  const candidates: Candidate[] = []
  const participantsDir = join(paths.userData, '.profile-state-access', 'participants')
  if (existsSync(participantsDir)) {
    for (const token of readdirSync(participantsDir)) {
      const owner = readJson(join(participantsDir, token, `${token}.owner`))
      if (!owner || typeof owner.pid !== 'number') continue
      candidates.push({
        role: 'profile-participant',
        pid: owner.pid,
        blocking: true,
        startedAtMs: startMsFromIdentity(owner.processStartIdentity),
      })
    }
  }
  for (const [file, blocking] of [
    [join(paths.userData, 'orcad.lock'), true],
    [join(paths.userData, 'backend-service', 'orcad.lock'), false],
  ] as const) {
    const lock = readJson(file)
    if (!lock || typeof lock.pid !== 'number') continue
    candidates.push({
      role: lock.role === 'orcad' ? 'orcad' : 'desktop',
      pid: lock.pid,
      blocking,
      startedAtMs: typeof lock.startedAtMs === 'number' ? Math.round(lock.startedAtMs) : null,
    })
  }
  return candidates
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

function windowsStartTimes(pids: number[]): Map<number, number> {
  const script =
    `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ` +
    `ForEach-Object { '{0}|{1}' -f $_.Id, [DateTimeOffset]::new($_.StartTime).ToUnixTimeMilliseconds() }`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  })
  const result = new Map<number, number>()
  for (const line of out.split(/\r?\n/)) {
    const [pid, ms] = line.trim().split('|')
    if (pid && ms) result.set(Number(pid), Number(ms))
  }
  return result
}

/** `ps -o etime` is [[dd-]hh:]mm:ss on both macOS and Linux. */
export function parseElapsed(etime: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim())
  if (!match) return null
  const [, days, hours, minutes, seconds] = match
  return (((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
}

function posixStartTimes(pids: number[]): Map<number, number> {
  const out = execFileSync('ps', ['-o', 'pid=,etime=', '-p', pids.join(',')], { encoding: 'utf8' })
  const now = Date.now()
  const result = new Map<number, number>()
  for (const line of out.split('\n')) {
    const [pid, etime] = line.trim().split(/\s+/)
    const elapsed = etime ? parseElapsed(etime) : null
    if (pid && elapsed !== null) result.set(Number(pid), now - elapsed)
  }
  return result
}

function startTimes(pids: number[]): Map<number, number> | null {
  if (pids.length === 0) return new Map()
  try {
    return process.platform === 'win32' ? windowsStartTimes(pids) : posixStartTimes(pids)
  } catch {
    return null // unknown: fall back to "alive means running"
  }
}

function sameStart(actual: number, expected: number): boolean {
  // `ps etime` has one-second resolution.
  const tolerance = process.platform === 'win32' ? START_TIME_TOLERANCE_MS : START_TIME_TOLERANCE_MS + 1000
  return Math.abs(actual - expected) <= tolerance
}

/** A detached helper's PID may have been reused since its record was written. */
export function matchesProcessStart(pid: number, expected: number): boolean | undefined {
  const actual = startTimes([pid])?.get(pid)
  return actual === undefined ? undefined : sameStart(actual, expected)
}

export function findRunningOrca(paths: OrcaPaths): OrcaHolder[] {
  const alive = collectCandidates(paths).filter((c) => isAlive(c.pid))
  const times = startTimes([...new Set(alive.map((c) => c.pid))])
  const seen = new Set<string>()
  return alive
    .filter((c) => {
      const actual = times?.get(c.pid)
      return c.startedAtMs === null || actual === undefined || sameStart(actual, c.startedAtMs)
    })
    .filter((c) => {
      const key = `${c.role}:${c.pid}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .map(({ role, pid, blocking }) => ({ role, pid, blocking }))
}

export function isOrcaBlocking(paths: OrcaPaths): OrcaHolder[] {
  return findRunningOrca(paths).filter((h) => h.blocking)
}
