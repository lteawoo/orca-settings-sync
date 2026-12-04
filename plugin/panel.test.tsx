import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mockHost, mount, type MockHost, type MockRequests } from 'orca/testing'
import { m, SUPPORTED_LOCALES } from './messages.ts'
import * as panel from './panel.tsx'
import type { PluginAction, SyncStatusPayload } from './protocol.ts'

const synced: SyncStatusPayload = {
  locale: 'en', configured: true, stateHome: '/test/tool', storage: { type: 'folder', path: '/test/storage' },
  storageDescription: 'folder /test/storage', profileId: 'p1', checkedAt: '2026-01-01T13:00:00Z',
  remoteUpdatedAt: '2026-01-01T12:00:00Z', busy: false, firstSync: false, conflicts: [],
  waiting: [], waitingStale: false, waitingScheduled: false, waitingRelaunch: false, outgoingCount: 0,
  unsupported: [], unclassified: [], plugins: { addCatalogs: [], install: [], uninstall: [], manual: [] },
}
const { storage, storageDescription, ...withoutStorage } = synced
const unconfigured = { ...withoutStorage, configured: false }

async function mountPanel(t: TestContext, host: MockHost, locale: string) {
  const view = await mount(panel, { host, locale })
  t.after(async () => {
    await view.unmount()
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  })
  return view
}

function open(t: TestContext, state: SyncStatusPayload, requests: MockRequests = {}, locale = 'en') {
  return mountPanel(t, mockHost({ requests: { 'sync.getState': state, ...requests } }), locale)
}

const button = (text: string) => ({ type: 'Button', text })
const iconButton = (label: string) => ({ type: 'IconButton', label })
const radio = (label: string) => ({ type: 'RadioGroup', label })
const input = (label: string) => ({ type: 'Input', label })

for (const [language, orcaLocale, expectedLocale] of [
  ['ko', 'en-US', 'ko'],
  ['auto', 'ja-JP', 'ja'],
  ['en', 'ko-KR', 'en'],
  [undefined, 'ja-JP', 'ja'],
  ['unsupported', 'ja-JP', 'en'],
] as const) {
  test(`loading uses ${language ?? 'the default language'} while sync status is pending`, async t => {
    let finish!: (state: SyncStatusPayload) => void
    const pending = new Promise<SyncStatusPayload>(resolve => { finish = resolve })
    const host = mockHost({
      settings: language === undefined ? undefined : { language },
      requests: { 'sync.getState': () => pending },
    })
    // Orca's test harness normally waits for every host request before returning the view.
    const idle = t.mock.method(host as MockHost & { idle(): Promise<void> }, 'idle', async () => {})
    t.after(() => finish(synced))
    const view = await mountPanel(t, host, orcaLocale)
    const label = m('loading', {}, expectedLocale)
    assert.ok(view.find({ type: 'Spinner', label }))
    assert.ok(view.find({ type: 'Badge', text: label }))
    assert.deepEqual(view.refusals, [])

    finish({ ...synced, locale: 'de' })
    idle.mock.restore()
    await view.settled()
    assert.equal(view.find({ type: 'Spinner' }), null)
    assert.ok(view.find(button(m('reviewChanges', {}, 'de'))))
  })
}

test('setup validates storage fields, switches storage type, and connects the chosen folder', async t => {
  const submitted: unknown[] = []
  const view = await open(t, unconfigured, { 'sync.init': target => { submitted.push(target); return synced } })
  assert.equal(view.find(button('Sync now')), null)
  assert.ok(view.find(input('Repository URL')))
  await view.press(button('Connect & check'))
  assert.ok(view.find({ text: 'Enter a Git repository URL.' }))
  await view.type(input('Repository URL'), 'git@example.org:me/settings.git')
  await view.type(input('Branch'), 'bad..name', { replace: true })
  await view.press(button('Connect & check'))
  assert.ok(view.find({ text: 'Enter a valid Git branch name.' }))
  await view.select(radio('Storage type'), 'folder')
  assert.equal(view.find(input('Repository URL')), null)
  await view.press(button('Connect & check'))
  assert.ok(view.find({ text: 'Enter a folder path.' }))
  assert.deepEqual(submitted, [])
  await view.type(input('Folder path'), ' ~/Dropbox/settings ')
  await view.press(button('Connect & check'))
  assert.deepEqual(submitted, [{ type: 'folder', path: '~/Dropbox/settings' }])
  assert.ok(view.find({ type: 'Badge', text: 'In sync' }))
  assert.equal(view.find(input('Folder path')), null)
})

