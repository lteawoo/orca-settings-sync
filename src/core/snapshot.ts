import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  clone,
  deepEqual,
  getAt,
  isObject,
  leafChanges,
  readJsonFile,
  removeFile,
  setAt,
  writeJsonFile,
  type JsonObject,
  type JsonPath,
} from './json.ts'
import type { RulesOverlay } from './rules.ts'

/**
 * The portable state of one Orca profile, and its on-disk format in the sync storage.
 *
 * Storage layout (format 1). Files sit at the root so a GitHub Gist, which has no folders, works too.
 *   orca-sync.json     metadata: format version, last writer, Orca version
 *   settings.json      portable keys of Orca's `settings` document
 *   ui.json            portable keys of Orca's `ui` document
 *   keybindings.json   ~/.orca/keybindings.json as is (absent when the user has none)
 *   plugins.json       installed plugins and extra catalogs, by source (never versions)
 *   allowlist.json     optional user rules overlay (see rules.ts)
 */

export const FORMAT_VERSION = 1

export type PluginSource =
  | { kind: 'bundled' }
  | { kind: 'catalog'; catalog: string }
  | { kind: 'git'; url: string; ref?: string }
  | { kind: 'local' }

export type PluginsState = {
  /** Extra plugin catalogs by URL (Orca's default catalogs are left out). */
  catalogs: Record<string, { ref: string }>
  /** Installed plugins by plugin key. */
  plugins: Record<string, { source: PluginSource }>
}

export type Snapshot = {
  settings: JsonObject
  ui: JsonObject
  keybindings?: JsonObject
  plugins: PluginsState
}

export type StorageMeta = {
  formatVersion: number
  updatedAt: string
  orcaVersion: string | null
  tool: string
}

const FILES = {
  meta: 'orca-sync.json',
  settings: 'settings.json',
  ui: 'ui.json',
  keybindings: 'keybindings.json',
  plugins: 'plugins.json',
  overlay: 'allowlist.json',
} as const

export function emptyPlugins(): PluginsState {
  return { catalogs: {}, plugins: {} }
}

/** Reads the snapshot in a storage folder; null when the storage has never been written. */
export function readStorageSnapshot(dir: string): { snapshot: Snapshot; meta: StorageMeta } | null {
  const meta = readJsonFile<StorageMeta>(join(dir, FILES.meta))
  if (!meta) return null
  if (meta.formatVersion > FORMAT_VERSION) {
    throw new Error(
      `The sync storage uses format ${meta.formatVersion}, newer than this tool understands (${FORMAT_VERSION}). Update orca-settings-sync.`,
    )
  }
  const keybindings = readJsonFile<JsonObject>(join(dir, FILES.keybindings))
  return {
    meta,
    snapshot: {
      settings: readJsonFile<JsonObject>(join(dir, FILES.settings)) ?? {},
      ui: readJsonFile<JsonObject>(join(dir, FILES.ui)) ?? {},
      ...(keybindings ? { keybindings } : {}),
      plugins: readJsonFile<PluginsState>(join(dir, FILES.plugins)) ?? emptyPlugins(),
    },
  }
}

export function readStorageOverlay(dir: string): RulesOverlay | null {
  return readJsonFile<RulesOverlay>(join(dir, FILES.overlay))
}

/** Writes the snapshot; returns true if any data file changed (metadata is then refreshed too). */
export function writeStorageSnapshot(dir: string, snapshot: Snapshot, meta: Omit<StorageMeta, 'formatVersion' | 'updatedAt'>): boolean {
  let changed = false
  changed = writeJsonFile(join(dir, FILES.settings), snapshot.settings) || changed
  changed = writeJsonFile(join(dir, FILES.ui), snapshot.ui) || changed
  changed = writeJsonFile(join(dir, FILES.plugins), snapshot.plugins) || changed
  changed = (snapshot.keybindings
    ? writeJsonFile(join(dir, FILES.keybindings), snapshot.keybindings)
    : removeFile(join(dir, FILES.keybindings))) || changed
  if (changed || !existsSync(join(dir, FILES.meta))) {
    writeJsonFile(join(dir, FILES.meta), {
      formatVersion: FORMAT_VERSION,
      updatedAt: new Date().toISOString(),
      ...meta,
    } satisfies StorageMeta)
    changed = true
  }
  return changed
}

// ---------------------------------------------------------------- snapshot as one JSON tree

export function snapshotTree(snapshot: Snapshot): JsonObject {
  return clone({ ...snapshot }) as JsonObject
}

export function treeSnapshot(tree: unknown): Snapshot {
  const t = isObject(tree) ? tree : {}
  const plugins = isObject(t.plugins) ? (t.plugins as PluginsState) : emptyPlugins()
  return {
    settings: isObject(t.settings) ? clone(t.settings) : {},
    ui: isObject(t.ui) ? clone(t.ui) : {},
    ...(isObject(t.keybindings) ? { keybindings: clone(t.keybindings) } : {}),
    plugins: { catalogs: clone(plugins.catalogs ?? {}), plugins: clone(plugins.plugins ?? {}) },
  }
}

// ---------------------------------------------------------------- pending local changes

/**
 * Changes that must reach this machine's Orca but could not be applied yet (Orca was running, or a
 * plugin needs installing). `expected` is the local value when the change was planned: a pending
 * change only stays valid while the machine still has that value, so edits made in the meantime win.
 */
export type PendingChange = {
  path: JsonPath
  expected: unknown
  target: unknown
  /** When this exact change started waiting (ISO time). Kept across syncs to tell stale changes apart. */
  since?: string
}
export type Pending = { createdAt: string; changes: PendingChange[] }

/**
 * Changes needed to take `actual` to `merged`. A change identical to one already waiting keeps its
 * original `since`, so re-syncing does not make an old change look new.
 */
export function planPending(actual: Snapshot, merged: Snapshot, previous: Pending | null = null, now = new Date()): PendingChange[] {
  return leafChanges(snapshotTree(actual), snapshotTree(merged)).map((c) => {
    const same = previous?.changes.find((p) => deepEqual(p.path, c.path) && deepEqual(p.target, c.after))
    return { path: c.path, expected: c.before, target: c.after, since: same?.since ?? now.toISOString() }
  })
}

/** The oldest `since` among the changes, or null. */
export function oldestSince(changes: readonly PendingChange[]): Date | null {
  const times = changes.flatMap((c) => (c.since ? [Date.parse(c.since)] : [])).filter((n) => !Number.isNaN(n))
  return times.length > 0 ? new Date(Math.min(...times)) : null
}

/**
 * What this machine will look like once its pending changes land: the actual snapshot with every
 * still-valid pending change applied. Also returns the changes that are still outstanding.
 */
export function withPending(actual: Snapshot, pending: Pending | null): { snapshot: Snapshot; outstanding: PendingChange[] } {
  if (!pending || pending.changes.length === 0) return { snapshot: actual, outstanding: [] }
  const tree = snapshotTree(actual)
  const outstanding: PendingChange[] = []
  for (const change of pending.changes) {
    const now = getAt(tree, change.path)
    if (deepEqual(now, change.target)) continue // already applied
    if (!deepEqual(now, change.expected)) continue // changed locally since: the local edit wins
    setAt(tree, change.path, change.target)
    outstanding.push(change)
  }
  return { snapshot: treeSnapshot(tree), outstanding }
}
