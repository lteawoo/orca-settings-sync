import {
  atom, Badge, Box, Button, Callout, Card, Code, CodeView, Collapsible, env, Heading, IconButton, Input,
  KeyValue, List, ListItem, plugin, RadioGroup, read, RelativeTime, Row, Separator, set, Spinner,
  Stack, Table, Text, type PanelContext, type Tone,
} from 'orca'
import { m, resolveLocale, type MessageKey } from './messages.ts'
import {
  storageError, type ConflictSide, type OverwritePreview, type PluginAction, type PluginApprovalPrompt, type StorageTarget, type SyncStatusPayload,
} from './protocol.ts'

const status = atom<SyncStatusPayload | null>(null)
const activeLocale = () => read(status)?.locale ?? resolveLocale(env.locale)
const t = (key: MessageKey, params?: Record<string, string | number>) => m(key, params, activeLocale())
const requesting = atom(false)
const requestError = atom('')
const editing = atom(false)
const moreActions = atom(false)
const overwritePreview = atom<OverwritePreview | null>(null)
const kind = atom('git')
const url = atom('')
const branch = atom('main')
const folder = atom('')
const invalid = atom<MessageKey | null>(null)
const decisions = atom<Record<string, ConflictSide>>({})
const confirming = atom(false)
type PluginPrompt = { kind: 'approve'; approval: PluginApprovalPrompt } | { kind: 'remove'; key: string }
const pluginPrompt = atom<PluginPrompt | null>(null)
const pluginError = atom('')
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

async function sendRequest<T>(send: () => Promise<T>, errorState = requestError) {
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

async function request(send: () => Promise<SyncStatusPayload>) {
  const version = eventVersion
  const next = await sendRequest(send)
  // A live event can arrive while an older response is in transit.
  if (next && version === eventVersion) receive(next)
  return next
}

export function setup(ctx: PanelContext) {
  signal = ctx.signal
  ctx.subscriptions.push(plugin.on('sync.stateChanged', next => {
    eventVersion++
    receive(next)
  }))
  void request(() => plugin.request('sync.getState', { locale: env.locale }, { signal }))
}

function reviewChanges(choices?: Record<string, ConflictSide>) {
  set(moreActions, false)
  set(overwritePreview, null)
  set(editing, false)
  return request(() => plugin.request('sync.review', choices ? { decisions: choices } : undefined))
}

function toggleStorage(target?: StorageTarget) {
  set(invalid, null)
  set(kind, target?.type ?? 'git')
  set(url, target?.type === 'git' ? target.url : '')
  set(branch, target?.type === 'git' ? target.branch : 'main')
  set(folder, target?.type === 'folder' ? target.path : '')
  set(editing, !read(editing))
}

function shortRepo(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, '').replace(/\.git$/, '')
  const https = /^[a-z+]+:\/\/[^/]+\/(.+)$/i.exec(clean)
  if (https?.[1]) return https[1]
  const scp = /^(?:[^@]+@)?[^:]+:(.+)$/.exec(clean)
  if (scp?.[1]) return scp[1]
  return clean
}

function shortPath(raw: string): string {
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : raw
}

function formatPluginSource(source: string): string {
  const repo = source.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '')
  if (repo === 'https://github.com/stablyai/orca-plugins') return t('catalogOfficial')
  if (repo === 'https://github.com/stablyai/orca-community-plugins') return t('catalogCommunity')
  return shortRepo(source)
}

function epoch(iso?: string | null): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

// RelativeTime follows Orca’s language. When overridden, show a compact time in the chosen locale.
function HeroTime({ at }: { at: number }) {
  const locale = activeLocale()
  const hostLocaleMatches = locale === resolveLocale(env.locale) && (locale !== 'en' || /^en(?:-|$)/i.test(env.locale))
  return hostLocaleMatches
    ? <RelativeTime at={at} format="short" muted />
    : <>{new Date(at).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}</>
}

