import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { test, type TestContext } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { baseSettings, editSettings, fakeProfile, machine, setOrcaRunning, settingsOf, syncOnce, tempDir } from '../test/helpers.ts'
import { t as cliMessage } from '../src/cli/messages.ts'
import { writeJsonFile } from '../src/core/json.ts'
import { readStorageSnapshot, writeStorageSnapshot, type PluginsState } from '../src/core/snapshot.ts'
import { applyPending } from '../src/engine/engine.ts'
import { runningWaiter } from '../src/engine/waiter.ts'
import { ToolState } from '../src/engine/state.ts'
import { createStorage } from '../src/storage/storage.ts'
import { m } from './messages.ts'
import type { SyncStatusPayload } from './protocol.ts'
import { boundOverwritePreview, boundStatusPayload, emptyState, MAX_PAYLOAD_BYTES } from './worker/state.ts'
import * as worker from './worker.ts'

// Without an open panel, auto mode follows the OS locale, like the worker does.
const osLocale = Intl.DateTimeFormat().resolvedOptions().locale
const remoteTargetVariables = ['ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING']

function assertStrictJson(value: unknown, path = '$'): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path}: non-finite number`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertStrictJson(item, `${path}[${index}]`))
    return
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    assert.ok(proto === Object.prototype || proto === null, `${path}: non-plain object`)
    for (const [key, entry] of Object.entries(value)) {
      assertStrictJson(entry, `${path}.${key}`)
    }
    return
  }
  assert.fail(`${path}: non-JSON value (${typeof value})`)
}

async function fixture(t: TestContext, applyOnExit = false) {
  const root = tempDir('worker')
  const paths = fakeProfile(root, baseSettings())
  const home = join(root, 'tool')
  const target = { type: 'folder' as const, path: join(root, 'remote') }
  const prior = { ...process.env }
  const homeMock = t.mock.method(os, 'homedir', () => join(root, 'home'))
  syncBuiltinESMExports()
  delete process.env.ORCA_USER_DATA
  process.env.ORCA_USER_DATA_PATH = paths.userData
  process.env.ORCA_SYNC_HOME = home
  // A successful relaunch in these tests starts a harmless process with stdin closed.
  process.env.ORCA_APP = process.execPath
  writeFileSync(join(paths.userData, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: paths.profileId }))
  setOrcaRunning(paths, true)
  const host = mockHost({ settings: { autoSync: false, applyOnExit, language: 'auto' } })
  let api!: OrcaWorkerApi
  const rawView = await mountWorker({
    default(orca) { api = orca; worker.default(orca) },
    deactivate: worker.deactivate,
  }, { host })
  const view = new Proxy(rawView, {
    get(target, prop, receiver) {
      if (prop === 'request') {
        return (async (...args: Parameters<typeof rawView.request>) => {
          const result = await rawView.request(...args)
          assertStrictJson(result, `request:${String(args[0])}`)
          return result
        }) as typeof rawView.request
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const store = new ToolState(home)
  const ctx = { paths, state: store, storage: createStorage(target, store.gitDir) }
  t.after(async () => {
    await rawView.deactivate()
    const waiter = runningWaiter(ctx)
    if (waiter) process.kill(waiter.pid)
    homeMock.mock.restore()
    syncBuiltinESMExports()
    for (const key of ['ORCA_USER_DATA', 'ORCA_USER_DATA_PATH', 'ORCA_SYNC_HOME', 'ORCA_APP', 'ORCA_CLI', 'NODE_OPTIONS', ...remoteTargetVariables]) {
      if (prior[key] === undefined) delete process.env[key]
      else process.env[key] = prior[key]
    }
    rmSync(root, { recursive: true, force: true })
    assert.deepEqual(rawView.refusals, [])
    for (const post of rawView.posts) assertStrictJson(post.payload, `post:${post.event}`)
  })
  return { root, paths, target, host, view, store, ctx, api }
}

test('unconfigured worker checks once, updates the status bar, and answers commands', async t => {
  const { view, host, store } = await fixture(t)
  const state = await view.request('sync.getState')
  assert.equal(state.configured, false)
  assert.equal(state.stateHome, store.home)
  assert.equal(existsSync(store.home), false)
  assert.equal((host.callsOf('statusBar.update').at(-1) as { text: string }).text, m('setupText', {}, osLocale))
  const posts = view.posts.length
  assert.deepEqual(await view.request('sync.getState'), state)
  assert.equal(view.posts.length, posts)
  assert.equal(await view.command('sync.status'), m('setupTip', {}, osLocale))
  assert.equal(await view.command('sync.now'), m('setupTip', {}, osLocale))
})

test('init validates Git and folder input, proves storage access and resets history only on a successful switch', async t => {
  const { view, root, store, target } = await fixture(t)
  for (const input of [
    { type: 'folder', path: ' ' }, { type: 'git', url: '', branch: 'main' },
    { type: 'git', url: 'git@example.org:me/settings.git', branch: '../invalid' },
  ] as const) assert.ok((await view.request('sync.init', input)).error)
  assert.equal(store.readConfig(), null)
  const state = await view.request('sync.init', { type: 'folder', path: '~/storage' })
  assert.equal(state.error, undefined)
  assert.deepEqual(state.storage, { type: 'folder', path: join(root, 'home', 'storage') })
  assert.equal(state.remoteUpdatedAt, null)
  assert.ok(state.outgoingCount > 0)
  await view.request('sync.run')
  const base = store.readBase('p1')
  assert.ok(base)
  const file = join(root, 'file')
  writeFileSync(file, 'not a directory')
  assert.ok((await view.request('sync.init', { type: 'folder', path: file })).error)
  assert.deepEqual(store.readConfig()?.storage, state.storage)
  assert.deepEqual(store.readBase('p1'), base)
  assert.equal((await view.request('sync.init', target)).configured, true)
  assert.equal(store.readBase('p1'), null)
})

test('two machines publish and queue incoming changes, notify once, refresh without writing, and discard', async t => {
  const { view, root, target, paths, host, store } = await fixture(t)
  const other = machine(join(root, 'other'), baseSettings(), target)
  await view.request('sync.init', target)
  assert.equal(await view.command('sync.now'), m('reviewPanel', {}, osLocale))
  assert.equal(readStorageSnapshot(target.path), null)
  const firstReview = (await view.request('sync.getState')).review!
  await view.request('sync.confirm', { token: firstReview.token, decisions: {} })
  syncOnce(other)
  editSettings(other.paths, s => { s.theme = 'light' })
  syncOnce(other)
  editSettings(paths, s => { s.terminalFontSize = 19 })
  const check = await view.request('sync.check')
  assert.equal(check.incomingCount, 1)
  assert.equal(check.outgoingCount, 1)
  assert.equal(store.readPending('p1'), null)
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 16)
  const state = await view.request('sync.run')
  assert.equal(state.busy, false)
  assert.equal(state.error, undefined)
  assert.equal(state.outgoingCount, 0)
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 19)
  assert.equal(settingsOf(paths).theme, 'dark')
  assert.deepEqual(state.waiting.map(c => [c.path, c.before, c.after]), [['settings.theme', '"dark"', '"light"']])
  assert.equal((host.callsOf('statusBar.update').at(-1) as { text: string }).text, '↻ 1')
  assert.equal((host.callsOf('notifications.show').at(-1) as { title: string }).title, m('notifyIncomingTitle', {}, osLocale))
  assert.equal(view.posts.at(-1)?.event, 'sync.stateChanged')
  assert.deepEqual(view.posts.at(-1)?.payload, state)
  assert.equal((view.posts.at(-2)?.payload as SyncStatusPayload).busy, true)
  const pendingPath = join(store.home, 'state/p1/pending.json')
  const queued = readFileSync(pendingPath, 'utf8')
  await view.command('sync.status')
  assert.equal(readFileSync(pendingPath, 'utf8'), queued)
  assert.equal(host.callsOf('notifications.show').length, 1)
  const discarded = await view.request('sync.discardPending')
  assert.deepEqual(discarded.waiting, [])
  assert.equal(discarded.outgoingCount, 1)
  assert.equal(store.readPending('p1'), null)
})

test('first-sync conflicts block even restart and partial decisions, then accept explicit per-key and bulk choices', async t => {
  const { view, root, target, paths, store } = await fixture(t)
  const other = machine(join(root, 'other'), { ...baseSettings(), theme: 'light', terminalFontSize: 20 }, target)
  syncOnce(other)
  const first = await view.request('sync.init', target)
  assert.equal(first.firstSync, true)
  assert.equal(first.conflicts.length, 2)
  const font = first.conflicts.find(c => c.path === 'settings.terminalFontSize')!
  for (const state of [await view.request('sync.run'), await view.request('sync.restartToApply'),
    await view.request('sync.run', { decisions: { [font.key]: 'local' } })]) {
    assert.deepEqual(state.conflicts, first.conflicts)
    assert.equal(store.readBase('p1'), null)
    assert.equal(store.readPending('p1'), null)
    assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 20)
  }
  const choices = Object.fromEntries(first.conflicts.map(c => [c.key, c === font ? 'local' : 'remote'] as const))
  const chosen = await view.request('sync.run', { decisions: choices })
  assert.deepEqual(chosen.conflicts, [])
  assert.equal(chosen.waiting[0]?.path, 'settings.theme')
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 16)
  syncOnce(other)
  editSettings(other.paths, s => { s.terminalFontSize = 21 })
  syncOnce(other)
  editSettings(paths, s => { s.terminalFontSize = 18 })
  assert.equal((await view.request('sync.run')).conflicts.length, 1)
  const resolved = await view.request('sync.run', { prefer: 'local' })
  assert.equal(resolved.conflicts.length, 0)
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 18)
})

test('restart upgrades the exit-only waiter and keeps the relaunch waiter on later syncs', async t => {
  const { view, root, target, ctx } = await fixture(t, true)
  syncOnce(machine(join(root, 'other'), { ...baseSettings(), theme: 'light' }, target))
  await view.request('sync.init', target)
  const queued = await view.request('sync.run', { prefer: 'remote' })
  assert.equal(queued.waitingScheduled, true, queued.error ?? undefined)
  assert.equal(queued.waitingRelaunch, false)
  const original = runningWaiter(ctx)!
  assert.match(String(await view.command('sync.restartToApply')), /1/)
  const upgraded = runningWaiter(ctx)!
  assert.equal(upgraded.relaunch, true)
  assert.notEqual(upgraded.pid, original.pid)
  assert.equal((await view.request('sync.run')).waitingRelaunch, true)
  assert.equal(runningWaiter(ctx)?.pid, upgraded.pid)
  await t.waitFor(() => {
    assert.throws(() => process.kill(original.pid, 0), { code: 'ESRCH' })
  })
  // Let the replacement finish through the real CLI entry with the fake profile closed.
  setOrcaRunning(ctx.paths, false)
  await t.waitFor(() => assert.equal(runningWaiter(ctx), null, readFileSync(upgraded.log, 'utf8')), { timeout: 10000 })
  assert.equal(settingsOf(ctx.paths).theme, 'light')
  assert.ok(readFileSync(upgraded.log, 'utf8').includes(cliMessage('relaunched')))
})

test('deactivate cancels startup and interval work even during asynchronous scheduling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const host = mockHost({ settings: { autoSync: true, intervalMinutes: 5, stateFolder: join(os.tmpdir(), 'unused-sync-test') } })
  const view = await mountWorker(worker, { host })
  await view.deactivate()
  const calls = host.calls.length
  t.mock.timers.tick(600000)
  await Promise.resolve()
  assert.equal(host.calls.length, calls)
  assert.deepEqual(view.posts, [])
})

test('overlapping requests share a check and settings changes refresh the new state folder', async t => {
  const root = tempDir('worker-settings')
  const first = join(root, 'first')
  const second = join(root, 'second')
  const host = mockHost({ settings: { autoSync: false, stateFolder: first } })
  let api!: OrcaWorkerApi
  const view = await mountWorker({
    default(orca) { api = orca; worker.default(orca) },
    deactivate: worker.deactivate,
  }, { host })
  t.after(async () => { await view.deactivate(); rmSync(root, { recursive: true, force: true }) })
  const [a, b] = await Promise.all([view.request('sync.check'), view.request('sync.check')])
  assert.deepEqual(a, b)
  assert.equal(view.posts.length, 2)
  assert.equal(a.stateHome, first)
  await api.settings.set('stateFolder', second)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await view.request('sync.getState')).stateHome, second)
  const posts = view.posts.length
  await api.settings.set('applyOnExit', true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(view.posts.length, posts + 2)
  assert.deepEqual(view.refusals, [])
})

test('toggling applyOnExit schedules or cancels an exit-only waiter for waiting changes', async t => {
  const { root, paths, target, ctx } = await fixture(t, false)
  syncOnce(machine(join(root, 'other'), { ...baseSettings(), theme: 'light' }, target))
  let api!: OrcaWorkerApi
  const host = mockHost({ settings: { autoSync: false, applyOnExit: false } })
  const view = await mountWorker({
    default(orca) { api = orca; worker.default(orca) },
    deactivate: worker.deactivate,
  }, { host })
  t.after(async () => { await view.deactivate(); assert.deepEqual(view.refusals, []) })
  await view.request('sync.init', target)
  const queued = await view.request('sync.run', { prefer: 'remote' })
  assert.equal(queued.waiting.length, 1)
  assert.equal(queued.waitingScheduled, false)

  await api.settings.set('applyOnExit', true)
  await t.waitFor(() => assert.ok(runningWaiter(ctx)))
  const scheduled = runningWaiter(ctx)!
  assert.equal(scheduled.relaunch, false)

  await api.settings.set('applyOnExit', false)
  await t.waitFor(() => assert.equal(runningWaiter(ctx), null))
  await t.waitFor(() => {
    assert.throws(() => process.kill(scheduled.pid, 0), { code: 'ESRCH' })
  })
  assert.equal(settingsOf(paths).theme, 'dark')
})

async function pluginFixture(t: TestContext, plugins: PluginsState, installed: Record<string, unknown> = {}) {
  const f = await fixture(t)
  const { root, paths, target, view, store } = f
  writeJsonFile(paths.pluginsLockFile, { plugins: installed })
  writeJsonFile(paths.catalogSourcesFile, { sources: [] })
  await view.request('sync.init', target)
  await view.request('sync.run')
  const stored = readStorageSnapshot(target.path)!
  writeStorageSnapshot(target.path, { ...stored.snapshot, plugins }, stored.meta)
  const queued = await view.request('sync.run')
  assert.equal(queued.error, undefined)

  const executable = join(root, 'fake-orca.cjs')
  const callsFile = join(root, 'cli-calls.jsonl')
  const replyFile = join(root, 'cli-reply.json')
  for (const key of remoteTargetVariables) process.env[key] = 'test-remote-target'
  writeFileSync(callsFile, '')
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(process.platform === 'win32' ? 1 : 2)
if (process.platform === 'win32') args[0] = path.basename(args[0])
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n')
if (fs.existsSync(${JSON.stringify(store.lockFile)})) throw Error('sync lock held during Orca CLI call')
for (const key of ${JSON.stringify(remoteTargetVariables)}) {
  if (key in process.env) throw Error('worker passed remote target variable to local CLI: ' + key)
}
const reply = JSON.parse(fs.readFileSync(${JSON.stringify(replyFile)}, 'utf8'))
for (const [file, value] of Object.entries(reply.files ?? {})) fs.writeFileSync(file, JSON.stringify(value))
fs.writeSync(1, JSON.stringify(reply.json ?? { result: {} }))
process.exit(reply.exitCode ?? 0)
`, { mode: 0o755 })
  if (process.platform === 'win32') {
    // Windows cannot execute a shebang. Load the same stub before Node resolves its "plugin" argument.
    process.env.ORCA_CLI = process.execPath
    process.env.NODE_OPTIONS = '--require ' + JSON.stringify(executable.replaceAll('\\', '/'))
  } else {
    process.env.ORCA_CLI = executable
  }
  function reply(options: { files?: Record<string, unknown>; exitCode?: number; json?: unknown }) {
    writeJsonFile(replyFile, options)
  }
  function calls(): string[][] {
    return readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  return { ...f, queued, reply, calls }
}

