# orca-settings-sync

Sync Orca settings, UI preferences, keyboard shortcuts and plugin lists through your own Git repository or shared folder. Review what each device will send and receive, and choose which value to keep when changes conflict. Settings Sync requires **Full access** to read your local profile, apply settings after Orca closes and run Git and the Orca CLI.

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

## Orca plugin

With Orca running, run `orca plugin install .` from this checkout on each machine. For development, use `orca plugin dev load .` to reload edits automatically. Review the access Orca lists and rerun the command with the approval fingerprint it prints.

Open **Settings Sync** in the sidebar. Choose a Git URL and branch or a synced folder, then **Connect & check**. **Review changes** fetches the latest snapshot and previews outgoing and incoming changes. For conflicts, choose the values to keep before reviewing. Confirm with **Sync now** to publish and queue the incoming settings. Automatic sync starts after the first completed sync.

For a one-way overwrite, open **More sync actions** (⋯). Choose whether to replace this device’s synced settings with storage or replace storage with this device’s current settings. Review the changes, deletions, and pending changes that will be cancelled, then confirm. Incoming settings apply after Orca closes. Plugin installation and removal still use the plugin list.

The status bar shows sync progress, conflicts, and changes waiting for Orca to close. Click it to check status. In the panel, review the current and incoming values before choosing **Apply on close & restart** or **Discard waiting**. The restart action waits for you to quit Orca.

After syncing, use **Add** next to a missing catalog or **Install** next to a plugin. For a new catalog, review its access and choose **Approve & add**. Data-only plugins install immediately. For plugins that run code, review the execution level and requested permissions on each machine before choosing **Approve & install**. To uninstall a plugin, choose **Remove**, then **Confirm remove**. Install local-only plugins manually on each machine.

The plugin’s **Language** setting (`language`) defaults to English. Select **Auto (follow Orca)** to use Orca’s language when you open the panel. To choose a language for the panel, status bar, and notifications, use English (`en`), Korean (`ko`), Japanese (`ja`), Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), Spanish (`es`), French (`fr`), German (`de`), Brazilian Portuguese (`pt-BR`), Russian (`ru`), or Turkish (`tr`).

The command palette includes **Settings Sync: Review Changes**, **Settings Sync: Show Status**, and **Settings Sync: Apply When Orca Closes, Then Restart**. In the plugin’s settings, automatic sync defaults to every 15 minutes (minimum 5). You can turn it off, enable **Apply incoming changes when Orca closes** (off by default), or set **State folder** to share a custom sync history with the CLI.

## CLI usage

From a checkout, run the commands below with `./orca-sync` (macOS/Linux) or `orca-sync.cmd` (Windows). The CLI requires Node.js 22.18 or later. Git storage also requires Git.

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

Keep Orca running to manage plugins through the panel or with `orca-sync plugins`. Both show the permissions requested by plugins that run code and ask for your approval on each machine.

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

Verified with Orca 1.4.280 on macOS and Orca 1.4.282 on Windows. On Ubuntu 24.04 ARM64 with X11 and the Orca 1.4.285 Debian package, verified that a pending setting applies after Orca quits and that Orca restarts automatically. If Orca’s profile format changes, `orca-sync` stops before writing.

## Roadmap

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