function StorageEditor({ configured, busy }: { configured: boolean; busy: boolean }) {
  const git = read(kind) === 'git'
  async function connect() {
    const target: StorageTarget = git
      ? { type: 'git', url: read(url).trim(), branch: read(branch).trim() }
      : { type: 'folder', path: read(folder).trim() }
    const error = storageError(target)
    set(invalid, error)
    if (error) return
    const state = await request(() => plugin.request('sync.init', target))
    if (state?.configured && !state.error && !state.busy) set(editing, false)
  }
  const error = read(invalid)
  return <Card title={t('setupHeading')} description={t('setupDescription')}>
    <Stack gap="sm">
      <RadioGroup label={t('storageKindLabel')} value={read(kind)} disabled={busy}
        options={[
          { value: 'git', label: t('storageKindGit'), description: t('storageKindGitDesc') },
          { value: 'folder', label: t('storageKindFolder'), description: t('storageKindFolderDesc') },
        ]} onChange={value => { set(kind, value); set(invalid, null) }} />
      {git ? <>
        <Input label={t('gitUrlLabel')} value={read(url)} placeholder={t('gitUrlPlaceholder')} disabled={busy}
          invalid={error === 'setupInvalidGit'} onChange={value => { set(url, value); set(invalid, null) }} />
        <Input label={t('gitBranchLabel')} value={read(branch)} placeholder={t('gitBranchPlaceholder')} disabled={busy}
          invalid={error === 'setupInvalidBranch'} onChange={value => { set(branch, value); set(invalid, null) }} />
      </> : <Input label={t('folderPathLabel')} value={read(folder)} placeholder={t('folderPathPlaceholder')} disabled={busy}
        invalid={error === 'setupInvalidFolder'} onChange={value => { set(folder, value); set(invalid, null) }} />}
      {error && <Callout tone="danger" icon="error">{t(error)}</Callout>}
      <Row wrap gap="xs">
        <Button variant="solid" tone="accent" size="sm" icon="check" disabled={busy} onPress={connect}>{t('btnConnect')}</Button>
        {configured && <Button variant="ghost" size="sm" disabled={busy} onPress={() => set(editing, false)}>{t('btnCancel')}</Button>}
      </Row>
      <Text muted size="xs">{t('setupNote')}</Text>
    </Stack>
  </Card>
}

type SectionProps = { state: SyncStatusPayload; busy: boolean }

function OverwriteOptions({ busy }: { busy: boolean }) {
  const plan = read(overwritePreview)
  async function inspect(source: ConflictSide) {
    const next = await sendRequest(() => plugin.request('sync.previewOverwrite', { source }))
    if (next && read(moreActions)) set(overwritePreview, next)
  }
  if (!plan) return <Stack gap="xs">
    <Text size="xs" muted>{t('overwritePreviewTitle')}</Text>
    <Button variant="outline" size="sm" disabled={busy} onPress={() => inspect('remote')}>{t('toDevice')}</Button>
    <Button variant="outline" size="sm" disabled={busy} onPress={() => inspect('local')}>{t('toStorage')}</Button>
  </Stack>

  const title = t(plan.source === 'remote' ? 'toDevice' : 'toStorage')
  const hasChanges = plan.changes.length > 0 || plan.cancelled.length > 0
  async function confirm() {
    if (!plan) return
    const next = await request(() => plugin.request('sync.confirmOverwrite', { source: plan.source, token: plan.token }))
    set(overwritePreview, null)
    if (next) set(moreActions, false)
  }
  return <Stack gap="sm">
    <Heading level={3}>{title}</Heading>
    {plan.changes.length > 0 && <Table label={t('overwriteReview', { count: plan.changes.length })} maxHeight="md"
      columns={[{ key: 'path', label: t('colPath') }, { key: 'before', label: t('colBefore') }, { key: 'after', label: t('colAfter') }]}
      rows={plan.changes.map(({ path, before, after }, i) => ({ key: String(i), cells: { path, before, after } }))} />}
    {plan.cancelled.length > 0 && <Callout tone="warning" title={t('cancelledPending')}>{plan.cancelled.join(', ')}</Callout>}
    {plan.unsupported.length > 0 && <Text muted size="xs">{t('unsupportedBody', { keys: plan.unsupported.join(', ') })}</Text>}
    {!hasChanges && <Text muted>{t('noOverwrite')}</Text>}
    {hasChanges && <Button tone="danger" variant="solid" size="sm" disabled={busy} onPress={confirm}>{t(plan.source === 'remote' ? 'confirmDevice' : 'confirmStorage')}</Button>}
    <Button size="sm" variant="ghost" disabled={busy} onPress={() => set(overwritePreview, null)}>{t('btnCancel')}</Button>
  </Stack>
}

