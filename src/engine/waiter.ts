import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readJsonFile, removeFile, writeJsonFile } from '../core/json.ts'
import { linuxDisplayEnv } from '../orca/linux-display.ts'
import { orcaAppLaunch } from '../orca/paths.ts'
import { matchesProcessStart } from '../orca/process.ts'
import type { EngineContext } from './engine.ts'

/**
 * A detached `orca-sync apply --wait --yes` that lands waiting changes once Orca closes. Shared by the
 * CLI (`sync --apply-on-exit`) and the Orca plugin. Inside the plugin worker, the runtime is Orca's
 * own executable in Node mode, so no separate Node install is needed.
 */

type WaiterRecord = { pid: number; startedAt: string; log: string; relaunch: boolean; reviewed?: string[] }

const children = new Set<number>()

function waiterFile(ctx: EngineContext): string {
  return join(ctx.state.home, 'state', ctx.paths.profileId, 'waiter.json')
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

export function runningWaiter(ctx: EngineContext): WaiterRecord | null {
  const record = readJsonFile<WaiterRecord>(waiterFile(ctx))
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 || record.pid === process.pid || !alive(record.pid)) return null
  return record
}

export function reviewedByThisWaiter(ctx: EngineContext): string[] {
  const record = readJsonFile<WaiterRecord>(waiterFile(ctx))
  return record?.pid === process.pid ? record.reviewed ?? [] : []
}

/** Called by the waiter itself when it finishes. */
export function clearWaiter(ctx: EngineContext): void {
  const record = readJsonFile<WaiterRecord>(waiterFile(ctx))
  if (record?.pid === process.pid) removeFile(waiterFile(ctx))
}

/** The CLI entry next to this module: main.ts from source, main.js from a build. */
function cliEntry(): string {
  const ext = import.meta.filename.endsWith('.ts') ? '.ts' : '.js'
  const entry = resolve(import.meta.dirname, '..', 'cli', `main${ext}`)
  if (!existsSync(entry)) throw new Error(`orca-sync CLI not found at ${entry}`)
  return entry
}

/** Stop a previously scheduled apply while holding the state lock. */
export function cancelApplyWaiter(ctx: EngineContext): void {
  const existing = runningWaiter(ctx)
  if (existing) {
    const matches = children.has(existing.pid) || matchesProcessStart(existing.pid, Date.parse(existing.startedAt))
    if (matches === undefined && alive(existing.pid)) throw new Error(`Could not verify the apply helper (pid ${existing.pid}).`)
    if (matches) {
      try {
        process.kill(existing.pid, 'SIGTERM')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
  }
  removeFile(waiterFile(ctx))
}

export function startApplyWaiter(ctx: EngineContext, options: { relaunch: boolean; reviewed?: string[] }): WaiterRecord {
  const existing = runningWaiter(ctx)
  if (existing) {
    if (!options.relaunch || (existing.relaunch && JSON.stringify(existing.reviewed) === JSON.stringify(options.reviewed))) return existing
    cancelApplyWaiter(ctx)
  }

  mkdirSync(ctx.state.logDir, { recursive: true })
  const log = join(ctx.state.logDir, `apply-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  const args = [
    cliEntry(),
    'apply', '--wait', '--yes',
    ...(options.relaunch ? ['--relaunch'] : []),
    ...(options.reviewed ? ['--reviewed'] : []),
    '--home', ctx.state.home,
    '--user-data', ctx.paths.userData,
    '--profile', ctx.paths.profileId,
    '--orca-home', resolve(ctx.paths.homeOrcaDir, '..'),
  ]
  const app = orcaAppLaunch()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.relaunch ? linuxDisplayEnv() : {}),
    // Electron must run as Node for the waiter; the relaunched app must not (see cmdApply).
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    ...(app && !app.args.length && options.relaunch ? { ORCA_APP: app.command } : {}),
  }
  const fd = openSync(log, 'a')
  try {
    const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env })
    child.once('error', error => console.error(`Apply helper: ${error.message}`))
    const pid = child.pid
    if (!pid) throw new Error(`Could not start apply helper. See ${log}`)
    children.add(pid)
    child.once('exit', () => children.delete(pid))
    child.unref()
    const record = { pid, startedAt: new Date().toISOString(), log, relaunch: options.relaunch, reviewed: options.reviewed }
    try {
      writeJsonFile(waiterFile(ctx), record)
      return record
    } catch (error) {
      child.kill()
      throw error
    }
  } finally {
    closeSync(fd)
  }
}

/** Starts the Orca desktop app, detached and outside Node mode. */
export function relaunchOrca(): boolean {
  const app = orcaAppLaunch()
  if (!app) return false
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ORCA_APP
  spawn(app.command, app.args, { detached: true, stdio: 'ignore', env }).unref()
  return true
}
