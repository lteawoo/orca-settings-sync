// Shared panel <-> worker contract and view-model types.
// Must stay free of Node built-ins because plugin/panel.tsx imports it inside Orca's UI runtime.

import type { SupportedLocale } from './messages.ts'

export type PluginAction =
  | { kind: 'addCatalog'; url: string }
  | { kind: 'install'; key: string }
  | { kind: 'uninstall'; key: string }

export type PluginApprovalPrompt = {
  action: PluginAction
  name: string
  fingerprint: string
  execution?: string
  executionDescription?: string
  capabilities: { kind: string; description: string }[]
  catalogGrants?: string[]
  why?: string
}

export type PluginActionResult = {
  status: 'done' | 'approval_required' | 'error'
  state: SyncStatusPayload
  approval?: PluginApprovalPrompt
  message?: string
}

export type StorageTarget =
  | { type: 'git'; url: string; branch: string }
  | { type: 'folder'; path: string }

export type ConflictSide = 'local' | 'remote'

export type ConflictItem = {
  /** Key expected by `decisions` in `sync.run`. */
  key: string
  path: string
  local: string
  remote: string
}

export type ChangeItem = {
  path: string
  before: string
  after: string
  since?: string
}

export type OverwritePreview = {
  source: ConflictSide
  token: string
  changes: ChangeItem[]
  cancelled: string[]
  unsupported: string[]
}

export type PluginDiff = {
  addCatalogs: { url: string; ref: string }[]
  install: { key: string; source: string }[]
  uninstall: string[]
  manual: string[]
}

export type UnclassifiedGroup = {
  domain: string
  keys: string[]
}

export type SyncStatusPayload = {
  locale: SupportedLocale
  configured: boolean
  busy: boolean
  stateHome: string
  waitingRevision?: string
  profileId?: string
  storage?: StorageTarget
  storageDescription?: string
  remoteUpdatedAt?: string | null
  remoteOrcaVersion?: string | null
  checkedAt?: string | null
  lastMessage?: string | null
  error?: string | null
  review?: {
    token: string
    outgoing: ChangeItem[]
    incoming: ChangeItem[]
    needsBaseline: boolean
    decisions: Record<string, ConflictSide>
  }
  firstSync: boolean
  conflicts: ConflictItem[]
  waiting: ChangeItem[]
  waitingStale: boolean
  waitingScheduled: boolean
  waitingRelaunch: boolean
  /** Incoming settings a sync would queue, excluding changes already waiting. */
  incomingCount?: number
  keyReview?: { keys: string[]; token: string }
  outgoingCount: number
  unsupported: string[]
  unclassified: UnclassifiedGroup[]
  plugins: PluginDiff
}

export type SyncRunInput = {
  prefer?: ConflictSide
  decisions?: Record<string, ConflictSide>
}

declare module 'orca' {
  interface PluginRequests {
    'sync.getState': { input: { locale?: string } | undefined; output: SyncStatusPayload }
    'sync.setLocale': { input: { locale: string }; output: SyncStatusPayload }
    'sync.pluginAction': { input: { action: PluginAction; approveFingerprint?: string }; output: PluginActionResult }
    'sync.previewOverwrite': { input: { source: ConflictSide }; output: OverwritePreview }
    'sync.confirmOverwrite': { input: { source: ConflictSide; token: string }; output: SyncStatusPayload }
    'sync.check': { output: SyncStatusPayload }
    'sync.approveKeys': { input: { token: string }; output: SyncStatusPayload }
    'sync.review': { input: SyncRunInput | undefined; output: SyncStatusPayload }
    'sync.cancelReview': { output: SyncStatusPayload }
    'sync.confirm': { input: { token: string; decisions: Record<string, ConflictSide> }; output: SyncStatusPayload }
    'sync.run': { input: SyncRunInput | undefined; output: SyncStatusPayload }
    'sync.init': { input: StorageTarget; output: SyncStatusPayload }
    'sync.restartToApply': { input: { revision?: string } | undefined; output: SyncStatusPayload }
    'sync.discardPending': { input: { revision?: string } | undefined; output: SyncStatusPayload }
  }
  interface PluginPanelEvents {
    'sync.stateChanged': SyncStatusPayload
  }
}

// Both the form and the worker validate the target. Git also accepts scp-style SSH URLs.
export function storageError(target: StorageTarget): 'setupInvalidGit' | 'setupInvalidBranch' | 'setupInvalidFolder' | null {
  if (target?.type === 'folder') {
    return typeof target.path === 'string' && target.path.trim() && !target.path.includes('\0') ? null : 'setupInvalidFolder'
  }
  if (target?.type !== 'git' || typeof target.url !== 'string') return 'setupInvalidGit'
  const url = target.url.trim()
  const validUrl = url.includes('://')
    ? /^(?:(?:https?|git|ssh):\/\/[^/\s]+(?:\/[^\s]*)?|file:\/\/\/[^\s]+)$/.test(url)
    : /^(?:[\w.-]+@)?[a-zA-Z0-9][\w.-]*:[^:\s][^\s]*$/.test(url)
  if (!validUrl) return 'setupInvalidGit'
  const branch = typeof target.branch === 'string' ? target.branch.trim() : ''
  if (!branch || branch === '@' || branch === 'HEAD' || branch.startsWith('-') || branch.endsWith('.') ||
      /\.\.|@\{|[\x00-\x20\x7f~^:?*\[\\]/.test(branch) ||
      branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) return 'setupInvalidBranch'
  return null
}
