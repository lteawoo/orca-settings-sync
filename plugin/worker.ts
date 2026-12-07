import { accessSync, constants, existsSync } from 'node:fs'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import { deepEqual } from '../src/core/json.ts'
import type { Side } from '../src/core/merge3.ts'
import { PushRejectedError } from '../src/engine/engine.ts'
import { acquireLock, withLock } from '../src/engine/lock.ts'
import { toolHome, ToolState } from '../src/engine/state.ts'
import { cancelApplyWaiter } from '../src/engine/waiter.ts'
import { protectExistingBackupsAsync } from '../src/orca/backup-access.ts'
import { resolveOrcaPaths } from '../src/orca/paths.ts'
import { createStorage } from '../src/storage/storage.ts'
import { configuredLocale, m, type SupportedLocale } from './messages.ts'
import type { OverwritePreview, SyncStatusPayload } from './protocol.ts'
import { inspect, type Action } from './worker/inspect.ts'
import { reviewOverwrite } from './worker/overwrite.ts'
import { performPlugin } from './worker/plugins.ts'
import {
  boundStatusPayload, configuredContext, configuredState, emptyState, failureMessage, formatMessage, indicator, normalize, settingsHome,
  WorkerError, type WorkerState,
} from './worker/state.ts'

let stop: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  let disposed = false
  const abort = new AbortController()
  const storageOptions = { signal: abort.signal }
  let timer: ReturnType<typeof setInterval> | undefined
  let startup: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let cached: WorkerState | undefined
  let inFlight: Promise<void> | undefined
  let shared: { kind: Action['kind']; result: Promise<SyncStatusPayload> } | undefined
  let panelLocale: string | undefined
  let language: unknown
  let languageVersion = 0
  const systemLocale = Intl.DateTimeFormat().resolvedOptions().locale
  const log = (error: unknown) => { if (!disposed) orca.log(String(error)) }

  function locale(): SupportedLocale {
    return configuredLocale(language, panelLocale ?? systemLocale)
  }

  function jsonSafe<T>(value: T): T {
    return (value === undefined ? null : JSON.parse(JSON.stringify(value))) as T
  }

  function payload(state: WorkerState): SyncStatusPayload {
    const { notice, failure, ...fields } = state
    const active = locale()
    return boundStatusPayload(jsonSafe({
      ...fields, locale: active,
      ...(notice && { lastMessage: formatMessage(notice, active) }),
      ...(failure && { error: formatMessage(failure, active) }),
    }))
  }

  async function display(state: WorkerState) {
    const s = payload(state)
    if (!disposed) {
      cached = state
      orca.panels.post('sync.stateChanged', s)
      await orca.host.call('statusBar.update', { id: 'sync', ...indicator(s), visible: true }).catch(log)
    }
    return s
  }

  async function loadLanguage() {
    const version = ++languageVersion
    const next = await orca.settings.get('language')
    if (disposed || version !== languageVersion) return
    const previous = locale()
    language = next
    if (cached && previous !== locale()) await display(cached)
  }

  function protectBackupsInBackground(stateFolder: unknown) {
    if (disposed) return
    const store = new ToolState(settingsHome(stateFolder))
    void protectExistingBackupsAsync(store.backupsRoot, abort.signal).catch(log)
  }

  const initialLanguage = loadLanguage().catch(log)
  void orca.settings.get('stateFolder').then(protectBackupsInBackground).catch(log)

  async function perform(action: Action) {
    const previous = cached
    if (action.kind === 'auto' && previous?.review) return payload(previous)
    let state = { ...(previous ?? emptyState(toolHome())), busy: false }
    try {
      await initialLanguage
      await display({ ...state, busy: true })
      if (disposed) return payload(state)
      const settings = await orca.settings.get()
      if (disposed) return payload(state)
      const home = settingsHome(settings.stateFolder)
      if (home !== state.stateHome) state = emptyState(home)
      const store = new ToolState(home)
      if (action.kind === 'init' || existsSync(store.configFile)) {
        const release = acquireLock(store.lockFile)
        try {
          const paths = resolveOrcaPaths()
          const previousTarget = store.readConfig()?.storage
          const target = action.kind === 'init' ? normalize(action.target) : previousTarget
          if (!target) throw new WorkerError('setupTip')
          const storage = createStorage(target, store.gitDir)
          const ctx = { paths, storage, state: store }
          if (action.kind === 'init') {
            await storage.refreshAsync(storageOptions)
            if (disposed) return payload(state)
            if (target.type === 'folder') accessSync(target.path, constants.R_OK | constants.W_OK)
            if (previousTarget && !deepEqual(previousTarget, target)) {
              cancelApplyWaiter(ctx)
              store.resetProfile(paths.profileId)
            }
            store.writeConfig({ storage: target })
          }
          state = configuredState(ctx, target)
          if (action.kind === 'init') state.notice = { key: 'initialized', params: { storage: state.storageDescription! } }
          state = (await inspect(ctx, state, action, settings.applyOnExit === true, storageOptions)).state
        } finally {
          release()
        }
      } else {
        state = emptyState(home)
      }
    } catch (error) {
      state = { ...state, failure: failureMessage(error), notice: undefined }
      log(error)
    }
    const s = await display(state)
    if (!disposed && !s.error) {
      const same = previous?.stateHome === state.stateHome && previous.storageDescription === state.storageDescription
      const newConflict = state.conflicts.some(c => !same || !previous?.conflicts.some(p => p.key === c.key && p.remote === c.remote && p.local === c.local))
      const newWaiting = state.waiting.some(c => !same || !previous?.waiting.some(p => p.path === c.path && p.after === c.after))
      if (newConflict || newWaiting) {
        await orca.host.call('notifications.show', {
          title: m(newConflict ? 'notifyConflictTitle' : 'notifyIncomingTitle', {}, s.locale), body: indicator(s).tooltip,
        }).catch(log)
      }
    }
    return payload(state)
  }

  async function overwrite(source: Side, confirmation?: { token: string }): Promise<OverwritePreview> {
    await initialLanguage
    const previous = cached
    const state = { ...(previous ?? emptyState(toolHome())), busy: false }
    await display({ ...state, busy: true })
    let failed = false
    try {
      const settings = await orca.settings.get()
      const store = new ToolState(settingsHome(settings.stateFolder))
      if (disposed || !['local', 'remote'].includes(source)) throw new WorkerError('overwriteStale')
      return await withLock(store.lockFile, async () => {
        const context = configuredContext(store)
        if (!context) throw new WorkerError('setupTip')
        const { ctx, target } = context
        return await reviewOverwrite(ctx, target, source, {
          locale: locale(), applyOnExit: settings.applyOnExit === true, confirmation, storageOptions,
        })
      })
    } catch (error) {
      failed = true
      const failure = failureMessage(error instanceof PushRejectedError ? new WorkerError('overwriteStale') : error)
      throw new Error(formatMessage(failure, locale()))
    } finally {
      if (!disposed && (!confirmation || failed)) await display(previous ?? state)
    }
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = (inFlight ?? Promise.resolve()).then(work)
    const finished = result.then(() => {}, log)
    inFlight = finished
    shared = undefined
    void finished.then(() => {
      if (inFlight === finished) {
        inFlight = undefined
        shared = undefined
      }
    })
    return result
  }

  function run(action: Action) {
    if (shared?.kind === action.kind && (action.kind === 'check' || (action.kind === 'sync' && !action.choices))) {
      return shared.result
    }
    if (disposed) return Promise.resolve(payload(cached ?? emptyState(toolHome())))
    const result = enqueue(() => perform(action))
    if (action.kind === 'check' || (action.kind === 'sync' && !action.choices)) shared = { kind: action.kind, result }
    return result
  }

  async function getState(tag?: string) {
    const previous = locale()
    if (typeof tag === 'string' && tag.trim()) panelLocale = tag
    await initialLanguage
    if (cached && previous !== locale()) return display(cached)
    if (cached?.busy) return payload(cached)
    if (inFlight) await inFlight
    return cached ? payload(cached) : run({ kind: 'check' })
  }

  async function schedule() {
    if (disposed) return
    const id = ++generation
    if (timer) clearInterval(timer)
    const settings = await orca.settings.get()
    if (disposed || generation !== id || settings.autoSync === false) return
    const minutes = Math.max(5, Number(settings.intervalMinutes) || 15)
    timer = setInterval(() => {
      if (!inFlight && !disposed && !cached?.review) void run({ kind: 'auto' }).catch(log)
    }, minutes * 60000)
  }

  async function summary(action: Action) {
    const state = await run(action)
    return [state.lastMessage, indicator(state).tooltip].filter(Boolean).join('\n')
  }

  function handle<K extends keyof PluginRequests>(
    name: K,
    handler: (
      input: PluginRequestInput<K>,
      context: PanelRequestContext,
    ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>,
  ) {
    return orca.panels.handle(name, async (input, context) => jsonSafe(await handler(input, context)))
  }

  const subscriptions = [
    handle('sync.getState', input => getState(input?.locale)),
    handle('sync.setLocale', input => getState(input?.locale)),
    handle('sync.pluginAction', input => enqueue(() => performPlugin(
      cached ?? emptyState(toolHome()), input?.action, input?.approveFingerprint,
      { initialLanguage, isDisposed: () => disposed, readStateFolder: () => orca.settings.get('stateFolder'), display, locale, log },
    ))),
    handle('sync.previewOverwrite', input => enqueue(() => overwrite(input.source))),
    handle('sync.confirmOverwrite', input => enqueue(async () => {
      await overwrite(input.source, { token: input.token })
      return perform({ kind: 'read' })
    })),
    handle('sync.check', () => run({ kind: 'check' })),
    handle('sync.approveKeys', input => run({ kind: 'approveKeys', token: input.token })),
    handle('sync.review', choices => run({ kind: 'review', choices })),
    handle('sync.confirm', input => run({ kind: 'confirm', token: input.token, choices: { decisions: input.decisions } })),
    handle('sync.cancelReview', () => run({ kind: 'read' })),
    handle('sync.run', choices => run({ kind: 'sync', choices })),
    handle('sync.init', target => run({ kind: 'init', target })),
    handle('sync.restartToApply', input => run({ kind: 'restart', revision: input?.revision })),
    handle('sync.discardPending', input => run({ kind: 'discard', revision: input?.revision })),
    orca.commands.register('sync.now', async () => {
      const state = await run({ kind: 'review' })
      return state.configured && !state.error ? m('reviewPanel', {}, state.locale) : indicator(state).tooltip
    }),
    orca.commands.register('sync.status', () => summary({ kind: 'check' })),
    orca.commands.register('sync.restartToApply', () => summary({ kind: 'restart' })),
    orca.settings.onDidChange(({ key }) => {
      if (key === 'language') {
        void loadLanguage().then(() => {
          if (!cached && !inFlight && !disposed) return run({ kind: 'read' })
        }).catch(log)
        return
      }
      void schedule().catch(log)
      if (key === 'stateFolder') void orca.settings.get('stateFolder').then(protectBackupsInBackground).catch(log)
      if (key === 'stateFolder' || key === 'applyOnExit') {
        // A check already in progress may have read the previous settings.
        const next: Action = { kind: key === 'applyOnExit' ? 'applyOnExit' : 'check' }
        void Promise.resolve(inFlight).then(() => run(next)).catch(log)
      }
    }),
  ]
  stop = () => {
    disposed = true
    abort.abort()
    clearTimeout(startup)
    clearInterval(timer)
    for (const sub of subscriptions) sub.dispose()
  }
  void schedule().catch(log)
  startup = setTimeout(() => {
    void orca.settings.get('autoSync').then(auto => {
      if (!disposed && !cached?.review) return run({ kind: auto === false ? 'check' : 'auto' })
    }).catch(log)
  }, 15000)
}

export function deactivate(): void {
  stop?.()
  stop = undefined
}
