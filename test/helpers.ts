import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { JsonObject } from '../src/core/json.ts'
import { execute, merge, prepare, type EngineContext } from '../src/engine/engine.ts'
import { ToolState } from '../src/engine/state.ts'
import { resolveOrcaPaths, type OrcaPaths } from '../src/orca/paths.ts'
import { readDocuments, writeDocuments } from '../src/orca/profile-db.ts'
import { createStorage, type StorageConfig } from '../src/storage/storage.ts'

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `orca-sync-${prefix}-`))
}

/** A minimal Orca profile with the same tables and hashing Orca uses. */
export function fakeProfile(root: string, settings: JsonObject, ui: JsonObject = { uiZoomLevel: 0, sidebarWidth: 280 }): OrcaPaths {
  const paths = resolveOrcaPaths({ userData: join(root, 'userData'), home: join(root, 'home'), profileId: 'p1' })
  mkdirSync(paths.profileDir, { recursive: true })
  writeFileSync(paths.authorityMarkerFile, 'sqlite\n')
  const db = new DatabaseSync(paths.databaseFile)
  db.exec(`
    CREATE TABLE profile_state_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE profile_state_documents (
      domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL,
      domain_version INTEGER NOT NULL, revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL);
  `)
  db.prepare('INSERT INTO profile_state_meta VALUES (?, ?)').run('revision', '10')
  for (const [domain, value] of [['settings', settings], ['ui', ui]] as const) {
    const payload = JSON.stringify(value)
    db.prepare('INSERT INTO profile_state_documents VALUES (?, ?, 1, 10, 0, ?)').run(
      domain,
      payload,
      createHash('sha256').update(payload).digest('hex'),
    )
  }
  db.close()
  return paths
}

export function settingsOf(paths: OrcaPaths): JsonObject {
  return readDocuments(paths, ['settings']).get('settings') ?? {}
}

/** Simulates the user changing a setting in Orca. */
export function editSettings(paths: OrcaPaths, change: (s: JsonObject) => void): void {
  const settings = settingsOf(paths)
  change(settings)
  writeDocuments(paths, [{ domain: 'settings', value: settings }])
}

/** Pretends Orca is running by registering this test process as a profile participant. */
export function setOrcaRunning(paths: OrcaPaths, running: boolean): void {
  const dir = join(paths.userData, '.profile-state-access', 'participants', 'test')
  if (running) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'test.owner'), JSON.stringify({ pid: process.pid }))
  } else {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function machine(root: string, settings: JsonObject, storage: StorageConfig): EngineContext {
  const paths = fakeProfile(root, settings)
  const state = new ToolState(join(root, 'tool'))
  return { paths, state, storage: createStorage(storage, state.gitDir) }
}

export function syncOnce(ctx: EngineContext, prefer: 'local' | 'remote' = 'local') {
  const plan = merge(prepare(ctx), () => prefer)
  return { plan, result: execute(ctx, plan, { applyLocal: true }) }
}

export const baseSettings = (): JsonObject => ({
  theme: 'dark',
  terminalFontSize: 16,
  notifications: { enabled: true, customSoundPath: null },
  workspaceDir: 'C:/work',
  agentsSidebarMigratedFromExperimental: true,
})
