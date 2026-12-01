import { Box, Collapsible, KeyValue, Stack, Text } from 'orca'
import type { SyncStatusPayload } from '../protocol.ts'
import { activeLocale, t } from './state.ts'

export function Details({ state }: { state: SyncStatusPayload }) {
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
