import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeJsonFile } from '../src/core/json.ts'
import { applyPending, execute, merge, prepare, PushRejectedError } from '../src/engine/engine.ts'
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