test('configured dashboard syncs and edits or cancels storage', async t => {
  const actions: string[] = []
  const view = await open(t, synced, {
    'sync.review': () => { actions.push('review'); return { ...synced, review: {
      token: 'checked', incoming: [], outgoing: [{path: 'settings.theme', before: 'dark', after: 'light'}], needsBaseline: false, decisions: {},
    } } },
    'sync.confirm': ({ token }) => { assert.equal(token, 'checked'); actions.push('sync'); return { ...synced, lastMessage: 'Published.' } },
    'sync.check': () => { actions.push('check'); return synced },
    'sync.init': target => { actions.push(JSON.stringify(target)); return synced },
  })
  assert.ok(view.find({ type: 'Text', text: '/test/storage' }))
  assert.equal(view.find(button('Sync now')), null)
  await view.press(button('Review changes'))
  assert.deepEqual(actions, ['review'])
  assert.ok(view.find({ type: 'Text', text: '/test/storage' }))
  assert.ok(view.find({ type: 'Collapsible', label: 'Environment & details' }))
  assert.ok(view.find(iconButton('Storage')))
  assert.ok(view.find({ type: 'Table' }))
  await view.press(button('Sync now'))
  assert.ok(view.find({ type: 'Callout', text: 'Published.' }))
  assert.equal(view.find(button('Refresh')), null)
  await view.press(iconButton('Storage'))
  assert.equal(view.valueOf(input('Folder path')), '/test/storage')
  await view.press(button('Cancel'))
  assert.equal(view.find(input('Folder path')), null)
  await view.press(iconButton('Storage'))
  await view.select(radio('Storage type'), 'git')
  await view.type(input('Repository URL'), 'git@example.org:me/settings.git')
  await view.press(button('Connect & check'))
  assert.deepEqual(actions, ['review', 'sync', JSON.stringify({ type: 'git', url: 'git@example.org:me/settings.git', branch: 'main' })])
})

test('waiting table shows stale and scheduled states, restart upgrades the schedule, discard requires confirmation', async t => {
  const waiting = { ...synced, waiting: [{ path: 'settings.theme', before: '"dark"', after: '"light"' }],
    waitingStale: true, waitingScheduled: true }
  const actions: string[] = []
  const view = await open(t, waiting, {
    'sync.restartToApply': () => { actions.push('restart'); return { ...waiting, waitingRelaunch: true } },
    'sync.discardPending': () => { actions.push('discard'); return synced },
  })
  const table = { type: 'Table' }
  assert.deepEqual(view.columnsOf(table), ['path', 'before', 'after'])
  assert.deepEqual(view.find(table)?.props.rows, [{ key: '0', cells: { path: 'settings.theme', before: '"dark"', after: '"light"' } }])
  assert.ok(view.find({ type: 'Callout', text: /Waiting for over 7 days/ }))
  assert.ok(view.find({ type: 'Callout', text: /apply when you quit/ }))
  await view.press(button('Apply on close & restart'))
  assert.ok(view.find({ type: 'Callout', text: /Orca will start again/ }))
  await view.press(button('Discard waiting'))
  await view.press(button('Cancel'))
  assert.equal(view.find(button('Confirm discard')), null)
  await view.press(button('Discard waiting'))
  assert.deepEqual(actions, ['restart'])
  await view.press(button('Confirm discard'))
  assert.deepEqual(actions, ['restart', 'discard'])
  assert.equal(view.find(table), null)
})

test('conflicts require all choices, support bulk choices and per-item overrides, and clear stale choices on live updates', async t => {
  const conflicts = ['theme', 'terminalFontSize'].map(name => ({
    key: JSON.stringify(['settings', name]), path: 'settings.' + name, local: 'local value', remote: 'storage value',
  }))
  const state = { ...synced, firstSync: true, conflicts }
  const inputs: unknown[] = []
  const view = await open(t, synced, { 'sync.review': choices => { inputs.push(choices); return synced } })
  await view.post('sync.stateChanged', state)
  assert.ok(view.find({ type: 'Callout', text: /First sync/ }))
  const apply = button('Review changes')
  assert.equal(view.find(apply)?.disabled, true)
  await view.select(radio('Choice for settings.theme'), 'local')
  assert.equal(view.find(apply)?.disabled, true)
  await view.press(button('Keep all local'))
  assert.equal(view.find(apply)?.disabled, false)
  await view.post('sync.stateChanged', { ...state, conflicts: conflicts.map(c => ({ ...c, remote: 'new value' })) })
  assert.equal(view.find(apply)?.disabled, true)
  await view.press(button('Use all storage'))
  await view.select(radio('Choice for settings.theme'), 'local')
  await view.press(apply)
  assert.deepEqual(inputs, [{ decisions: { [conflicts[0]!.key]: 'local', [conflicts[1]!.key]: 'remote' } }])
  assert.equal(view.find(radio('Choice for settings.theme')), null)
})

