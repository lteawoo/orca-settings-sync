import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { SecretsFoundError, type EngineContext } from '../../src/engine/engine.ts'
import { SyncLockedError } from '../../src/engine/lock.ts'
import { toolHome, type ToolState } from '../../src/engine/state.ts'
import { resolveOrcaPaths } from '../../src/orca/paths.ts'
import { createStorage } from '../../src/storage/storage.ts'
import { m, type MessageKey, type SupportedLocale } from '../messages.ts'
import { storageError, type ChangeItem, type OverwritePreview, type StorageTarget, type SyncStatusPayload } from '../protocol.ts'

export const MAX_REVIEW_VALUE_CHARS = 4000
export const MAX_CONFLICT_VALUE_CHARS = 8000
export const MAX_PAYLOAD_BYTES = 200 * 1024

function trimText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

function payloadBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function trimChanges(items: ChangeItem[], max: number): ChangeItem[] {
  return items.map(item => ({ ...item, before: trimText(item.before, max), after: trimText(item.after, max) }))
}

function capChangeList(items: ChangeItem[], limit: number): ChangeItem[] {
  if (items.length <= limit) return items
  const kept = Math.max(0, limit - 1)
  return [...items.slice(0, kept), { path: `… (+${items.length - kept})`, before: '—', after: '—' }]
}

export function boundStatusPayload(status: SyncStatusPayload): SyncStatusPayload {
  if (payloadBytes(status) <= MAX_PAYLOAD_BYTES) return status
  let next = status
  for (const max of [2048, 512, 128, 40, 16, 1]) {
    next = {
      ...next,
      conflicts: next.conflicts.map(c => ({ ...c, local: trimText(c.local, max), remote: trimText(c.remote, max) })),
      waiting: trimChanges(next.waiting, max),
      ...(next.review && {
        review: {
          ...next.review,
          outgoing: trimChanges(next.review.outgoing, max),
          incoming: trimChanges(next.review.incoming, max),
        },
      }),
    }
    if (payloadBytes(next) <= MAX_PAYLOAD_BYTES) return next
  }
  const trimmed = next
  let limit = Math.max(
    trimmed.waiting.length,
    trimmed.review?.outgoing.length ?? 0,
    trimmed.review?.incoming.length ?? 0,
  )
  while (payloadBytes(next) > MAX_PAYLOAD_BYTES && limit > 1) {
    limit = Math.max(1, Math.floor(limit / 2))
    next = {
      ...trimmed,
      waiting: capChangeList(trimmed.waiting, limit),
      ...(trimmed.review && {
        review: {
          ...trimmed.review,
          outgoing: capChangeList(trimmed.review.outgoing, limit),
          incoming: capChangeList(trimmed.review.incoming, limit),
        },
      }),
    }
  }
  return next
}

export function boundOverwritePreview(previewData: OverwritePreview): OverwritePreview {
  if (payloadBytes(previewData) <= MAX_PAYLOAD_BYTES) return previewData
  let next = previewData
  for (const max of [2048, 512, 128, 40, 16, 1]) {
    next = { ...next, changes: trimChanges(next.changes, max) }
    if (payloadBytes(next) <= MAX_PAYLOAD_BYTES) return next
  }
  const trimmed = next
  let limit = trimmed.changes.length
  while (payloadBytes(next) > MAX_PAYLOAD_BYTES && limit > 1) {
    limit = Math.max(1, Math.floor(limit / 2))
    next = { ...trimmed, changes: capChangeList(trimmed.changes, limit) }
  }
  return next
}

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
