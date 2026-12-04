/**
 * CLI strings. English is the default; Korean is picked from ORCA_SYNC_LANG or the system locale.
 * The engine never prints, so these are the only user-facing texts.
 */

const en = {
  help: `orca-sync — sync Orca settings, keybindings and plugins through storage you own

Usage: orca-sync <command> [options]

Commands
  init <git-url>        Use a git remote you can push to (private repo, or a Gist clone URL)
  init --folder <dir>   Use a plain folder (e.g. inside a cloud drive)
  sync                  Merge this machine with the storage and publish the result
  status                Show what sync would do, without changing anything
  apply                 Apply changes waiting for Orca to close
  plugins               Install or remove plugins to match the storage (Orca must be running)

Options
  -y, --yes             Do not ask for confirmation (plugin approvals are always asked)
  --dry-run             sync: show the plan only
  --prefer <side>       sync: resolve every conflict with "local" or "remote"
  --no-apply            sync: publish, but leave local changes pending
  --apply-on-exit       sync: if Orca is running, apply pending changes once it closes
  --wait                apply: wait until Orca closes, then apply
  --relaunch            apply: start Orca again after applying
  --discard             apply: drop waiting changes and keep this machine's values
  --home <dir>          State folder of this tool (default: ORCA_SYNC_HOME or ~/.orca-settings-sync)
  --branch <name>       init: git branch (default: main)
  --user-data <dir>     Orca's data folder (default: the platform's location)
  --orca-home <dir>     Home folder holding .orca/keybindings.json (default: your home)
  --profile <id>        Orca profile (default: the active one)
`,
  home: 'State folder: {home}',
  waitingHeading: 'Waiting to be applied ({count}, oldest since {since})',
  stale: 'Some changes have waited more than {days} days. Apply them with `orca-sync apply`, or drop them with `orca-sync apply --discard`.',
  applyConfirm: 'Apply these changes to Orca?',
  discardConfirm: 'Drop {count} waiting change(s)? This machine keeps its current values, and the next sync publishes them.',
  discarded: 'Dropped {count} waiting change(s).',
  verifyFailed: '✖ Orca’s profile did not read back as written, so it was restored from the backup: {problems}\n  Backup: {backup}',
  relaunched: 'Started Orca again.',
  relaunchFailed: 'Could not find Orca to start it again; start it yourself.',
  noConfig: 'Not set up yet. Run `orca-sync init <git-url>` or `orca-sync init --folder <dir>` first.',
  initDone: 'Storage set: {storage}',
  initHasData: 'It already holds settings (last written {when}, Orca {orca}). Run `orca-sync sync` to merge them with this machine.',
  initEmpty: 'It is empty. Run `orca-sync sync` to upload this machine’s settings.',
  initReset: 'Switched storage, so this machine’s sync history was reset.',
  storage: 'Storage: {storage}',
  profile: 'Orca profile: {profile}',
  remoteMeta: 'Storage last written {when} (Orca {orca})',
  remoteEmpty: 'Storage is empty.',
  conflictsHeading: 'Conflicts ({count}): changed here and in the storage',
  conflictLine: '  ! {path}\n      local:  {local}\n      remote: {remote}',
  incomingHeading: 'To apply here ({count})',
  outgoingHeading: 'To publish ({count})',
  changeLine: '  ~ {path}: {before} → {after}',
  upToDate: 'Everything is in sync.',
  unclassified: 'Not synced yet, unclassified {domain} keys ({count}): {keys}\n  Add them to "sync" or "unsync" in the storage’s allowlist.json, or report them upstream.',
  firstSyncQuestion:
    'The storage already has settings and differs from this machine in {count} place(s).\n  [r] use the storage’s values here  [l] keep this machine’s values  [a] ask for each',
  conflictQuestion: 'Keep [l]ocal or [r]emote for {path}?',
  needPrefer: 'There are conflicts and no terminal to ask. Re-run with --prefer local or --prefer remote.',
  needYes: 'No terminal to ask for confirmation. Re-run with --yes.',
  confirmSync: 'Apply this sync?',
  cancelled: 'Cancelled.',
  dryRun: '(dry run: nothing was changed)',
  published: 'Storage updated ({result}).',
  retrying: 'The storage changed meanwhile; merging again…',
  secrets: 'Values that look like secrets were found; nothing was published:',
  secretLine: '  - {path} ({reason})',
  secretsHint: '  Add them to "unsync" or "excludePaths" in the storage’s allowlist.json.',
  applied: 'Applied to Orca (profile revision {revision}). Backup: {backup}',
  appliedNoRevision: 'Applied to Orca. Backup: {backup}',
  blocked: '{count} setting update(s) waiting: they can be applied once Orca closes (running: {holders}).',
  blockedHint: '  Close Orca and run `orca-sync apply`, or use `orca-sync sync --apply-on-exit` next time.',
  deferred: '{count} setting update(s) waiting. Run `orca-sync apply` with Orca closed.',
  waiterStarted: 'Will apply when Orca closes (log: {log}).',
  waiting: 'Waiting for Orca to close…',
  waitTimeout: 'Gave up waiting for Orca to close.',
  nothingToApply: 'Nothing waiting to be applied.',
  unsupported: 'Kept in sync but not applied, this Orca does not have: {keys}',
  pluginsPending: 'Plugins differ: {install} to install, {uninstall} to remove. Run `orca-sync plugins` with Orca running.',
  pluginsNone: 'Plugins match the storage.',
  pluginsCatalog: 'Add catalog {url} ({ref})',
  pluginsInstall: 'Install {key}',
  pluginsUninstall: 'Remove {key} (not in the storage’s list)',
  pluginsManual: 'Install by hand (it came from a local folder): {key}',
  pluginsConfirmUninstall: 'Remove {key}?',
  pluginApproval: '  {name} needs your approval:',
  pluginApprovalExecution: '    · runs as: {execution} — {description}',
  pluginApprovalCapability: '    · {kind}: {description}',
  pluginApprovalWhy: '    · {why}',
  newKeys: 'New settings awaiting approval on this device: {keys}',
  approveKeys: 'Allow these settings to sync on this device?',
  keysChanged: 'The requested settings changed. Review them again.',
  pluginApprovalAsk: '  Grant this access and continue?',
  done: '  ✔ done',
  skipped: '  – skipped',
  failed: '  ✖ {error}',
  orcaState: 'Orca: {state}',
  orcaClosed: 'not running',
  error: '✖ {message}',
  yesNo: '[y/N]',
}

