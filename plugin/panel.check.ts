import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCheck } from 'orca/testing'
import type { SyncStatusPayload } from './protocol.ts'

const settings = { autoSync: false, stateFolder: join(tmpdir(), 'orca-sync-check-' + randomUUID()) }
const synced: SyncStatusPayload = {
  locale: 'en', configured: true, busy: false, stateHome: settings.stateFolder,
  storage: { type: 'git', url: 'https://github.com/example/orca-settings', branch: 'main' }, checkedAt: '2026-01-01T13:00:00Z',
  remoteUpdatedAt: '2026-01-01T12:00:00Z', firstSync: false, conflicts: [], waiting: [],
  waitingStale: false, waitingScheduled: false, waitingRelaunch: false, outgoingCount: 0,
  unsupported: [], unclassified: [], plugins: { install: [], uninstall: [], manual: [], addCatalogs: [] },
}

function dashboard(theme: 'light' | 'dark', state: SyncStatusPayload) {
  return { settings, theme, requests: { 'sync.getState': state } }
}

export default defineCheck({
  'Setup in light theme': { settings, theme: 'light' },
  'Setup in dark theme': { settings, theme: 'dark' },
  'Bidirectional review in Korean': dashboard('light', { ...synced, locale: 'ko', incomingCount: 1, outgoingCount: 1, review: {
    token: 'example', needsBaseline: false, decisions: {},
    outgoing: [{ path: 'settings.terminalFontSize', before: '14', after: '16' }],
    incoming: [{ path: 'settings.theme', before: 'dark', after: 'light' }],
  } }),
  'Synced in English': dashboard('light', synced),
  'Conflict in Korean': dashboard('dark', { ...synced, locale: 'ko', conflicts: [
    { key: 'theme', path: 'settings.terminalThemeDark', local: 'One Dark', remote: 'Solarized Dark' },
  ] }),
  'Waiting in Turkish': dashboard('light', { ...synced, locale: 'tr', waiting: [
    { path: 'settings.terminalThemeDark', before: 'One Dark', after: 'Solarized Dark' },
  ] }),
  'Synced in Russian': dashboard('dark', { ...synced, locale: 'ru' }),
})
