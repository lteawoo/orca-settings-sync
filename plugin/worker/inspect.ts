import { createHash } from 'node:crypto'
import { deepEqual, formatPath, leafChanges, type LeafChange, preview, stableStringify } from '../../src/core/json.ts'
import { conflictKey, deciderFrom, type Side } from '../../src/core/merge3.ts'
import { emptyPlugins, oldestSince, readStorageSnapshot, snapshotTree } from '../../src/core/snapshot.ts'
import {
  approveKeyReview, discardPending, executeAsync, MAX_PUBLISH_ATTEMPTS, merge, pendingSummary, prepareAsync, PushRejectedError, readInputs,
  STALE_PENDING_DAYS, summarizePending, waitingId, type EngineContext,
} from '../../src/engine/engine.ts'
import { cancelApplyWaiter, runningWaiter, startApplyWaiter } from '../../src/engine/waiter.ts'
import type { StorageOptions } from '../../src/storage/storage.ts'
import type { StorageTarget, SyncRunInput, SyncStatusPayload } from '../protocol.ts'
import { MAX_CONFLICT_VALUE_CHARS, MAX_REVIEW_VALUE_CHARS, type WorkerState } from './state.ts'

export type Action =
  | { kind: 'init'; target: StorageTarget }
  | { kind: 'restart' | 'discard'; revision?: string }
  | { kind: 'sync' | 'review'; choices?: SyncRunInput }
  | { kind: 'confirm'; choices: SyncRunInput; token: string }
  | { kind: 'approveKeys'; token: string }
  | { kind: 'auto' }
  | { kind: 'check' | 'applyOnExit' }
  | { kind: 'read'; recordPending?: boolean }

function waitingRevision(ids: string[]): string {
  return createHash('sha256').update(ids.join('')).digest('hex')
}

