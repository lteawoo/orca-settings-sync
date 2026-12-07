import { existsSync } from 'node:fs'
import { deepEqual } from '../../src/core/json.ts'
import type { PluginPlan } from '../../src/engine/engine.ts'
import { withLock } from '../../src/engine/lock.ts'
import { ToolState } from '../../src/engine/state.ts'
import { cliError, installArgs, parseApproval, runOrcaCliAsync } from '../../src/orca/plugins.ts'
import type { MessageKey, SupportedLocale } from '../messages.ts'
import type { PluginAction, PluginActionResult, SyncStatusPayload } from '../protocol.ts'
import { inspect } from './inspect.ts'
import {
  configuredContext, configuredState, emptyState, failureMessage, formatMessage, settingsHome, WorkerError, type WorkerState,
} from './state.ts'

function operand(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-') && !value.includes('\0')
}

function pluginCommand(plan: PluginPlan, action: PluginAction, approveFingerprint?: string) {
  let args: string[] | null = null
  let notice: MessageKey
  switch (action?.kind) {
    case 'addCatalog': {
      const catalog = plan.addCatalogs.find(c => c.url === action.url)
      if (catalog && operand(catalog.url) && operand(catalog.ref)) args = ['plugin', 'catalog', 'add', catalog.url, '--ref', catalog.ref]
      notice = 'pluginAdded'
      break
    }
    case 'install': {
      const plugin = plan.install.find(p => p.key === action.key)
      const source = plugin?.source
      if (plugin && operand(plugin.key) &&
          ((source?.kind === 'catalog' && operand(source.catalog)) ||
           (source?.kind === 'git' && operand(source.url) && (source.ref === undefined || operand(source.ref))))) {
        args = installArgs(plugin.key, source)
      }
      notice = 'pluginInstalled'
      break
    }
    case 'uninstall':
      if (operand(action.key) && plan.uninstall.includes(action.key)) args = ['plugin', 'uninstall', action.key]
      notice = 'pluginRemoved'
      break
    default:
      throw new WorkerError('pluginNotPending')
  }
  if (!args) throw new WorkerError('pluginNotPending')
  if (action.kind !== 'uninstall' && approveFingerprint) {
    if (!operand(approveFingerprint)) throw new WorkerError('pluginNotPending')
    args.push('--approve', approveFingerprint)
  }
  return { args, name: action.kind === 'addCatalog' ? action.url : action.key, notice }
}

type PluginActionSession = {
  initialLanguage: Promise<void>
  isDisposed: () => boolean
  readStateFolder: () => Promise<unknown>
  display: (state: WorkerState) => Promise<SyncStatusPayload>
  locale: () => SupportedLocale
  log: (error: unknown) => void
}

export async function performPlugin(
  state: WorkerState, action: PluginAction, approveFingerprint: string | undefined,
  { initialLanguage, isDisposed, readStateFolder, display, locale, log }: PluginActionSession,
): Promise<PluginActionResult> {
  try {
    await initialLanguage
    if (isDisposed()) throw new WorkerError('pluginNotPending')
    const store = new ToolState(settingsHome(await readStateFolder()))
    if (!existsSync(store.configFile)) {
      state = emptyState(store.home)
      throw new WorkerError('pluginNotPending')
    }
    await display({ ...state, busy: true })
    const command = await withLock(store.lockFile, async () => {
      const context = configuredContext(store)
      if (!context) throw new WorkerError('pluginNotPending')
      const { ctx, target } = context
      const current = await inspect(ctx, configuredState(ctx, target), { kind: 'read' }, false)
      state = current.state
      return pluginCommand(current.plugins, action, approveFingerprint)
    })
    if (isDisposed()) throw new WorkerError('pluginNotPending')
    const result = await runOrcaCliAsync(command.args)
    if (!result.ok) {
      const approval = action.kind !== 'uninstall' && parseApproval(result)
      if (approval) return {
        status: 'approval_required', state: await display(state), approval: { action, name: command.name, ...approval },
      }
      throw new Error(cliError(result))
    }
    const activeStore = new ToolState(settingsHome(await readStateFolder()))
    if (existsSync(activeStore.configFile)) {
      await withLock(activeStore.lockFile, async () => {
        const context = configuredContext(activeStore)
        if (!context) {
          state = emptyState(activeStore.home)
          return
        }
        const { ctx, target } = context
        const sameTarget = activeStore.home === state.stateHome && state.profileId === ctx.paths.profileId && deepEqual(state.storage, target)
        state = (await inspect(ctx, configuredState(ctx, target), { kind: 'read', recordPending: sameTarget }, false)).state
        if (sameTarget) state.notice = { key: command.notice, params: { name: command.name } }
      })
    } else {
      state = emptyState(activeStore.home)
    }
    return { status: 'done', state: await display(state) }
  } catch (error) {
    const message = formatMessage(failureMessage(error), locale())
    log(message)
    return { status: 'error', message, state: await display(state) }
  }
}
