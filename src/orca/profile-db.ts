import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { JsonObject } from '../core/json.ts'
import type { OrcaPaths } from './paths.ts'

/**
 * Access to Orca's profile-state.db.
 *
 * Writes follow Orca's own implementation (profile-state-sqlite-authority):
 *   - in one transaction read profile_state_meta.revision and add one
 *   - upsert the profile_state_documents row with that revision, updated_at = now,
 *     content_hash = hex sha256 of the payload, keeping domain_version
 *   - store the new revision in profile_state_meta
 * `settings` and `ui` are single-row documents (not split into parts), so one row each is enough.
 * Orca rejects a row whose content_hash does not match, so a successful read by Orca proves the write.
 */

export class UnsupportedProfileError extends Error {}

const META_REVISION_KEY = 'revision'
const EXPECTED_COLUMNS: Record<string, string[]> = {
  profile_state_meta: ['key', 'value'],
  profile_state_documents: ['domain', 'payload', 'domain_version', 'revision', 'updated_at', 'content_hash'],
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function assertSqliteAuthority(paths: OrcaPaths): void {
  if (!existsSync(paths.databaseFile)) {
    throw new UnsupportedProfileError(`Orca profile database not found: ${paths.databaseFile}`)
  }
  if (existsSync(paths.legacyJsonFile)) {
    throw new UnsupportedProfileError(
      `A legacy ${paths.legacyJsonFile} sits next to the database. Start Orca once so it finishes migrating, then retry.`,
    )
  }
  if (existsSync(paths.authorityMarkerFile)) {
    const marker = readFileSync(paths.authorityMarkerFile, 'utf8').trim()
    if (marker !== 'sqlite') throw new UnsupportedProfileError(`Unexpected profile authority marker: ${marker}`)
  }
}

/** Refuses to touch a database whose layout differs from the one this tool was written against. */
function assertSchema(db: DatabaseSync): void {
  for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
    const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
    const missing = expected.filter((c) => !columns.includes(c))
    if (columns.length === 0 || missing.length > 0) {
      throw new UnsupportedProfileError(
        `Orca's profile database layout changed (${table}: missing ${missing.join(', ') || 'table'}). ` +
          'This Orca version is not supported yet; please update orca-settings-sync.',
      )
    }
  }
}

function openDatabase(paths: OrcaPaths, readOnly: boolean): DatabaseSync {
  assertSqliteAuthority(paths)
  const db = new DatabaseSync(paths.databaseFile, { readOnly })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    assertSchema(db)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

function parseObject(domain: string, payload: string): JsonObject {
  const value: unknown = JSON.parse(payload)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UnsupportedProfileError(`Orca's ${domain} document is not a JSON object`)
  }
  return value as JsonObject
}

/** Read-only; safe while Orca runs (SQLite WAL). */
export function readDocuments(paths: OrcaPaths, domains: readonly string[]): Map<string, JsonObject> {
  const db = openDatabase(paths, true)
  try {
    const result = new Map<string, JsonObject>()
    const stmt = db.prepare('SELECT payload FROM profile_state_documents WHERE domain = ?')
    for (const domain of domains) {
      const row = stmt.get(domain) as { payload: string } | undefined
      if (row) result.set(domain, parseObject(domain, row.payload))
    }
    return result
  } finally {
    db.close()
  }
}

export type DocumentReplacement = { domain: string; value: JsonObject }

/**
 * Replaces documents in one transaction (one revision bump).
 * Only call while Orca is not running; the caller checks.
 */
export function writeDocuments(paths: OrcaPaths, replacements: readonly DocumentReplacement[]): { revision: number } {
  const db = openDatabase(paths, false)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const metaRow = db.prepare('SELECT value FROM profile_state_meta WHERE key = ?').get(META_REVISION_KEY) as
        | { value: string }
        | undefined
      const current = Number(metaRow?.value)
      if (!Number.isSafeInteger(current) || current < 0) {
        throw new UnsupportedProfileError(`Invalid profile_state_meta.revision: ${metaRow?.value}`)
      }
      const next = current + 1
      const now = Date.now()
      const selectDoc = db.prepare('SELECT domain_version, revision FROM profile_state_documents WHERE domain = ?')
      const upsert = db.prepare(
        `INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain) DO UPDATE SET
           payload = excluded.payload,
           domain_version = excluded.domain_version,
           revision = excluded.revision,
           updated_at = excluded.updated_at,
           content_hash = excluded.content_hash`,
      )
      for (const { domain, value } of replacements) {
        const existing = selectDoc.get(domain) as { domain_version: number; revision: number } | undefined
        if (!existing) throw new UnsupportedProfileError(`Orca's profile has no ${domain} document`)
        if (existing.revision > current) {
          throw new UnsupportedProfileError(`${domain} revision ${existing.revision} is ahead of the profile revision ${current}`)
        }
        const payload = JSON.stringify(value)
        upsert.run(domain, payload, existing.domain_version, next, now, sha256Hex(payload))
      }
      db.prepare(
        `INSERT INTO profile_state_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(META_REVISION_KEY, String(next))
      db.exec('COMMIT')
      return { revision: next }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * Reads the documents back the way Orca validates them: the stored hash must match the payload, the
 * revision must not run ahead of the profile's, and the content must be what we meant to write.
 * Returns the problems found (empty when everything checks out).
 */
export function verifyDocuments(paths: OrcaPaths, expected: readonly DocumentReplacement[], revision: number): string[] {
  const db = openDatabase(paths, true)
  try {
    const problems: string[] = []
    const meta = db.prepare('SELECT value FROM profile_state_meta WHERE key = ?').get(META_REVISION_KEY) as { value: string } | undefined
    if (Number(meta?.value) !== revision) problems.push(`profile revision is ${meta?.value}, expected ${revision}`)
    const stmt = db.prepare('SELECT payload, revision, content_hash FROM profile_state_documents WHERE domain = ?')
    for (const { domain, value } of expected) {
      const row = stmt.get(domain) as { payload: string; revision: number; content_hash: string } | undefined
      if (!row) {
        problems.push(`${domain}: missing`)
        continue
      }
      if (sha256Hex(row.payload) !== row.content_hash) problems.push(`${domain}: content hash mismatch`)
      if (row.revision !== revision) problems.push(`${domain}: revision ${row.revision}, expected ${revision}`)
      if (row.payload !== JSON.stringify(value)) problems.push(`${domain}: content differs from what was written`)
    }
    return problems
  } finally {
    db.close()
  }
}

/** Puts a backupDatabase() copy back. Only while Orca is closed. */
export function restoreDatabase(paths: OrcaPaths, backupFile: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) rmSync(`${paths.databaseFile}${suffix}`, { force: true })
  copyFileSync(backupFile, paths.databaseFile)
}

/** A consistent single-file copy (VACUUM INTO). */
export function backupDatabase(paths: OrcaPaths, targetDir: string): string {
  mkdirSync(targetDir, { recursive: true })
  const target = join(targetDir, 'profile-state.db')
  const db = openDatabase(paths, true)
  try {
    db.prepare('VACUUM INTO ?').run(target)
  } finally {
    db.close()
  }
  return target
}
