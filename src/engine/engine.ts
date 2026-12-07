import { createHash } from 'node:crypto'
import { stableStringify, deepEqual, formatPath, leafChanges, type JsonObject, type LeafChange } from '../core/json.ts'
import { packageVersion } from '../core/package-root.ts'
import { merge3, type Conflict, type ConflictDecider } from '../core/merge3.ts'
import {
  applyOverlay,
  applyPortable,
  DOMAINS,
  extractPortable,
  loadDefaultRules,
  isPrivateKey,
  unclassifiedKeys,
  type Domain,
  type Rules,
} from '../core/rules.ts'
import { scanForSecrets, type SecretFinding } from '../core/secrets.ts'
import {
  planPending,
  readStorageOverlay,
  readStorageSnapshot,
  snapshotTree,
  treeSnapshot,
  withPending,
  writeStorageSnapshot,
  type PendingChange,
  type PluginSource,
  type PluginsState,
  type Snapshot,
  type StorageMeta,
} from '../core/snapshot.ts'
import { backupKeybindings, readKeybindings, restoreKeybindings, writeKeybindings } from '../orca/keybindings.ts'
import { installedOrcaVersion, type OrcaPaths } from '../orca/paths.ts'
import { readPluginsState } from '../orca/plugins.ts'
import { findRunningOrca, type OrcaHolder } from '../orca/process.ts'
import { backupDatabase, readDocuments, restoreDatabase, verifyDocuments, writeDocuments } from '../orca/profile-db.ts'
import { PushRejectedError, type PublishResult, type Storage, type StorageOptions } from '../storage/storage.ts'
import type { ToolState } from './state.ts'

/**
 * The sync engine. It prints nothing and asks nothing: callers (the CLI today, an Orca plugin later)
 * decide how to present plans, resolve conflicts and confirm.
 *
 *   prepare()   refresh the storage and read storage, base, pending and this machine
 *   merge()     three-way merge into a plan (pure)
 *   execute()   publish the merged snapshot, record the new base, apply or queue local changes
 *   applyPending()  land queued changes in Orca's database and keybindings once Orca is closed
 */

export type EngineContext = {
  paths: OrcaPaths
  storage: Storage
  state: ToolState
}

export const TOOL_VERSION: string = packageVersion()

// ---------------------------------------------------------------- reading this machine

export type LocalState = {
  documents: Map<Domain, JsonObject>
  /** What Orca has right now. */
  actual: Snapshot
  /** `actual` with still-valid pending changes applied: what this machine is committed to. */
  effective: Snapshot
  outstanding: PendingChange[]
  unclassified: Record<Domain, string[]>
}

export function readLocal(ctx: EngineContext, rules: Rules): LocalState {
  const documents = readDocuments(ctx.paths, DOMAINS) as Map<Domain, JsonObject>
  const keybindings = readKeybindings(ctx.paths.keybindingsFile)
  const actual: Snapshot = {
    settings: extractPortable(documents.get('settings') ?? {}, rules.settings),
    ui: extractPortable(documents.get('ui') ?? {}, rules.ui),
    ...(keybindings ? { keybindings } : {}),
    plugins: readPluginsState(ctx.paths),
  }
  const pending = ctx.state.readPending(ctx.paths.profileId)
  const unsupported: PendingChange[] = []
  if (pending) pending.changes = pending.changes.filter(change => {
    const [domain, key] = change.path
    if (domain !== 'settings' && domain !== 'ui') return true
    if (!key || isPrivateKey(key)) return false
    if (rules[domain].sync.includes(key)) return true
    // Keep the old-client diagnostic, without feeding an unknown value back into the merge.
    if (!Object.hasOwn(documents.get(domain) ?? {}, key)) unsupported.push(change)
    return false
  })
  const { snapshot: effective, outstanding } = withPending(actual, pending)
  const unclassified = {} as Record<Domain, string[]>
  for (const domain of DOMAINS) unclassified[domain] = unclassifiedKeys(documents.get(domain) ?? {}, rules[domain])
  return { documents, actual, effective, outstanding: [...outstanding, ...unsupported], unclassified }
}

// ---------------------------------------------------------------- prepare + merge

export type KeyReview = { keys: string[]; token: string }