export type MessageKey = keyof typeof en

const ko: Record<MessageKey, string> = {
  help: `orca-sync — 내가 가진 저장소로 Orca 설정·단축키·플러그인을 동기화

사용법: orca-sync <명령> [옵션]

명령
  init <git-url>        push 할 수 있는 git 원격 사용 (비공개 저장소, Gist clone URL 등)
  init --folder <dir>   일반 폴더 사용 (클라우드 드라이브 안의 폴더 등)
  sync                  이 PC와 저장소를 병합하고 결과를 올린다
  status                sync 가 할 일을 보여준다 (아무것도 바꾸지 않음)
  apply                 Orca 종료를 기다리던 변경을 적용한다
  plugins               저장소에 맞게 플러그인을 설치·제거한다 (Orca 실행 중이어야 함)

옵션
  -y, --yes             확인 질문 생략 (플러그인 승인은 항상 묻는다)
  --dry-run             sync: 계획만 보여준다
  --prefer <side>       sync: 모든 충돌을 "local" 또는 "remote" 로 해결
  --no-apply            sync: 올리기만 하고 이 PC 변경은 대기로 둔다
  --apply-on-exit       sync: Orca 가 실행 중이면 종료될 때 대기 변경을 적용
  --wait                apply: Orca 가 종료될 때까지 기다렸다가 적용
  --relaunch            apply: 적용 후 Orca 를 다시 실행
  --discard             apply: 대기 변경을 버리고 이 PC 값을 유지
  --home <dir>          이 도구의 상태 폴더 (기본: ORCA_SYNC_HOME 또는 ~/.orca-settings-sync)
  --branch <name>       init: git 브랜치 (기본: main)
  --user-data <dir>     Orca 데이터 폴더 (기본: OS 기본 위치)
  --orca-home <dir>     .orca/keybindings.json 이 있는 홈 폴더 (기본: 사용자 홈)
  --profile <id>        Orca 프로필 (기본: 활성 프로필)
`,
  home: '상태 폴더: {home}',
  waitingHeading: '적용 대기 ({count}개, 가장 오래된 것 {since}부터)',
  stale: '{days}일 넘게 적용되지 않은 변경이 있습니다. `orca-sync apply` 로 적용하거나 `orca-sync apply --discard` 로 버리세요.',
  applyConfirm: '이 변경을 Orca 에 적용할까요?',
  discardConfirm: '대기 변경 {count}개를 버릴까요? 이 PC는 현재 값을 유지하고, 다음 sync 때 그 값이 저장소로 올라갑니다.',
  discarded: '대기 변경 {count}개를 버렸습니다.',
  verifyFailed: '✖ 적용 후 다시 읽은 내용이 달라 백업으로 되돌렸습니다: {problems}\n  백업: {backup}',
  relaunched: 'Orca 를 다시 실행했습니다.',
  relaunchFailed: 'Orca 실행 파일을 찾지 못했습니다. 직접 실행하세요.',
  noConfig: '아직 설정되지 않았습니다. 먼저 `orca-sync init <git-url>` 또는 `orca-sync init --folder <dir>` 을 실행하세요.',
  initDone: '저장소 설정: {storage}',
  initHasData: '이미 설정이 있습니다 (마지막 기록 {when}, Orca {orca}). `orca-sync sync` 로 이 PC와 병합하세요.',
  initEmpty: '비어 있습니다. `orca-sync sync` 로 이 PC 설정을 올리세요.',
  initReset: '저장소가 바뀌어 이 PC의 동기화 기록을 초기화했습니다.',
  storage: '저장소: {storage}',
  profile: 'Orca 프로필: {profile}',
  remoteMeta: '저장소 마지막 기록 {when} (Orca {orca})',
  remoteEmpty: '저장소가 비어 있습니다.',
  conflictsHeading: '충돌 {count}개: 이 PC와 저장소 양쪽에서 바뀜',
  conflictLine: '  ! {path}\n      로컬:  {local}\n      원격:  {remote}',
  incomingHeading: '이 PC에 적용할 변경 ({count})',
  outgoingHeading: '저장소에 올릴 변경 ({count})',
  changeLine: '  ~ {path}: {before} → {after}',
  upToDate: '모두 동기화되어 있습니다.',
  unclassified: '분류되지 않아 동기화되지 않는 {domain} 키 {count}개: {keys}\n  저장소의 allowlist.json 에서 "sync" 또는 "unsync" 에 넣거나, 업스트림에 알려 주세요.',
  firstSyncQuestion:
    '저장소에 이미 설정이 있고 이 PC와 {count}곳이 다릅니다.\n  [r] 저장소 값을 이 PC에 적용  [l] 이 PC 값 유지  [a] 하나씩 묻기',
  conflictQuestion: '{path}: [l]로컬 / [r]원격 중 무엇을 유지할까요?',
  needPrefer: '충돌이 있는데 물어볼 터미널이 없습니다. --prefer local 또는 --prefer remote 를 붙여 다시 실행하세요.',
  needYes: '확인을 물을 터미널이 없습니다. --yes 를 붙여 다시 실행하세요.',
  confirmSync: '이대로 동기화할까요?',
  cancelled: '취소했습니다.',
  dryRun: '(dry run: 아무것도 바꾸지 않았습니다)',
  published: '저장소를 갱신했습니다 ({result}).',
  retrying: '그 사이 저장소가 바뀌어 다시 병합합니다…',
  secrets: '비밀값으로 보이는 값이 있어 올리지 않았습니다:',
  secretLine: '  - {path} ({reason})',
  secretsHint: '  저장소의 allowlist.json 에서 "unsync" 나 "excludePaths" 로 빼세요.',
  applied: 'Orca 에 적용했습니다 (프로필 revision {revision}). 백업: {backup}',
  appliedNoRevision: 'Orca 에 적용했습니다. 백업: {backup}',
  blocked: '적용 대기 중인 설정 {count}개: Orca 를 종료하면 적용할 수 있습니다 (실행 중: {holders}).',
  blockedHint: '  Orca 를 종료하고 `orca-sync apply` 를 실행하거나, 다음에는 `orca-sync sync --apply-on-exit` 를 쓰세요.',
  deferred: '적용 대기 중인 설정 {count}개가 있습니다. Orca 를 종료한 상태에서 `orca-sync apply` 를 실행하세요.',
  waiterStarted: 'Orca 가 종료되면 적용합니다 (로그: {log}).',
  waiting: 'Orca 종료를 기다리는 중…',
  waitTimeout: 'Orca 종료를 기다리다 중단했습니다.',
  nothingToApply: '적용을 기다리는 변경이 없습니다.',
  unsupported: '동기화는 유지하지만 이 Orca 에는 없는 키라 적용하지 않음: {keys}',
  pluginsPending: '플러그인 차이: 설치 {install}개, 제거 {uninstall}개. Orca 를 켠 상태에서 `orca-sync plugins` 를 실행하세요.',
  pluginsNone: '플러그인이 저장소와 같습니다.',
  pluginsCatalog: '카탈로그 추가 {url} ({ref})',
  pluginsInstall: '설치 {key}',
  pluginsUninstall: '제거 {key} (저장소 목록에 없음)',
  pluginsManual: '직접 설치 필요 (로컬 폴더에서 설치된 플러그인): {key}',
  pluginsConfirmUninstall: '{key} 를 제거할까요?',
  pluginApproval: '  {name} 은(는) 승인이 필요합니다:',
  pluginApprovalExecution: '    · 실행 수준: {execution} — {description}',
  pluginApprovalCapability: '    · {kind}: {description}',
  pluginApprovalWhy: '    · {why}',
  newKeys: '이 기기에서 승인 대기 중인 새 설정: {keys}',
  approveKeys: '이 기기에서 이 설정들을 동기화할까요?',
  keysChanged: '요청한 설정이 바뀌었습니다. 다시 검토하세요.',
  pluginApprovalAsk: '  이 권한을 승인하고 진행할까요?',
  done: '  ✔ 완료',
  skipped: '  – 건너뜀',
  failed: '  ✖ {error}',
  orcaState: 'Orca: {state}',
  orcaClosed: '종료됨',
  error: '✖ {message}',
  yesNo: '[y/N]',
}

function pickLocale(): 'en' | 'ko' {
  const requested = process.env.ORCA_SYNC_LANG ?? Intl.DateTimeFormat().resolvedOptions().locale
  return requested.toLowerCase().startsWith('ko') ? 'ko' : 'en'
}

const table: Record<MessageKey, string> = pickLocale() === 'ko' ? ko : en

export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  return table[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}
