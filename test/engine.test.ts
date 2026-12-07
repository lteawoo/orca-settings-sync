import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { writeJsonFile } from '../src/core/json.ts'
import { approveKeyReview, applyPending, overwritePlan, discardPending, execute, executeAsync, merge, prepare, prepareAsync, PushRejectedError, summarizePending } from '../src/engine/engine.ts'
import { createStorage, StorageError } from '../src/storage/storage.ts'
import { readStorageSnapshot, writeStorageSnapshot } from '../src/core/snapshot.ts'
import { backupKeybindings } from '../src/orca/keybindings.ts'
import { protectExistingBackupsAsync } from '../src/orca/backup-access.ts'
import { ToolState } from '../src/engine/state.ts'
import { backupDatabase, restoreDatabase, verifyDocuments, writeDocuments } from '../src/orca/profile-db.ts'
import { baseSettings, editSettings, machine, setOrcaRunning, settingsOf, syncOnce, tempDir } from './helpers.ts'

test('two machines converge through a folder, keeping machine-specific values', () => {
  const root = tempDir('folder')
  const storage = { type: 'folder' as const, path: join(root, 'storage') }
  const a = machine(join(root, 'a'), { ...baseSettings(), terminalFontSize: 13 }, storage)
  const b = machine(join(root, 'b'), {
    ...baseSettings(),
    theme: 'light',
    workspaceDir: 'D:/elsewhere',
    notifications: { enabled: true, customSoundPath: 'D:/b.wav' },
  }, storage)

  // A uploads first.
  const first = syncOnce(a)
  assert.equal(first.result.published, 'written')

  // B joins: theme and font size differ. Taking the storage's values.
  const joined = syncOnce(b, 'remote')
  assert.ok(joined.plan.firstSync)
  assert.deepEqual(joined.plan.conflicts.map((c) => c.path.join('.')).sort(), ['settings.terminalFontSize', 'settings.theme'])
  assert.equal(joined.result.apply.status, 'applied')
  const bNow = settingsOf(b.paths)
  assert.equal(bNow.theme, 'dark')
  assert.equal(bNow.terminalFontSize, 13)
  assert.equal(bNow.workspaceDir, 'D:/elsewhere', 'ignored key untouched')
  assert.deepEqual(bNow.notifications, { enabled: true, customSoundPath: 'D:/b.wav' }, 'excluded sub-path untouched')

  // Independent edits on both machines merge without conflicts.
  editSettings(a.paths, (s) => (s.terminalFontSize = 15))
  editSettings(b.paths, (s) => (s.theme = 'solarized'))
  syncOnce(a)
  const bSync = syncOnce(b)
  assert.equal(bSync.plan.conflicts.length, 0)
  assert.equal(settingsOf(b.paths).terminalFontSize, 15)
  syncOnce(a)
  assert.equal(settingsOf(a.paths).theme, 'solarized')

  // Nothing left to do on either side.
  for (const m of [a, b]) {
    const plan = merge(prepare(m), () => 'local')
    assert.deepEqual([plan.incoming.length, plan.outgoing.length], [0, 0])
  }
})

test('changes wait while Orca runs, and are not pushed back as local edits meanwhile', () => {
  const root = tempDir('pending')
  const storage = { type: 'folder' as const, path: join(root, 'storage') }
  const a = machine(join(root, 'a'), baseSettings(), storage)
  const b = machine(join(root, 'b'), baseSettings(), storage)
  syncOnce(a)
  syncOnce(b)

  editSettings(a.paths, (s) => (s.theme = 'light'))
  syncOnce(a)

  setOrcaRunning(b.paths, true)
  const blocked = syncOnce(b)
  assert.equal(blocked.result.apply.status, 'blocked')
  assert.equal(settingsOf(b.paths).theme, 'dark', 'not written while Orca runs')

  // A second sync while still blocked must not undo A's change.
  const again = syncOnce(b)
  assert.equal(again.plan.outgoing.length, 0)

  setOrcaRunning(b.paths, false)
  assert.equal(applyPending(b).status, 'applied')
  assert.equal(settingsOf(b.paths).theme, 'light')
  assert.equal(merge(prepare(b), () => 'local').incoming.length, 0)
})

