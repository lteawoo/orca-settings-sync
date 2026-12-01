import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { deepEqual, formatPath, getAt, leafChanges, type LeafChange, preview, stableStringify } from '../src/core/json.ts'
import { conflictKey, deciderFrom, type Side } from '../src/core/merge3.ts'
import { oldestSince, readStorageSnapshot, emptyPlugins, snapshotTree } from '../src/core/snapshot.ts'
import {
  discardPending, waitingId, execute, MAX_PUBLISH_ATTEMPTS, merge, overwritePlan, pendingSummary, prepare, readInputs,
  PushRejectedError, SecretsFoundError, STALE_PENDING_DAYS, summarizePending, type EngineContext, type PluginPlan,
} from '../src/engine/engine.ts'
import { acquireLock, SyncLockedError, withLock } from '../src/engine/lock.ts'
import { toolHome, ToolState } from '../src/engine/state.ts'
import { cancelApplyWaiter, runningWaiter, startApplyWaiter } from '../src/engine/waiter.ts'
import { resolveOrcaPaths } from '../src/orca/paths.ts'
import { cliError, installArgs, parseApproval, runOrcaCliAsync } from '../src/orca/plugins.ts'
import { createStorage } from '../src/storage/storage.ts'
import { m, resolveLocale, SUPPORTED_LOCALES, type MessageKey, type SupportedLocale } from './messages.ts'
import { storageError, type OverwritePreview, type PluginAction, type PluginActionResult, type StorageTarget, type SyncRunInput, type SyncStatusPayload } from './protocol.ts'

type Message = { key: MessageKey; params?: Record<string, string | number> }
type WorkerState = Omit<SyncStatusPayload, 'locale' | 'lastMessage' | 'error'> & {
  notice?: Message
  failure?: Message | string
}

class WorkerError extends Error {
  readonly key: MessageKey

  constructor(key: MessageKey) {
    super(key)
    this.key = key
  }
}

function failureMessage(error: unknown): Message | string {
  if (error instanceof WorkerError) return { key: error.key }
  if (error instanceof SyncLockedError) return { key: 'busy' }
  if (error instanceof SecretsFoundError) return { key: 'secretsFound', params: { paths: error.findings.map(f => f.path).join(', ') } }
  return error instanceof Error ? error.message : String(error)
}

function emptyState(stateHome: string): WorkerState {
  return {
    stateHome, configured: false, busy: false, firstSync: false, conflicts: [], waiting: [],
    waitingStale: false, waitingScheduled: false, waitingRelaunch: false, outgoingCount: 0,
    unsupported: [], unclassified: [], plugins: { addCatalogs: [], install: [], uninstall: [], manual: [] },
  }
}

function expandPath(path: string): string {
  return resolve(/^~([/\\]|$)/.test(path) ? join(homedir(), path.slice(1)) : path)
}

function normalize(target: StorageTarget): StorageTarget {
  const error = storageError(target)
  if (error) throw new WorkerError(error)
  return target.type === 'folder'
    ? { type: 'folder', path: expandPath(target.path.trim()) }
    : { type: 'git', url: target.url.trim(), branch: target.branch.trim() }
}

