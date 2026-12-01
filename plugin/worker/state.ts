import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { SecretsFoundError, type EngineContext } from '../../src/engine/engine.ts'
import { SyncLockedError } from '../../src/engine/lock.ts'
import { toolHome, type ToolState } from '../../src/engine/state.ts'
import { resolveOrcaPaths } from '../../src/orca/paths.ts'
import { createStorage } from '../../src/storage/storage.ts'
import { m, type MessageKey, type SupportedLocale } from '../messages.ts'
import { storageError, type StorageTarget, type SyncStatusPayload } from '../protocol.ts'

type Message = { key: MessageKey; params?: Record<string, string | number> }
export type WorkerState = Omit<SyncStatusPayload, 'locale' | 'lastMessage' | 'error'> & {
  notice?: Message
  failure?: Message | string
}

export class WorkerError extends Error {
  readonly key: MessageKey

  constructor(key: MessageKey) {
    super(key)
    this.key = key
  }
}

export function failureMessage(error: unknown): Message | string {
  if (error instanceof WorkerError) return { key: error.key }
  if (error instanceof SyncLockedError) return { key: 'busy' }
  if (error instanceof SecretsFoundError) return { key: 'secretsFound', params: { paths: error.findings.map(f => f.path).join(', ') } }
  return error instanceof Error ? error.message : String(error)
}

export function emptyState(stateHome: string): WorkerState {
  return {
    stateHome, configured: false, busy: false, firstSync: false, conflicts: [], waiting: [],
    waitingStale: false, waitingScheduled: false, waitingRelaunch: false, outgoingCount: 0,
    unsupported: [], unclassified: [], plugins: { addCatalogs: [], install: [], uninstall: [], manual: [] },
  }
}

function expandPath(path: string): string {
  return resolve(/^~([/\\]|$)/.test(path) ? join(homedir(), path.slice(1)) : path)
}

export function normalize(target: StorageTarget): StorageTarget {
  const error = storageError(target)
  if (error) throw new WorkerError(error)
  return target.type === 'folder'
    ? { type: 'folder', path: expandPath(target.path.trim()) }
    : { type: 'git', url: target.url.trim(), branch: target.branch.trim() }
}

export function indicator(s: SyncStatusPayload) {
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

export function configuredState(ctx: EngineContext, storage: StorageTarget): WorkerState {
  const storageDescription = storage.type === 'folder' ? storage.path : `${storage.url} (${storage.branch})`
  return { ...emptyState(ctx.state.home), configured: true, storage, storageDescription, profileId: ctx.paths.profileId }
}

export function settingsHome(stateFolder: unknown): string {
  return toolHome(typeof stateFolder === 'string' && stateFolder ? expandPath(stateFolder) : undefined)
}

export function configuredContext(store: ToolState) {
  const target = store.readConfig()?.storage
  if (!target) return null
  const ctx = { paths: resolveOrcaPaths(), storage: createStorage(target, store.gitDir), state: store }
  return { ctx, target }
}

export function formatMessage(message: Message | string, locale: SupportedLocale): string {
  return typeof message === 'string' ? message : m(message.key, message.params, locale)
}
