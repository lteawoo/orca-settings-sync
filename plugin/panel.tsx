import { Badge, Callout, Heading, read, Row, Spinner, Stack, type PanelContext, type Tone } from 'orca'
import { Details } from './panel/Details.tsx'
import { HeroCard } from './panel/HeroCard.tsx'
import { PluginsSection } from './panel/PluginsSection.tsx'
import { editing, initializePanel, requesting, requestError, status, t } from './panel/state.ts'
import { Conflicts, StorageEditor, Waiting } from './panel/SyncSections.tsx'
import type { SyncStatusPayload } from './protocol.ts'

export function setup(ctx: PanelContext) {
  initializePanel(ctx)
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