test('Korean live updates show plugin list and collapsible environment details, plus worker errors', async t => {
  const state: SyncStatusPayload = { ...synced, locale: 'ko' }
  const view = await open(t, state, {}, 'ko-KR')
  assert.ok(view.find(button('변경 확인')))
  await view.post('sync.stateChanged', { ...state, error: 'Storage unavailable',
    plugins: { addCatalogs: [{ url: 'https://github.com/acme/catalog.git', ref: 'main' }],
      install: [{ key: 'editor', source: 'https://github.com/stablyai/orca-community-plugins.git' }],
      uninstall: ['old-plugin'], manual: ['local-plugin'] },
    unsupported: ['settings.newKey'], unclassified: [{ domain: 'ui', keys: ['unknownUIKey'] }],
  })
  assert.equal(view.find({ type: 'Callout', text: /Storage unavailable/ })?.props.tone, 'danger')
  // Plugins list is open by default for immediate visibility.
  assert.ok(view.find(button(m('btnInstall', {}, 'ko'))))
  assert.ok(view.find({ type: 'ListItem', label: 'editor' }))
  assert.ok(view.find({ type: 'ListItem', label: 'local-plugin' }))
  // Environment & details stays collapsed until expanded.
  const [, details] = view.findAll({ type: 'Collapsible' })
  assert.equal(view.find({ type: 'Text', text: /unknownUIKey/ }), null)
  await view.toggle(details!)
  assert.ok(view.find({ type: 'KeyValue', label: '동기화 정보' }))
  assert.equal(view.find({ type: 'Text', text: 'settings.newKey' }), null)
  await view.toggle({ type: 'Collapsible', label: /건너뛴 키/ })
  assert.ok(view.find({ type: 'Text', text: 'settings.newKey' }))
  await view.toggle({ type: 'Collapsible', label: /분류되지 않은/ })
  assert.ok(view.find({ type: 'Text', text: 'unknownUIKey' }))
})


test('panel reports Orca’s locale on open and uses the worker locale for controls and dates', async t => {
  const reported: unknown[] = []
  const state: SyncStatusPayload = { ...synced, locale: 'ja' }
  const view = await open(t, state, {
    'sync.getState': input => { reported.push(input); return state },
  }, 'de-DE')
  assert.deepEqual(reported, [{ locale: 'de-DE' }])
  assert.ok(view.find(button(m('reviewChanges', {}, 'ja'))))
  await view.toggle({ type: 'Collapsible' })
  const details = () => view.find({ type: 'KeyValue' })?.props.items as { label: string; value: string }[]
  const stamp = new Date(state.checkedAt!)
  assert.ok(details().some(row => row.value === stamp.toLocaleString('ja')))
  await view.post('sync.stateChanged', { ...state, locale: 'fr' })
  assert.ok(view.find(button(m('reviewChanges', {}, 'fr'))))
  assert.ok(details().some(row => row.value === stamp.toLocaleString('fr')))
})

test('panel adds catalogs and installs data plugins directly, leaving local plugins for manual install', async t => {
  const catalog = { url: 'https://github.com/example/themes.git', ref: 'release' }
  const plugins = { ...synced.plugins, addCatalogs: [catalog], install: [{ key: 'colors', source: catalog.url }], manual: ['my-local'] }
  const inputs: unknown[] = []
  const view = await open(t, { ...synced, plugins }, {
    'sync.pluginAction': input => {
      inputs.push(input)
      const next = input.action.kind === 'addCatalog' ? { ...plugins, addCatalogs: [] } : { ...synced.plugins, manual: plugins.manual }
      return { status: 'done', state: { ...synced, plugins: next } }
    },
  })
  assert.ok(view.find({ type: 'ListItem', label: 'colors' }))
  await view.press(button('Add'))
  assert.equal(view.find(button('Add')), null)
  await view.press(button('Install'))
  assert.deepEqual(inputs, [{ action: { kind: 'addCatalog', url: catalog.url } }, { action: { kind: 'install', key: 'colors' } }])
  assert.equal(view.find({ type: 'ListItem', label: 'colors' }), null)
  assert.equal(view.find(button('Install')), null)
  assert.equal(view.find({ type: 'ListItem', label: 'my-local' })?.props.description, m('pluginDescManual', {}, 'en'))
})

