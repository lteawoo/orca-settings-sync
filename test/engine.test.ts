import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { writeJsonFile } from '../src/core/json.ts'
import { applyPending, discardPending, execute, merge, prepare, PushRejectedError } from '../src/engine/engine.ts'
import { createStorage } from '../src/storage/storage.ts'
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