export async function inspect(
  ctx: EngineContext, state: WorkerState, action: Action, applyOnExit: boolean, storageOptions?: StorageOptions,
) {
  const choices = 'choices' in action ? action.choices : undefined
  const answers = new Map(Object.entries(choices?.decisions ?? {}).filter(([, v]) => v === 'local' || v === 'remote'))
  const prefer: Side | undefined = choices?.prefer === 'local' || choices?.prefer === 'remote' ? choices.prefer : undefined
  const refresh = ['sync', 'auto', 'review', 'confirm', 'check', 'approveKeys'].includes(action.kind)
  for (let attempt = 1; ; attempt++) {
    let inputs = refresh ? await prepareAsync(ctx, storageOptions) : readInputs(ctx)
    if (action.kind === 'approveKeys') {
      if (approveKeyReview(ctx, action.token)) inputs = readInputs(ctx)
      else state.failure = { key: 'reviewChanged' }
    }
    if (action.kind === 'restart' || action.kind === 'discard') {
      const waiting = pendingSummary(inputs.local).waiting
      const reviewed = waiting.map(waitingId).sort()
      if (action.revision && action.revision !== waitingRevision(reviewed)) state.failure = { key: 'waitingChanged' }
      else if (action.kind === 'discard') {
        cancelApplyWaiter(ctx)
        state.notice = { key: 'discarded', params: { count: discardPending(ctx, waiting) } }
        inputs = readInputs(ctx)
      } else if (waiting.length) {
        startApplyWaiter(ctx, { relaunch: true, reviewed })
        state.notice = { key: 'restartScheduled', params: { count: waiting.length } }
      } else state.notice = { key: 'nothingWaiting' }
    }
    const plan = merge(inputs, deciderFrom(answers, prefer ?? 'local'))
    let pending = action.kind === 'read' && action.recordPending ? summarizePending(ctx, inputs.rules) : pendingSummary(plan.local)
    let meta = plan.remoteMeta
    const resolved = plan.conflicts.every(c => prefer || answers.has(conflictKey(c.path)))
    let review: SyncStatusPayload['review']
    let confirmed = false
    if (action.kind === 'review' || action.kind === 'confirm') {
      const token = createHash('sha256').update(stableStringify({
        home: ctx.state.home, profile: ctx.paths.profileDir, storage: state.storage,
        actual: inputs.local.actual, pending: inputs.local.outstanding, remote: inputs.remote,
        base: inputs.base, rules: inputs.rules, merged: plan.merged,
      })).digest('hex')
      if (action.kind === 'confirm') {
        confirmed = resolved && token === action.token
        if (!confirmed) state.failure = { key: 'reviewChanged' }
      } else if (resolved) {
        const target = snapshotTree(plan.merged)
        const storage = inputs.remote ?? { settings: {}, ui: {}, plugins: emptyPlugins() }
        const rows = (changes: LeafChange[]) => changes.map(({ path, before, after }) => ({
          path: formatPath(path), before: before === undefined ? '—' : preview(before, MAX_REVIEW_VALUE_CHARS),
          after: after === undefined ? '—' : preview(after, MAX_REVIEW_VALUE_CHARS),
        }))
        review = {
          token, decisions: Object.fromEntries(answers), needsBaseline: !inputs.remote || !deepEqual(inputs.base, plan.merged),
          outgoing: rows(leafChanges(snapshotTree(storage), target)),
          incoming: rows(leafChanges(snapshotTree(inputs.local.effective), target)),
        }
        if (!review.needsBaseline && !review.outgoing.length && !review.incoming.length) {
          state.notice = { key: 'noSyncChanges' }
          review = undefined
        }
      }
    }
    const canExecute = resolved && (action.kind === 'sync' || confirmed || (action.kind === 'auto' && !!inputs.base))
    if (canExecute) {
      try {
        const result = await executeAsync(ctx, plan, { applyLocal: false, storage: storageOptions })
        pending = result.apply
        if (result.published) {
          state.notice = { key: 'published' }
          meta = readStorageSnapshot(ctx.storage.dir)?.meta ?? null
        }
      } catch (error) {
        if (error instanceof PushRejectedError && attempt < MAX_PUBLISH_ATTEMPTS) continue
        throw error
      }
      if (pending.waiting.length && applyOnExit) startApplyWaiter(ctx, { relaunch: false })
    } else if (action.kind === 'applyOnExit') {
      const existing = runningWaiter(ctx)
      if (applyOnExit && pending.waiting.length && !existing) startApplyWaiter(ctx, { relaunch: false })
      else if (!applyOnExit && existing && !existing.relaunch) cancelApplyWaiter(ctx)
    }
    const waiter = runningWaiter(ctx)
    const waitingIds = pending.waiting.map(waitingId).sort()
    const scheduled = !!waiter && (!waiter.reviewed || waitingRevision(waiter.reviewed) === waitingRevision(waitingIds))
    const oldest = oldestSince(pending.waiting)
    const outstanding = new Map(plan.local.outstanding.map(c => [conflictKey(c.path), c]))
    const incomingCount = canExecute ? 0 : plan.incoming.filter(change => {
      const queued = outstanding.get(conflictKey(change.path))
      return !queued || !deepEqual(queued.target, change.after)
    }).length
    const baseState: WorkerState = { ...state }
    delete baseState.keyReview
    delete baseState.review
    const next: WorkerState = {
      ...baseState, ...(inputs.keyReview.keys.length > 0 && { keyReview: inputs.keyReview }), ...(review && { review }), checkedAt: new Date().toISOString(), remoteUpdatedAt: meta?.updatedAt ?? null,
      remoteOrcaVersion: meta?.orcaVersion ?? null, firstSync: !canExecute && plan.firstSync,
      conflicts: canExecute ? [] : plan.conflicts.map(c => ({
        key: conflictKey(c.path), path: formatPath(c.path), local: preview(c.local, MAX_CONFLICT_VALUE_CHARS), remote: preview(c.remote, MAX_CONFLICT_VALUE_CHARS),
      })),
      waiting: pending.waiting.map(c => ({
        path: formatPath(c.path), before: preview(c.expected), after: preview(c.target), ...(c.since && { since: c.since }),
      })),
      waitingStale: !!oldest && Date.now() - oldest.getTime() > STALE_PENDING_DAYS * 86400000,
      waitingRevision: waitingRevision(waitingIds), waitingScheduled: scheduled, waitingRelaunch: scheduled && !!waiter?.relaunch,
      outgoingCount: canExecute ? 0 : plan.outgoing.length,
      incomingCount,
      unsupported: pending.unsupported,
      unclassified: Object.entries(plan.local.unclassified).filter(([, keys]) => keys.length).map(([domain, keys]) => ({ domain, keys })),
      plugins: { ...pending.plugins, install: pending.plugins.install.map(({ key, source }) => ({
        key, source: source.kind === 'git' ? source.url : source.kind === 'catalog' ? source.catalog : source.kind,
      })) },
    }
    return { state: next, plugins: pending.plugins }
  }
}