test('approval shows execution, capabilities and reason, and sends the fingerprint only on explicit approval', async t => {
  const action: PluginAction = { kind: 'install', key: 'review-tools' }
  const state = { ...synced, plugins: { ...synced.plugins, install: [{ key: action.key, source: 'https://github.com/example/tools' }] } }
  const approval = {
    action, name: 'Review Tools', fingerprint: 'grant:1234', execution: 'trusted-worker',
    executionDescription: 'Runs a background worker.', why: 'This worker can read files.',
    capabilities: [{ kind: 'workspace:read', description: 'Read workspace information.' }],
  }
  const inputs: unknown[] = []
  const view = await open(t, state, {
    'sync.pluginAction': input => {
      inputs.push(input)
      return input.approveFingerprint ? { status: 'done', state: synced } : { status: 'approval_required', state, approval }
    },
  })
  await view.press(button('Install'))
  for (const value of [approval.name, approval.execution, approval.executionDescription, approval.why,
    approval.capabilities[0]!.kind, approval.capabilities[0]!.description]) assert.ok(view.find({ text: new RegExp(value) }))
  assert.deepEqual(inputs, [{ action }])
  await view.press(button('Cancel'))
  assert.equal(view.find(button('Approve & install')), null)
  assert.deepEqual(inputs, [{ action }])
  await view.press(button('Install'))
  await view.press(button('Approve & install'))
  assert.deepEqual(inputs, [{ action }, { action }, { action, approveFingerprint: approval.fingerprint }])
  assert.equal(view.find(button('Approve & install')), null)
  assert.equal(view.find(button('Install')), null)
})

test('plugin removal requires confirmation and shows a retryable inline CLI error', async t => {
  const action = { kind: 'uninstall', key: 'old-plugin' }
  const state = { ...synced, plugins: { ...synced.plugins, uninstall: [action.key] } }
  const inputs: unknown[] = []
  const view = await open(t, state, {
    'sync.pluginAction': input => {
      inputs.push(input)
      if (inputs.length === 1) return { status: 'error', state, message: 'Orca is busy.' }
      return { status: 'done', state: synced }
    },
  })
  await view.press(button('Remove'))
  await view.press(button('Cancel'))
  assert.equal(view.find(button('Confirm remove')), null)
  await view.press(button('Remove'))
  assert.deepEqual(inputs, [])
  await view.press(button('Confirm remove'))
  assert.equal(view.find({ type: 'Callout', text: /Orca is busy/ })?.props.tone, 'danger')
  assert.equal(view.find(button('Confirm remove')), null)
  await view.press(button('Remove'))
  await view.press(button('Confirm remove'))
  assert.deepEqual(inputs, [{ action }, { action }])
  assert.equal(view.find({ type: 'Callout', text: /Orca is busy/ }), null)
  assert.equal(view.find(button('Remove')), null)
})

test('a changed catalog ref clears its approval prompt before the user can approve the old revision', async t => {
  const catalog = { url: 'https://github.com/example/catalog.git', ref: 'v1' }
  const state = { ...synced, plugins: { ...synced.plugins, addCatalogs: [catalog] } }
  const inputs: unknown[] = []
  const view = await open(t, state, {
    'sync.pluginAction': input => {
      inputs.push(input)
      return { status: 'approval_required', state, approval: {
        action: input.action, name: catalog.url, fingerprint: 'catalog:v1', capabilities: [],
        catalogGrants: ['Read plugins from the catalog.', 'Install future catalog updates.'],
      } }
    },
  })
  await view.press(button('Add'))
  assert.ok(view.find(button('Approve & add')))
  assert.ok(view.find({ type: 'Text', text: 'Read plugins from the catalog.' }))
  assert.ok(view.find({ type: 'Text', text: 'Install future catalog updates.' }))
  await view.post('sync.stateChanged', { ...state, plugins: { ...state.plugins, addCatalogs: [{ ...catalog, ref: 'v2' }] } })
  assert.equal(view.find(button('Approve & add')), null)
  assert.equal(view.find(button('Add'))?.disabled, false)
  assert.deepEqual(inputs, [{ action: { kind: 'addCatalog', url: catalog.url } }])
})

test('the first action follows the current sync state', async t => {
  const view = await open(t, synced)
  const firstButton = () => view.findAll({ type: 'Button' })[0]?.text
  assert.equal(firstButton(), 'Review changes')

  const plugins = { ...synced.plugins, install: [{ key: 'colors', source: 'catalog' }] }
  await view.post('sync.stateChanged', { ...synced, plugins })
  assert.equal(firstButton(), 'Install')
  await view.post('sync.stateChanged', { ...synced, plugins, outgoingCount: 1 })
  assert.equal(firstButton(), 'Review changes')

  const waiting = [{ path: 'settings.theme', before: 'dark', after: 'light' }]
  await view.post('sync.stateChanged', { ...synced, plugins, waiting, locale: 'tr' })
  assert.equal(firstButton(), m('btnRestartToApply', {}, 'tr'))
  const conflicts = [{ key: 'font', path: 'settings.font', local: '12', remote: '14' }]
  await view.post('sync.stateChanged', { ...synced, plugins, waiting, conflicts, locale: 'ru' })
  assert.equal(firstButton(), m('btnAllLocal', {}, 'ru'))
})