function HeroCard({ state, busy }: SectionProps) {
  const target = state.storage
  const title = target?.type === 'git'
    ? shortRepo(target.url)
    : target?.type === 'folder'
      ? shortPath(target.path)
      : state.storageDescription ?? '—'
  const tag = target?.type === 'git' ? target.branch : t('storageBadgeFolder')
  const remoteMs = epoch(state.remoteUpdatedAt)
  const checkedMs = epoch(state.checkedAt)
  const incoming = state.incomingCount ?? 0
  const hasPluginChanges = Object.values(state.plugins).some(list => list.length > 0)
  const needsReview = state.conflicts.length > 0 || state.waiting.length > 0 ||
    (hasPluginChanges && !state.outgoingCount && !incoming)
  const calm = !state.lastMessage && !state.review && !state.busy && !state.error && !state.conflicts.length && !state.waiting.length && !state.outgoingCount && !incoming &&
    !hasPluginChanges

  return <Box background="card" border radius="md" padding="md" gap="sm">
    <Stack gap="xs">
      <Row wrap justify="between" align="center" gap="xs">
        <Text weight="semibold" truncate>{title}</Text>
        <Badge tone="neutral">{tag}</Badge>
      </Row>
      <Row wrap gap="xs" align="center">
        {remoteMs !== null
          ? <Text muted size="xs">{t('remotePrefix')}<HeroTime at={remoteMs} /></Text>
          : <Text muted size="xs">{t('kvRemoteEmpty')}</Text>}
        {checkedMs !== null && <Text muted size="xs">· {t('checkedPrefix')}<HeroTime at={checkedMs} /></Text>}
      </Row>
      {calm && <Text muted size="xs">{t('allUpToDateDesc')}</Text>}
      {(state.outgoingCount > 0 || incoming > 0) && <Row wrap gap="xs">
        {state.outgoingCount > 0 && <Badge tone="accent">↑ {t('outgoingPill', { count: state.outgoingCount })}</Badge>}
        {incoming > 0 && <Badge tone="accent">↓ {t('incomingPill', { count: incoming })}</Badge>}
      </Row>}
    </Stack>
    <Separator />
    <Row wrap justify="between" align="center" gap="xs">
      {!state.conflicts.length && <Button variant={needsReview || state.review ? 'outline' : 'solid'} tone={needsReview || state.review ? 'neutral' : 'accent'} size="sm" icon="refresh" disabled={busy}
        onPress={() => reviewChanges()}>{t('reviewChanges')}</Button>}
      <Row gap="xs" align="center">
        <IconButton variant={read(editing) ? 'outline' : 'ghost'} size="sm" icon="database"
          label={t('btnStorage')} tooltip={t('btnStorage')} disabled={busy}
          onPress={async () => {
            if (state.review && !await request(() => plugin.request('sync.cancelReview'))) return
            set(moreActions, false)
            set(overwritePreview, null)
            toggleStorage(state.storage)
          }} />
        <IconButton variant="ghost" size="sm" icon="more" label={t('moreSync')} tooltip={t('moreSync')} disabled={busy}
          onPress={async () => {
            if (state.review && !await request(() => plugin.request('sync.cancelReview'))) return
            set(editing, false)
            set(overwritePreview, null)
            set(moreActions, !read(moreActions))
          }} />
      </Row>
    </Row>
    {!state.conflicts.length && state.review && <SyncReview state={state} busy={busy} />}
    {read(moreActions) && <OverwriteOptions busy={busy} />}
  </Box>
}

