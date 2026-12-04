import {
  Badge, Box, Button, Callout, env, Heading, IconButton, plugin, read, RelativeTime, Row, Separator, set, Stack, Table, Text,
} from 'orca'
import { resolveLocale } from '../messages.ts'
import type { ConflictSide } from '../protocol.ts'
import {
  activeLocale, editing, moreActions, overwritePreview, request, reviewChanges, sendRequest, shortRepo, t,
  toggleStorage, type SectionProps,
} from './state.ts'

function shortPath(raw: string): string {
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : raw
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

export function HeroCard({ state, busy }: SectionProps) {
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
  const calm = !state.keyReview && !state.lastMessage && !state.review && !state.busy && !state.error && !state.conflicts.length && !state.waiting.length && !state.outgoingCount && !incoming &&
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
    {state.keyReview && <Stack gap="xs">
      <Text>{t('newKeys', { keys: state.keyReview.keys.join(', ') })}</Text>
      <Button size="sm" disabled={busy} onPress={() => request(() => plugin.request('sync.approveKeys',
        { token: state.keyReview!.token }))}>{t('approveKeys')}</Button>
    </Stack>}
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

export function SyncReview({ state, busy }: SectionProps) {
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