function approvalScope(ctx: EngineContext): string {
  return createHash('sha256').update(stableStringify([ctx.paths.profileDir, ctx.storage.describe()])).digest('hex')
}

function keyPolicy(ctx: EngineContext, overlay = readStorageOverlay(ctx.storage.dir)) {
  const defaults = loadDefaultRules()
  const rules = applyOverlay(defaults, overlay)
  const scope = approvalScope(ctx)
  const approved = new Set(ctx.state.readKeyApprovals(ctx.paths.profileId, scope, ctx.storage.dir))
  const keys: string[] = []
  for (const domain of DOMAINS) {
    rules[domain].sync = rules[domain].sync.filter(key => {
      const path = domain + '.' + key
      if (isPrivateKey(key)) return false
      if (defaults[domain].sync.includes(key) || approved.has(path)) return true
      keys.push(path)
      return false
    })
  }
  keys.sort()
  const token = createHash('sha256').update(stableStringify([scope, keys])).digest('hex')
  return { rules, review: { keys, token } }
}

/** Re-check the exact list displayed by this device before recording consent. Caller holds the sync lock. */
export function approveKeyReview(ctx: EngineContext, token: string): boolean {
  const { review } = keyPolicy(ctx)
  if (!review.keys.length || review.token !== token) return false
  ctx.state.approveKeys(ctx.paths.profileId, approvalScope(ctx), ctx.storage.dir, review.keys)
  return true
}

export type SyncInputs = {
  storageRevision: string
  keyReview: KeyReview
  held: Record<Domain, JsonObject>
  rules: Rules
  local: LocalState
  remote: Snapshot | null
  remoteMeta: StorageMeta | null
  base: Snapshot | null
}

export function prepare(ctx: EngineContext): SyncInputs {
  ctx.storage.refresh()
  return readInputs(ctx)
}

export async function prepareAsync(ctx: EngineContext, options?: StorageOptions): Promise<SyncInputs> {
  await ctx.storage.refreshAsync(options)
  return readInputs(ctx)
}

/** Reads an already refreshed storage and the local state under the same sync lock. */
export function readInputs(ctx: EngineContext): SyncInputs {
  const stored = readStorageSnapshot(ctx.storage.dir)
  const overlay = readStorageOverlay(ctx.storage.dir)
  const storageRevision = revisionOf(stored, overlay)
  const { rules, review } = keyPolicy(ctx, overlay)
  const remote = stored?.snapshot ?? null
  const base = ctx.state.readBase(ctx.paths.profileId)
  const held: Record<Domain, JsonObject> = { settings: {}, ui: {} }
  for (const domain of DOMAINS) {
    for (const snapshot of [remote, base]) {
      if (!snapshot) continue
      for (const [key, value] of Object.entries(snapshot[domain])) {
        if (isPrivateKey(key)) delete snapshot[domain][key]
        else if (review.keys.includes(domain + '.' + key)) {
          if (snapshot === remote) held[domain][key] = value
          delete snapshot[domain][key]
        }
      }
    }
  }
  return {
    rules,
    local: readLocal(ctx, rules),
    storageRevision, keyReview: review, held, remote,
    remoteMeta: stored?.meta ?? null,
    base,
  }
}

export type SyncPlan = SyncInputs & {
  merged: Snapshot
  conflicts: Conflict[]
  /** Changes this machine's Orca will receive (from what it has now). */
  incoming: LeafChange[]
  /** Changes the storage will receive. */
  outgoing: LeafChange[]
  /** First sync of this machine against a storage that already has data. */
  firstSync: boolean
}

export function merge(inputs: SyncInputs, decide: ConflictDecider): SyncPlan {
  const localTree = snapshotTree(inputs.local.effective)
  const remoteTree = inputs.remote ? snapshotTree(inputs.remote) : undefined
  const baseTree = inputs.base ? snapshotTree(inputs.base) : undefined
  // An empty storage simply takes this machine's state.
  const outcome = remoteTree === undefined ? { value: localTree, conflicts: [] } : merge3(baseTree, localTree, remoteTree, decide)
  return buildPlan(inputs, treeSnapshot(outcome.value), outcome.conflicts)
}

