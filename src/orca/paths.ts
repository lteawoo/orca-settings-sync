import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Where Orca keeps things. Verified on Windows (Orca 1.4.282); the macOS and Linux locations follow
 * Electron's userData convention for an app named "orca" and still need confirming on those systems.
 */
export type OrcaPaths = {
  userData: string
  profileId: string
  profileDir: string
  databaseFile: string
  /** Pre-SQLite storage. Its presence means the profile is mid-migration; we refuse to write then. */
  legacyJsonFile: string
  authorityMarkerFile: string
  pluginsLockFile: string
  catalogSourcesFile: string
  /** ~/.orca */
  homeOrcaDir: string
  keybindingsFile: string
}

export type PathOverrides = { userData?: string; home?: string; profileId?: string }

export function defaultUserData(): string {
  if (process.env.ORCA_USER_DATA) return process.env.ORCA_USER_DATA
  // Set by Orca for plugin workers: the exact userData of the running Orca (dev builds included).
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH
  switch (process.platform) {
    case 'win32':
      return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'orca')
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'orca')
    default:
      return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca')
  }
}

function activeProfileId(userData: string): string {
  const indexFile = join(userData, 'orca-profile-index.json')
  if (!existsSync(indexFile)) return 'local-default'
  const index = JSON.parse(readFileSync(indexFile, 'utf8')) as { activeProfileId?: unknown }
  return typeof index.activeProfileId === 'string' ? index.activeProfileId : 'local-default'
}

export function resolveOrcaPaths(overrides: PathOverrides = {}): OrcaPaths {
  const userData = resolve(overrides.userData ?? defaultUserData())
  const home = resolve(overrides.home ?? homedir())
  const profileId = overrides.profileId ?? activeProfileId(userData)
  const profileDir = join(userData, 'profiles', profileId)
  const homeOrcaDir = join(home, '.orca')
  return {
    userData,
    profileId,
    profileDir,
    databaseFile: join(profileDir, 'profile-state.db'),
    legacyJsonFile: join(profileDir, 'orca-data.json'),
    authorityMarkerFile: join(profileDir, 'profile-state.db.authority'),
    pluginsLockFile: join(userData, 'plugins', 'plugins.lock.json'),
    catalogSourcesFile: join(userData, 'plugins-data', 'marketplaces', 'sources.json'),
    homeOrcaDir,
    keybindingsFile: join(homeOrcaDir, 'keybindings.json'),
  }
}

/**
 * How to start the Orca desktop app again after applying. ORCA_APP overrides; inside a plugin worker
 * (Electron running as Node) the current executable is Orca itself.
 */
export function orcaAppLaunch(): { command: string; args: string[] } | null {
  if (process.env.ORCA_APP) return { command: process.env.ORCA_APP, args: [] }
  if (process.versions.electron && /orca(\.exe)?$/i.test(process.execPath)) return { command: process.execPath, args: [] }
  if (process.platform === 'win32') {
    const exe = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'orca', 'Orca.exe')
    return existsSync(exe) ? { command: exe, args: [] } : null
  }
  if (process.platform === 'darwin') return { command: 'open', args: ['-a', 'Orca'] }
  return null
}

/** The installed Orca version, read from its bundle; null when Orca is not found. */
export function installedOrcaVersion(): string | null {
  const bundles: Record<string, string[]> = {
    win32: [join(process.env.LOCALAPPDATA ?? '', 'Programs', 'orca', 'resources')],
    darwin: ['/Applications/Orca.app/Contents/Resources', join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources')],
    linux: ['/opt/Orca/resources', '/usr/lib/orca/resources'],
  }
  for (const dir of bundles[process.platform] ?? []) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'app.asar.unpacked', 'out', 'package.json'), 'utf8')) as { version?: unknown }
      if (typeof pkg.version === 'string') return pkg.version
    } catch {
      // try the next location
    }
  }
  return null
}
