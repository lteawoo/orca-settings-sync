import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeTextFile } from '../src/core/json.ts'
import { merge3 } from '../src/core/merge3.ts'
import { applyOverlay, applyPortable, extractPortable, loadDefaultRules, unclassifiedKeys, type Rules } from '../src/core/rules.ts'
import { scanForSecrets } from '../src/core/secrets.ts'
import { oldestSince, planPending, withPending, type Snapshot } from '../src/core/snapshot.ts'
import { orcaAppLaunch } from '../src/orca/paths.ts'
import { parseElapsed } from '../src/orca/process.ts'

const local = () => 'local' as const

test('merge3: one-sided changes merge without conflicts, including additions and deletions', () => {
  const base = { a: 1, b: 1, c: 1, nested: { x: 1, y: 1 } }
  const mine = { a: 2, b: 1, nested: { x: 2, y: 1 }, added: true } // a changed, c deleted, nested.x changed
  const theirs = { a: 1, b: 3, c: 1, nested: { x: 1, y: 3 } } // b changed, nested.y changed
  const { value, conflicts } = merge3(base, mine, theirs, local)
  assert.deepEqual(conflicts, [])
  assert.deepEqual(value, { a: 2, b: 3, nested: { x: 2, y: 3 }, added: true })
})

test('merge3: both sides changing a value differently is a conflict, decided by the caller', () => {
  const out = merge3({ theme: 'dark' }, { theme: 'light' }, { theme: 'solarized' }, () => 'remote')
  assert.equal(out.conflicts.length, 1)
  assert.deepEqual(out.conflicts[0]?.path, ['theme'])
  assert.deepEqual(out.value, { theme: 'solarized' })
})

test('merge3: without a base (first sync) only differing values conflict', () => {
  const out = merge3(undefined, { a: 1, b: 2, onlyLocal: 1 }, { a: 1, b: 3, onlyRemote: 1 }, local)
  assert.deepEqual(out.conflicts.map((c) => c.path), [['b']])
  assert.deepEqual(out.value, { a: 1, b: 2, onlyLocal: 1, onlyRemote: 1 })
})

test('merge3: arrays are atomic', () => {
  const out = merge3({ l: [1] }, { l: [1, 2] }, { l: [1, 3] }, local)
  assert.equal(out.conflicts.length, 1)
})

const rules: Rules = {
  settings: {
    sync: ['theme', 'notifications'],
    excludePaths: ['notifications.customSoundPath'],
    ignore: ['workspaceDir'],
    ignorePatterns: ['Migrated'],
  },
  ui: { sync: ['uiZoomLevel'], reportUnclassified: false },
}

test('rules: portable extraction drops machine-specific values; applying keeps them', () => {
  const doc = { theme: 'dark', workspaceDir: 'C:/x', notifications: { enabled: true, customSoundPath: 'C:/a.wav' } }
  const portable = extractPortable(doc, rules.settings)
  assert.deepEqual(portable, { theme: 'dark', notifications: { enabled: true } })

  const applied = applyPortable(doc, { theme: 'light', notifications: { enabled: false }, future: 1 }, rules.settings)
  assert.deepEqual(applied.document, { theme: 'light', workspaceDir: 'C:/x', notifications: { enabled: false, customSoundPath: 'C:/a.wav' } })
  assert.deepEqual(Object.keys(applied.document), Object.keys(doc), 'document key order is kept')
})

test('rules: overlay adds and removes synced keys; unclassified ignores known and patterned keys', () => {
  const merged = applyOverlay(rules, { settings: { sync: ['fontSize'], unsync: ['theme'] } })
  assert.deepEqual(merged.settings.sync, ['notifications', 'fontSize'])
  assert.ok(merged.settings.ignore?.includes('theme'))
  assert.deepEqual(unclassifiedKeys({ theme: 1, workspaceDir: 1, fooMigrated: 1, brandNew: 1 }, rules.settings), ['brandNew'])
})

test('rules: the default settings rules sync the managed Antigravity toggle', () => {
  const settings = loadDefaultRules().settings
  const document = { antigravityManagedAgyEnabled: false }
  assert.deepEqual(unclassifiedKeys(document, settings), [])
  assert.deepEqual(extractPortable(document, settings), document)
})

