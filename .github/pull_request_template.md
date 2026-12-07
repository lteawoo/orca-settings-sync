## Summary

<!-- Related issue: Closes # or Fixes # -->

- What changed and why:

## Checks

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npx tsc -p tsconfig.plugin.json`, `orca plugin check .`, `orca plugin test .` (when touching `plugin/`)

## Safety checklist (when applicable)

- [ ] Changes to `rules/default.json` do not sync accounts, tokens, cookies, proxies, environment variables, command overrides, or machine-specific paths
- [ ] Changes touching `src/orca/profile-db.ts` or `src/orca/backup-access.ts` keep read-back verification and private backup permissions intact
- [ ] New or changed UI strings are updated across all 11 locale files in `plugin/locales/`
