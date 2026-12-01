# orca-settings-sync

여러 PC의 [Orca](https://github.com/stablyai/orca) 설정, UI 환경설정, 단축키, 플러그인을 **내가 가진** git 저장소나 폴더로 맞추는 도구입니다. 저장소를 직접 준비하는 VS Code Settings Sync라고 보면 됩니다.

> **비공식 도구입니다.** Stably나 Orca 프로젝트와 관계가 없습니다. Orca의 로컬 프로필 DB를 직접 읽고 쓰는데, 이 형식은 Orca 버전에 따라 바뀔 수 있습니다. 아래 [호환성](#호환성)을 참고하세요.

## 동기화 대상

| | 각 PC의 원본 | 적용 방식 |
|---|---|---|
| 설정 | Orca `settings` 문서 중 허용 목록에 있는 키 | 프로필 DB에 병합 |
| UI 환경설정 | Orca `ui` 문서 (상태바, 카드, 정렬, 확대 비율 등) | 프로필 DB에 병합 |
| 단축키 | `~/.orca/keybindings.json` | 파일 교체 |
| 플러그인 | 설치된 플러그인과 추가한 카탈로그 (목록) | `orca plugin install`로 설치 (승인은 사용자가 직접) |

동기화하지 않는 것: 워크스페이스, 세션, 저장소 목록, 계정, 토큰, PC마다 다른 값(경로, 셸, 프록시, 장치). 기본 규칙은 [`rules/default.json`](rules/default.json)에 있습니다.

## 사용법

Node.js 22.18 이상과 git이 필요합니다.

```sh
orca-sync init <git-url>        # push 할 수 있는 비공개 저장소 (GitHub, GitLab, Gitea, Gist clone URL 등)
orca-sync init --folder <dir>   # 또는 클라우드 드라이브가 동기화하는 폴더
orca-sync sync                  # 이 PC와 저장소를 병합하고 결과를 올림
orca-sync status                # sync가 할 일을 미리 보기 (아무것도 바꾸지 않음)
orca-sync apply                 # Orca 종료를 기다리던 변경을 적용
orca-sync plugins               # 저장소에 맞게 플러그인 설치·제거 (Orca 실행 중)
```

PC마다 동기화 기록은 상태 폴더에 저장됩니다. 기본은 `~/.orca-settings-sync`이고, `--home <dir>`이나 `ORCA_SYNC_HOME`으로 바꿀 수 있습니다. 모든 명령이 첫 줄에 어느 상태 폴더를 쓰는지 표시합니다. 한 PC에서는 모든 명령에 같은 상태 폴더를 쓰세요.

`sync`는 VS Code처럼 키 단위로 3-way 병합을 합니다. PC마다 마지막으로 맞춘 상태를 기억해 두므로, 한쪽에서만 바뀐 값은 그대로 다른 쪽으로 넘어갑니다. 양쪽에서 서로 다르게 바뀐 값만 충돌로 처리하고, 어느 쪽을 쓸지 묻습니다(`--prefer local|remote`로 미리 지정할 수도 있음). 이미 데이터가 있는 저장소에 새 PC를 처음 연결할 때는 두 쪽을 어떻게 합칠지 먼저 묻습니다.

### Orca가 실행 중일 때

Orca는 실행 중에 DB를 점유하기 때문에, 이 PC로 들어오는 설정·UI·단축키 변경은 Orca가 꺼져 있을 때만 씁니다. 이때도 `sync`는 로컬 변경은 그대로 올리고, 들어올 변경은 대기열에 남깁니다.

- Orca를 종료한 뒤 `orca-sync apply`를 실행하거나,
- `orca-sync sync --apply-on-exit`를 쓰면 백그라운드 도우미가 Orca가 종료되는 즉시 적용합니다.

대기 중인 변경은 계획할 당시의 값을 기준으로 추적합니다. 그래서 그사이 Orca에서 직접 바꾼 값이 있으면 그 값이 우선합니다. `apply`는 바뀔 내용(`경로: 현재 → 적용 후`)을 보여주고 확인을 받은 뒤 씁니다. 7일 넘게 대기한 변경은 경고하고, `orca-sync apply --discard`로 버릴 수 있습니다. 버리면 이 PC는 현재 값을 유지하고, 다음 sync 때 그 값이 저장소로 올라갑니다.

플러그인은 반대로 Orca CLI로 설치하므로 Orca가 실행 중이어야 합니다. 코드를 실행하는 플러그인은 PC마다 승인을 받아야 합니다. `orca-sync`는 요청되는 권한을 보여줄 뿐이고, 대신 승인하지 않습니다.

## 저장소 구성

파일을 모두 최상위에 두기 때문에 GitHub Gist도 git 저장소로 쓸 수 있습니다. 다만 **비공개 저장소**를 권합니다. "secret" Gist는 URL만 알면 누구나 볼 수 있습니다. `orca-sync`는 인증 정보를 따로 저장하지 않고, git의 credential helper나 SSH 키를 그대로 사용합니다.

Orca 업데이트로 새 설정이 생기면 `status`가 "분류되지 않은 키"로 알려줍니다. 저장소에 `allowlist.json`을 두면 모든 PC에 같은 규칙이 적용됩니다.

```json
{ "settings": { "sync": ["someNewSetting"], "unsync": ["agentPermissionDefault"], "excludePaths": ["voice.modelsDir"] } }
```

## 안전장치

- **Orca와 같은 방식으로 기록**: 하나의 트랜잭션 안에서 revision을 올리고 SHA-256 해시를 갱신합니다. Orca는 읽을 때 이 해시를 검증합니다. DB 구조가 알고 있는 것과 다르면 쓰지 않습니다.
- **Orca가 프로필을 점유 중이면 쓰지 않음**: 점유 기록의 프로세스 시작 시각까지 대조하므로, 남아 있는 오래된 기록 때문에 막히지는 않습니다.
- **적용 후 다시 읽어 확인**: 적용할 때마다 쓴 내용을 다시 읽어 Orca와 같은 방식으로 검사합니다. 어긋나면 백업으로 자동 복구하고, 변경은 대기 상태로 남깁니다.
- **백업**: 이 PC에 적용하기 전마다 `<상태 폴더>/backups/<시각>/`에 저장하고, 최근 10개만 남깁니다. Orca 자체의 시간별 백업도 `orca profile state rollback --backup <id>`로 되돌릴 수 있습니다.
- **비밀값 검사**: 저장소에 올리기 전에 토큰, JWT, 개인 키, 이름에 credential이 들어간 필드가 있는지 검사합니다.

## PC마다 직접 할 일

OS 암호화(DPAPI, Keychain)로 저장되어 있어서 다른 PC로 옮길 수 없는 항목입니다: Jira·Linear 로그인, API 키, 관리형 에이전트 계정(`orca account add`). 설정에 쓴 폰트도 각 PC에 설치해야 합니다.

## 호환성

Windows의 Orca 1.4.282에서 개발했습니다. macOS와 Linux 경로는 Electron 규칙에 따라 정했고 아직 실제로 확인하지 않았습니다. Orca의 프로필 형식이 바뀌면 쓰지 않고 오류로 멈춥니다.