test('keys an older Orca does not know stay in the storage', () => {
  const root = tempDir('unknown')
  const storage = { type: 'folder' as const, path: join(root, 'storage') }
  writeJsonFile(join(root, 'storage', 'allowlist.json'), { settings: { sync: ['brandNewSetting'] } })
  const newer = machine(join(root, 'newer'), { ...baseSettings(), brandNewSetting: 'on' }, storage)
  const older = machine(join(root, 'older'), baseSettings(), storage)
  for (const ctx of [newer, older]) assert.ok(approveKeyReview(ctx, prepare(ctx).keyReview.token))
  syncOnce(newer)

  const first = syncOnce(older)
  assert.deepEqual(first.result.apply.unsupported, ['settings.brandNewSetting'])
  assert.equal(first.result.apply.waiting.length, 0)
  const second = merge(prepare(older), () => 'local')
  assert.equal(second.outgoing.length, 0, 'the older machine does not delete the key')
})

test('git storage: publishes to a remote and detects a concurrent push', () => {
  const root = tempDir('git')
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--quiet', '--bare', remote])
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'test'
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'test@example.invalid'
  const storage = { type: 'git' as const, url: remote, branch: 'main' }
  const a = machine(join(root, 'a'), baseSettings(), storage)
  const b = machine(join(root, 'b'), baseSettings(), storage)

  assert.equal(syncOnce(a).result.published, 'pushed')
  syncOnce(b)

  // B plans against a stale remote while A pushes.
  editSettings(b.paths, (s) => (s.theme = 'light'))
  const stale = merge(prepare(b), () => 'local')
  editSettings(a.paths, (s) => (s.terminalFontSize = 20))
  syncOnce(a)
  assert.throws(() => execute(b, stale, { applyLocal: true }), PushRejectedError)

  // Retrying (what the CLI does) merges both edits.
  syncOnce(b)
  syncOnce(a)
  assert.equal(settingsOf(a.paths).theme, 'light')
  assert.equal(settingsOf(b.paths).terminalFontSize, 20)
})

