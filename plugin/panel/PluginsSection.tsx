import { Box, Button, Callout, Code, Collapsible, Heading, List, ListItem, read, Row, set, Stack, Text } from 'orca'
import type { PluginApprovalPrompt } from '../protocol.ts'
import { pluginError, pluginPrompt, runPluginAction, shortRepo, t, type SectionProps } from './state.ts'

function formatPluginSource(source: string): string {
  const repo = source.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '')
  if (repo === 'https://github.com/stablyai/orca-plugins') return t('catalogOfficial')
  if (repo === 'https://github.com/stablyai/orca-community-plugins') return t('catalogCommunity')
  return shortRepo(source)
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

export function PluginsSection({ state, busy }: SectionProps) {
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