for (const locale of SUPPORTED_LOCALES) {
  test(`overwrite preview and confirmation target the displayed side in ${locale}`, async t => {
    const previews: string[] = []
    const confirmations: unknown[] = []
    const state = { ...synced, locale }
    const view = await open(t, state, {
      'sync.previewOverwrite': ({ source }) => {
        previews.push(source)
        return { source, token: source + '-review', changes: [{ path: 'settings.theme', before: 'dark', after: 'light' }], cancelled: [], unsupported: [] }
      },
      'sync.confirmOverwrite': input => { confirmations.push(input); return state },
    })
    for (const [source, direction, confirm] of [
      ['remote', 'toDevice', 'confirmDevice'], ['local', 'toStorage', 'confirmStorage'],
    ] as const) {
      await view.press(iconButton(m('moreSync', {}, locale)))
      const openPreview = button(m(direction, {}, locale))
      await view.press(openPreview)
      assert.ok(view.find({ type: 'Table' }))
      await view.press(button(m('btnCancel', {}, locale)))
      const before = confirmations.length
      await view.press(openPreview)
      assert.equal(previews.at(-1), source)
      assert.equal(confirmations.length, before)
      await view.press(button(m(confirm, {}, locale)))
      assert.deepEqual(confirmations.at(-1), { source, token: source + '-review' })
    }
    assert.equal(confirmations.length, 2)
  })
}

test('full conflict comparison reveals differences beyond the summary', async t => {
  const prefix = 'a'.repeat(100)
  const conflict = { key: 'theme', path: 'settings.theme', local: prefix + 'LOCAL', remote: prefix + 'REMOTE' }
  const view = await open(t, { ...synced, conflicts: [conflict] })
  await view.toggle({ type: 'Collapsible', label: 'Compare full values' })
  assert.deepEqual(view.findAll({ type: 'CodeView' }).map(item => item.props.code), [conflict.local, conflict.remote])
})

test('expanded details keep long paths and keys in one bounded vertical scroll area', async t => {
  const key = 'settings.' + 'longUnbrokenName'.repeat(20)
  const storage = '/storage/' + 'folder'.repeat(40)
  const view = await open(t, {
    ...synced, storageDescription: storage, unsupported: [key],
    unclassified: [{ domain: 'settings', keys: Array.from({ length: 60 }, (_, i) => key + i) }],
  })
  await view.toggle({ type: 'Collapsible', label: 'Environment & details' })
  await view.toggle({ type: 'Collapsible', label: /Skipped/ })
  await view.toggle({ type: 'Collapsible', label: /Unclassified/ })
  const tree = view.tree()
  assert.ok(tree && typeof tree !== 'string')
  function findScrollBoxes(node: typeof tree): NonNullable<typeof tree>[] {
    if (!node || typeof node === 'string') return []
    return [
      ...(node.type === 'Box' && node.props?.scroll === 'y' ? [node] : []),
      ...(node.children ?? []).flatMap(findScrollBoxes),
    ]
  }
  const [scroll, ...others] = findScrollBoxes(tree)
  assert.ok(scroll && typeof scroll !== 'string')
  assert.equal(others.length, 0)
  assert.equal(scroll.props?.maxWidth, '100%')
  assert.equal(scroll.props?.maxHeight, 360)
  for (const value of [storage, key, key + 59]) {
    const field = view.find({ type: 'Text', text: value })
    assert.ok(field)
    assert.ok(!field.props.truncate)
  }
})

test('key approval shows the requested names and sends the reviewed token', async t => {
  const tokens: string[] = []
  const state = { ...synced, keyReview: { keys: ['settings.customTheme'], token: 'reviewed-list' } }
  const view = await open(t, state, {
    'sync.approveKeys': ({ token }) => { tokens.push(token); return synced },
  })
  assert.ok(view.find({ type: 'Text', text: 'New settings awaiting approval on this device: settings.customTheme' }))
  await view.press(button('Allow these settings to sync'))
  assert.deepEqual(tokens, ['reviewed-list'])
  assert.equal(view.find(button('Allow these settings to sync')), null)
})
