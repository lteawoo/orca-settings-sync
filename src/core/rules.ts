import { join } from 'node:path'
import { clone, getAt, isObject, readJsonFile, setAt, type JsonObject } from './json.ts'
import { packageRoot } from './package-root.ts'

/**
 * Which keys of an Orca profile document are portable between machines.
 *   sync          top-level keys to sync
 *   excludePaths  machine-specific values inside a synced key, e.g. "notifications.customSoundPath"
 *   ignore        keys reviewed and deliberately not synced (silences the "unclassified" report)
 *   ignorePatterns same as ignore, as regular expressions (migration markers and the like)
 */
export type DomainRules = {
  sync: string[]
  excludePaths?: string[]
  ignore?: string[]
  ignorePatterns?: string[]
  reportUnclassified?: boolean
}

export const DOMAINS = ['settings', 'ui'] as const
export type Domain = (typeof DOMAINS)[number]
export type Rules = Record<Domain, DomainRules>

/**
 * A user's adjustments, stored in the sync storage as `allowlist.json` so every machine shares them.
 *   sync     extra keys to sync
 *   unsync   default keys to stop syncing
 *   excludePaths extra machine-specific sub-paths
 */
export type DomainOverlay = { sync?: string[]; unsync?: string[]; excludePaths?: string[] }
export type RulesOverlay = Partial<Record<Domain, DomainOverlay>>

export function loadDefaultRules(): Rules {
  const file = join(packageRoot(), 'rules', 'default.json')
  const rules = readJsonFile<Rules>(file)
  if (!rules) throw new Error(`Default rules not found: ${file}`)
  return rules
}

/** These device-local settings cannot be shared, even by a storage-supplied overlay. */
const privateKeys = new Set([
  'httpProxyUrl', 'httpProxyBypassRules', 'codexManagedAccounts', 'claudeManagedAccounts',
  'activeCodexManagedAccountId', 'activeCodexManagedAccountIdsByRuntime',
  'activeClaudeManagedAccountId', 'activeClaudeManagedAccountIdsByRuntime',
  'localAccountRuntime', 'localAccountWslDistro', 'opencodeSessionCookie', 'opencodeWorkspaceId',
  'minimaxGroupId', 'agentDefaultEnv', 'nativeChatShellEnvironmentVariables', 'agentCmdOverrides', 'pluginConsents',
])

export function isPrivateKey(key: string): boolean {
  return privateKeys.has(key) || Object.hasOwn(Object.prototype, key) || key === 'prototype'
}

export function applyOverlay(rules: Rules, overlay: RulesOverlay | null): Rules {
  if (!overlay) return rules
  const out = clone(rules)
  for (const domain of DOMAINS) {
    const o = overlay[domain]
    if (!o) continue
    const unsync = new Set(o.unsync ?? [])
    out[domain].sync = [...new Set([...out[domain].sync, ...(o.sync ?? [])])].filter((key) => typeof key === 'string' && !isPrivateKey(key) && !unsync.has(key))
    out[domain].ignore = [...new Set([...(out[domain].ignore ?? []), ...unsync])]
    out[domain].excludePaths = [...new Set([...(out[domain].excludePaths ?? []), ...(o.excludePaths ?? [])])]
  }
  return out
}

function excludedSubPaths(rules: DomainRules, key: string): string[][] {
  return (rules.excludePaths ?? [])
    .map((p) => p.split('.'))
    .filter(([head, ...rest]) => head === key && rest.length > 0)
    .map(([, ...rest]) => rest)
}

/** The portable part of an Orca document. */
export function extractPortable(document: JsonObject, rules: DomainRules): JsonObject {
  const out: JsonObject = {}
  for (const key of rules.sync) {
    if (!Object.hasOwn(document, key)) continue
    const value = clone(document[key])
    if (isObject(value)) {
      const excluded = excludedSubPaths(rules, key)
      for (const sub of excluded) setAt(value, sub, undefined)
      if (excluded.length && !Object.keys(value).length) continue
    }
    out[key] = value
  }
  return out
}

export type PortableApplyResult = {
  document: JsonObject
  /** Keys in the portable data that this Orca's document does not have (an older Orca). */
  unknownKeys: string[]
}

/**
 * Writes portable values into a full Orca document, keeping the machine-specific sub-paths and every
 * non-synced key as they are. Key order of the document is preserved.
 */
export function applyPortable(document: JsonObject, portable: JsonObject, rules: DomainRules, removed: string[] = []): PortableApplyResult {
  const out = clone(document)
  const unknownKeys: string[] = []
  for (const key of rules.sync) {
    if (!(key in portable)) {
      if (removed.includes(key)) {
        const retained: JsonObject = {}
        for (const sub of excludedSubPaths(rules, key)) setAt(retained, sub, getAt(document[key], sub))
        if (Object.keys(retained).length) out[key] = retained
        else delete out[key]
      }
      continue
    }
    if (!Object.hasOwn(document, key)) {
      unknownKeys.push(key)
      continue
    }
    const next = clone(portable[key])
    if (isObject(next)) {
      for (const sub of excludedSubPaths(rules, key)) setAt(next, sub, getAt(document[key], sub))
    }
    out[key] = next
  }
  return { document: out, unknownKeys }
}

/** Keys that are neither synced nor ignored: usually settings a newer Orca added. */
export function unclassifiedKeys(document: JsonObject, rules: DomainRules): string[] {
  if (rules.reportUnclassified === false) return []
  const known = new Set([...rules.sync, ...(rules.ignore ?? [])])
  const patterns = (rules.ignorePatterns ?? []).map((p) => new RegExp(p))
  return Object.keys(document)
    .filter((key) => !known.has(key) && !patterns.some((re) => re.test(key)))
    .sort()
}
