import { atom, env, plugin, read, set, settings, type PanelContext } from 'orca'
import { configuredLocale, m, type MessageKey, type SupportedLocale } from '../messages.ts'
import type {
  ConflictSide, OverwritePreview, PluginAction, PluginApprovalPrompt, StorageTarget, SyncStatusPayload,
} from '../protocol.ts'

export const status = atom<SyncStatusPayload | null>(null)
const initialLocale = atom<SupportedLocale>('en')
export const activeLocale = () => read(status)?.locale ?? read(initialLocale)
export const t = (key: MessageKey, params?: Record<string, string | number>) => m(key, params, activeLocale())
export const requesting = atom(false)
export const requestError = atom('')
export const editing = atom(false)
export const moreActions = atom(false)
export const overwritePreview = atom<OverwritePreview | null>(null)
export const kind = atom('git')
export const url = atom('')
export const branch = atom('main')
export const folder = atom('')
export const invalid = atom<MessageKey | null>(null)
export const decisions = atom<Record<string, ConflictSide>>({})
export const confirming = atom(false)
type PluginPrompt = { kind: 'approve'; approval: PluginApprovalPrompt } | { kind: 'remove'; key: string }
export const pluginPrompt = atom<PluginPrompt | null>(null)
export const pluginError = atom('')
let pluginPlanVersion = 0
let signal: AbortSignal
let eventVersion = 0

function receive(next: SyncStatusPayload) {
  const prev = read(status)
  const changedStorage = prev?.stateHome !== next.stateHome || prev?.profileId !== next.profileId ||
    prev?.storageDescription !== next.storageDescription
  if (changedStorage) {
    set(moreActions, false)
    set(overwritePreview, null)
  }
  if (changedStorage || JSON.stringify(prev?.conflicts) !== JSON.stringify(next.conflicts)) set(decisions, {})
  if (next.review && next.review.token !== prev?.review?.token) set(decisions, next.review.decisions)
  if (changedStorage || prev?.waitingRevision !== next.waitingRevision || JSON.stringify(prev?.waiting) !== JSON.stringify(next.waiting)) set(confirming, false)
  if (changedStorage || JSON.stringify(prev?.plugins) !== JSON.stringify(next.plugins)) {
    pluginPlanVersion++
    set(pluginPrompt, null)
    set(pluginError, '')
  }
  set(status, next)
}

export async function sendRequest<T>(send: () => Promise<T>, errorState = requestError) {
  const lifetime = signal
  set(requesting, true)
  set(errorState, '')
  try {
    const result = await send()
    if (!lifetime.aborted) return result
  } catch (error) {
    if (!lifetime.aborted) set(errorState, error instanceof Error ? error.message : String(error))
  } finally {
    if (!lifetime.aborted) set(requesting, false)
  }
}

export async function request(send: () => Promise<SyncStatusPayload>) {
  const version = eventVersion
  const next = await sendRequest(send)
  // A live event can arrive while an older response is in transit.
  if (next && version === eventVersion) receive(next)
  return next
}

export function initializePanel(ctx: PanelContext) {
  const lifetime = ctx.signal
  signal = lifetime
  ctx.subscriptions.push(plugin.on('sync.stateChanged', next => {
    eventVersion++
    receive(next)
  }))
  void settings.get('language').then(language => {
    if (!lifetime.aborted) set(initialLocale, configuredLocale(language, env.locale))
  }).catch(() => {
    // Keep the English fallback while waiting for the worker's locale.
  })
  void request(() => plugin.request('sync.getState', { locale: env.locale }, { signal: lifetime }))
}

export function reviewChanges(choices?: Record<string, ConflictSide>) {
  set(moreActions, false)
  set(overwritePreview, null)
  set(editing, false)
  return request(() => plugin.request('sync.review', choices ? { decisions: choices } : undefined))
}

export function toggleStorage(target?: StorageTarget) {
  set(invalid, null)
  set(kind, target?.type ?? 'git')
  set(url, target?.type === 'git' ? target.url : '')
  set(branch, target?.type === 'git' ? target.branch : 'main')
  set(folder, target?.type === 'folder' ? target.path : '')
  set(editing, !read(editing))
}

export function shortRepo(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, '').replace(/\.git$/, '')
  const https = /^[a-z+]+:\/\/[^/]+\/(.+)$/i.exec(clean)
  if (https?.[1]) return https[1]
  const scp = /^(?:[^@]+@)?[^:]+:(.+)$/.exec(clean)
  if (scp?.[1]) return scp[1]
  return clean
}

export type SectionProps = { state: SyncStatusPayload; busy: boolean }

export async function runPluginAction(action: PluginAction, approveFingerprint?: string) {
  if (read(requesting)) return
  const version = eventVersion
  const plan = pluginPlanVersion
  set(pluginPrompt, null)
  const input = approveFingerprint ? { action, approveFingerprint } : { action }
  const result = await sendRequest(
    () => plugin.request('sync.pluginAction', input, { signal, timeoutMs: 120000 }), pluginError,
  )
  if (!result) return
  if (version !== eventVersion && plan !== pluginPlanVersion) return
  if (version === eventVersion) receive(result.state)
  if (result.status === 'error') {
    set(pluginError, result.message || t('pluginActionError'))
  } else if (result.status === 'approval_required' && result.approval && plan === pluginPlanVersion) {
    set(pluginPrompt, { kind: 'approve', approval: result.approval })
  }
}