test('catalog, data-only install and removal refresh both the panel and the pending file', async t => {
  const catalog = 'https://example.org/plugins.git'
  const source = { kind: 'marketplace', marketplace: { url: catalog } }
  const old = { source }
  const { view, paths, store, queued, reply, calls } = await pluginFixture(t, {
    catalogs: { [catalog]: { ref: 'stable' } },
    plugins: { theme: { source: { kind: 'catalog', catalog } } },
  }, { old })
  assert.deepEqual(queued.plugins.addCatalogs, [{ url: catalog, ref: 'stable' }])
  assert.deepEqual(queued.plugins.install, [{ key: 'theme', source: catalog }])
  assert.deepEqual(queued.plugins.uninstall, ['old'])

  const action = { kind: 'addCatalog', url: catalog } as const
  const catalogArgs = ['plugin', 'catalog', 'add', catalog, '--ref', 'stable']
  const catalogGrants = ['Catalog grant text']
  const fingerprint = 'cat1-test'
  const why = 'Orca will load plugin listings from this catalog.'
  reply({ exitCode: 3, json: { error: { code: 'approval_required', data: {
    kind: 'catalog', grants: catalogGrants, approvalFingerprint: fingerprint, why,
  } } } })
  const prompt = await view.request('sync.pluginAction', { action })
  assert.equal(prompt.status, 'approval_required', prompt.message)
  assert.deepEqual(prompt.approval?.action, action)
  assert.deepEqual(prompt.approval?.catalogGrants, catalogGrants)
  assert.equal(prompt.approval?.why, why)
  assert.equal(prompt.approval?.fingerprint, fingerprint)
  assert.deepEqual(prompt.state.plugins.addCatalogs, queued.plugins.addCatalogs)
  assert.deepEqual(calls(), [[...catalogArgs, '--json']])

  reply({ files: { [paths.catalogSourcesFile]: { sources: [{ source: { url: catalog, ref: 'stable' } }] } } })
  const added = await view.request('sync.pluginAction', { action, approveFingerprint: fingerprint })
  assert.equal(added.status, 'done', added.message)
  assert.deepEqual(added.state.plugins.addCatalogs, [])
  assert.ok(added.state.lastMessage?.includes(catalog))

  reply({ files: { [paths.pluginsLockFile]: { plugins: { old, theme: { source } } } } })
  const install = () => view.request('sync.pluginAction', { action: { kind: 'install', key: 'theme' } })
  const [installed, duplicate] = await Promise.all([install(), install()])
  assert.equal(installed.status, 'done', installed.message)
  assert.equal(duplicate.status, 'error')
  assert.deepEqual(installed.state.plugins.install, [])
  assert.ok(installed.state.lastMessage?.includes('theme'))
  assert.deepEqual(installed.state.plugins.uninstall, ['old'])

  reply({ files: { [paths.pluginsLockFile]: { plugins: { theme: { source } } } } })
  const removed = await view.request('sync.pluginAction', { action: { kind: 'uninstall', key: 'old' } })
  assert.equal(removed.status, 'done', removed.message)
  assert.deepEqual(removed.state.plugins.uninstall, [])
  assert.equal(store.readPending(paths.profileId), null)
  assert.deepEqual(view.posts.at(-1)?.payload, removed.state)
  assert.deepEqual(calls(), [
    [...catalogArgs, '--json'],
    [...catalogArgs, '--approve', fingerprint, '--json'],
    ['plugin', 'install', 'theme', '--catalog', catalog, '--json'],
    ['plugin', 'uninstall', 'old', '--json'],
  ])
})

