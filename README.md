# orca-settings-sync

Keep [Orca](https://github.com/stablyai/orca) the same on every machine: settings, UI preferences, keybindings and plugins, synced through a git repository or folder **you** own. Think VS Code Settings Sync, bring-your-own-storage.

> **Unofficial.** Not affiliated with or endorsed by Stably / the Orca project. It reads and writes Orca's local profile database, whose format can change between Orca releases; see [Compatibility](#compatibility).

[한국어](README.ko.md)

## What syncs

| | Source on each machine | How it lands |
|---|---|---|
| Settings | Orca's `settings` document, allowlisted keys only | merged into Orca's profile database |
| UI preferences | Orca's `ui` document (status bar, cards, sorting, zoom…) | merged into Orca's profile database |
| Keybindings | `~/.orca/keybindings.json` | file replaced |
| Plugins | installed plugins and extra catalogs (as a list) | installed via `orca plugin install`, with your approval |

Never synced: workspaces, sessions, repositories, accounts, tokens, and machine-specific values (paths, shells, proxies, devices). The defaults live in [`rules/default.json`](rules/default.json).

## Install

Requires Node.js 22.18+ and git.

```sh
npm install -g orca-settings-sync   # once published
# or from a checkout: ./orca-sync (macOS/Linux) or orca-sync.cmd (Windows)
```

## Use

```sh
orca-sync init <git-url>        # a private repo you can push to (GitHub, GitLab, Gitea, a Gist clone URL…)
orca-sync init --folder <dir>   # or a folder your cloud drive syncs
orca-sync sync                  # merge this machine with the storage and publish
orca-sync status                # what sync would do; changes nothing
orca-sync apply                 # land changes that waited for Orca to close
orca-sync plugins               # install/remove plugins to match (Orca running)
```

Each machine keeps its sync history in a state folder, `~/.orca-settings-sync` unless `--home <dir>` or `ORCA_SYNC_HOME` says otherwise; every command prints which one it uses. Use the same one for all commands on a machine.

`sync` does a three-way merge per key, like VS Code: it remembers what each machine last agreed on, so a value changed on one side simply flows to the other. Only a value changed differently on both sides is a conflict; you pick a side, or pass `--prefer local|remote`. The first sync of a machine against a storage that already has data asks how to combine them.

### Orca running?

Orca owns its database while it runs, so settings, UI and keybinding changes for this machine are written only when Orca is closed. `sync` still publishes your local changes and queues the incoming ones:

- close Orca and run `orca-sync apply`, or
- `orca-sync sync --apply-on-exit`: a background helper applies them as soon as Orca closes.

Queued changes are tracked against the value you had when they were planned, so anything you change in Orca meanwhile wins. `apply` lists them (`path: now → after`) and asks before writing; changes that wait for more than 7 days are flagged, and `orca-sync apply --discard` drops them so this machine keeps its values (the next sync then publishes those).

Plugins are the opposite: they install through Orca's CLI and need Orca running. Plugins that run code ask for approval on every machine; `orca-sync` shows what they request and never approves for you.

## Your storage

```
orca-sync.json     format version, last writer, Orca version
settings.json      portable settings
ui.json            portable UI preferences
keybindings.json   your keybindings (absent if you have none)
plugins.json       plugins by source, extra catalogs
allowlist.json     optional: your own rules (below)
```

Files sit at the root, so a GitHub Gist works as a git storage. Prefer a **private** repository: a "secret" Gist is readable by anyone with its URL. `orca-sync` stores no credentials; git uses your credential helper or SSH key.

### Choosing what syncs

When Orca adds settings, `status` lists them as *unclassified*. Adjust the rules for all your machines with an `allowlist.json` in the storage:

```json
{
  "settings": {
    "sync": ["someNewSetting"],
    "unsync": ["agentPermissionDefault"],
    "excludePaths": ["voice.modelsDir"]
  }
}
```

Please also open an issue or PR so the defaults improve for everyone.

## Safety

- **Orca-compatible writes.** Changes go into the profile database exactly as Orca writes them (one transaction, revision bump, SHA-256 content hash); Orca validates that hash on read. The tool refuses to write if the database layout is not the one it knows.
- **Not while Orca holds the profile.** It checks the profile's owner records and lock files, matching process start times so stale records do not block.
- **Read-back check.** Every apply re-reads what it wrote and checks it as Orca would; on any mismatch the backup is restored automatically and the changes stay queued.
- **Backups** before each local apply in `<state folder>/backups/<time>/`, newest 10 kept. Orca's own hourly backups remain available via `orca profile state rollback --backup <id>`.
- **Secret scan** before publishing (GitHub/GitLab/OpenAI/Anthropic/Slack/AWS tokens, JWTs, private keys, credential-named fields).

## Set up by hand on each machine

Stored with OS encryption (DPAPI / Keychain), so they cannot move: Jira/Linear sign-ins, API keys, managed agent accounts (`orca account add`). Also install the fonts your settings use.

## Compatibility

Developed against Orca 1.4.282 on Windows. macOS and Linux paths follow Electron conventions and still need confirming; reports welcome. Orca releases often; if its profile format changes, `orca-sync` stops with an error instead of writing.

## Roadmap

- An Orca plugin (status bar + commands) on top of the same engine (`orca-settings-sync/engine`).
- Ask upstream for an official settings export/import API, which would remove the database dependency.
- Per-profile sync, optional encryption of the storage.

## Develop

```sh
npm install
npm test            # unit + two-machine integration tests (folder and git storage)
npm run typecheck
npm run dev -- status
```

Source is TypeScript that Node runs directly (erasable syntax only); `npm run build` emits `dist/` for publishing.

## License

MIT