test('secrets: catches token names and values, lets boolean flags through', () => {
  assert.deepEqual(scanForSecrets({ claudeOAuthUsageEnabled: true, apiKeyConfigured: false, opencodeSessionCookie: '' }), [])
  assert.equal(scanForSecrets({ env: { GITHUB_TOKEN: 'abc' } }).length, 1)
  assert.equal(scanForSecrets({ args: ['--key', 'ghp_0123456789abcdefghijABCDEFGHIJ'] }).length, 1)
})

const snap = (settings: Snapshot['settings']): Snapshot => ({ settings, ui: {}, plugins: { catalogs: {}, plugins: {} } })

test('pending: valid changes overlay the actual state; local edits made meanwhile win', () => {
  const actual = snap({ theme: 'dark', fontSize: 16 })
  const pending = { createdAt: '', changes: planPending(actual, snap({ theme: 'light', fontSize: 14 })) }

  const untouched = withPending(actual, pending)
  assert.deepEqual(untouched.snapshot.settings, { theme: 'light', fontSize: 14 })
  assert.equal(untouched.outstanding.length, 2)

  const userEdited = withPending(snap({ theme: 'dark', fontSize: 18 }), pending)
  assert.deepEqual(userEdited.snapshot.settings, { theme: 'light', fontSize: 18 })

  const alreadyApplied = withPending(snap({ theme: 'light', fontSize: 14 }), pending)
  assert.equal(alreadyApplied.outstanding.length, 0)
})

test('process: parses ps etime formats', () => {
  assert.equal(parseElapsed('05:07'), 307_000)
  assert.equal(parseElapsed('01:00:00'), 3_600_000)
  assert.equal(parseElapsed('2-00:00:01'), 172_801_000)
  assert.equal(parseElapsed('bogus'), null)
})

test('orcaAppLaunch: Linux finds current package and legacy desktop executables', () => {
  const linux = { platform: 'linux', env: {}, electron: false } as const
  const locations = [
    '/opt/Orca/orca-ide', '/opt/orca-ide/orca-ide', '/opt/orca/orca-ide',
    '/opt/Orca/orca', '/usr/lib/orca/orca',
  ]
  for (const command of locations) {
    assert.deepEqual(orcaAppLaunch({ ...linux, isExecutable: path => path === command }), { command, args: [] })
  }
  assert.deepEqual(orcaAppLaunch({ ...linux, isExecutable: path => locations.includes(path) }), { command: '/opt/Orca/orca-ide', args: [] })
  const cliLocations = ['/opt/Orca/resources/bin/orca', '/opt/Orca/resources/bin/orca-ide', '/usr/bin/orca-ide']
  assert.equal(orcaAppLaunch({ ...linux, isExecutable: path => cliLocations.includes(path) }), null)
})

test('orcaAppLaunch: ORCA_APP takes precedence, then the running Orca Electron executable', () => {
  assert.deepEqual(orcaAppLaunch({
    platform: 'linux', env: { ORCA_APP: '/custom/orca' }, electron: true, execPath: '/opt/Orca/orca',
  }), { command: '/custom/orca', args: [] })
  for (const [platform, command] of [
    ['linux', '/opt/Orca/orca-ide'], ['linux', '/opt/Orca/orca'], ['linux', '/usr/lib/orca/orca'],
    ['darwin', '/Applications/Orca.app/Contents/MacOS/Orca'], ['win32', 'C:\\Orca\\Orca.exe'],
  ] as const) {
    assert.deepEqual(orcaAppLaunch({ platform, env: {}, electron: true, execPath: command }), { command, args: [] })
  }
  assert.equal(orcaAppLaunch({
    platform: 'linux', env: {}, electron: true, execPath: '/opt/Other/electron', isExecutable: () => false,
  }), null)
})

test('orcaAppLaunch: macOS uses open and Windows looks in Local AppData', () => {
  assert.deepEqual(orcaAppLaunch({ platform: 'darwin', env: {}, electron: false }), { command: 'open', args: ['-a', 'Orca'] })
  const env = { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }
  const command = env.LOCALAPPDATA + '\\Programs\\orca\\Orca.exe'
  assert.deepEqual(orcaAppLaunch({ platform: 'win32', env, electron: false, exists: path => path === command }), { command, args: [] })
  assert.equal(orcaAppLaunch({ platform: 'win32', env, electron: false, exists: () => false }), null)
})

