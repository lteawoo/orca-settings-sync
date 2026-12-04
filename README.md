# Orca Settings Sync

**English** · [한국어](README.ko.md)

Take your Orca settings and keyboard shortcuts from your laptop to your next machine. Connect your own Git repository or shared folder to see what each device will send and receive before you sync.

![Settings Sync panel with one change to publish and one to fetch](images/review.png)

This device sends its terminal font size change (14 to 16) and receives the theme change from storage (dark to light).

## Quick start

This community plugin is unaffiliated with Stably and the Orca project. It requires **Full access** to read your local profile, apply changes after Orca closes and run Git and the Orca CLI. Orca’s profile format can change between releases. [Tested Orca versions](#compatibility)

1. On each machine, open Orca and install the plugin from a terminal.

   ```sh
   git clone https://github.com/lteawoo/orca-settings-sync.git
   cd orca-settings-sync
   orca plugin install .
   ```

2. Review the permissions Orca lists, then rerun the install command with the approval fingerprint it prints.
3. Open **Settings Sync** in the sidebar. Choose the same storage on both machines: a private Git repository and branch you can push to, or a folder shared between the devices. Select **Connect & check**.
4. Select **Review changes** to see what will be sent and received. If a setting has a conflict, pick the value to keep and review again. Select **Sync now** to publish changes and queue incoming settings for application after Orca closes.

Automatic sync starts after the first completed sync.

## What syncs

| | Source on each machine | How it lands |
|---|---|---|
| Settings | Orca's `settings` document, allowlisted keys only | merged into Orca's profile database |
| UI preferences | Orca's `ui` document (status bar, cards, sorting, zoom…) | merged into Orca's profile database |
| Keybindings | `~/.orca/keybindings.json` | file replaced |
| Plugins | installed plugins and extra catalogs (as a list) | installed via `orca plugin install`, with your approval |

Never synced: workspaces, sessions, repositories, accounts, tokens, and machine-specific values (paths, shells, proxies, devices). The defaults live in [`rules/default.json`](rules/default.json).

## What if both devices change the same setting?

If the same setting changes to different values after the last sync, you choose which value to keep. Here you can keep this device’s **One Dark** terminal theme or take **Solarized Dark** from storage, then review your changes.

![Conflict panel comparing the terminal theme on this device with the one in storage](images/conflict.png)

## Orca plugin

For a one-way overwrite, open **More sync actions** (⋯). Choose whether to replace this device’s synced settings with storage or replace storage with this device’s current settings. Review the changes, deletions, and pending changes that will be cancelled, then confirm. Incoming settings apply after Orca closes. Plugin installation and removal still use the plugin list.

The status bar shows sync progress, conflicts, and changes waiting for Orca to close. Click it to check status. In the panel, review the current and incoming values before choosing **Apply on close & restart** or **Discard waiting**. The restart action waits for you to quit Orca.

After syncing, use **Add** next to a missing catalog or **Install** next to a plugin. For a new catalog, review its access and choose **Approve & add**. Data-only plugins install immediately. For plugins that run code, review the execution level and requested permissions on each machine before choosing **Approve & install**. To uninstall a plugin, choose **Remove**, then **Confirm remove**. Install local-only plugins manually on each machine.

The plugin’s **Language** setting (`language`) defaults to **Auto (follow Orca)**, which uses Orca’s language when you open the panel. To pin a language for the panel, status bar, and notifications, use English (`en`), Korean (`ko`), Japanese (`ja`), Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), Spanish (`es`), French (`fr`), German (`de`), Brazilian Portuguese (`pt-BR`), Russian (`ru`), or Turkish (`tr`).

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

Account and cookie settings, proxy settings, environment variables, command overrides and plugin consents are always excluded. A storage rule cannot enable them. For other new keys, the panel lists the names for approval on this device. The CLI offers the same review during interactive `sync`. Automatic sync and `--yes` skip unapproved keys. Keep the state folder outside sync storage so only this device can grant approval. Each profile and storage has its own local approvals, including for custom keys added before upgrading.

Please also open an issue or PR so the defaults improve for everyone.

## Safety

- **Orca-compatible writes.** Changes go into the profile database exactly as Orca writes them (one transaction, revision bump, SHA-256 content hash); Orca validates that hash on read. The tool refuses to write if the database layout is not the one it knows.
- **Not while Orca holds the profile.** It checks the profile's owner records and lock files, matching process start times so stale records do not block.
- **Read-back check.** Every apply re-reads what it wrote and checks it as Orca would; on any mismatch the backup is restored automatically and the changes stay queued.
- **Backups** before each local apply in `<state folder>/backups/<time>/`, newest 10 kept. The tool restricts access to new and existing backups using private directory and file permissions on macOS and Linux, and a user-specific ACL on Windows. If the location cannot enforce those permissions, applying settings stops before the profile is changed. Orca's own hourly backups remain available via `orca profile state rollback --backup <id>`.
- **Secret scan** before publishing (GitHub/GitLab/OpenAI/Anthropic/Slack/AWS tokens, JWTs, private keys, credential-named fields).

## Set up by hand on each machine

Stored with OS encryption (DPAPI / Keychain), so they cannot move: Jira/Linear sign-ins, API keys, managed agent accounts (`orca account add`). Also install the fonts your settings use.

## Compatibility

Verified with Orca 1.4.280 on macOS and Orca 1.4.282 on Windows. On Ubuntu 24.04 ARM64 with X11 and the Orca 1.4.285 Debian package, verified that a pending setting applies after Orca quits and that Orca restarts automatically. If Orca’s profile format changes, `orca-sync` stops before writing.

## Roadmap

- Ask upstream for an official settings export/import API, which would remove the database dependency.
- Per-profile sync, optional encryption of the storage.

## Develop

Run `orca plugin dev load .` from the checkout to reload plugin edits automatically.

```sh
npm install
npm test            # unit + two-machine integration tests (folder and git storage)
npm run typecheck
npm run dev -- status
```

Source is TypeScript that Node runs directly (erasable syntax only); `npm run build` emits `dist/` for publishing.

## License

[MIT](LICENSE)
