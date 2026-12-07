# Contributing

Thank you for helping improve Orca Settings Sync.

## Before you start

- Issues and pull requests are welcome in English or Korean.
- Open an issue first for new features or structural changes so we can agree on scope before you write code.
- Small bug fixes, documentation fixes, and new setting classifications in `rules/default.json` can go straight to a pull request.
- Report security issues privately through [GitHub Security Advisories](https://github.com/lteawoo/orca-settings-sync/security/advisories/new) instead of opening a public issue.

## Safety boundaries

This tool reads and writes Orca's local profile database and runs local Git and Orca CLI commands. Pull requests must keep these invariants:

- Never sync accounts, cookies, tokens, proxy URLs, environment variables, command overrides, plugin consents, or machine-specific paths (`rules/default.json`, `src/core/rules.ts`, `src/core/secrets.ts`).
- Never write to Orca's profile database while Orca holds the profile, and keep read-back verification and private backup permissions intact (`src/orca/profile-db.ts`, `src/orca/backup-access.ts`).
- Keep plugin panel/worker payloads strict JSON and within Orca's 256 KiB event limit.

## Local setup and checks

Requires Node.js 22.18 or later and Git. Orca CLI is needed only for plugin checks.

```sh
npm install
npm run typecheck
npm test
npm run build
```

When changing files under `plugin/` (requires Orca CLI installed):

```sh
orca plugin types .
npx tsc -p tsconfig.plugin.json
orca plugin validate .
orca plugin check .
orca plugin test .
```

Tests must use temporary directories (`test/helpers.ts`, `os.tmpdir()`) and never read or modify the user's real Orca profile or `~/.orca-settings-sync`.

## Pull requests

- Target `main` and keep each PR focused on one change or closely related fixes.
- Add a regression test for bug fixes whenever a deterministic test is practical.
- If you add or change user-facing plugin text in `plugin/locales/en.ts`, update all 11 locale files and verify with `npm test` (`plugin/messages.test.ts`).
- CI runs `npm run typecheck`, `npm test`, and `npm run build` on Ubuntu, macOS, and Windows (Node.js 22.18 and 24) and must pass before merge. Pull requests are merged into `main` via merge commits.