/** An explicit replacement starts from the physical device, including edits not yet synced. */
export function overwritePlan(inputs: SyncInputs, source: 'local' | 'remote'): SyncPlan {
  if (source === 'remote' && !inputs.remote) throw new Error('Sync storage is empty.')
  const merged = source === 'remote' ? inputs.remote! : treeSnapshot(inputs.local.actual)
  if (source === 'local' && inputs.remote) {
    // An older device cannot speak for settings its profile does not support.
    for (const domain of DOMAINS) {
      for (const [key, value] of Object.entries(inputs.remote[domain])) {
        if (!(key in inputs.local.actual[domain])) merged[domain][key] = value
      }
    }
  }
  return buildPlan(inputs, merged, [])
}

function buildPlan(inputs: SyncInputs, merged: Snapshot, conflicts: Conflict[]): SyncPlan {
  const remoteTree = inputs.remote ? snapshotTree(inputs.remote) : undefined
  const mergedTree = snapshotTree(merged)
  return {
    ...inputs,
    merged,
    conflicts,
    incoming: leafChanges(snapshotTree(inputs.local.actual), mergedTree),
    outgoing: remoteTree === undefined ? leafChanges({}, mergedTree) : leafChanges(remoteTree, mergedTree),
    firstSync: inputs.base === null && inputs.remote !== null,
  }
}

// ---------------------------------------------------------------- execute

export class SecretsFoundError extends Error {
  readonly findings: SecretFinding[]
  constructor(findings: SecretFinding[]) {
    super('Values that look like secrets were found; nothing was published.')
    this.findings = findings
  }
}

export type ExecuteResult = {
  published: PublishResult | null
  apply: ApplyOutcome
}

function revisionOf(stored: ReturnType<typeof readStorageSnapshot>, overlay: ReturnType<typeof readStorageOverlay>): string {
  return createHash('sha256').update(stableStringify([stored, overlay])).digest('hex')
}

function preparePublish(ctx: EngineContext, plan: SyncPlan): string | null {
  if (revisionOf(readStorageSnapshot(ctx.storage.dir), readStorageOverlay(ctx.storage.dir)) !== plan.storageRevision) {
    throw new PushRejectedError('Storage changed since the review. Refresh and try again.')
  }
  const snapshot = {
    ...plan.merged,
    settings: { ...plan.merged.settings, ...plan.held.settings },
    ui: { ...plan.merged.ui, ...plan.held.ui },
  }
  const findings = scanForSecrets({ settings: snapshot.settings, ui: snapshot.ui, keybindings: snapshot.keybindings })
  if (findings.length > 0) throw new SecretsFoundError(findings)

  if (plan.remote !== null && plan.outgoing.length === 0) return null
  writeStorageSnapshot(ctx.storage.dir, snapshot, { orcaVersion: installedOrcaVersion(), tool: `orca-settings-sync@${TOOL_VERSION}` })
  return commitMessage(plan)
}

function finishExecute(ctx: EngineContext, plan: SyncPlan, published: PublishResult | null, applyLocal: boolean): ExecuteResult {
  // Order matters: pending before base. With base updated but no pending, the next sync would read
  // this machine's not-yet-applied values as local edits and push them back.
  ctx.state.writePending(ctx.paths.profileId, {
    createdAt: new Date().toISOString(),
    changes: planPending(plan.local.actual, plan.merged, ctx.state.readPending(ctx.paths.profileId)),
  })
  ctx.state.writeBase(ctx.paths.profileId, plan.merged)

  const apply = applyLocal ? applyPending(ctx, plan.rules) : summarizePending(ctx, plan.rules)
  return { published, apply }
}

export function execute(ctx: EngineContext, plan: SyncPlan, options: { applyLocal: boolean }): ExecuteResult {
  const message = preparePublish(ctx, plan)
  const published = message === null ? null : ctx.storage.publish(message)
  return finishExecute(ctx, plan, published, options.applyLocal)
}

export async function executeAsync(
  ctx: EngineContext, plan: SyncPlan, options: { applyLocal: boolean; storage?: StorageOptions },
): Promise<ExecuteResult> {
  const message = preparePublish(ctx, plan)
  const published = message === null ? null : await ctx.storage.publishAsync(message, options.storage)
  return finishExecute(ctx, plan, published, options.applyLocal)
}

