import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { formatPath } from '../src/core/json.ts'
import {
  execute,
  MAX_PUBLISH_ATTEMPTS,
  merge,
  prepare,
  PushRejectedError,
  SecretsFoundError,
  summarizePending,
  type EngineContext,
} from '../src/engine/engine.ts'
import { acquireLock, SyncLockedError } from '../src/engine/lock.ts'
import { toolHome, ToolState } from '../src/engine/state.ts'
import { runningWaiter, startApplyWaiter } from '../src/engine/waiter.ts'
import { resolveOrcaPaths } from '../src/orca/paths.ts'
import { createStorage } from '../src/storage/storage.ts'
import { m } from './messages.ts'

/**
 * Orca plugin worker: the same engine as the CLI, driven from Orca.
 *   - status bar: in sync / changes waiting for a restart / conflicts / errors
 *   - commands: Sync Now, Show Status, Apply When Orca Closes (then restart)
 *   - on an interval (setting): publish this machine's changes and fetch others'
 * Conflicts are never resolved here. Local changes can only land while Orca is closed, so incoming
 * changes wait and are applied by a detached helper after Orca quits.
 */

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
type Icon = 'check' | 'refresh' | 'warning' | 'error' | 'settings' | 'package'

type Report = {
  text: string
  tooltip: string
  icon: Icon
  tone: Tone
  /** Returned to Orca when a command ran. */
  summary: string
  waiting: number
  conflicts: number
}

const STATUS_ITEM = 'sync'

