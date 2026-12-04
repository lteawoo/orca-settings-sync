#!/usr/bin/env node
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { formatPath, preview, type LeafChange } from '../core/json.ts'
import { conflictKey, deciderFrom, type ConflictDecider, type Side } from '../core/merge3.ts'
import { DOMAINS } from '../core/rules.ts'
import { oldestSince, readStorageSnapshot, type PendingChange } from '../core/snapshot.ts'
import {
  approveKeyReview,
  applyPending,
  readInputs,
  ApplyVerificationError,
  currentRules,
  discardPending,
  STALE_PENDING_DAYS,
  execute,
  MAX_PUBLISH_ATTEMPTS,
  merge,
  pendingSummary,
  readLocal,
  prepare,
  PushRejectedError,
  SecretsFoundError,
  summarizePending,
  type ApplyOutcome,
  type EngineContext,
  type SyncPlan,
} from '../engine/engine.ts'
import { acquireLock, SyncLockedError, withLock } from '../engine/lock.ts'
import { toolHome, ToolState, type ToolConfig } from '../engine/state.ts'
import { clearWaiter, reviewedByThisWaiter, relaunchOrca, startApplyWaiter } from '../engine/waiter.ts'
import { resolveOrcaPaths } from '../orca/paths.ts'
import {
  cliError,
  installArgs,
  parseApproval,
  runOrcaCli,
} from '../orca/plugins.ts'
import { findRunningOrca } from '../orca/process.ts'
import { createStorage, type StorageConfig } from '../storage/storage.ts'
import { t } from './messages.ts'

type Flags = {
  yes: boolean
  dryRun: boolean
  prefer?: Side
  apply: boolean
  applyOnExit: boolean
  reviewed: boolean
  wait: boolean
  discard: boolean
  relaunch: boolean
}

// ---------------------------------------------------------------- prompts

const interactive = (): boolean => process.stdin.isTTY === true

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(`${question} `)).trim().toLowerCase()
  } finally {
    rl.close()
  }
}

async function confirm(question: string, flags: Pick<Flags, 'yes'>): Promise<boolean> {
  if (flags.yes) return true
  if (!interactive()) throw new Error(t('needYes'))
  return /^y(es)?$/.test(await ask(`${question} ${t('yesNo')}`))
}

// ---------------------------------------------------------------- output

function printChanges(heading: string, changes: LeafChange[]): void {
  if (changes.length === 0) return
  console.log(`\n■ ${heading}`)
  for (const c of changes) {
    console.log(t('changeLine', { path: formatPath(c.path), before: preview(c.before), after: preview(c.after) }))
  }
}

function printPlan(plan: SyncPlan): void {
  if (plan.remoteMeta) {
    console.log(t('remoteMeta', { when: plan.remoteMeta.updatedAt, orca: plan.remoteMeta.orcaVersion ?? '?' }))
  } else {
    console.log(t('remoteEmpty'))
  }
  if (plan.conflicts.length > 0) {
    console.log(`\n■ ${t('conflictsHeading', { count: plan.conflicts.length })}`)
    for (const c of plan.conflicts) {
      console.log(t('conflictLine', { path: formatPath(c.path), local: preview(c.local), remote: preview(c.remote) }))
    }
  }
  printChanges(t('incomingHeading', { count: plan.incoming.length }), plan.incoming)
  printChanges(t('outgoingHeading', { count: plan.outgoing.length }), plan.outgoing)
  if (plan.incoming.length === 0 && plan.outgoing.length === 0) console.log(`\n${t('upToDate')}`)
  for (const domain of DOMAINS) {
    const keys = plan.local.unclassified[domain]
    if (keys.length > 0) console.log(`\n⚠ ${t('unclassified', { domain, count: keys.length, keys: keys.join(', ') })}`)
  }
}

function printApply(outcome: ApplyOutcome): void {
  if (outcome.status === 'applied' && outcome.backupDir) {
    console.log(
      outcome.revision !== undefined
        ? t('applied', { revision: outcome.revision, backup: outcome.backupDir })
        : t('appliedNoRevision', { backup: outcome.backupDir }),
    )
  }
  if (outcome.waiting.length > 0) {
    if (outcome.status === 'blocked' && outcome.blockedBy.length > 0) {
      const holders = outcome.blockedBy.map((h) => `${h.role}#${h.pid}`).join(', ')
      console.log(t('blocked', { count: outcome.waiting.length, holders }))
      console.log(t('blockedHint'))
    } else {
      console.log(t('deferred', { count: outcome.waiting.length }))
    }
  }
  warnIfStale(outcome.waiting)
  if (outcome.unsupported.length > 0) console.log(t('unsupported', { keys: outcome.unsupported.join(', ') }))
  const p = outcome.plugins
  const install = p.install.length + p.addCatalogs.length
  if (install + p.uninstall.length > 0) console.log(t('pluginsPending', { install, uninstall: p.uninstall.length }))
}

