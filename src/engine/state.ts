import { existsSync, realpathSync, readdirSync, rmSync } from 'node:fs'
import { privateBackupDir, protectExistingBackups } from '../orca/backup-access.ts'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readJsonFile, removeFile, writeJsonFile } from '../core/json.ts'
import type { Pending, Snapshot } from '../core/snapshot.ts'
import type { StorageConfig } from '../storage/storage.ts'

/**
 * Per-machine files, outside Orca's folders:
 *   ~/.orca-settings-sync/config.json                 which storage to use
 *   ~/.orca-settings-sync/data/                       the tool's git clone (git storage)
 *   ~/.orca-settings-sync/state/<profile>/base.json   what this machine and the storage last agreed on
 *   ~/.orca-settings-sync/state/<profile>/pending.json changes waiting for Orca to close / plugins to install
 *   ~/.orca-settings-sync/backups/<time>/             copies taken before each local apply
 */

export type ToolConfig = { storage: StorageConfig }

/** Precedence: explicit --home, then ORCA_SYNC_HOME, then ~/.orca-settings-sync. */
export function toolHome(explicit?: string): string {
  return explicit ?? process.env.ORCA_SYNC_HOME ?? join(homedir(), '.orca-settings-sync')
}

/** Resolve existing ancestors too when a first-run approval file does not exist yet. */
function canonicalPath(path: string): string {
  const absolute = resolve(path)
  if (existsSync(absolute)) return realpathSync.native(absolute)
  const parent = dirname(absolute)
  if (parent === absolute) throw new Error('Storage path is unavailable: ' + absolute)
  return join(canonicalPath(parent), basename(absolute))
}

export class ToolState {
  readonly home: string
  constructor(home: string = toolHome()) {
    this.home = home
    protectExistingBackups(this.backupsRoot)
  }

  get configFile(): string {
    return join(this.home, 'config.json')
  }
  get gitDir(): string {
    return join(this.home, 'data')
  }
  get backupsRoot(): string {
    return join(this.home, 'backups')
  }
  backupDir(at: Date = new Date()): string {
    return join(this.backupsRoot, at.toISOString().replace(/[:.]/g, '-'))
  }
  createBackupDir(): string {
    privateBackupDir(this.backupsRoot)
    return this.backupDir()
  }
  /** Keeps the newest `keep` backups. Folder names are ISO times, so name order is age order. */
  pruneBackups(keep: number): string[] {
    if (!existsSync(this.backupsRoot)) return []
    const old = readdirSync(this.backupsRoot).sort().reverse().slice(keep)
    for (const name of old) rmSync(join(this.backupsRoot, name), { recursive: true, force: true })
    return old
  }
  private profileDir(profileId: string): string {
    return join(this.home, 'state', profileId)
  }

  readConfig(): ToolConfig | null {
    return readJsonFile<ToolConfig>(this.configFile)
  }
  writeConfig(config: ToolConfig): void {
    writeJsonFile(this.configFile, config)
  }

  private approvalFile(profileId: string, scope: string, storageDir: string): string | null {
    const file = join(this.profileDir(profileId), 'approvals', scope + '.json')
    const path = relative(canonicalPath(storageDir), canonicalPath(file))
    return isAbsolute(path) || path === '..' || path.startsWith('..' + sep) ? file : null
  }

  readKeyApprovals(profileId: string, scope: string, storageDir: string): string[] {
    const file = this.approvalFile(profileId, scope, storageDir)
    return file ? readJsonFile<string[]>(file) ?? [] : []
  }

  approveKeys(profileId: string, scope: string, storageDir: string, keys: string[]): void {
    const file = this.approvalFile(profileId, scope, storageDir)
    if (!file) throw new Error('To approve custom keys, choose a local state folder outside sync storage.')
    const approved = new Set([...(readJsonFile<string[]>(file) ?? []), ...keys])
    writeJsonFile(file, [...approved].sort())
  }

  readBase(profileId: string): Snapshot | null {
    return readJsonFile<Snapshot>(join(this.profileDir(profileId), 'base.json'))
  }
  writeBase(profileId: string, snapshot: Snapshot): void {
    writeJsonFile(join(this.profileDir(profileId), 'base.json'), snapshot)
  }

  /** Forget base and pending, e.g. after switching to another storage. */
  resetProfile(profileId: string): void {
    removeFile(join(this.profileDir(profileId), 'base.json'))
    removeFile(join(this.profileDir(profileId), 'pending.json'))
  }

  get logDir(): string {
    return join(this.home, 'logs')
  }

  get lockFile(): string {
    return join(this.home, 'sync.lock')
  }

  readPending(profileId: string): Pending | null {
    return readJsonFile<Pending>(join(this.profileDir(profileId), 'pending.json'))
  }
  writePending(profileId: string, pending: Pending | null): void {
    const file = join(this.profileDir(profileId), 'pending.json')
    if (!pending || pending.changes.length === 0) removeFile(file)
    else writeJsonFile(file, pending)
  }
}