function commitMessage(plan: SyncPlan): string {
  const areas = [...new Set(plan.outgoing.map((c) => c.path[0]))].join(', ') || 'initial snapshot'
  return `sync: update ${areas}`
}

/** How often a sync restarts after the remote moved under it. */
export const MAX_PUBLISH_ATTEMPTS = 3
export { PushRejectedError }

// ---------------------------------------------------------------- applying to Orca

export type PluginPlan = {
  install: { key: string; source: PluginSource }[]
  uninstall: string[]
  addCatalogs: { url: string; ref: string }[]
  /** Plugins installed from a local folder elsewhere; they cannot be installed from here. */
  manual: string[]
}

export type ApplyOutcome = {
  /** deferred: the caller chose not to apply now; blocked: Orca is running. */
  status: 'applied' | 'nothing' | 'blocked' | 'deferred'
  blockedBy: OrcaHolder[]
  /** Settings, UI and keybinding changes still waiting for Orca to close. */
  waiting: PendingChange[]
  /** Keys this Orca version does not know; they stay in sync but cannot be applied here. */
  unsupported: string[]
  plugins: PluginPlan
  backupDir?: string
  revision?: number
}

function isFileChange(change: PendingChange): boolean {
  return change.path[0] !== 'plugins'
}

function unsupportedPaths(local: LocalState, changes: PendingChange[]): Set<string> {
  const out = new Set<string>()
  for (const c of changes) {
    const [domain, key] = c.path
    if ((domain === 'settings' || domain === 'ui') && key !== undefined && !(key in (local.documents.get(domain) ?? {}))) {
      out.add(formatPath([domain, key]))
    }
  }
  return out
}

export function pluginPlan(actual: PluginsState, target: PluginsState): PluginPlan {
  const plan: PluginPlan = { install: [], uninstall: [], addCatalogs: [], manual: [] }
  for (const [url, { ref }] of Object.entries(target.catalogs)) if (!(url in actual.catalogs)) plan.addCatalogs.push({ url, ref })
  for (const [key, { source }] of Object.entries(target.plugins)) {
    if (key in actual.plugins || source.kind === 'bundled') continue
    if (source.kind === 'local') plan.manual.push(key)
    else plan.install.push({ key, source })
  }
  for (const [key, { source }] of Object.entries(actual.plugins)) {
    if (!(key in target.plugins) && source.kind !== 'bundled') plan.uninstall.push(key)
  }
  return plan
}

export function pendingSummary(local: LocalState): Pick<ApplyOutcome, 'waiting' | 'unsupported' | 'plugins'> {
  const unsupported = unsupportedPaths(local, local.outstanding)
  return {
    waiting: local.outstanding.filter((c) => isFileChange(c) && !unsupported.has(formatPath(c.path.slice(0, 2)))),
    unsupported: [...unsupported],
    plugins: pluginPlan(local.actual.plugins, local.effective.plugins),
  }
}

/** Re-reads this machine, drops pending changes that are done or overtaken, and reports the rest. */
function record(ctx: EngineContext, rules: Rules, status: ApplyOutcome['status'], extra: Partial<ApplyOutcome> = {}): ApplyOutcome {
  const local = readLocal(ctx, rules)
  ctx.state.writePending(ctx.paths.profileId, { createdAt: new Date().toISOString(), changes: local.outstanding })
  return { status, blockedBy: [], ...pendingSummary(local), ...extra }
}

/** Reports pending changes without touching Orca. */
export function summarizePending(ctx: EngineContext, rules: Rules = currentRules(ctx)): ApplyOutcome {
  const outcome = record(ctx, rules, 'deferred')
  return outcome.waiting.length === 0 ? { ...outcome, status: 'nothing' } : outcome
}

/** Waiting changes older than this are called out as stale. */
export const STALE_PENDING_DAYS = 7
/** Local-apply backups kept in the tool's state folder. */
export const BACKUPS_TO_KEEP = 10

export class ApplyVerificationError extends Error {
  readonly problems: string[]
  readonly backupDir: string
  constructor(problems: string[], backupDir: string) {
    super(`Orca's profile did not read back as written (${problems.join('; ')}). It was restored from ${backupDir}.`)
    this.problems = problems
    this.backupDir = backupDir
  }
}