export default function activate(orca: OrcaWorkerApi): void {
  let timer: ReturnType<typeof setInterval> | undefined
  let last: Report | null = null

  const setting = async <T>(key: string, fallback: T): Promise<T> => {
    const value = await orca.settings.get(key)
    return value === undefined || value === null || value === '' ? fallback : (value as T)
  }

  async function context(): Promise<EngineContext | null> {
    const folder = await setting<string>('stateFolder', '')
    const home = folder ? toolHome(folder.startsWith('~') ? join(homedir(), folder.slice(1)) : folder) : toolHome()
    const state = new ToolState(home)
    const config = state.readConfig()
    if (!config) return null
    // ORCA_USER_DATA_PATH (set by Orca for workers) points paths at this very Orca.
    return { paths: resolveOrcaPaths(), storage: createStorage(config.storage, state.gitDir), state }
  }

  async function show(report: Report): Promise<void> {
    const { text, tooltip, icon, tone } = report
    await orca.host.call('statusBar.update', { id: STATUS_ITEM, text, tooltip, icon, tone, visible: true })
  }

  async function notifyIfNew(report: Report): Promise<void> {
    if (report.conflicts > 0 && report.conflicts !== last?.conflicts) {
      await orca.host.call('notifications.show', { title: m('notifyConflictTitle'), body: report.tooltip })
    } else if (report.waiting > (last?.waiting ?? 0)) {
      await orca.host.call('notifications.show', { title: m('notifyIncomingTitle'), body: report.tooltip })
    }
  }

  function describe(ctx: EngineContext, waiting: number, conflicts: string[], plugins: { install: number; uninstall: number }, extra = ''): Report {
    const lines: string[] = []
    let report: Omit<Report, 'tooltip' | 'summary'>
    if (conflicts.length > 0) {
      lines.push(m('conflictsTip', { count: conflicts.length, paths: conflicts.slice(0, 5).join(', ') }))
      report = { text: `⚠ ${conflicts.length}`, icon: 'warning', tone: 'warning', waiting, conflicts: conflicts.length }
    } else if (waiting > 0) {
      lines.push(m('waitingTip', { count: waiting }), runningWaiter(ctx) ? m('waitingScheduled') : m('waitingHint'))
      report = { text: `↻ ${waiting}`, icon: 'refresh', tone: 'accent', waiting, conflicts: 0 }
    } else {
      lines.push(m('syncedTip', { time: new Date().toLocaleTimeString() }))
      report = { text: m('syncedText'), icon: 'check', tone: 'neutral', waiting: 0, conflicts: 0 }
    }
    if (plugins.install + plugins.uninstall > 0) lines.push(m('pluginsTip', plugins))
    if (extra) lines.unshift(extra)
    const tooltip = lines.join('\n')
    return { ...report, tooltip, summary: tooltip }
  }

  function failure(error: unknown): Report {
    const message =
      error instanceof SyncLockedError ? m('busy')
        : error instanceof SecretsFoundError ? `${error.message} ${error.findings.map((f) => f.path).join(', ')}`
          : error instanceof Error ? error.message : String(error)
    return { text: m('errorText'), tooltip: message, icon: 'error', tone: 'danger', summary: message, waiting: 0, conflicts: 0 }
  }

  /** `check` only looks; `sync` also publishes this machine's changes and records incoming ones. */
  async function run(mode: 'check' | 'sync'): Promise<Report> {
    const ctx = await context()
    if (!ctx) {
      const report: Report = { text: m('setupText'), tooltip: m('setupTip'), icon: 'settings', tone: 'neutral', summary: m('setupTip'), waiting: 0, conflicts: 0 }
      await show(report)
      return report
    }
    let report: Report | null = null
    for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS && !report; attempt++) {
      let release: (() => void) | undefined
      try {
        release = acquireLock(ctx.state.lockFile)
        const plan = merge(prepare(ctx), () => 'local')
        const conflicts = plan.conflicts.map((c) => formatPath(c.path))
        if (conflicts.length > 0 || mode === 'check') {
          const pending = summarizePending(ctx, plan.rules)
          const plugins = { install: pending.plugins.install.length + pending.plugins.addCatalogs.length, uninstall: pending.plugins.uninstall.length }
          // In check mode incoming changes are not recorded yet; count them as what a sync would bring.
          const waiting = Math.max(pending.waiting.length, plan.incoming.filter((c) => c.path[0] !== 'plugins').length)
          report = describe(ctx, waiting, conflicts, plugins)
          break
        }
        const result = execute(ctx, plan, { applyLocal: false })
        const plugins = {
          install: result.apply.plugins.install.length + result.apply.plugins.addCatalogs.length,
          uninstall: result.apply.plugins.uninstall.length,
        }
        if (result.apply.waiting.length > 0 && (await setting('applyOnExit', false))) {
          startApplyWaiter(ctx, { relaunch: false })
        }
        report = describe(ctx, result.apply.waiting.length, [], plugins, result.published === 'pushed' || result.published === 'written' ? m('published') : '')
      } catch (error) {
        if (error instanceof PushRejectedError && attempt < MAX_PUBLISH_ATTEMPTS) continue
        report = failure(error)
        orca.log(`sync failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      } finally {
        release?.()
      }
    }
    const final = report ?? failure(new Error('sync did not finish'))
    await show(final)
    await notifyIfNew(final)
    last = final
    return final
  }

  async function schedule(): Promise<void> {
    if (timer) clearInterval(timer)
    timer = undefined
    if (!(await setting('autoSync', true))) return
    const minutes = Math.max(5, Number(await setting('intervalMinutes', 15)))
    timer = setInterval(() => void run('sync'), minutes * 60 * 1000)
  }

  orca.commands.register('sync.now', async () => (await run('sync')).summary)
  orca.commands.register('sync.status', async () => (await run('check')).summary)
  orca.commands.register('sync.restartToApply', async () => {
    const ctx = await context()
    if (!ctx) return m('setupTip')
    const report = await run('sync')
    if (report.waiting === 0) return m('nothingWaiting')
    startApplyWaiter(ctx, { relaunch: true })
    return m('restartScheduled', { count: report.waiting })
  })
  orca.settings.onDidChange(() => void schedule())

  void schedule()
  // First look shortly after start-up, without slowing Orca's launch.
  setTimeout(async () => {
    try {
      await run((await setting('autoSync', true)) ? 'sync' : 'check')
    } catch (error) {
      orca.log(String(error))
    }
  }, 15_000)
}

export function deactivate(): void {
  // Timers die with the worker process; nothing to flush.
}
