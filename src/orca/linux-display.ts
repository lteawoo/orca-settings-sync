import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const displayKeys = new Set(['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'])

function desktopSessionEnv(): NodeJS.ProcessEnv {
  try {
    const properties = execFileSync('busctl', [
      '--user', '--json=short', 'get-property',
      'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'Environment',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000 })
    const entries: string[] = JSON.parse(properties).data
    const display: NodeJS.ProcessEnv = {}
    for (const entry of entries) {
      const separator = entry.indexOf('=')
      const key = entry.slice(0, separator)
      if (separator > 0 && displayKeys.has(key)) display[key] = entry.slice(separator + 1)
    }
    return display
  } catch {
    return {}
  }
}

function ownDisplaySocket(directory: string, pattern: RegExp): string | undefined {
  try {
    const uid = process.getuid?.()
    const sockets = readdirSync(directory, { withFileTypes: true }).filter(entry =>
      entry.isSocket() && pattern.test(entry.name) && statSync(join(directory, entry.name)).uid === uid,
    )
    if (sockets.length === 1) return sockets[0]?.name
  } catch {
    // A display server may have just stopped, or its socket directory may be absent.
  }
}

/** Orca's Linux plugin worker does not inherit the desktop display variables. */
export function linuxDisplayEnv(): NodeJS.ProcessEnv {
  if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return {}
  const session = desktopSessionEnv()
  if (session.DISPLAY || session.WAYLAND_DISPLAY) return session

  // Standalone compositors and X servers may run without a systemd user manager.
  const runtimeDir = process.env.XDG_RUNTIME_DIR
  const wayland = runtimeDir && ownDisplaySocket(runtimeDir, /^wayland-\d+$/)
  if (wayland) return { WAYLAND_DISPLAY: wayland }
  const x11 = ownDisplaySocket('/tmp/.X11-unix', /^X\d+$/)
  return x11 ? { ...session, DISPLAY: `:${x11.slice(1)}` } : {}
}