/** Lists waiting changes as "path: now → after apply", with how long each has waited. */
function printWaiting(changes: readonly PendingChange[]): void {
  if (changes.length === 0) return
  const oldest = oldestSince(changes)
  console.log(`\n■ ${t('waitingHeading', { count: changes.length, since: oldest ? oldest.toISOString() : '?' })}`)
  for (const c of changes) {
    console.log(t('changeLine', { path: formatPath(c.path), before: preview(c.expected), after: preview(c.target) }))
  }
}

function warnIfStale(changes: readonly PendingChange[]): void {
  const oldest = oldestSince(changes)
  if (oldest && Date.now() - oldest.getTime() > STALE_PENDING_DAYS * 24 * 60 * 60 * 1000) {
    console.log(`⚠ ${t('stale', { days: STALE_PENDING_DAYS })}`)
  }
}

// ---------------------------------------------------------------- context

type ContextValues = { home?: string; 'user-data'?: string; 'orca-home'?: string; profile?: string }

function loadContext(values: ContextValues, requireConfig = true) {
  const state = new ToolState(toolHome(values.home))
  const config = state.readConfig()
  if (!config && requireConfig) throw new Error(t('noConfig'))
  const paths = resolveOrcaPaths({ userData: values['user-data'], home: values['orca-home'], profileId: values.profile })
  const storage = createStorage(config?.storage ?? { type: 'folder', path: join(state.home, 'none') }, state.gitDir)
  const ctx: EngineContext = { paths, storage, state }
  return { ctx, config }
}

// ---------------------------------------------------------------- commands

function cmdInit(state: ToolState, target: string | undefined, folder: string | undefined, branch: string, profile: string): void {
  let storage: StorageConfig
  if (folder) storage = { type: 'folder', path: resolve(folder) }
  else if (target) storage = { type: 'git', url: target, branch }
  else throw new Error(t('help'))

  const previous = state.readConfig()
  if (previous && JSON.stringify(previous.storage) !== JSON.stringify(storage)) {
    state.resetProfile(profile)
    console.log(t('initReset'))
  }
  const instance = createStorage(storage, state.gitDir)
  instance.refresh() // proves access before saving
  state.writeConfig({ storage } satisfies ToolConfig)
  console.log(t('initDone', { storage: instance.describe() }))
  const existing = readStorageSnapshot(instance.dir)
  console.log(
    existing
      ? t('initHasData', { when: existing.meta.updatedAt, orca: existing.meta.orcaVersion ?? '?' })
      : t('initEmpty'),
  )
}

async function resolveConflicts(plan: SyncPlan, flags: Flags): Promise<ConflictDecider | null> {
  if (plan.conflicts.length === 0) return () => 'local'
  if (flags.prefer) return () => flags.prefer as Side
  if (!interactive()) throw new Error(t('needPrefer'))

  let mode: 'each' | Side = 'each'
  if (plan.firstSync) {
    const answer = await ask(t('firstSyncQuestion', { count: plan.conflicts.length }))
    if (answer === 'r') mode = 'remote'
    else if (answer === 'l') mode = 'local'
    else if (answer !== 'a') return null
  }
  if (mode !== 'each') return () => mode as Side

  const answers = new Map<string, Side>()
  for (const c of plan.conflicts) {
    console.log(t('conflictLine', { path: formatPath(c.path), local: preview(c.local), remote: preview(c.remote) }))
    const answer = await ask(t('conflictQuestion', { path: formatPath(c.path) }))
    if (answer !== 'l' && answer !== 'r') return null
    answers.set(conflictKey(c.path), answer === 'l' ? 'local' : 'remote')
  }
  return deciderFrom(answers, 'local')
}

async function cmdSync(ctx: EngineContext, flags: Flags): Promise<void> {
  console.log(t('storage', { storage: ctx.storage.describe() }))
  console.log(t('profile', { profile: ctx.paths.profileId }))
  for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt++) {
    const release = acquireLock(ctx.state.lockFile)
    try {
      if (await syncAttempt(ctx, flags, attempt)) return
    } finally {
      release()
    }
  }
}

