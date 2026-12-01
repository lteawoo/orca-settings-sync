import {
  Box, Button, Callout, Card, Code, CodeView, Collapsible, Heading, Input, KeyValue, plugin, RadioGroup, read, Row, set,
  Stack, Table, Text,
} from 'orca'
import { storageError, type ConflictSide, type StorageTarget } from '../protocol.ts'
import { SyncReview } from './HeroCard.tsx'
import { branch, confirming, decisions, editing, folder, invalid, kind, request, reviewChanges, t, url, type SectionProps } from './state.ts'

export function StorageEditor({ configured, busy }: { configured: boolean; busy: boolean }) {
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

export function Conflicts({ state, busy }: SectionProps) {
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

export function Waiting({ state, busy }: SectionProps) {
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