test('code-running plugins require explicit approval of the displayed grants and fingerprint', async t => {
  const source = { kind: 'git', url: 'https://example.org/inspector.git', ref: 'v2' } as const
  const { view, paths, store, reply, calls } = await pluginFixture(t, {
    catalogs: {}, plugins: { inspector: { source } },
  })
  const action = { kind: 'install', key: 'inspector' } as const
  const args = ['plugin', 'install', source.url, '--ref', source.ref]
  const grants = {
    execution: 'trusted-worker', executionDescription: 'Runs a worker on this machine.',
    capabilities: [{ kind: 'settings:own', description: 'Reads its own settings.' }],
  }
  const why = 'The worker reads its saved settings.'
  const fingerprint = 'sha256:123456789abcdef'
  reply({ exitCode: 3, json: { error: { code: 'approval_required', data: { approvalFingerprint: fingerprint, grants, why } } } })
  const prompt = await view.request('sync.pluginAction', { action })
  assert.equal(prompt.status, 'approval_required', prompt.message)
  assert.deepEqual(prompt.approval, { action, name: action.key, fingerprint, ...grants, why })
  assert.ok(prompt.state.plugins.install.some(p => p.key === action.key))
  assert.ok(!prompt.state.error)
  assert.deepEqual(calls(), [[...args, '--json']])

  reply({ files: { [paths.pluginsLockFile]: { plugins: { inspector: { source } } } } })
  const approved = await view.request('sync.pluginAction', { action, approveFingerprint: fingerprint })
  assert.equal(approved.status, 'done', approved.message)
  assert.deepEqual(approved.state.plugins.install, [])
  assert.equal(store.readPending(paths.profileId), null)
  assert.deepEqual(calls(), [[...args, '--json'], [...args, '--approve', fingerprint, '--json']])
})