function indicator(s: SyncStatusPayload) {
  const t = (key: MessageKey, params?: Message['params']) => m(key, params, s.locale)
  if (s.busy) return { text: t('syncingText'), tooltip: t('syncingTip'), icon: 'refresh', tone: 'accent' } as const
  if (s.error) return { text: t('errorText'), tooltip: s.error, icon: 'error', tone: 'danger' } as const
  if (!s.configured) return { text: t('setupText'), tooltip: t('setupTip'), icon: 'settings', tone: 'neutral' } as const
  if (s.conflicts.length) {
    const tooltip = t('conflictsTip', { count: s.conflicts.length, paths: s.conflicts.slice(0, 5).map(c => c.path).join(', ') })
    return { text: `⚠ ${s.conflicts.length}`, tooltip, icon: 'warning', tone: 'warning' } as const
  }
  if (s.waiting.length) {
    const hint = s.waitingRelaunch ? 'waitingRelaunchScheduled' : s.waitingScheduled ? 'waitingScheduled' : 'waitingHint'
    return { text: `↻ ${s.waiting.length}`, tooltip: t('waitingTip', { count: s.waiting.length }) + ' ' + t(hint), icon: 'refresh', tone: 'accent' } as const
  }
  if (s.outgoingCount || s.incomingCount) {
    return { text: t('changesReady'), tooltip: t('changesTip', { outgoing: s.outgoingCount, incoming: s.incomingCount ?? 0 }), icon: 'refresh', tone: 'accent' } as const
  }
  const { install, uninstall, manual, addCatalogs } = s.plugins
  if (install.length + uninstall.length + manual.length + addCatalogs.length) {
    return {
      text: t('pluginChanges'),
      tooltip: t('pluginsTip', { install: install.length + addCatalogs.length + manual.length, uninstall: uninstall.length }),
      icon: 'package',
      tone: 'accent',
    } as const
  }
  return {
    text: t('syncedText'),
    tooltip: t('syncedTip', { time: s.checkedAt ? new Date(s.checkedAt).toLocaleTimeString(s.locale) : '—' }),
    icon: 'check',
    tone: 'neutral',
  } as const
}

type Action =
  | { kind: 'init'; target: StorageTarget }
  | { kind: 'restart' | 'discard'; revision?: string }
  | { kind: 'sync' | 'review'; choices?: SyncRunInput }
  | { kind: 'confirm'; choices: SyncRunInput; token: string }
  | { kind: 'auto' }
  | { kind: 'check' | 'applyOnExit' }
  | { kind: 'read'; recordPending?: boolean }

function waitingRevision(ids: string[]): string {
  return createHash('sha256').update(ids.join('')).digest('hex')
}