test('git storage async: prepareAsync and executeAsync sync, enforce timeout, and honor AbortSignal', async (t) => {
  const root = tempDir('git-async')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '--quiet', '--bare', remote])
  const priorGit = {
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
  }
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'test'
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'test@example.invalid'
  t.after(() => {
    for (const [k, v] of Object.entries(priorGit)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const storage = { type: 'git' as const, url: remote, branch: 'main' }
  const a = machine(join(root, 'a'), baseSettings(), storage)
  const b = machine(join(root, 'b'), baseSettings(), storage)

  const planA = merge(await prepareAsync(a), () => 'local')
  const resA = await executeAsync(a, planA, { applyLocal: true })
  assert.equal(resA.published, 'pushed')

  editSettings(b.paths, (s) => (s.theme = 'light'))
  const staleB = merge(await prepareAsync(b), () => 'local')
  editSettings(a.paths, (s) => (s.terminalFontSize = 22))
  const nextA = merge(await prepareAsync(a), () => 'local')
  assert.equal((await executeAsync(a, nextA, { applyLocal: true })).published, 'pushed')
  await assert.rejects(() => executeAsync(b, staleB, { applyLocal: true }), PushRejectedError)

  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(() => prepareAsync(b, { signal: preAborted.signal }), (err: unknown) =>
    err instanceof StorageError && /cancelled/i.test(err.message),
  )

  const helper = join(root, 'hang-upload-pack.cjs')
  writeFileSync(helper, `
const buf = new Int32Array(new SharedArrayBuffer(4))
Atomics.wait(buf, 0, 0, 5000)
process.exit(0)
`)
  const uploadPackCmd = `"${process.execPath.replaceAll('\\', '/')}" "${helper.replaceAll('\\', '/')}"`
  execFileSync('git', ['config', 'remote.origin.uploadpack', uploadPackCmd], { cwd: b.storage.dir })

  await assert.rejects(() => prepareAsync(b, { timeoutMs: 150 }), (err: unknown) =>
    err instanceof StorageError && /timed out/i.test(err.message),
  )

  const liveAbort = new AbortController()
  setTimeout(() => liveAbort.abort(), 120)
  await assert.rejects(() => prepareAsync(b, { signal: liveAbort.signal }), (err: unknown) =>
    err instanceof StorageError && /cancelled/i.test(err.message),
  )
})

test('read-back verification catches a bad write, and a backup restores the profile', () => {
  const root = tempDir('verify')
  const m = machine(join(root, 'm'), baseSettings(), { type: 'folder', path: join(root, 'storage') })
  const backup = backupDatabase(m.paths, join(root, 'backup'))

  const value = { ...baseSettings(), theme: 'light' }
  const { revision } = writeDocuments(m.paths, [{ domain: 'settings', value }])
  assert.deepEqual(verifyDocuments(m.paths, [{ domain: 'settings', value }], revision), [])

  const db = new DatabaseSync(m.paths.databaseFile)
  db.prepare("UPDATE profile_state_documents SET content_hash = 'bad' WHERE domain = 'settings'").run()
  db.close()
  assert.ok(verifyDocuments(m.paths, [{ domain: 'settings', value }], revision).some((p) => p.includes('hash')))

  restoreDatabase(m.paths, backup)
  assert.equal(settingsOf(m.paths).theme, 'dark')
})

test('discarding waiting changes keeps local values and publishes them on the next sync', () => {
  const root = tempDir('discard')
  const storage = { type: 'folder' as const, path: join(root, 'storage') }
  const a = machine(join(root, 'a'), baseSettings(), storage)
  const b = machine(join(root, 'b'), baseSettings(), storage)
  syncOnce(a)
  syncOnce(b)
  editSettings(a.paths, (s) => (s.theme = 'light'))
  syncOnce(a)

  setOrcaRunning(b.paths, true)
  assert.equal(syncOnce(b).result.apply.waiting.length, 1)
  assert.equal(discardPending(b), 1)
  setOrcaRunning(b.paths, false)

  const next = syncOnce(b)
  assert.deepEqual(next.plan.outgoing.map((c) => c.path.join('.')), ['settings.theme'])
  syncOnce(a)
  assert.equal(settingsOf(a.paths).theme, 'dark')
})

test('old backups are pruned', () => {
  const root = tempDir('prune')
  const state = new ToolState(join(root, 'tool'))
  for (let i = 0; i < 12; i++) mkdirSync(state.backupDir(new Date(Date.UTC(2026, 0, 1 + i))), { recursive: true })
  const removed = state.pruneBackups(10)
  assert.equal(removed.length, 2)
  assert.equal(readdirSync(state.backupsRoot).length, 10)
  assert.ok(!readdirSync(state.backupsRoot).some((name) => name.startsWith('2026-01-01') || name.startsWith('2026-01-02')))
})

test('switching Git storage to an empty remote starts with an empty snapshot and history', () => {
  const root = tempDir('switch-git')
  const first = join(root, 'first.git')
  const second = join(root, 'second.git')
  for (const remote of [first, second]) execFileSync('git', ['init', '--quiet', '--bare', remote])
  const local = join(root, 'machine')
  const ctx = machine(local, baseSettings(), { type: 'git', url: first, branch: 'main' })
  ctx.storage.refresh()
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: ctx.storage.dir })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: ctx.storage.dir })
  syncOnce(ctx)
  const storage = createStorage({ type: 'git', url: second, branch: 'main' }, ctx.state.gitDir)
  assert.equal(prepare({ ...ctx, storage }).remote, null)
  assert.equal(syncOnce({ ...ctx, storage }).result.published, 'pushed')
  assert.equal(execFileSync('git', ['rev-list', '--count', 'main'], { cwd: second, encoding: 'utf8' }).trim(), '1')
})