test('CLI errors leave plugins pending, and stale or unknown actions never reach the CLI', async t => {
  const catalog = 'https://example.org/plugins.git'
  const { view, store, paths, reply, calls } = await pluginFixture(t, {
    catalogs: {}, plugins: {
      theme: { source: { kind: 'catalog', catalog } },
      invalid: { source: { kind: 'git', url: '-invalid-source' } },
    },
  })
  const action = { kind: 'install', key: 'theme' } as const
  reply({ exitCode: 1, json: { error: { code: 'unavailable', message: 'Catalog unavailable' } } })
  const failed = await view.request('sync.pluginAction', { action })
  assert.equal(failed.status, 'error')
  assert.equal(failed.message, 'unavailable: Catalog unavailable')
  assert.ok(failed.state.plugins.install.some(p => p.key === action.key))
  const invalid = await view.request('sync.pluginAction', { action: { kind: 'install', key: 'invalid' } })
  assert.equal(invalid.status, 'error')

  store.writePending(paths.profileId, null)
  for (const candidate of [action, { kind: 'uninstall', key: 'unknown' }, { kind: 'addCatalog', url: catalog }] as const) {
    const result = await view.request('sync.pluginAction', { action: candidate })
    assert.equal(result.status, 'error')
    assert.ok(result.message)
  }
  assert.deepEqual(calls(), [['plugin', 'install', 'theme', '--catalog', catalog, '--json']])
})