function SyncReview({ state, busy }: SectionProps) {
  const review = state.review!
  const changed = review.outgoing.length + review.incoming.length > 0
  return <Stack gap="sm">
    {(['outgoing', 'incoming'] as const).map(direction => {
      const changes = review[direction]
      if (!changes.length) return null
      const title = t(direction === 'outgoing' ? 'outgoingPill' : 'incomingPill', { count: changes.length })
      return <Stack key={direction} gap="xs">
        <Text weight="semibold">{direction === 'outgoing' ? '↑ ' : '↓ '}{title}</Text>
        <Table label={title} maxHeight="md" columns={[
          { key: 'path', label: t('colPath') }, { key: 'before', label: t('colBefore') }, { key: 'after', label: t('colAfter') },
        ]} rows={changes.map(({ path, before, after }, i) => ({ key: String(i), cells: { path, before, after } }))} />
      </Stack>
    })}
    {!changed && <Text muted>{t('noSyncChanges')}</Text>}
    <Row wrap gap="xs">
      {(changed || review.needsBaseline) && <Button variant="solid" tone="accent" size="sm" disabled={busy}
        onPress={() => request(() => plugin.request('sync.confirm', { token: review.token, decisions: review.decisions }))}>{t('btnSyncNow')}</Button>}
      <Button size="sm" variant="ghost" disabled={busy}
        onPress={() => request(() => plugin.request('sync.cancelReview'))}>{t('btnCancel')}</Button>
    </Row>
  </Stack>
}

function ConflictValues({ local, remote }: { local: string; remote: string }) {
  const items = [
    { label: t('conflictLocalVal'), value: local },
    { label: t('conflictRemoteVal'), value: remote },
  ]
  const limit = 80
  return <Stack gap="xs">
    <KeyValue items={items.map(({ label, value }) => ({
      label, value: value.length > limit ? value.slice(0, limit - 1) + '…' : value, code: true,
    }))} />
    {items.some(item => item.value.length > limit) && <Collapsible title={t('compareFull')} defaultOpen={false}>
      <Stack gap="sm">{items.map(({ label, value }) => <Stack key={label} gap="xs">
        <Text size="xs" weight="semibold">{label}</Text>
        <CodeView label={label} code={value} language="json" wrap maxHeight="md" />
      </Stack>)}</Stack>
    </Collapsible>}
  </Stack>
}

function Conflicts({ state, busy }: SectionProps) {
  const { conflicts, firstSync } = state
  const choices = read(decisions)
  const done = conflicts.filter(c => choices[c.key]).length
  const reviewed = state.review && conflicts.every(c => choices[c.key] === state.review!.decisions[c.key])
  const chooseAll = (side: ConflictSide) => set(decisions, Object.fromEntries(conflicts.map(c => [c.key, side])))
  return <Box background="card" border="warning" radius="md" padding="md" gap="sm">
    <Callout tone="warning" icon="warning" title={t(firstSync ? 'conflictsFirstSyncTitle' : 'conflictsTitle', { count: conflicts.length })}>
      {t(firstSync ? 'conflictsFirstSyncBody' : 'conflictsBody')}
    </Callout>
    <Row wrap gap="xs">
      <Button variant="outline" size="sm" disabled={busy} onPress={() => chooseAll('local')}>{t('btnAllLocal')}</Button>
      <Button variant="outline" size="sm" disabled={busy} onPress={() => chooseAll('remote')}>{t('btnAllRemote')}</Button>
    </Row>
    <Stack gap="sm">
      {conflicts.map(c => <Box key={c.key} background="muted" border radius="md" padding="sm" gap="xs">
        <Code>{c.path}</Code>
        <ConflictValues local={c.local} remote={c.remote} />
        <RadioGroup orientation="vertical" label={t('choiceLabel', { path: c.path })} value={choices[c.key] ?? ''} disabled={busy}
          options={[{ value: 'local', label: t('choiceLocal') }, { value: 'remote', label: t('choiceRemote') }]}
          onChange={value => { if (value === 'local' || value === 'remote') set(decisions, { ...read(decisions), [c.key]: value }) }} />
      </Box>)}
    </Stack>
    {done < conflicts.length && <Text muted size="xs">{t('resolveRemaining', { done, total: conflicts.length })}</Text>}
    {reviewed ? <SyncReview state={state} busy={busy} /> : <Button variant="solid" tone="accent" size="sm" icon="check" disabled={busy || done !== conflicts.length}
      onPress={() => reviewChanges(choices)}>{t('reviewChanges')}</Button>}
  </Box>
}

