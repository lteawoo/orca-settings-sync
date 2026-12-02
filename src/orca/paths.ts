import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'

/**
 * Orca profile locations verified on macOS 1.4.280, Windows 1.4.282, and Ubuntu ARM64 1.4.285.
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

const linuxInstallDirs = ['/opt/Orca', '/opt/orca-ide', '/opt/orca', '/usr/lib/orca']
const linuxAppNames = ['orca-ide', 'orca', 'Orca']

type AppLaunchOptions = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  electron?: boolean
  execPath?: string
  exists?: (path: string) => boolean
  isExecutable?: (path: string) => boolean
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * How to start the Orca desktop app again after applying. ORCA_APP overrides; inside a plugin worker
 * (Electron running as Node) the current executable is Orca itself.
 */
export function orcaAppLaunch({
  platform = process.platform,
  env = process.env,
  electron = !!process.versions.electron,
  execPath = process.execPath,
  exists = existsSync,
  isExecutable = isExecutableFile,
}: AppLaunchOptions = {}): { command: string; args: string[] } | null {
  if (env.ORCA_APP) return { command: env.ORCA_APP, args: [] }
  const isOrcaExecutable = platform === 'linux'
    ? linuxAppNames.includes(posix.basename(execPath))
    : /orca(\.exe)?$/i.test(execPath)
  if (electron && isOrcaExecutable) return { command: execPath, args: [] }
  if (platform === 'win32') {
    const exe = win32.join(env.LOCALAPPDATA ?? '', 'Programs', 'orca', 'Orca.exe')
    return exists(exe) ? { command: exe, args: [] } : null
  }
  if (platform === 'darwin') return { command: 'open', args: ['-a', 'Orca'] }
  if (platform === 'linux') {
    // Probe desktop bundle paths only, since the CLI has the same name.
    const exe = linuxInstallDirs.flatMap(dir => linuxAppNames.map(name => posix.join(dir, name))).find(isExecutable)
    if (exe) return { command: exe, args: [] }
  }
  return null
}

/** The installed Orca version, read from its bundle; null when Orca is not found. */
export function installedOrcaVersion(): string | null {
  const bundles: Record<string, string[]> = {
    win32: [join(process.env.LOCALAPPDATA ?? '', 'Programs', 'orca', 'resources')],
    darwin: ['/Applications/Orca.app/Contents/Resources', join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources')],
    linux: linuxInstallDirs.map(dir => join(dir, 'resources')),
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