test('worker uses panel locale in auto mode and broadcasts language setting changes immediately', async t => {
  const { api, host, view, target } = await fixture(t)
  for (const [tag, expected] of [
    ['ko-KR', 'ko'], ['en-US', 'en'], ['de-AT', 'de'], ['zh-Hans-TW', 'zh-CN'], ['zh-Hant-CN', 'zh-TW'],
    ['es-MX', 'es'], ['fr-CA', 'fr'], ['pt-BR', 'pt-BR'], ['ru-RU', 'ru'], ['tr-TR', 'tr'],
  ]) {
    const current = await view.request('sync.getState', { locale: tag })
    assert.equal(current.locale, expected)
    const indicator = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
    assert.equal(indicator.tooltip, m('setupTip', {}, expected))
  }
  const state = await view.request('sync.getState', { locale: 'ja-JP' })
  assert.equal(state.locale, 'ja')
  const bar = () => host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
  assert.equal(bar().tooltip, m('setupTip', {}, 'ja'))
  assert.equal(await view.command('sync.status'), m('setupTip', {}, 'ja'))
  const invalid = await view.request('sync.init', { type: 'folder', path: ' ' })
  assert.equal(invalid.error, m('setupInvalidFolder', {}, 'ja'))
  await view.request('sync.init', target)
  const synced = await view.request('sync.run')
  assert.equal(synced.lastMessage, m('published', {}, 'ja'))

  for (const language of ['fr', 'zh-TW'] as const) {
    const before = view.posts.length
    await api.settings.set('language', language)
    await t.waitFor(() => {
      const last = view.posts.at(-1)
      assert.ok(view.posts.length > before)
      assert.equal(last?.event, 'sync.stateChanged')
      assert.equal((last?.payload as SyncStatusPayload).locale, language)
      assert.equal((last?.payload as SyncStatusPayload).lastMessage, m('published', {}, language))
      assert.equal(bar().text, m('syncedText', {}, language))
    })
  }
  assert.equal((await view.request('sync.setLocale', { locale: 'es-MX' })).locale, 'zh-TW')
  await api.settings.set('language', 'auto')
  await t.waitFor(() => assert.equal((view.posts.at(-1)?.payload as SyncStatusPayload).locale, 'es'))
  assert.equal(bar().text, m('syncedText', {}, 'es'))
})

test('overwrite previews both directions and refuses changed inputs before committing', async t => {
  const { view, target, paths, store, ctx } = await fixture(t)
  await view.request('sync.init', target)
  await assert.rejects(view.request('sync.previewOverwrite', { source: 'remote' }))
  await view.request('sync.run')
  const changeRemote = () => {
    const stored = readStorageSnapshot(target.path)!
    stored.snapshot.settings.theme = 'light'
    delete stored.snapshot.settings.notifications
    writeStorageSnapshot(target.path, stored.snapshot, stored.meta)
  }
  changeRemote()
  editSettings(paths, s => { s.terminalFontSize = 20 })
  const pull = await view.request('sync.previewOverwrite', { source: 'remote' })
  assert.deepEqual(pull.changes.map(c => c.path), ['settings.notifications', 'settings.terminalFontSize', 'settings.theme'])
  assert.equal(store.readPending('p1'), null)
  editSettings(paths, s => { s.terminalFontSize = 21 })
  await assert.rejects(view.request('sync.confirmOverwrite', { source: 'remote', token: pull.token }))
  assert.equal(store.readPending('p1'), null)
  const fresh = await view.request('sync.previewOverwrite', { source: 'remote' })
  const queued = await view.request('sync.confirmOverwrite', { source: 'remote', token: fresh.token })
  assert.equal(queued.waiting.length, 3)
  assert.equal(settingsOf(paths).terminalFontSize, 21)
  const push = await view.request('sync.previewOverwrite', { source: 'local' })
  assert.equal(push.cancelled.length, 3)
  await view.request('sync.confirmOverwrite', { source: 'local', token: push.token })
  assert.equal(store.readPending('p1'), null)
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 21)
  changeRemote()
  const final = await view.request('sync.previewOverwrite', { source: 'remote' })
  await view.request('sync.confirmOverwrite', { source: 'remote', token: final.token })
  setOrcaRunning(paths, false)
  assert.equal(applyPending(ctx).status, 'applied')
  assert.deepEqual(settingsOf(paths).notifications, { customSoundPath: null })
  assert.equal(settingsOf(paths).workspaceDir, 'C:/work')
  assert.equal(store.readPending('p1'), null)
})

test('a Git overwrite requires a fresh preview after another machine pushes', async t => {
  const { root, paths, view } = await fixture(t)
  const repo = join(root, 'origin.git')
  execFileSync('git', ['init', '--quiet', '--bare', repo])
  const identity = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
  for (const [key, value] of Object.entries(identity)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  const git = { type: 'git' as const, url: pathToFileURL(repo).href, branch: 'main' }
  await view.request('sync.init', git)
  await view.request('sync.run')
  const other = machine(join(root, 'other'), baseSettings(), git)
  syncOnce(other)
  editSettings(paths, s => { s.theme = 'blue' })
  const upload = await view.request('sync.previewOverwrite', { source: 'local' })
  editSettings(other.paths, s => { s.terminalFontSize = 22 })
  syncOnce(other)
  const head = () => execFileSync('git', ['--git-dir', repo, 'rev-parse', 'main'], { encoding: 'utf8' })
  const updated = head()
  await assert.rejects(view.request('sync.confirmOverwrite', { source: 'local', token: upload.token }))
  assert.equal(head(), updated)
  const fresh = await view.request('sync.previewOverwrite', { source: 'local' })
  assert.deepEqual(fresh.changes.map(c => c.path), ['settings.terminalFontSize', 'settings.theme'])
  await view.request('sync.confirmOverwrite', { source: 'local', token: fresh.token })
  const published = JSON.parse(execFileSync('git', ['--git-dir', repo, 'show', 'main:settings.json'], { encoding: 'utf8' }))
  assert.equal(published.theme, 'blue')
  assert.equal(published.terminalFontSize, 16)
})

test('restart schedules only reviewed values without publishing local edits', async t => {
  const { view, ctx, target, store } = await fixture(t)
  await view.request('sync.init', target)
  await view.request('sync.run')
  editSettings(ctx.paths, s => { s.terminalFontSize = 19 })
  const theme = { path: ['settings', 'theme'], expected: 'dark', target: 'light' }
  const font = { path: ['settings', 'terminalFontSize'], expected: 19, target: 25 }
  const save = (changes: (typeof theme | typeof font)[]) =>
    store.writePending('p1', { createdAt: new Date().toISOString(), changes })
  save([theme])
  const reviewed = await view.request('sync.check')
  const result = await view.request('sync.restartToApply', { revision: reviewed.waitingRevision! })
  assert.equal(result.waitingScheduled, true)
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 16)
  const waiter = runningWaiter(ctx)!
  save([theme, font])
  const stale = await view.request('sync.discardPending', { revision: reviewed.waitingRevision! })
  assert.ok(stale.error)
  assert.equal(stale.waiting.length, 2)
  setOrcaRunning(ctx.paths, false)
  await t.waitFor(() => assert.equal(runningWaiter(ctx), null, readFileSync(waiter.log, 'utf8')), { timeout: 10000 })
  assert.equal(settingsOf(ctx.paths).theme, 'light')
  assert.equal(settingsOf(ctx.paths).terminalFontSize, 19)
  assert.deepEqual(store.readPending('p1')?.changes.map(c => c.path), [font.path])
})

