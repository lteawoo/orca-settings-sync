import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isObject, readJsonFile } from '../core/json.ts'
import type { PluginSource, PluginsState } from '../core/snapshot.ts'
import type { OrcaPaths } from './paths.ts'

/**
 * Plugins sync as a list, never as files: the receiving machine installs through Orca's CLI, which
 * needs Orca running. Plugins that run code need the user's approval on every machine
 * (`approval_required`); this module surfaces Orca's approval data and never approves on its own.
 */

/** Catalogs every Orca install starts with; only extra ones are synced. */
const DEFAULT_CATALOGS = new Set([
  'https://github.com/stablyai/orca-plugins.git',
  'https://github.com/stablyai/orca-community-plugins.git',
])

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function toSource(raw: unknown): PluginSource {
  if (!isObject(raw)) return { kind: 'local' }
  if (raw.kind === 'bundled') return { kind: 'bundled' }
  if (raw.kind === 'marketplace' && isObject(raw.marketplace)) {
    const catalog = str(raw.marketplace.url)
    return catalog ? { kind: 'catalog', catalog } : { kind: 'local' }
  }
  if (raw.kind === 'git') {
    const url = str(raw.url) ?? (isObject(raw.git) ? str(raw.git.url) : undefined)
    const ref = str(raw.ref)
    return url ? { kind: 'git', url, ...(ref ? { ref } : {}) } : { kind: 'local' }
  }
  return { kind: 'local' }
}

/** Reads installed plugins and catalogs from Orca's files; works whether or not Orca runs. */
export function readPluginsState(paths: OrcaPaths): PluginsState {
  const lock = readJsonFile<{ plugins?: Record<string, { source?: unknown }> }>(paths.pluginsLockFile)
  const sources = readJsonFile<{ sources?: { source?: { url?: string; ref?: string } }[] }>(paths.catalogSourcesFile)
  const state: PluginsState = { catalogs: {}, plugins: {} }
  for (const [key, entry] of Object.entries(lock?.plugins ?? {})) {
    state.plugins[key] = { source: toSource(entry.source) }
  }
  for (const s of sources?.sources ?? []) {
    const url = s.source?.url
    if (url && !DEFAULT_CATALOGS.has(url)) state.catalogs[url] = { ref: s.source?.ref ?? 'main' }
  }
  return state
}

// ---------------------------------------------------------------- Orca CLI

export function resolveOrcaCli(): string {
  if (process.env.ORCA_CLI) return process.env.ORCA_CLI
  const candidates: string[] = []
  if (process.versions.electron) {
    const dir = dirname(process.execPath)
    if (process.platform === 'darwin') {
      candidates.push(
        resolve(dir, '..', 'Resources', 'bin', 'orca'),
        resolve(dir, '..', '..', '..', 'Resources', 'bin', 'orca'),
        resolve(dir, '..', '..', '..', '..', 'Resources', 'bin', 'orca'),
      )
    } else {
      candidates.push(resolve(dir, 'resources', 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'))
    }
  }
  switch (process.platform) {
    case 'win32':
      if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
      break
    case 'darwin':
      candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca', join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'))
      break
    case 'linux':
      candidates.push('/opt/Orca/resources/bin/orca', '/usr/lib/orca/resources/bin/orca')
  }
  return candidates.find(path => existsSync(path)) ?? 'orca'
}

export type CliResult = { ok: boolean; exitCode: number; json: Record<string, unknown> | null; stderr: string }

function cliResult(status: number | null, stdout: string, stderr: string): CliResult {
  let json: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(stdout)
    json = isObject(parsed) ? parsed : null
  } catch {
    json = null
  }
  const exitCode = status ?? 1
  return { ok: exitCode === 0, exitCode, json, stderr }
}

export function runOrcaCli(args: string[]): CliResult {
  const cli = resolveOrcaCli()
  const res = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', windowsHide: true })
  if (res.error) throw new Error(`Could not run the Orca CLI (${cli}): ${res.error.message}`)
  return cliResult(res.status, res.stdout, res.stderr)
}

export function runOrcaCliAsync(args: string[]): Promise<CliResult> {
  return new Promise((resolveResult, reject) => {
    // Orca routes commands to a paired host when these are inherited. The pending plan is local.
    const env = { ...process.env }
    delete env.ORCA_ENVIRONMENT
    delete env.ORCA_PAIRING_CODE
    delete env.ORCA_REMOTE_PAIRING
    const child = spawn(resolveOrcaCli(), [...args, '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', status => resolveResult(cliResult(status, stdout, stderr)))
  })
}

function resultArray(res: CliResult, field: string): unknown[] {
  const result = res.json && isObject(res.json.result) ? res.json.result : null
  const list = result?.[field]
  if (!res.ok || !Array.isArray(list)) {
    throw new Error(`Orca CLI could not list ${field}; is Orca running? ${cliError(res)}`)
  }
  return list
}

export function installedPluginKeys(): Set<string> {
  return new Set(
    resultArray(runOrcaCli(['plugin', 'list']), 'plugins').flatMap((p) =>
      isObject(p) && typeof p.pluginKey === 'string' ? [p.pluginKey] : [],
    ),
  )
}

export function installedCatalogUrls(): Set<string> {
  return new Set(
    resultArray(runOrcaCli(['plugin', 'catalog', 'list']), 'catalogs').flatMap((c) =>
      isObject(c) && typeof c.url === 'string' ? [c.url] : [],
    ),
  )
}

/** CLI arguments that install a plugin from its synced source; null when it cannot be installed remotely. */
export function installArgs(key: string, source: PluginSource): string[] | null {
  switch (source.kind) {
    case 'catalog':
      return ['plugin', 'install', key, '--catalog', source.catalog]
    case 'git':
      return ['plugin', 'install', source.url, ...(source.ref ? ['--ref', source.ref] : [])]
    default:
      return null
  }
}

export type ApprovalRequest = {
  name?: string
  fingerprint: string
  execution?: string
  executionDescription?: string
  capabilities: { kind: string; description: string }[]
  catalogGrants?: string[]
  why?: string
}

/** Orca exits 3 with `approval_required` data; this extracts what the user must see. */
export function parseApproval(res: CliResult): ApprovalRequest | null {
  if (res.exitCode !== 3) return null
  const error = res.json && isObject(res.json.error) ? res.json.error : null
  const data = error && isObject(error.data) ? error.data : null
  if (!data) return null
  const fingerprint = str(data.approvalFingerprint)
  if (!fingerprint?.trim()) return null
  const grants = isObject(data.grants) ? data.grants : {}
  const name = str(data.name)
  const execution = str(grants.execution)
  const executionDescription = str(grants.executionDescription)
  const why = str(data.why)
  return {
    ...(name && { name }),
    fingerprint,
    ...(Array.isArray(data.grants) && { catalogGrants: data.grants.filter((line): line is string => typeof line === 'string') }),
    ...(execution && { execution }),
    ...(executionDescription && { executionDescription }),
    capabilities: (Array.isArray(grants.capabilities) ? grants.capabilities : []).flatMap((c) =>
      isObject(c) ? [{ kind: String(c.kind), description: String(c.description ?? '') }] : [],
    ),
    ...(why && { why }),
  }
}

export function cliError(res: CliResult): string {
  const error = res.json && isObject(res.json.error) ? res.json.error : null
  if (error) return `${String(error.code ?? 'error')}: ${String(error.message ?? '')}`
  return res.stderr.trim() || `exit ${res.exitCode}`
}