function Waiting({ state, busy }: SectionProps) {
  const title = t('waitingTitle', { count: state.waiting.length })
  return <Box background="card" border="accent" radius="md" padding="md" gap="sm">
    <Stack gap="xs">
      <Heading level={3}>{title}</Heading>
      <Text muted size="xs">{t('waitingDescription')}</Text>
    </Stack>
    {state.waitingStale && <Callout tone="warning" icon="warning" title={t('waitingStaleTitle', { days: 7 })}>{t('waitingStaleBody')}</Callout>}
    {state.waitingScheduled && <Callout tone="accent" icon="info">{t(state.waitingRelaunch ? 'waitingRelaunchScheduled' : 'waitingScheduled')}</Callout>}
    <Table label={title} maxHeight="sm" columns={[
      { key: 'path', label: t('colPath') }, { key: 'before', label: t('colBefore') }, { key: 'after', label: t('colAfter') },
    ]} rows={state.waiting.map(({ path, before, after }, i) => ({ key: String(i), cells: { path, before, after } }))} />
    <Row wrap gap="xs" justify="between" align="center">
      <Button variant="solid" tone="accent" size="sm" icon="refresh" disabled={busy}
        onPress={() => request(() => plugin.request('sync.restartToApply', state.waitingRevision ? { revision: state.waitingRevision } : undefined))}>{t('btnRestartToApply')}</Button>
      {!read(confirming) && <Button variant="ghost" tone="danger" size="sm" icon="delete" disabled={busy}
        onPress={() => set(confirming, true)}>{t('btnDiscard')}</Button>}
    </Row>
    {read(confirming) && <Box background="warning" border="warning" radius="sm" padding="sm" gap="sm">
      <Text size="sm" weight="medium">{t('discardConfirmText', { count: state.waiting.length })}</Text>
      <Row wrap gap="xs">
        <Button variant="solid" tone="danger" size="sm" disabled={busy}
          onPress={() => request(() => plugin.request('sync.discardPending', state.waitingRevision ? { revision: state.waitingRevision } : undefined))}>{t('btnConfirmDiscard')}</Button>
        <Button variant="ghost" size="sm" disabled={busy} onPress={() => set(confirming, false)}>{t('btnCancel')}</Button>
      </Row>
    </Box>}
  </Box>
}