/**
 * Lands pending settings, UI and keybinding changes in Orca, if Orca is closed. Every write is read
 * back and checked the way Orca validates it; on any mismatch the backup is put back and
 * ApplyVerificationError is thrown, leaving the changes pending. Plugin changes stay pending until
 * installed through the Orca CLI (see pluginPlan); they resolve themselves once done.
 */
export function applyPending(ctx: EngineContext, rules: Rules = currentRules(ctx), reviewed?: readonly string[]): ApplyOutcome {
  const local = readLocal(ctx, rules)
  let { waiting } = pendingSummary(local)
  if (reviewed) {
    const allowed = new Set(reviewed)
    waiting = waiting.filter(c => allowed.has(waitingId(c)))
  }
  if (waiting.length === 0) return record(ctx, rules, 'nothing')

  const blockedBy = findRunningOrca(ctx.paths).filter((h) => h.blocking)
  if (blockedBy.length > 0) return record(ctx, rules, 'blocked', { blockedBy })

  const backupDir = ctx.state.createBackupDir()
  const dbBackup = backupDatabase(ctx.paths, backupDir)
  const touched = new Set(waiting.map((c) => c.path[0]))
  const keybindingsBackup = touched.has('keybindings') ? backupKeybindings(ctx.paths.keybindingsFile, backupDir) : null

  const effective = withPending(local.actual, { createdAt: '', changes: waiting }).snapshot
  const replacements = (['settings', 'ui'] as const)
    .filter((domain) => touched.has(domain))
    .map((domain) => ({
      domain,
      value: applyPortable(local.documents.get(domain) ?? {}, effective[domain], rules[domain],
        waiting.filter(c => c.path[0] === domain && c.path.length === 2 && c.target === undefined)
          .map(c => c.path[1]!)).document,
    }))

  let revision: number | undefined
  try {
    if (replacements.length > 0) {
      revision = writeDocuments(ctx.paths, replacements).revision
      const problems = verifyDocuments(ctx.paths, replacements, revision)
      if (problems.length > 0) throw new ApplyVerificationError(problems, backupDir)
    }
    if (touched.has('keybindings')) {
      writeKeybindings(ctx.paths.keybindingsFile, effective.keybindings)
      if (!deepEqual(readKeybindings(ctx.paths.keybindingsFile), effective.keybindings)) {
        throw new ApplyVerificationError(['keybindings.json: content differs from what was written'], backupDir)
      }
    }
  } catch (error) {
    restoreDatabase(ctx.paths, dbBackup)
    if (touched.has('keybindings')) restoreKeybindings(ctx.paths.keybindingsFile, keybindingsBackup)
    if (error instanceof ApplyVerificationError) throw error
    throw new ApplyVerificationError([error instanceof Error ? error.message : String(error)], backupDir)
  }

  ctx.state.pruneBackups(BACKUPS_TO_KEEP)
  return record(ctx, rules, 'applied', { backupDir, ...(revision !== undefined ? { revision } : {}) })
}

/**
 * Drops only reviewed, applicable file changes. This machine then keeps its current values, and the next sync treats
 * them as local edits and publishes them (the same as choosing "local" for each).
 */
export function discardPending(ctx: EngineContext, waiting = pendingSummary(readLocal(ctx, currentRules(ctx))).waiting): number {
  const pending = ctx.state.readPending(ctx.paths.profileId)
  if (!pending) return 0
  const reviewed = new Set(waiting.map(waitingId))
  const remaining = pending.changes.filter(c => !reviewed.has(waitingId(c)))
  ctx.state.writePending(ctx.paths.profileId, { ...pending, changes: remaining })
  return pending.changes.length - remaining.length
}

/** Includes both values so a later edit to the same path needs a fresh review. */
export function waitingId(change: PendingChange): string {
  return createHash('sha256').update(stableStringify([change.path, { before: change.expected, after: change.target }])).digest('hex')
}

/** Rules for commands that run without a sync (e.g. `apply`): defaults plus the stored overlay. */
export function currentRules(ctx: EngineContext): Rules {
  return keyPolicy(ctx).rules
}