test('git storage: falls back to a default commit identity only when user.name or user.email is unset', async (t) => {
  const root = tempDir('git-identity')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const envKeys = [
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
    'EMAIL',
  ] as const
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))
  t.after(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  for (const k of envKeys) delete process.env[k]
  const emptyConfig = join(root, 'empty.gitconfig')
  // useConfigOnly mirrors includeIf setups and prevents Git from guessing an OS account identity.
  writeFileSync(emptyConfig, '[user]\n\tuseConfigOnly = true\n')
  process.env.GIT_CONFIG_GLOBAL = emptyConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'

  const remote1 = join(root, 'remote-fallback.git')
  execFileSync('git', ['init', '--quiet', '--bare', remote1])
  const m1 = machine(join(root, 'm1'), baseSettings(), { type: 'git', url: remote1, branch: 'main' })
  assert.equal(syncOnce(m1).result.published, 'pushed')
  const fallbackAuthor = execFileSync('git', ['log', '-1', '--format=%an <%ae>', 'main'], { cwd: remote1, encoding: 'utf8' }).trim()
  assert.equal(fallbackAuthor, 'orca-settings-sync <orca-settings-sync@local>')

  const partialConfig = join(root, 'partial.gitconfig')
  writeFileSync(partialConfig, '[user]\n\tuseConfigOnly = true\n\tname = Partial User\n')
  process.env.GIT_CONFIG_GLOBAL = partialConfig

  const remote2 = join(root, 'remote-partial.git')
  execFileSync('git', ['init', '--quiet', '--bare', remote2])
  const m2 = machine(join(root, 'm2'), baseSettings(), { type: 'git', url: remote2, branch: 'main' })
  assert.equal(syncOnce(m2).result.published, 'pushed')
  const partialAuthor = execFileSync('git', ['log', '-1', '--format=%an <%ae>', 'main'], { cwd: remote2, encoding: 'utf8' }).trim()
  assert.equal(partialAuthor, 'Partial User <orca-settings-sync@local>')

  const customConfig = join(root, 'custom.gitconfig')
  writeFileSync(customConfig, '[user]\n\tuseConfigOnly = true\n\tname = Alice Example\n\temail = alice@example.com\n')
  process.env.GIT_CONFIG_GLOBAL = customConfig

  const remote3 = join(root, 'remote-custom.git')
  execFileSync('git', ['init', '--quiet', '--bare', remote3])
  const m3 = machine(join(root, 'm3'), baseSettings(), { type: 'git', url: remote3, branch: 'main' })
  assert.equal(syncOnce(m3).result.published, 'pushed')
  const customAuthor = execFileSync('git', ['log', '-1', '--format=%an <%ae>', 'main'], { cwd: remote3, encoding: 'utf8' }).trim()
  assert.equal(customAuthor, 'Alice Example <alice@example.com>')

  process.env.GIT_CONFIG_GLOBAL = emptyConfig
  const remote4 = join(root, 'remote-async-fallback.git')
  execFileSync('git', ['init', '--quiet', '--bare', remote4])
  const m4 = machine(join(root, 'm4'), baseSettings(), { type: 'git', url: remote4, branch: 'main' })
  const plan4 = merge(await prepareAsync(m4), () => 'local')
  assert.equal((await executeAsync(m4, plan4, { applyLocal: true })).published, 'pushed')
  const asyncAuthor = execFileSync('git', ['log', '-1', '--format=%an <%ae>', 'main'], { cwd: remote4, encoding: 'utf8' }).trim()
  assert.equal(asyncAuthor, 'orca-settings-sync <orca-settings-sync@local>')
})