test('discarding the displayed settings leaves plugin and unsupported changes pending', async t => {
  const { view, store, target } = await fixture(t)
  await view.request('sync.init', target)
  const kept = [
    { path: ['plugins', 'plugins', 'example.colors'], expected: undefined, target: { source: { kind: 'local' } } },
    { path: ['settings', 'futureKey'], expected: undefined, target: true },
  ]
  store.writePending('p1', { createdAt: new Date().toISOString(), changes: [
    ...kept, { path: ['settings', 'theme'], expected: 'dark', target: 'light' },
  ] })
  const reviewed = await view.request('sync.check')
  assert.equal(reviewed.waiting.length, 1)
  const result = await view.request('sync.discardPending', { revision: reviewed.waitingRevision! })
  assert.deepEqual(result.waiting, [])
  assert.deepEqual(result.plugins.manual, ['example.colors'])
  assert.deepEqual(result.unsupported, ['settings.futureKey'])
  assert.deepEqual(store.readPending('p1')?.changes.map(c => c.path), kept.map(c => c.path))
})

test('review and cancel leave both sides untouched; confirming requires the exact reviewed data', async t => {
  const { view, paths, target, store } = await fixture(t)
  await view.request('sync.init', target)
  const first = (await view.request('sync.review')).review!
  assert.ok(first.needsBaseline)
  assert.ok(first.outgoing.some(row => row.path === 'settings.theme'))
  await view.request('sync.cancelReview')
  assert.equal(store.readBase('p1'), null)
  assert.equal(readStorageSnapshot(target.path), null)
  const baseline = (await view.request('sync.review')).review!
  await view.request('sync.confirm', { token: baseline.token, decisions: {} })
  const stored = readStorageSnapshot(target.path)!
  stored.snapshot.settings.theme = 'light'
  writeStorageSnapshot(target.path, stored.snapshot, stored.meta)
  editSettings(paths, s => { s.terminalFontSize = 21 })
  const review = (await view.request('sync.review')).review!
  assert.deepEqual(review.incoming.map(c => c.path), ['settings.theme'])
  assert.deepEqual(review.outgoing.map(c => c.path), ['settings.terminalFontSize'])
  assert.equal(store.readPending('p1'), null)
  stored.snapshot.settings.theme = 'blue'
  writeStorageSnapshot(target.path, stored.snapshot, stored.meta)
  const stale = await view.request('sync.confirm', { token: review.token, decisions: {} })
  assert.equal(stale.error, m('reviewChanged', {}, stale.locale))
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 16)
  assert.equal(store.readPending('p1'), null)
  const fresh = (await view.request('sync.review')).review!
  const done = await view.request('sync.confirm', { token: fresh.token, decisions: {} })
  assert.equal(done.error, undefined)
  assert.equal(done.waiting[0]?.after, '"blue"')
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.terminalFontSize, 21)
  assert.equal(settingsOf(paths).theme, 'dark')
})

test('first automatic check cannot publish before manual confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const { view, target, store, api } = await fixture(t)
  await api.settings.set('autoSync', true)
  await view.request('sync.init', target)
  t.mock.timers.tick(600000)
  await new Promise(resolve => setImmediate(resolve))
  await view.request('sync.getState')
  assert.equal(readStorageSnapshot(target.path), null)
  assert.equal(store.readBase('p1'), null)
})

test('reviewing an unchanged connected profile reports the result without requesting confirmation', async t => {
  const { view, target } = await fixture(t)
  await view.request('sync.init', target)
  const first = (await view.request('sync.review')).review!
  await view.request('sync.confirm', { token: first.token, decisions: {} })
  const result = await view.request('sync.review')
  assert.equal(result.review, undefined)
  assert.equal(result.lastMessage, m('noSyncChanges', {}, result.locale))
})

test('the panel approves exactly the custom settings it displayed on this device', async t => {
  const { target, paths, view } = await fixture(t)
  editSettings(paths, s => { s.customTheme = 'blue' })
  await view.request('sync.init', target)
  const overlay = join(target.path, 'allowlist.json')
  writeJsonFile(overlay, { settings: { sync: ['pluginConsents', 'customTheme'] } })
  const status = await view.request('sync.check')
  assert.deepEqual(status.keyReview?.keys, ['settings.customTheme'])
  await view.request('sync.run')
  assert.equal(readStorageSnapshot(target.path)!.snapshot.settings.customTheme, undefined)
  writeJsonFile(overlay, { settings: { sync: ['customTheme', 'another'] } })
  const stale = await view.request('sync.approveKeys', { token: status.keyReview!.token })
  assert.ok(stale.error)
  const approved = await view.request('sync.approveKeys', { token: stale.keyReview!.token })
  assert.equal(Object.hasOwn(approved, 'keyReview'), false)
  const reloaded = await view.request('sync.getState')
  assert.equal(Object.hasOwn(reloaded, 'keyReview'), false)
  const review = (await view.request('sync.review')).review!
  assert.ok(review.outgoing.some(c => c.path === 'settings.customTheme'))
  await view.request('sync.confirm', { token: review.token, decisions: {} })
  assert.equal(readStorageSnapshot(target.path)!.snapshot.settings.customTheme, 'blue')
})