function inspect(ctx: EngineContext, state: WorkerState, action: Action, applyOnExit: boolean) {
  const choices = 'choices' in action ? action.choices : undefined
  const answers = new Map(Object.entries(choices?.decisions ?? {}).filter(([, v]) => v === 'local' || v === 'remote'))
  const prefer: Side | undefined = choices?.prefer === 'local' || choices?.prefer === 'remote' ? choices.prefer : undefined
  const refresh = ['sync', 'auto', 'review', 'confirm', 'check'].includes(action.kind)
  for (let attempt = 1; ; attempt++) {
    let inputs = refresh ? prepare(ctx) : readInputs(ctx)
    if (action.kind === 'restart' || action.kind === 'discard') {
      const waiting = pendingSummary(inputs.local).waiting
      const reviewed = waiting.map(waitingId).sort()
      if (action.revision && action.revision !== waitingRevision(reviewed)) state.failure = { key: 'waitingChanged' }
      else if (action.kind === 'discard') {
        cancelApplyWaiter(ctx)
        state.notice = { key: 'discarded', params: { count: discardPending(ctx, waiting) } }
        inputs = readInputs(ctx)
      } else if (waiting.length) {
        startApplyWaiter(ctx, { relaunch: true, reviewed })
        state.notice = { key: 'restartScheduled', params: { count: waiting.length } }
      } else state.notice = { key: 'nothingWaiting' }
    }
    const plan = merge(inputs, deciderFrom(answers, prefer ?? 'local'))
    let pending = action.kind === 'read' && action.recordPending ? summarizePending(ctx, inputs.rules) : pendingSummary(plan.local)
    let meta = plan.remoteMeta
    const resolved = plan.conflicts.every(c => prefer || answers.has(conflictKey(c.path)))
    let review: SyncStatusPayload['review']
    let confirmed = false
    if (action.kind === 'review' || action.kind === 'confirm') {
      const token = createHash('sha256').update(stableStringify({
        home: ctx.state.home, profile: ctx.paths.profileDir, storage: state.storage,
        actual: inputs.local.actual, pending: inputs.local.outstanding, remote: inputs.remote,
        base: inputs.base, rules: inputs.rules, merged: plan.merged,
      })).digest('hex')
      if (action.kind === 'confirm') {
        confirmed = resolved && token === action.token
        if (!confirmed) state.failure = { key: 'reviewChanged' }
      } else if (resolved) {
        const target = snapshotTree(plan.merged)
        const storage = inputs.remote ?? { settings: {}, ui: {}, plugins: emptyPlugins() }
        const rows = (changes: LeafChange[]) => changes.map(({ path, before, after }) => ({
          path: formatPath(path), before: before === undefined ? '—' : preview(before, Infinity),
          after: after === undefined ? '—' : preview(after, Infinity),
        }))
        review = {
          token, decisions: Object.fromEntries(answers), needsBaseline: !inputs.remote || !deepEqual(inputs.base, plan.merged),
          outgoing: rows(leafChanges(snapshotTree(storage), target)),
          incoming: rows(leafChanges(snapshotTree(inputs.local.effective), target)),
        }
        if (!review.needsBaseline && !review.outgoing.length && !review.incoming.length) {
          state.notice = { key: 'noSyncChanges' }
          review = undefined
        }
      }
    }
    const canExecute = resolved && (action.kind === 'sync' || confirmed || (action.kind === 'auto' && !!inputs.base))
    if (canExecute) {
      try {
        const result = execute(ctx, plan, { applyLocal: false })
        pending = result.apply
        if (result.published) {
          state.notice = { key: 'published' }
          meta = readStorageSnapshot(ctx.storage.dir)?.meta ?? null
        }
      } catch (error) {
        if (error instanceof PushRejectedError && attempt < MAX_PUBLISH_ATTEMPTS) continue
        throw error
      }
      if (pending.waiting.length && applyOnExit) startApplyWaiter(ctx, { relaunch: false })
    } else if (action.kind === 'applyOnExit') {
      const existing = runningWaiter(ctx)
      if (applyOnExit && pending.waiting.length && !existing) startApplyWaiter(ctx, { relaunch: false })
      else if (!applyOnExit && existing && !existing.relaunch) cancelApplyWaiter(ctx)
    }
    const waiter = runningWaiter(ctx)
    const waitingIds = pending.waiting.map(waitingId).sort()
    const scheduled = !!waiter && (!waiter.reviewed || waitingRevision(waiter.reviewed) === waitingRevision(waitingIds))
    const oldest = oldestSince(pending.waiting)
    const outstanding = new Map(plan.local.outstanding.map(c => [conflictKey(c.path), c]))
    const incomingCount = canExecute ? 0 : plan.incoming.filter(change => {
      const queued = outstanding.get(conflictKey(change.path))
      return !queued || !deepEqual(queued.target, change.after)
    }).length
    const next: WorkerState = {
      ...state, ...(review && { review }), checkedAt: new Date().toISOString(), remoteUpdatedAt: meta?.updatedAt ?? null,
      remoteOrcaVersion: meta?.orcaVersion ?? null, firstSync: !canExecute && plan.firstSync,
      conflicts: canExecute ? [] : plan.conflicts.map(c => ({
        key: conflictKey(c.path), path: formatPath(c.path), local: preview(c.local, Infinity), remote: preview(c.remote, Infinity),
      })),
      waiting: pending.waiting.map(c => ({
        path: formatPath(c.path), before: preview(c.expected), after: preview(c.target), ...(c.since && { since: c.since }),
      })),
      waitingStale: !!oldest && Date.now() - oldest.getTime() > STALE_PENDING_DAYS * 86400000,
      waitingRevision: waitingRevision(waitingIds), waitingScheduled: scheduled, waitingRelaunch: scheduled && !!waiter?.relaunch,
      outgoingCount: canExecute ? 0 : plan.outgoing.length,
      incomingCount,
      unsupported: pending.unsupported,
      unclassified: Object.entries(plan.local.unclassified).filter(([, keys]) => keys.length).map(([domain, keys]) => ({ domain, keys })),
      plugins: { ...pending.plugins, install: pending.plugins.install.map(({ key, source }) => ({
        key, source: source.kind === 'git' ? source.url : source.kind === 'catalog' ? source.catalog : source.kind,
      })) },
    }
    return { state: next, plugins: pending.plugins }
  }
}

function configuredState(ctx: EngineContext, storage: StorageTarget): WorkerState {
  const storageDescription = storage.type === 'folder' ? storage.path : `${storage.url} (${storage.branch})`
  return { ...emptyState(ctx.state.home), configured: true, storage, storageDescription, profileId: ctx.paths.profileId }
}