test('custom key approval is local to a profile and storage and only covers the reviewed list', t => {
  const root = tempDir('consent')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const storage = { type: 'folder' as const, path: join(root, 'storage') }
  const a = machine(join(root, 'a'), { ...baseSettings(), custom: 'a' }, storage)
  const b = machine(join(root, 'b'), { ...baseSettings(), custom: 'b' }, storage)
  const overlay = join(storage.path, 'allowlist.json')
  writeJsonFile(overlay, { settings: { sync: ['custom'] } })
  const initial = prepare(a).keyReview
  assert.deepEqual(initial.keys, ['settings.custom'])
  writeJsonFile(overlay, { settings: { sync: ['custom', 'another'] } })
  assert.equal(approveKeyReview(a, initial.token), false)
  syncOnce(a)
  assert.equal(readStorageSnapshot(storage.path)!.snapshot.settings.custom, undefined)
  const sharedState = { ...a, state: new ToolState(join(storage.path, 'tool')) }
  const sharedReview = prepare(sharedState).keyReview
  assert.throws(() => approveKeyReview(sharedState, sharedReview.token), /outside sync storage/)
  assert.equal(prepare(sharedState).local.actual.settings.custom, undefined)
  const approval = prepare(a).keyReview
  assert.equal(approveKeyReview(b, approval.token), false)
  assert.ok(approveKeyReview(a, approval.token))
  syncOnce(a)
  assert.equal(readStorageSnapshot(storage.path)!.snapshot.settings.custom, 'a')
  editSettings(b.paths, settings => { settings.terminalFontSize = 22 })
  const inputs = prepare(b)
  assert.deepEqual(inputs.keyReview.keys, approval.keys)
  editSettings(a.paths, settings => { settings.custom = 'newer' })
  syncOnce(a)
  assert.throws(() => execute(b, overwritePlan(inputs, 'local'), { applyLocal: true }), PushRejectedError)
  execute(b, overwritePlan(prepare(b), 'local'), { applyLocal: true })
  assert.equal(readStorageSnapshot(storage.path)!.snapshot.settings.custom, 'newer')
  assert.equal(settingsOf(b.paths).custom, 'b')
  assert.equal(readStorageSnapshot(storage.path)!.snapshot.settings.terminalFontSize, 22)
  const other = createStorage({ type: 'folder', path: join(root, 'other') }, a.state.gitDir)
  writeJsonFile(join(other.dir, 'allowlist.json'), { settings: { sync: ['custom'] } })
  assert.deepEqual(prepare({ ...a, storage: other }).keyReview.keys, ['settings.custom'])
})

test('blocked settings from an old overlay, base, snapshot or queue never reach a device or a new publication', t => {
  const root = tempDir('upgrade')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const storage = { type: 'folder' as const, path: join(root, 'storage') }
  const ctx = machine(root, { ...baseSettings(), pluginConsents: 'device' }, storage)
  writeJsonFile(join(storage.path, 'allowlist.json'), { settings: { sync: ['pluginConsents', 'opencodeSessionCookie'] } })
  syncOnce(ctx)
  const stored = readStorageSnapshot(storage.path)!
  stored.snapshot.settings.pluginConsents = 'legacy'
  writeStorageSnapshot(storage.path, stored.snapshot, stored.meta)
  ctx.state.writeBase(ctx.paths.profileId, stored.snapshot)
  ctx.state.writePending(ctx.paths.profileId, { createdAt: '', changes: [{
    path: ['settings', 'pluginConsents'], expected: undefined, target: 'legacy',
  }] })
  assert.equal(applyPending(ctx).status, 'nothing')
  assert.equal(ctx.state.readPending(ctx.paths.profileId), null)
  editSettings(ctx.paths, s => { s.terminalFontSize = 24 })
  const inputs = prepare(ctx)
  assert.deepEqual(inputs.keyReview.keys, [])
  for (const plan of [overwritePlan(inputs, 'remote'), overwritePlan(inputs, 'local'), merge(inputs, () => 'remote')]) {
    assert.equal(plan.merged.settings.pluginConsents, undefined)
  }
  syncOnce(ctx)
  assert.equal(settingsOf(ctx.paths).pluginConsents, 'device')
  assert.equal(readStorageSnapshot(storage.path)!.snapshot.settings.pluginConsents, undefined)
})