test('configured responses omit empty keyReview and stay strict JSON without an allowlist overlay', async t => {
  const { target, view } = await fixture(t)
  const initialized = await view.request('sync.init', target)
  assert.equal(Object.hasOwn(initialized, 'keyReview'), false)
  const state = await view.request('sync.getState')
  assert.equal(Object.hasOwn(state, 'keyReview'), false)
  const checked = await view.request('sync.check')
  assert.equal(Object.hasOwn(checked, 'keyReview'), false)
})

test('unprotectable existing backups do not break sync.getState or sync.check', async t => {
  const { target, store, view } = await fixture(t)
  await view.request('sync.init', target)
  mkdirSync(store.backupsRoot, { recursive: true })
  writeFileSync(join(store.backupsRoot, '2026-01-01T00-00-00-000Z'), 'not-a-directory')

  const checked = await view.request('sync.check')
  assert.equal(checked.error, undefined)
  assert.equal(checked.configured, true)
  const state = await view.request('sync.getState')
  assert.equal(state.error, undefined)
  assert.equal(state.configured, true)
})

test('large keybindings and settings stay below the 256 KiB worker payload limit without truncating synced data', async t => {
  const { paths, target, view } = await fixture(t)
  const localBindings = { bindings: Array.from({ length: 4500 }, (_, i) => ({ key: `ctrl+shift+${i}`, command: `local.cmd.${'x'.repeat(40)}.${i}` })) }
  const remoteBindings = { bindings: Array.from({ length: 4500 }, (_, i) => ({ key: `ctrl+alt+${i}`, command: `remote.cmd.${'y'.repeat(40)}.${i}` })) }
  writeJsonFile(paths.keybindingsFile, localBindings)
  await view.request('sync.init', target)

  const reviewRes = await view.request('sync.review')
  assert.ok(reviewRes.review)
  assert.ok(Buffer.byteLength(JSON.stringify(reviewRes), 'utf8') < 256 * 1024, 'sync.review payload must stay below 256 KiB')
  const confirmed = await view.request('sync.confirm', { token: reviewRes.review.token, decisions: {} })
  assert.equal(confirmed.error, undefined)
  assert.deepEqual(readStorageSnapshot(target.path)?.snapshot.keybindings, localBindings, 'published keybindings must not be truncated')

  // Create a large conflict by changing both storage and local keybindings after baseline.
  const stored = readStorageSnapshot(target.path)!
  stored.snapshot.keybindings = remoteBindings
  writeStorageSnapshot(target.path, stored.snapshot, stored.meta)
  const updatedLocal = { bindings: [...localBindings.bindings, { key: 'ctrl+k', command: 'local.extra' }] }
  writeJsonFile(paths.keybindingsFile, updatedLocal)

  const conflictRes = await view.request('sync.check')
  assert.equal(conflictRes.conflicts.length, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(conflictRes), 'utf8') < 256 * 1024, 'conflict status payload must stay below 256 KiB')
  assert.ok(conflictRes.conflicts[0]!.local.endsWith('…'))
  assert.ok(conflictRes.conflicts[0]!.remote.endsWith('…'))

  const overwriteRes = await view.request('sync.previewOverwrite', { source: 'local' })
  assert.ok(overwriteRes.changes.length > 0)
  assert.ok(Buffer.byteLength(JSON.stringify(overwriteRes), 'utf8') < 256 * 1024, 'overwrite preview payload must stay below 256 KiB')

  // Resolving the conflict must still publish the full, untruncated value.
  const resolvedReview = await view.request('sync.review', { decisions: { [conflictRes.conflicts[0]!.key]: 'local' } })
  assert.ok(resolvedReview.review)
  assert.ok(Buffer.byteLength(JSON.stringify(resolvedReview), 'utf8') < 256 * 1024)
  await view.request('sync.confirm', { token: resolvedReview.review.token, decisions: { [conflictRes.conflicts[0]!.key]: 'local' } })
  assert.deepEqual(readStorageSnapshot(target.path)?.snapshot.keybindings, updatedLocal)

  for (const post of view.posts) {
    assert.ok(Buffer.byteLength(JSON.stringify(post.payload), 'utf8') < 256 * 1024, `posted ${post.event} must stay below 256 KiB`)
  }
})

test('many moderate changes stay below the 256 KiB payload limit across review, conflicts, and overwrite', async t => {
  const { paths, target, view } = await fixture(t)
  const keys = Array.from({ length: 90 }, (_, i) => `bulkSetting${i}`)
  editSettings(paths, s => {
    for (const key of keys) s[key] = 'a'.repeat(3500)
  })
  await view.request('sync.init', target)
  writeJsonFile(join(target.path, 'allowlist.json'), { settings: { sync: keys } })
  const initial = await view.request('sync.check')
  assert.ok(initial.keyReview)
  await view.request('sync.approveKeys', { token: initial.keyReview.token })

  const reviewRes = await view.request('sync.review')
  assert.ok(reviewRes.review)
  assert.ok(Buffer.byteLength(JSON.stringify(reviewRes), 'utf8') < 256 * 1024)
  await view.request('sync.confirm', { token: reviewRes.review.token, decisions: {} })
  assert.equal(readStorageSnapshot(target.path)?.snapshot.settings.bulkSetting0, 'a'.repeat(3500))

  const stored = readStorageSnapshot(target.path)!
  for (const key of keys) stored.snapshot.settings[key] = 'r'.repeat(3500)
  writeStorageSnapshot(target.path, stored.snapshot, stored.meta)
  editSettings(paths, s => {
    for (const key of keys) s[key] = 'l'.repeat(3500)
  })

  const conflictRes = await view.request('sync.check')
  assert.equal(conflictRes.conflicts.length, keys.length)
  assert.ok(Buffer.byteLength(JSON.stringify(conflictRes), 'utf8') < 256 * 1024)

  const overwriteRes = await view.request('sync.previewOverwrite', { source: 'local' })
  assert.ok(overwriteRes.changes.length > 0)
  assert.ok(Buffer.byteLength(JSON.stringify(overwriteRes), 'utf8') < 256 * 1024)

  for (const post of view.posts) {
    assert.ok(Buffer.byteLength(JSON.stringify(post.payload), 'utf8') < 256 * 1024, `posted ${post.event} must stay below 256 KiB`)
  }
})