test('pending: re-planning keeps the original start time of an unchanged change', () => {
  const actual = snap({ theme: 'dark', fontSize: 16 })
  const first = { createdAt: '', changes: planPending(actual, snap({ theme: 'light', fontSize: 16 }), null, new Date('2026-01-01T00:00:00Z')) }
  const again = planPending(actual, snap({ theme: 'light', fontSize: 14 }), first, new Date('2026-02-01T00:00:00Z'))
  const since = Object.fromEntries(again.map((c) => [c.path.join('.'), c.since]))
  assert.equal(since['settings.theme'], '2026-01-01T00:00:00.000Z', 'same change keeps its age')
  assert.equal(since['settings.fontSize'], '2026-02-01T00:00:00.000Z', 'new change starts now')
  assert.equal(oldestSince(again)?.toISOString(), '2026-01-01T00:00:00.000Z')
})

test('lock: a second holder is refused while the first is alive; a dead owner is taken over', async () => {
  const { acquireLock, SyncLockedError } = await import('../src/engine/lock.ts')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const file = join(mkdtempSync(join(tmpdir(), 'orca-sync-lock-')), 'sync.lock')

  // A live foreign owner (the parent process) blocks.
  writeFileSync(file, JSON.stringify({ pid: process.ppid, at: Date.now() }))
  assert.throws(() => acquireLock(file), SyncLockedError)

  // A dead owner does not.
  writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }))
  const release = acquireLock(file)
  release()
})

test('lock: releasing a replaced lock keeps the new owner and fresh unreadable locks are not deleted as stale', async (t) => {
  const { acquireLock, SyncLockedError } = await import('../src/engine/lock.ts')
  const dir = mkdtempSync(join(tmpdir(), 'orca-sync-lock-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'sync.lock')

  const releaseOld = acquireLock(file)
  assert.deepEqual(readdirSync(dir), ['sync.lock'])
  const releaseNew = acquireLock(file, 0)
  releaseOld()
  assert.equal(existsSync(file), true, 'old release must not delete a lock now owned by another holder')
  releaseNew()
  assert.equal(existsSync(file), false)

  // A just-created empty lock (mid-write by another process) must not be treated as stale and deleted.
  writeFileSync(file, '')
  assert.throws(() => acquireLock(file), SyncLockedError)
  assert.equal(existsSync(file), true, 'fresh unreadable lock file must stay intact')

  // An old unreadable lock is genuinely stale and can be taken over.
  const past = new Date(Date.now() - 10_000)
  utimesSync(file, past, past)
  const release = acquireLock(file)
  assert.deepEqual(readdirSync(dir), ['sync.lock'])
  release()
  assert.deepEqual(readdirSync(dir), [])
})

test('writeTextFile: uses a unique temp file and leaves no temp files behind', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sync-json-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'state.json')
  mkdirSync(`${file}.tmp`)

  assert.equal(writeTextFile(file, '{"a":1}\n'), true)
  assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n')
  assert.equal(writeTextFile(file, '{"a":1}\n'), false)
  assert.deepEqual(readdirSync(dir).sort(), ['state.json', 'state.json.tmp'])
})

test('writeTextFile: retries transient EPERM/EBUSY on rename and cleans up temp file on failure', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sync-json-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'state.json')

  const transientCodes = ['EPERM', 'EBUSY']
  const delays: number[] = []
  let attempts = 0
  assert.equal(writeTextFile(file, 'first\n', {
    rename(from, to) {
      attempts++
      const code = transientCodes.shift()
      if (code) throw Object.assign(new Error(code), { code })
      renameSync(from, to)
    },
    sleep: (ms) => delays.push(ms),
  }), true)
  assert.equal(attempts, 3)
  assert.equal(delays.length, 2)
  assert.equal(readFileSync(file, 'utf8'), 'first\n')
  assert.deepEqual(readdirSync(dir), ['state.json'])

  assert.throws(() => writeTextFile(file, 'second\n', {
    rename() {
      throw Object.assign(new Error('still busy'), { code: 'EBUSY' })
    },
    sleep: () => {},
  }), { code: 'EBUSY' })
  assert.equal(readFileSync(file, 'utf8'), 'first\n')
  assert.deepEqual(readdirSync(dir), ['state.json'])

  let nonRetryAttempts = 0
  assert.throws(() => writeTextFile(file, 'third\n', {
    rename() {
      nonRetryAttempts++
      throw Object.assign(new Error('not retriable'), { code: 'EXDEV' })
    },
    sleep: () => {},
  }), { code: 'EXDEV' })
  assert.equal(nonRetryAttempts, 1)
  assert.deepEqual(readdirSync(dir), ['state.json'])
})