function settingsHome(stateFolder: unknown): string {
  return toolHome(typeof stateFolder === 'string' && stateFolder ? expandPath(stateFolder) : undefined)
}

function pluginContext(store: ToolState) {
  const target = store.readConfig()?.storage
  if (!target) return null
  const ctx = { paths: resolveOrcaPaths(), storage: createStorage(target, store.gitDir), state: store }
  return { ctx, target }
}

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

let stop: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  let disposed = false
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
    if (language === 'auto') return resolveLocale(panelLocale ?? systemLocale)
    return SUPPORTED_LOCALES.find(tag => tag === language) ?? 'en'
  }

  function payload(state: WorkerState): SyncStatusPayload {
    const { notice, failure, ...fields } = state
    const active = locale()
    return {
      ...fields, locale: active,
      ...(notice && { lastMessage: m(notice.key, notice.params, active) }),
      ...(failure && { error: typeof failure === 'string' ? failure : m(failure.key, failure.params, active) }),
    }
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

  const initialLanguage = loadLanguage().catch(log)

  async function perform(action: Action) {
    const previous = cached
    if (action.kind === 'auto' && previous?.review) return payload(previous)
    let state = previous ?? emptyState(toolHome())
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
            storage.refresh()
            if (target.type === 'folder') accessSync(target.path, constants.R_OK | constants.W_OK)
            if (previousTarget && !deepEqual(previousTarget, target)) {
              cancelApplyWaiter(ctx)
              store.resetProfile(paths.profileId)
            }
            store.writeConfig({ storage: target })
          }
          state = configuredState(ctx, target)
          if (action.kind === 'init') state.notice = { key: 'initialized', params: { storage: state.storageDescription! } }
          state = inspect(ctx, state, action, settings.applyOnExit === true).state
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
    const settings = await orca.settings.get()
    const store = new ToolState(settingsHome(settings.stateFolder))
    try {
      if (disposed || !['local', 'remote'].includes(source)) throw new WorkerError('overwriteStale')
      return await withLock(store.lockFile, () => {
        const context = pluginContext(store)
        if (!context) throw new WorkerError('setupTip')
        const { ctx, target } = context
        const inputs = prepare(ctx)
        if (source === 'remote' && !inputs.remote) throw new WorkerError('emptyStorage')
        const plan = overwritePlan(inputs, source)
        const token = createHash('sha256').update(stableStringify({
          source, target, home: store.home, profile: ctx.paths.profileDir, rules: inputs.rules,
          actual: inputs.local.actual, remote: inputs.remote, pending: inputs.local.outstanding,
        })).digest('hex')
        const diff = source === 'remote' ? plan.incoming : plan.outgoing
        const unsupported = new Set<string>()
        const applicable = diff.filter(({ path: [domain, key] }) => {
          if (source === 'remote' && (domain === 'settings' || domain === 'ui') && key &&
              (!inputs.rules[domain].sync.includes(key) || !Object.hasOwn(inputs.local.documents.get(domain) ?? {}, key))) {
            unsupported.add(formatPath([domain, key]))
            return false
          }
          return true
        })
        const changes = applicable.map(c => ({
          path: formatPath(c.path), before: c.before === undefined ? '—' : preview(c.before, Infinity),
          after: c.after === undefined ? m('removedValue', {}, locale()) : preview(c.after, Infinity),
        }))
        const cancelled = inputs.local.outstanding.filter(c =>
          !deepEqual(getAt(plan.merged, c.path), c.target)).map(c => formatPath(c.path))
        if (confirmation) {
          if (confirmation.token !== token) throw new WorkerError('overwriteStale')
          const { apply } = execute(ctx, plan, { applyLocal: false })
          if (!apply.waiting.length) cancelApplyWaiter(ctx)
          else if (settings.applyOnExit === true) startApplyWaiter(ctx, { relaunch: false })
        }
        return { source, token, changes, cancelled, unsupported: [...unsupported] }
      })
    } catch (error) {
      const failure = failureMessage(error instanceof PushRejectedError ? new WorkerError('overwriteStale') : error)
      throw new Error(typeof failure === 'string' ? failure : m(failure.key, failure.params, locale()))
    }
  }

  async function performPlugin(action: PluginAction, approveFingerprint?: string): Promise<PluginActionResult> {
    let state = cached ?? emptyState(toolHome())
    try {
      await initialLanguage
      if (disposed) throw new WorkerError('pluginNotPending')
      const store = new ToolState(settingsHome(await orca.settings.get('stateFolder')))
      if (!existsSync(store.configFile)) {
        state = emptyState(store.home)
        throw new WorkerError('pluginNotPending')
      }
      await display({ ...state, busy: true })
      const command = await withLock(store.lockFile, () => {
        const context = pluginContext(store)
        if (!context) throw new WorkerError('pluginNotPending')
        const { ctx, target } = context
        const current = inspect(ctx, configuredState(ctx, target), { kind: 'read' }, false)
        state = current.state
        return pluginCommand(current.plugins, action, approveFingerprint)
      })
      if (disposed) throw new WorkerError('pluginNotPending')
      const result = await runOrcaCliAsync(command.args)
      if (!result.ok) {
        const approval = action.kind !== 'uninstall' && parseApproval(result)
        if (approval) return {
          status: 'approval_required', state: await display(state), approval: { action, name: command.name, ...approval },
        }
        throw new Error(cliError(result))
      }
      const activeStore = new ToolState(settingsHome(await orca.settings.get('stateFolder')))
      if (existsSync(activeStore.configFile)) {
        await withLock(activeStore.lockFile, () => {
          const context = pluginContext(activeStore)
          if (!context) {
            state = emptyState(activeStore.home)
            return
          }
          const { ctx, target } = context
          const sameTarget = activeStore.home === state.stateHome && state.profileId === ctx.paths.profileId && deepEqual(state.storage, target)
          state = inspect(ctx, configuredState(ctx, target), { kind: 'read', recordPending: sameTarget }, false).state
          if (sameTarget) state.notice = { key: command.notice, params: { name: command.name } }
        })
      } else {
        state = emptyState(activeStore.home)
      }
      return { status: 'done', state: await display(state) }
    } catch (error) {
      const failure = failureMessage(error)
      const message = typeof failure === 'string' ? failure : m(failure.key, failure.params, locale())
      log(message)
      return { status: 'error', message, state: await display(state) }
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

  const subscriptions = [
    orca.panels.handle('sync.getState', input => getState(input?.locale)),
    orca.panels.handle('sync.setLocale', input => getState(input?.locale)),
    orca.panels.handle('sync.pluginAction', input => enqueue(() => performPlugin(input?.action, input?.approveFingerprint))),
    orca.panels.handle('sync.previewOverwrite', input => enqueue(() => overwrite(input.source))),
    orca.panels.handle('sync.confirmOverwrite', input => enqueue(async () => {
      await overwrite(input.source, { token: input.token })
      return perform({ kind: 'read' })
    })),
    orca.panels.handle('sync.check', () => run({ kind: 'check' })),
    orca.panels.handle('sync.review', choices => run({ kind: 'review', choices })),
    orca.panels.handle('sync.confirm', input => run({ kind: 'confirm', token: input.token, choices: { decisions: input.decisions } })),
    orca.panels.handle('sync.cancelReview', () => run({ kind: 'read' })),
    orca.panels.handle('sync.run', choices => run({ kind: 'sync', choices })),
    orca.panels.handle('sync.init', target => run({ kind: 'init', target })),
    orca.panels.handle('sync.restartToApply', input => run({ kind: 'restart', revision: input?.revision })),
    orca.panels.handle('sync.discardPending', input => run({ kind: 'discard', revision: input?.revision })),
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
      if (key === 'stateFolder' || key === 'applyOnExit') {
        // A check already in progress may have read the previous settings.
        const next: Action = { kind: key === 'applyOnExit' ? 'applyOnExit' : 'check' }
        void Promise.resolve(inFlight).then(() => run(next)).catch(log)
      }
    }),
  ]
  stop = () => {
    disposed = true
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