/** One merge-and-publish round. Returns false when the remote moved and the caller should retry. */
async function syncAttempt(ctx: EngineContext, flags: Flags, attempt: number): Promise<boolean> {
  let inputs = prepare(ctx)
  if (inputs.keyReview.keys.length) {
    console.log(t('newKeys', { keys: inputs.keyReview.keys.join(', ') }))
    if (!flags.dryRun && !flags.yes && interactive() && await confirm(t('approveKeys'), { yes: false })) {
      if (!approveKeyReview(ctx, inputs.keyReview.token)) throw new Error(t('keysChanged'))
      inputs = readInputs(ctx)
    }
  }
  const draft = merge(inputs, () => 'local')
  const decide = await resolveConflicts(draft, flags)
  if (!decide) {
    console.log(t('cancelled'))
    return true
  }
  const plan = merge(inputs, decide)
  printPlan(plan)
  if (flags.dryRun) {
    console.log(`\n${t('dryRun')}`)
    return true
  }
  const changes = plan.incoming.length + plan.outgoing.length
  if (changes > 0 && !(await confirm(`\n${t('confirmSync')}`, flags))) {
    console.log(t('cancelled'))
    return true
  }
  try {
    const result = execute(ctx, plan, { applyLocal: flags.apply })
    if (result.published) console.log(t('published', { result: result.published }))
    printApply(result.apply)
    if (flags.applyOnExit && result.apply.status === 'blocked') {
      console.log(t('waiterStarted', { log: startApplyWaiter(ctx, { relaunch: false }).log }))
    }
    return true
  } catch (error) {
    if (error instanceof PushRejectedError && attempt < MAX_PUBLISH_ATTEMPTS) {
      console.log(t('retrying'))
      return false
    }
    if (error instanceof SecretsFoundError) {
      console.error(t('secrets'))
      for (const f of error.findings) console.error(t('secretLine', f))
      console.error(t('secretsHint'))
      process.exitCode = 1
      return true
    }
    throw error
  }
}

function cmdStatus(ctx: EngineContext): Promise<void> {
  return withLock(ctx.state.lockFile, () => statusUnlocked(ctx))
}