async function runPluginAction(action: PluginAction, approveFingerprint?: string) {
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

function ApprovalCard({ approval, busy }: { approval: PluginApprovalPrompt; busy: boolean }) {
  return <Box background="muted" border="warning" radius="md" padding="sm" gap="sm">
    <Heading level={3}>{t('approvalTitle', { name: approval.name })}</Heading>
    {approval.execution && <Code>{approval.execution}</Code>}
    {approval.executionDescription && <Text size="sm">{approval.executionDescription}</Text>}
    {approval.capabilities.length > 0 && <Stack gap="xs">
      {approval.capabilities.map((cap, i) => <Stack key={String(i)} gap="xs">
        <Code>{cap.kind}</Code>
        {cap.description && <Text size="xs" muted>{cap.description}</Text>}
      </Stack>)}
    </Stack>}
    {approval.catalogGrants?.map((grant, i) => <Text key={String(i)} size="sm">{grant}</Text>)}
    {approval.why && <Text size="sm">{approval.why}</Text>}
    <Row wrap gap="xs">
      <Button variant="solid" tone="warning" size="sm" disabled={busy}
        onPress={() => runPluginAction(approval.action, approval.fingerprint)}>
        {t(approval.action.kind === 'addCatalog' ? 'btnApproveAdd' : 'btnApproveInstall')}
      </Button>
      <Button variant="ghost" size="sm" disabled={busy} onPress={() => set(pluginPrompt, null)}>{t('btnCancel')}</Button>
    </Row>
  </Box>
}

function PluginsSection({ state, busy }: SectionProps) {
  const { addCatalogs, install, uninstall, manual } = state.plugins
  const total = addCatalogs.length + install.length + uninstall.length + manual.length
  const prompt = read(pluginPrompt)
  const error = read(pluginError)
  const disabled = busy || !!prompt
  if (total === 0 && !error) return null
  return <Box background="card" border radius="md" padding="md" gap="sm">
    <Collapsible title={t('pluginsTitle', { count: total })} defaultOpen>
      <Stack gap="sm">
        <List label={t('pluginsListLabel')}>
          {addCatalogs.map(c => <ListItem key={`catalog:${c.url}`} icon="package"
            title={shortRepo(c.url)} description={t('pluginDescCatalog', { ref: c.ref })}>
            <Button variant="outline" size="sm" disabled={disabled}
              onPress={() => runPluginAction({ kind: 'addCatalog', url: c.url })}>{t('btnAdd')}</Button>
          </ListItem>)}
          {install.map(p => <ListItem key={`install:${p.key}`} icon="download"
            title={p.key} description={formatPluginSource(p.source)}>
            <Button variant="outline" size="sm" disabled={disabled}
              onPress={() => runPluginAction({ kind: 'install', key: p.key })}>{t('btnInstall')}</Button>
          </ListItem>)}
          {uninstall.map(key => <ListItem key={`uninstall:${key}`} icon="delete"
            title={key} description={t('pluginDescUninstall')}>
            <Button variant="ghost" tone="danger" size="sm" disabled={disabled}
              onPress={() => { set(pluginError, ''); set(pluginPrompt, { kind: 'remove', key }) }}>{t('btnRemove')}</Button>
          </ListItem>)}
          {manual.map(key => <ListItem key={`manual:${key}`} icon="folder"
            title={key} description={t('pluginDescManual')} />)}
        </List>
        {error && <Callout tone="danger" icon="error" title={t('pluginActionError')}>{error}</Callout>}
        {prompt?.kind === 'approve' && <ApprovalCard approval={prompt.approval} busy={busy} />}
        {prompt?.kind === 'remove' && <Box background="muted" border="warning" radius="md" padding="sm" gap="sm">
          <Text size="sm" weight="medium">{t('confirmRemoveText', { name: prompt.key })}</Text>
          <Row wrap gap="xs">
            <Button variant="solid" tone="danger" size="sm" disabled={busy}
              onPress={() => runPluginAction({ kind: 'uninstall', key: prompt.key })}>{t('btnConfirmRemove')}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onPress={() => set(pluginPrompt, null)}>{t('btnCancel')}</Button>
          </Row>
        </Box>}
      </Stack>
    </Collapsible>
  </Box>
}

function Details({ state }: { state: SyncStatusPayload }) {
  const { unsupported, unclassified } = state
  const time = (at: string) => new Date(at).toLocaleString(activeLocale())
  const noteCount = unsupported.length + unclassified.reduce((count, group) => count + group.keys.length, 0)
  const groups = [
    { title: t('unsupportedTitle') + ' (' + unsupported.length + ')', keys: unsupported, hint: undefined },
    ...unclassified.map(({ domain, keys }) => ({ title: t('unclassifiedTitle', { domain, count: keys.length }), keys, hint: t('unclassifiedBody') })),
  ]
  return <Box border radius="md" padding="sm" minWidth={0} maxWidth="100%" shrink={false}>
    <Collapsible title={t('detailsTitle')} description={noteCount ? t('detailsDescription', { count: noteCount }) : undefined} defaultOpen={false}>
      <Box gap="md" minWidth={0} maxWidth="100%" maxHeight={360} scroll="y" paddingX="xs">
        <KeyValue label={t('overviewLabel')} items={[
          { label: t('kvCheckedAt'), value: state.checkedAt ? time(state.checkedAt) : '—' },
          { label: t('kvRemoteUpdated'), value: state.remoteUpdatedAt ? time(state.remoteUpdatedAt) : t('kvRemoteEmpty') },
          { label: t('kvProfile'), value: state.profileId ?? '—' },
          ...(state.remoteOrcaVersion ? [{ label: t('kvRemoteOrca'), value: state.remoteOrcaVersion }] : []),
        ]} />
        <Stack gap="sm">
          {[{ label: t('kvStorage'), value: state.storageDescription }, { label: t('kvStateFolder'), value: state.stateHome }]
            .map(({ label, value }) => <Stack key={label} gap="xs">
              <Text muted size="xs">{label}</Text>
              <Text size="sm">{value ?? '—'}</Text>
            </Stack>)}
        </Stack>
        {groups.filter(group => group.keys.length > 0).map(group => <Box key={group.title} background="muted" radius="sm" padding="sm">
          <Collapsible title={group.title} defaultOpen={false}>
            <Stack gap="xs">
              {group.hint && <Text muted size="xs">{group.hint}</Text>}
              {group.keys.map(key => <Text key={key} size="xs">{key}</Text>)}
            </Stack>
          </Collapsible>
        </Box>)}
      </Box>
    </Collapsible>
  </Box>
}

function badge(s: SyncStatusPayload): [string, Tone] {
  if (s.busy) return [t('badgeSyncing'), 'accent']
  if (s.error) return [t('badgeError'), 'danger']
  if (!s.configured) return [t('badgeSetup'), 'neutral']
  if (s.conflicts.length) return [t('badgeConflicts', { count: s.conflicts.length }), 'warning']
  if (s.waiting.length) return [t('badgeWaiting', { count: s.waiting.length }), 'accent']
  if (s.outgoingCount || s.incomingCount) return [t('changesReady'), 'accent']
  if (Object.values(s.plugins).some(changes => changes.length)) return [t('pluginChanges'), 'accent']
  return [t('badgeSynced'), 'success']
}

export default function Panel() {
  const state = read(status)
  const busy = read(requesting) || !!state?.busy
  const error = read(requestError) || state?.error
  const [label, tone] = state ? badge(state) : [t('loading'), 'neutral' as const]
  return <Stack gap="md">
    <Row wrap justify="between" align="center" gap="sm">
      <Heading level={2}>{t('panelTitle')}</Heading>
      <Badge tone={tone}>{label}</Badge>
    </Row>
    {error && <Callout tone="danger" icon="error" title={t('errorTitle')}>{error}</Callout>}
    {!state && !error && <Spinner label={t('loading')} />}
    {state && (!state.configured || read(editing)) && <StorageEditor configured={state.configured} busy={busy} />}
    {state?.configured && <>
      {state.conflicts.length > 0 && <Conflicts state={state} busy={busy} />}
      {state.waiting.length > 0 && <Waiting state={state} busy={busy} />}
      {!state.outgoingCount && !state.incomingCount && <PluginsSection state={state} busy={busy} />}
      <HeroCard state={state} busy={busy} />
      {state.lastMessage && !error && <Callout tone="success" icon="check">{state.lastMessage}</Callout>}
      {!!(state.outgoingCount || state.incomingCount) && <PluginsSection state={state} busy={busy} />}
      <Details state={state} />
    </>}
  </Stack>
}
