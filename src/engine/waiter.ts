import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readJsonFile, removeFile, writeJsonFile } from '../core/json.ts'
import { orcaAppLaunch } from '../orca/paths.ts'
import type { EngineContext } from './engine.ts'

/**
 * A detached `orca-sync apply --wait --yes` that lands waiting changes once Orca closes. Shared by the
 * CLI (`sync --apply-on-exit`) and the Orca plugin. Inside the plugin worker, the runtime is Orca's
 * own executable in Node mode, so no separate Node install is needed.
 */

type WaiterRecord = { pid: number; startedAt: string; log: string; relaunch: boolean }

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
  if (record && alive(record.pid)) return record
  if (record) removeFile(waiterFile(ctx))
  return null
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

export function startApplyWaiter(ctx: EngineContext, options: { relaunch: boolean }): WaiterRecord {
  const existing = runningWaiter(ctx)
  if (existing) return existing

  mkdirSync(ctx.state.logDir, { recursive: true })
  const log = join(ctx.state.logDir, `apply-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  const fd = openSync(log, 'a')
  const args = [
    ...process.execArgv.filter((a) => !a.startsWith('--inspect')),
    cliEntry(),
    'apply', '--wait', '--yes',
    ...(options.relaunch ? ['--relaunch'] : []),
    '--home', ctx.state.home,
    '--user-data', ctx.paths.userData,
    '--profile', ctx.paths.profileId,
    '--orca-home', resolve(ctx.paths.homeOrcaDir, '..'),
  ]
  const app = orcaAppLaunch()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Electron must run as Node for the waiter; the relaunched app must not (see cmdApply).
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    ...(app && options.relaunch ? { ORCA_APP: app.command } : {}),
  }
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env })
  child.unref()
  const record: WaiterRecord = { pid: child.pid ?? 0, startedAt: new Date().toISOString(), log, relaunch: options.relaunch }
  writeJsonFile(waiterFile(ctx), record)
  return record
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
