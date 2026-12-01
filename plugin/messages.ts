/** Strings the plugin shows in Orca's status bar, notifications and command results. */

const en = {
  setupText: 'Sync',
  setupTip: 'Settings Sync is not set up. Run `orca-sync init <git-url>` in a terminal (a setup panel is coming).',
  syncedText: 'Synced',
  syncedTip: 'Settings in sync (checked {time}).',
  waitingTip: '{count} setting update(s) are ready. Restart Orca to apply them.',
  waitingScheduled: 'They will apply when you quit Orca.',
  waitingHint: 'Run "Settings Sync: Apply When Orca Closes, Then Restart", or turn on "Apply incoming changes when Orca closes".',
  conflictsTip: '{count} conflicting setting(s): {paths}. They changed both here and in the storage. Resolve with `orca-sync sync` in a terminal.',
  pluginsTip: 'Plugins differ from the storage: {install} to install, {uninstall} to remove. Run `orca-sync plugins` in a terminal.',
  errorText: 'Sync failed',
  busy: 'Another sync is running; try again shortly.',
  published: 'Published this machine’s changes.',
  nothingWaiting: 'Nothing is waiting to be applied.',
  restartScheduled: 'Quit Orca now: the {count} setting update(s) are applied and Orca starts again.',
  notifyIncomingTitle: 'Setting updates ready',
  notifyConflictTitle: 'Settings conflict',
}

type Key = keyof typeof en

const ko: Record<Key, string> = {
  setupText: 'Sync',
  setupTip: 'Settings Sync 가 설정되지 않았습니다. 터미널에서 `orca-sync init <git-url>` 을 실행하세요 (설정 패널은 준비 중).',
  syncedText: '동기화됨',
  syncedTip: '설정이 동기화되어 있습니다 ({time} 확인).',
  waitingTip: '적용 대기 중인 설정 {count}개가 있습니다. Orca 를 다시 시작하면 적용됩니다.',
  waitingScheduled: 'Orca 를 종료하면 적용됩니다.',
  waitingHint: '"Settings Sync: Apply When Orca Closes, Then Restart" 를 실행하거나, "Orca 종료 시 자동 적용" 설정을 켜세요.',
  conflictsTip: '충돌한 설정 {count}개: {paths}. 이 PC와 저장소에서 모두 바뀌었습니다. 터미널에서 `orca-sync sync` 로 해결하세요.',
  pluginsTip: '플러그인이 저장소와 다릅니다: 설치 {install}개, 제거 {uninstall}개. 터미널에서 `orca-sync plugins` 를 실행하세요.',
  errorText: '동기화 실패',
  busy: '다른 동기화가 실행 중입니다. 잠시 후 다시 시도하세요.',
  published: '이 PC의 변경을 올렸습니다.',
  nothingWaiting: '적용을 기다리는 변경이 없습니다.',
  restartScheduled: '지금 Orca 를 종료하세요. 적용 대기 중인 설정 {count}개를 적용한 뒤 Orca 를 다시 실행합니다.',
  notifyIncomingTitle: '적용할 설정이 있습니다',
  notifyConflictTitle: '설정 충돌',
}

const table: Record<Key, string> = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith('ko') ? ko : en

export function m(key: Key, params: Record<string, string | number> = {}): string {
  return table[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}