test('existing and new backups are private, and the owner can restore the database', t => {
  const windows = process.platform === 'win32'
  const root = windows ? tempDir('backup-access') : mkdtempSync('/tmp/orca-backup-access-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const backups = join(root, 'backups')
  const legacy = join(backups, '2026-01-01T00-00-00-000Z')
  mkdirSync(legacy, { recursive: true })
  const keyFile = join(legacy, 'keybindings.json')
  writeFileSync(keyFile, '{}')
  if (!windows) {
    chmodSync(root, 0o755)
    chmodSync(legacy, 0o755)
    chmodSync(keyFile, 0o644)
  }
  const state = new ToolState(root)
  const ctx = machine(join(root, 'machine'), baseSettings(), { type: 'folder', path: join(root, 'store') })
  const fresh = state.createBackupDir()
  const db = backupDatabase(ctx.paths, fresh)
  const keys = backupKeybindings(keyFile, fresh)!
  editSettings(ctx.paths, s => { s.theme = 'light' })
  restoreDatabase(ctx.paths, db)
  assert.equal(settingsOf(ctx.paths).theme, 'dark')
  assert.equal(readFileSync(keys, 'utf8'), '{}')
  if (!windows) {
    for (const dir of [backups, legacy, fresh]) assert.equal(statSync(dir).mode & 0o777, 0o700)
    for (const file of [keyFile, keys, db]) assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  // Hosted runners have the privileges to check reads as a separate local user.
  if (process.env.GITHUB_ACTIONS === 'true') {
    const control = join(root, 'control.txt')
    writeFileSync(control, 'readable', { mode: 0o644 })
    if (windows) {
      execFileSync('pwsh', ['-NoProfile', '-File', join(import.meta.dirname, 'windows-backup-access.ps1'), root, control, keyFile, db, keys])
    } else {
      assert.equal(execFileSync('sudo', ['-n', '-u', 'nobody', '/bin/cat', control], { encoding: 'utf8' }), 'readable')
      for (const file of [keyFile, keys, db]) {
        assert.throws(() => execFileSync('sudo', ['-n', '-u', 'nobody', '/bin/cat', file], { stdio: 'pipe' }), /Permission denied/i)
      }
    }
  }
})

test('unprotectable existing backups do not block read-only inspection, while applyPending still aborts before touching the profile', async t => {
  const root = tempDir('backup-readonly')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const storage = { type: 'folder' as const, path: join(root, 'storage') }
  const a = machine(join(root, 'a'), baseSettings(), storage)
  const b = machine(join(root, 'b'), baseSettings(), storage)
  syncOnce(a)
  syncOnce(b)
  editSettings(a.paths, s => { s.theme = 'light' })
  syncOnce(a)
  setOrcaRunning(b.paths, true)
  assert.equal(syncOnce(b).result.apply.status, 'blocked')
  setOrcaRunning(b.paths, false)

  // Make the backups path unprotectable to simulate an ACL/filesystem restriction.
  const unsafeBackupEntry = join(b.state.backupsRoot, '2026-01-01T00-00-00-000Z')
  mkdirSync(b.state.backupsRoot, { recursive: true })
  writeFileSync(unsafeBackupEntry, 'not-a-directory')

  const freshState = new ToolState(b.state.home)
  const freshCtx = { ...b, state: freshState }
  const summary = summarizePending(freshCtx)
  assert.equal(summary.waiting.length, 1)

  assert.throws(() => applyPending(freshCtx), /Unsafe backup directory/)
  await assert.rejects(() => protectExistingBackupsAsync(b.state.backupsRoot), /Unsafe backup directory/)
  assert.equal(settingsOf(b.paths).theme, 'dark', 'profile must remain untouched when backup protection fails')
  assert.equal(freshState.readPending(b.paths.profileId)?.changes.length, 1)
})
