import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Pass paths as data, including paths containing spaces, quotes or wildcard characters.
const windowsAcl = `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
foreach ($path in (ConvertFrom-Json $env:ORCA_BACKUP_PATHS)) {
  $item = Get-Item -LiteralPath $path -Force
  $acl = $item.GetAccessControl()
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) {
    $acl.SetOwner($sid)
  }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }
  $inherit = if ($item.PSIsContainer) { 'ContainerInherit, ObjectInherit' } else { 'None' }
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inherit, 'None', 'Allow')
  $acl.AddAccessRule($rule)
  $item.SetAccessControl($acl)
  $check = $item.GetAccessControl()
  $entries = @($check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($check.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or !$check.AreAccessRulesProtected -or $entries.Count -ne 1 -or $entries[0].IdentityReference.Value -ne $sid.Value) {
    throw "Cannot restrict access to $path"
  }
}`

function validatePaths(paths: string[]): void {
  for (const path of paths) {
    const stat = lstatSync(path)
    if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) throw new Error('Unsafe backup path: ' + path)
  }
}

function applyPosixModes(paths: string[]): void {
  for (const path of paths) {
    const mode = lstatSync(path).isDirectory() ? 0o700 : 0o600
    chmodSync(path, mode)
    if ((lstatSync(path).mode & 0o777) !== mode) throw new Error('Cannot restrict access to ' + path)
  }
}

function securePaths(paths: string[]): void {
  validatePaths(paths)
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', windowsAcl], {
      env: { ...process.env, ORCA_BACKUP_PATHS: JSON.stringify(paths) }, windowsHide: true,
    })
    return
  }
  // macOS ACLs can grant additional access independently of the POSIX mode.
  if (process.platform === 'darwin') execFileSync('/bin/chmod', ['-N', ...paths])
  applyPosixModes(paths)
}

async function securePathsAsync(paths: string[], signal?: AbortSignal): Promise<void> {
  validatePaths(paths)
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    await execFileAsync(shell, ['-NoProfile', '-NonInteractive', '-Command', windowsAcl], {
      env: { ...process.env, ORCA_BACKUP_PATHS: JSON.stringify(paths) }, windowsHide: true, signal,
    })
    return
  }
  if (process.platform === 'darwin') await execFileAsync('/bin/chmod', ['-N', ...paths], { signal })
  applyPosixModes(paths)
}

const checkedRoots = new Set<string>()

function existingBackupPaths(root: string): string[] | null {
  if (checkedRoots.has(root) || !existsSync(root)) return null
  if (!lstatSync(root).isDirectory()) throw new Error('Unsafe backup directory: ' + root)
  const paths = [root]
  for (const name of readdirSync(root)) {
    if (!/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(name)) continue
    const dir = join(root, name)
    if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe backup directory: ' + dir)
    paths.push(dir)
    for (const file of ['profile-state.db', 'keybindings.json']) {
      const path = join(dir, file)
      if (existsSync(path)) paths.push(path)
    }
  }
  return paths
}

/** Previous releases kept up to ten timestamped directories. Only touch tool-owned names. */
export function protectExistingBackups(root: string): void {
  const paths = existingBackupPaths(root)
  if (!paths) return
  securePaths(paths)
  checkedRoots.add(root)
}

export async function protectExistingBackupsAsync(root: string, signal?: AbortSignal): Promise<void> {
  const paths = existingBackupPaths(root)
  if (!paths) return
  await securePathsAsync(paths, signal)
  checkedRoots.add(root)
}

export function privateBackupDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  securePaths([dir])
}

export function privateBackupFile(dir: string, name: string): string {
  privateBackupDir(dir)
  const path = join(dir, name)
  closeSync(openSync(path, 'wx', 0o600))
  securePaths([path])
  return path
}