test('multi-step payload list capping preserves the exact omitted count', () => {
  const total = 3000
  const items = Array.from({ length: total }, (_, i) => ({
    path: `settings.bulkKeyWithLongName_${String(i).padStart(4, '0')}_${'x'.repeat(40)}`,
    before: '"a"',
    after: '"b"',
  }))
  const status: SyncStatusPayload = {
    ...emptyState('/tmp/home'),
    locale: 'en',
    waiting: items,
    review: { token: 'tok', outgoing: items, incoming: [], needsBaseline: false, decisions: {} },
  }
  const boundedStatus = boundStatusPayload(status)
  assert.ok(Buffer.byteLength(JSON.stringify(boundedStatus), 'utf8') <= MAX_PAYLOAD_BYTES)
  for (const list of [boundedStatus.waiting, boundedStatus.review!.outgoing]) {
    const sentinel = list.at(-1)!.path
    const match = /^… \(\+(\d+)\)$/.exec(sentinel)
    assert.ok(match, `expected omitted sentinel, got ${sentinel}`)
    assert.equal((list.length - 1) + Number(match[1]), total)
  }

  const boundedOverwrite = boundOverwritePreview({
    source: 'local', token: 'tok', changes: items, cancelled: [], unsupported: [],
  })
  assert.ok(Buffer.byteLength(JSON.stringify(boundedOverwrite), 'utf8') <= MAX_PAYLOAD_BYTES)
  const sentinel = boundedOverwrite.changes.at(-1)!.path
  const match = /^… \(\+(\d+)\)$/.exec(sentinel)
  assert.ok(match, `expected omitted sentinel, got ${sentinel}`)
  assert.equal((boundedOverwrite.changes.length - 1) + Number(match[1]), total)
})

test('sync.getState responds immediately with busy: true while a slow Git fetch is in flight', async t => {
  const { root, store, view } = await fixture(t)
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

  const init = await view.request('sync.init', { type: 'git', url: remote, branch: 'main' })
  assert.equal(init.error, undefined)

  // Wrap git-upload-pack so git fetch pauses until the test releases it (with a 1s fallback timeout).
  const startedFile = join(root, 'git-fetch-started')
  const releaseFile = join(root, 'git-fetch-release')
  const helper = join(root, 'slow-upload-pack.cjs')
  writeFileSync(helper, `
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
fs.writeFileSync(${JSON.stringify(startedFile)}, '1')
const deadline = Date.now() + 1000
const buf = new Int32Array(new SharedArrayBuffer(4))
while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {
  Atomics.wait(buf, 0, 0, 20)
}
const res = spawnSync('git', ['upload-pack', ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true })
process.exit(res.status ?? 1)
`)
  const uploadPackCmd = `"${process.execPath.replaceAll('\\', '/')}" "${helper.replaceAll('\\', '/')}"`
  execFileSync('git', ['config', 'remote.origin.uploadpack', uploadPackCmd], { cwd: store.gitDir })

  let checkDone = false
  const checkPromise = view.request('sync.check').then(res => {
    checkDone = true
    return res
  })

  const waitDeadline = Date.now() + 5000
  while (!existsSync(startedFile) && !checkDone && Date.now() < waitDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(startedFile), true, 'slow git upload-pack stub should have started')
  assert.equal(checkDone, false, 'worker event loop must not block while git fetch is running')

  const during = await view.request('sync.getState')
  assert.equal(during.busy, true)
  assert.equal(checkDone, false)

  writeFileSync(releaseFile, '1')
  const finished = await checkPromise
  assert.equal(finished.busy, false)
  assert.equal(finished.error, undefined)

  // Overwrite preview with slow Git must also report busy: true immediately on sync.getState.
  rmSync(startedFile, { force: true })
  rmSync(releaseFile, { force: true })
  let overwriteDone = false
  const overwritePromise = view.request('sync.previewOverwrite', { source: 'local' }).then(res => {
    overwriteDone = true
    return res
  })
  const overwriteDeadline = Date.now() + 5000
  while (!existsSync(startedFile) && !overwriteDone && Date.now() < overwriteDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(startedFile), true)
  assert.equal(overwriteDone, false)
  const duringOverwrite = await view.request('sync.getState')
  assert.equal(duringOverwrite.busy, true)
  assert.equal(overwriteDone, false)
  writeFileSync(releaseFile, '1')
  await overwritePromise
  assert.equal((await view.request('sync.getState')).busy, false)

  // Deactivating while a slow Git fetch is in flight cancels Git and releases the sync lock.
  rmSync(startedFile, { force: true })
  rmSync(releaseFile, { force: true })
  const cancelledPromise = view.request('sync.check').catch(() => null)
  const cancelDeadline = Date.now() + 5000
  while (!existsSync(startedFile) && Date.now() < cancelDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(startedFile), true)
  await view.deactivate()
  await cancelledPromise
  assert.equal(existsSync(store.lockFile), false, 'sync lock must be released when deactivate aborts git')
})
