import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCheck } from 'orca/testing'
import type { SyncStatusPayload } from './protocol.ts'

const settings = { autoSync: false, stateFolder: join(tmpdir(), 'orca-sync-check-' + randomUUID()) }
const now = Date.now()
const synced: SyncStatusPayload = {
  locale: 'en', configured: true, busy: false, stateHome: settings.stateFolder,
  storage: { type: 'git', url: 'https://github.com/example/orca-settings', branch: 'main' }, checkedAt: new Date(now).toISOString(),
  remoteUpdatedAt: new Date(now - 3_600_000).toISOString(), firstSync: false, conflicts: [], waiting: [],
  waitingStale: false, waitingScheduled: false, waitingRelaunch: false, outgoingCount: 0,
  unsupported: [], unclassified: [], plugins: { install: [], uninstall: [], manual: [], addCatalogs: [] },
}

function dashboard(theme: 'light' | 'dark', state: SyncStatusPayload) {
  return { settings, theme, requests: { 'sync.getState': state } }
}

export default defineCheck({
  'Setup in light theme': { settings, theme: 'light' },
  'Setup in dark theme': { settings, theme: 'dark' },
  'Bidirectional review in English': dashboard('light', { ...synced, incomingCount: 1, outgoingCount: 1, review: {
    token: 'example', needsBaseline: false, decisions: {},
    outgoing: [{ path: 'settings.terminalFontSize', before: '14', after: '16' }],
    incoming: [{ path: 'settings.theme', before: 'dark', after: 'light' }],
  } }),
  'Synced in English': dashboard('light', synced),
  'Conflict in English': dashboard('dark', { ...synced, conflicts: [
    { key: 'theme', path: 'settings.terminalThemeDark', local: 'One Dark', remote: 'Solarized Dark' },
  ] }),
  'Waiting in Turkish': dashboard('light', { ...synced, locale: 'tr', waiting: [
    { path: 'settings.terminalThemeDark', before: 'One Dark', after: 'Solarized Dark' },
  ] }),
  'Synced in Russian': dashboard('dark', { ...synced, locale: 'ru' }),
})