function statusUnlocked(ctx: EngineContext): void {
  console.log(t('storage', { storage: ctx.storage.describe() }))
  console.log(t('profile', { profile: ctx.paths.profileId }))
  const plan = merge(prepare(ctx), () => 'local')
  if (plan.keyReview.keys.length) console.log(t('newKeys', { keys: plan.keyReview.keys.join(', ') }))
  printPlan(plan)
  const pending = summarizePending(ctx, plan.rules)
  printWaiting(pending.waiting)
  if (pending.waiting.length > 0 || pending.plugins.install.length + pending.plugins.uninstall.length > 0) {
    console.log('')
    printApply(pending)
  }
  const running = findRunningOrca(ctx.paths)
  console.log(`\n${t('orcaState', { state: running.length > 0 ? running.map((h) => `${h.role}#${h.pid}`).join(', ') : t('orcaClosed') })}`)
}

async function cmdApply(ctx: EngineContext, flags: Flags): Promise<void> {
  const { waiting } = pendingSummary(readLocal(ctx, currentRules(ctx)))
  if (waiting.length === 0) {
    console.log(t('nothingToApply'))
    return
  }
  printWaiting(waiting)
  warnIfStale(waiting)

  if (flags.discard) {
    if (!(await confirm(`\n${t('discardConfirm', { count: waiting.length })}`, flags))) {
      console.log(t('cancelled'))
      return
    }
    console.log(t('discarded', { count: await withLock(ctx.state.lockFile, () => discardPending(ctx, waiting)) }))
    return
  }
  // The background waiter passes --yes: the user agreed when running `sync --apply-on-exit`.
  if (!(await confirm(`\n${t('applyConfirm')}`, flags))) {
    console.log(t('cancelled'))
    return
  }

  const deadline = Date.now() + 24 * 60 * 60 * 1000
  let announced = false
  for (;;) {
    let outcome: ApplyOutcome
    try {
      outcome = await withLock(ctx.state.lockFile, () => applyPending(ctx, currentRules(ctx), flags.reviewed ? reviewedByThisWaiter(ctx) : undefined))
    } catch (error) {
      // The plugin or CLI can be fetching under this lock when a detached waiter wakes up.
      if (flags.wait && error instanceof SyncLockedError && Date.now() < deadline) {
        await delay(3000)
        continue
      }
      if (!(error instanceof ApplyVerificationError)) throw error
      console.error(t('verifyFailed', { problems: error.problems.join('; '), backup: error.backupDir }))
      process.exitCode = 1
      return
    }
    if (outcome.status === 'nothing') {
      console.log(t('nothingToApply'))
      return
    }
    if (outcome.status !== 'blocked' || !flags.wait) {
      printApply(outcome)
      if (outcome.status === 'applied' && flags.relaunch) console.log(relaunchOrca() ? t('relaunched') : t('relaunchFailed'))
      return
    }
    if (Date.now() > deadline) {
      console.log(t('waitTimeout'))
      process.exitCode = 1
      return
    }
    if (!announced) console.log(`${new Date().toISOString()} ${t('waiting')}`)
    announced = true
    await delay(3000)
  }
}

async function cmdPlugins(ctx: EngineContext, flags: Flags): Promise<void> {
  const { plugins } = await withLock(ctx.state.lockFile, () => summarizePending(ctx))
  const total = plugins.addCatalogs.length + plugins.install.length + plugins.uninstall.length + plugins.manual.length
  if (total === 0) {
    console.log(t('pluginsNone'))
    return
  }
  for (const c of plugins.addCatalogs) {
    console.log(`\n${t('pluginsCatalog', c)}`)
    await runWithApproval(['plugin', 'catalog', 'add', c.url, '--ref', c.ref], c.url)
  }
  for (const p of plugins.install) {
    const args = installArgs(p.key, p.source)
    if (!args) continue
    console.log(`\n${t('pluginsInstall', { key: p.key })}`)
    await runWithApproval(args, p.key)
  }
  for (const key of plugins.uninstall) {
    console.log(`\n${t('pluginsUninstall', { key })}`)
    if (!(await confirm(t('pluginsConfirmUninstall', { key }), flags))) {
      console.log(t('skipped'))
      continue
    }
    const res = runOrcaCli(['plugin', 'uninstall', key])
    console.log(res.ok ? t('done') : t('failed', { error: cliError(res) }))
  }
  for (const key of plugins.manual) console.log(`\n${t('pluginsManual', { key })}`)
  await withLock(ctx.state.lockFile, () => summarizePending(ctx)) // drop pending entries the installs satisfied
}

/** Orca asks for approval of code-running plugins; the user answers every time, even with --yes. */
async function runWithApproval(args: string[], name: string): Promise<void> {
  const first = runOrcaCli(args)
  if (first.ok) {
    console.log(t('done'))
    return
  }
  const approval = parseApproval(first)
  if (!approval) {
    console.log(t('failed', { error: cliError(first) }))
    return
  }
  console.log(t('pluginApproval', { name }))
  if (approval.execution) {
    console.log(t('pluginApprovalExecution', { execution: approval.execution, description: approval.executionDescription ?? '' }))
  }
  for (const c of approval.capabilities) console.log(t('pluginApprovalCapability', c))
  if (approval.why) console.log(t('pluginApprovalWhy', { why: approval.why }))
  if (!interactive() || !(await confirm(t('pluginApprovalAsk'), { yes: false }))) {
    console.log(t('skipped'))
    return
  }
  const second = runOrcaCli([...args, '--approve', approval.fingerprint])
  console.log(second.ok ? t('done') : t('failed', { error: cliError(second) }))
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      yes: { type: 'boolean', short: 'y', default: false },
      'dry-run': { type: 'boolean', default: false },
      prefer: { type: 'string' },
      'no-apply': { type: 'boolean', default: false },
      'apply-on-exit': { type: 'boolean', default: false },
      reviewed: { type: 'boolean', default: false },
      wait: { type: 'boolean', default: false },
      relaunch: { type: 'boolean', default: false },
      discard: { type: 'boolean', default: false },
      home: { type: 'string' },
      folder: { type: 'string' },
      branch: { type: 'string', default: 'main' },
      'user-data': { type: 'string' },
      'orca-home': { type: 'string' },
      profile: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  const [command, arg] = positionals
  if (!command || values.help) {
    console.log(t('help'))
    return
  }
  if (values.prefer !== undefined && values.prefer !== 'local' && values.prefer !== 'remote') {
    throw new Error('--prefer must be "local" or "remote"')
  }
  const flags: Flags = {
    yes: values.yes,
    dryRun: values['dry-run'],
    ...(values.prefer ? { prefer: values.prefer as Side } : {}),
    apply: !values['no-apply'],
    applyOnExit: values['apply-on-exit'],
    wait: values.wait,
    reviewed: values.reviewed,
    discard: values.discard,
    relaunch: values.relaunch,
  }

  // Always say which state folder is in use: a different --home or ORCA_SYNC_HOME is a different sync history.
  const home = toolHome(values.home)
  console.log(t('home', { home }))

  switch (command) {
    case 'init': {
      const paths = resolveOrcaPaths({ userData: values['user-data'], home: values['orca-home'], profileId: values.profile })
      return cmdInit(new ToolState(home), arg, values.folder, values.branch, paths.profileId)
    }
    case 'sync':
      return cmdSync(loadContext(values).ctx, flags)
    case 'status':
      return cmdStatus(loadContext(values).ctx)
    case 'apply': {
      const { ctx } = loadContext(values, false)
      try {
        return await cmdApply(ctx, flags)
      } finally {
        if (flags.wait) clearWaiter(ctx) // this process was the background waiter
      }
    }
    case 'plugins':
      return cmdPlugins(loadContext(values, false).ctx, flags)
    default:
      console.log(t('help'))
      process.exitCode = 1
  }
}

main().catch((error: unknown) => {
  console.error(t('error', { message: error instanceof Error ? error.message : String(error) }))
  process.exitCode = 1
})
